// MadHoney edge interaction layer (deployment-only; NOT in the public/self-host
// repo). Serves Discord's HTTP Interactions endpoint from Cloudflare's edge, so
// verification AND all admin/mod interactions are always up, independent of the
// gateway bot and the DO failover.
//
// The gateway bot keeps ONLY what needs a live socket: honeypot MessageCreate,
// ban-share on GuildMemberAdd, the startup sweep — plus it executes the bulk
// jobs this worker delegates (grandfather, bansync, gating, banner render) via
// the D1 `jobs` table (see jobs.js / bot-side jobrunner.js).
//
// Dispatch order for a verified request:
//   PING            -> PONG
//   verify flow     -> handleVerify / handleModal   (this file; needs captcha render)
//   admin setup     -> adminSetup.route             (config, panels)
//   admin/mod/appeal-> adminMod.route               (review, unban, appeals)
//   delegated       -> enqueueJob                   (bulk/canvas -> gateway bot)
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import resvgWasm from './resvg.wasm';
import FONT from './DejaVuSans-Bold.ttf';
import { positionCaptchaSVG, textCaptchaSVG, captchaLength, makeCode, POSITION_SLOTS, isPNG } from './captcha.js';
import { verifyRequest } from './crypto.js';
import { guildConfig } from './store.js';
import { t } from './strings.js';
import { T, CB, EPHEMERAL, json, eph } from './respond.js';
import * as adminSetup from './admin-setup.js';
import * as adminMod from './admin-mod.js';
import { enqueueJob, runnerAlive, DEFERRED_UPDATE, DEFERRED_EPHEMERAL } from './jobs.js';

const VERIFY_TTL = 300;          // seconds a captcha stays answerable
const VERIFY_COOLDOWN = 3;       // seconds between (re)starts
const VERIFY_MAX_ATTEMPTS = 5;

// ---- resvg init (once per isolate) ----
// Do NOT cache a rejection here. `wasmReady ??= initWasm(...)` kept a *rejected*
// promise for the life of the isolate, so one transient init failure permanently
// broke every captcha that isolate went on to serve. From a member's side that
// looks like blank images that hit some people and nobody else, never reproduce,
// and follow no pattern - because which isolate you land on depends on which
// Cloudflare colo you enter through. Clearing it lets the next attempt re-init.
let wasmReady;
const ensureWasm = () => (wasmReady ??= initWasm(resvgWasm).catch((e) => { wasmReady = undefined; throw e; }));

async function renderPNG(svg) {
  let last;
  // Two attempts: the first surfaces (and clears) a poisoned init, the second gets
  // a clean one. Both run in-request, so the member never sees the difference.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await ensureWasm();
      const r = new Resvg(svg, { font: { fontBuffers: [new Uint8Array(FONT)], defaultFontFamily: 'MH', loadSystemFonts: false }, fitTo: { mode: 'original' } });
      const png = r.render().asPng();
      if (isPNG(png)) return png;
      last = new Error(`captcha rasterised to ${png?.length ?? 0} bytes, which is not a PNG`);
    } catch (e) { last = e; }
    wasmReady = undefined;                                      // force a fresh init on retry
  }
  throw last ?? new Error('captcha render failed');
}

// ---- pending state (answer never leaves the server) ----
// This lives in D1, not KV. A single position captcha costs 2-3 writes (mint, each
// round advance, the clearing delete), and KV's free tier allows 1,000 writes AND
// 1,000 deletes per day - so verification stopped working network-wide at roughly
// 300 members/day, returning "KV put() limit exceeded for the day" to the member.
// D1's free tier is 100k row writes/day, which is ~100x the headroom.
const pkey = (g, u) => `pend:${g}:${u}`;

async function getPending(env, g, u) {
  const row = await env.DB.prepare('SELECT data FROM pending WHERE k=? AND expires>?')
    .bind(pkey(g, u), Date.now()).first();
  if (!row) return null;                       // absent OR lapsed: callers treat both as expired
  try { return JSON.parse(row.data); } catch { return null; }
}

async function setPending(env, g, u, rec) {
  await env.DB.prepare(
    'INSERT INTO pending(k,data,expires) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET data=excluded.data, expires=excluded.expires',
  ).bind(pkey(g, u), JSON.stringify(rec), rec.expires ?? Date.now() + VERIFY_TTL * 1000).run();
}

const delPending = (env, g, u) => env.DB.prepare('DELETE FROM pending WHERE k=?').bind(pkey(g, u)).run();

// A member who opens a captcha and wanders off leaves a row behind; KV expired
// those itself. Sweep occasionally rather than per-request so the cleanup costs a
// fraction of a write per verification instead of one.
const sweepPending = (env) => env.DB.prepare('DELETE FROM pending WHERE expires<?').bind(Date.now()).run();

// ---- Discord REST (grant the verified role) ----
async function addRole(env, guildId, userId, roleId) {
  const res = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${userId}/roles/${roleId}`, {
    method: 'PUT',
    headers: { authorization: `Bot ${env.DISCORD_TOKEN}`, 'x-audit-log-reason': 'MadHoney: passed verification (edge)' },
  });
  return res.ok || res.status === 204;
}

// ---- response builders (verify flow uses image attachments) ----
// Two independent rasterisers exist: resvg-wasm here at the edge, and @napi-rs/canvas
// on the gateway bot. They are different codebases with different failure modes, so
// if the edge one cannot produce a PNG we hand the SAME puzzle to the other rather
// than dead-ending the member. The answer is already committed to `pending` before
// any render happens, so the fallback image asks exactly what the stored record
// expects - only the picture differs.
//
// `render` describes the puzzle (not the pixels) so the bot can redraw it:
//   { style: 'position'|'text', slot?, code?, difficulty }
async function withImage(env, i, type, data, svg, render) {
  try {
    const png = await renderPNG(svg);
    const fd = new FormData();
    fd.append('payload_json', JSON.stringify({ type, data }));
    fd.append('files[0]', new Blob([png], { type: 'image/png' }), 'captcha.png');
    return new Response(fd);
  } catch (e) {
    console.error('[captcha] edge render failed:', e?.stack || e?.message || e);
    // Only defer if something is polling for jobs - otherwise the member waits on a
    // spinner that never resolves, and a plain error is kinder.
    if (!(await runnerAlive(env))) throw e;
    console.error('[captcha] delegating to the gateway renderer');
    const payload = { ...data };
    delete payload.flags;              // a webhook edit cannot change ephemerality
    return enqueueJob(env, i, 'verify_captcha', { payload, render },
      type === CB.UPDATE ? DEFERRED_UPDATE : DEFERRED_EPHEMERAL);
  }
}

// what the bot needs to redraw the same puzzle
const renderSpec = (rec, difficulty) => ({ style: rec.style, slot: rec.slot, code: rec.code, difficulty });
const msg = (content, extra = {}) => ({ content, flags: EPHEMERAL, ...extra });

// ---- captcha minting -> {data, svg, rec} ----
function mint(guildId, userId, cfg, style, test) {
  const loc = cfg.locale, difficulty = cfg.captchaDifficulty ?? 'easy';
  if (style === 'position') {
    const rounds = difficulty === 'hard' ? 3 : 2;
    const { svg, slot } = positionCaptchaSVG(difficulty);
    const rec = { style: 'position', slot, round: 0, rounds, test, attempts: 0, expires: Date.now() + VERIFY_TTL * 1000, cooldownUntil: Date.now() + VERIFY_COOLDOWN * 1000 };
    const content = (test ? t('verify.testMode', loc) + '\n' : '') + t('verify.posInstructions', loc, { total: rounds });
    return { rec, svg, data: msg(content, { attachments: [{ id: 0, filename: 'captcha.png' }], components: [posRow(loc)] }) };
  }
  const code = makeCode(captchaLength(difficulty));
  const svg = textCaptchaSVG(code, difficulty);
  const rec = { style: 'text', code, test, attempts: 0, expires: Date.now() + VERIFY_TTL * 1000, cooldownUntil: Date.now() + VERIFY_COOLDOWN * 1000 };
  const content = (test ? t('verify.testMode', loc) + '\n' : '') + t('verify.instructions', loc);
  return { rec, svg, data: msg(content, { attachments: [{ id: 0, filename: 'captcha.png' }], components: [openRow(loc)] }) };
}
const posRow = () => ({ type: 1, components: Array.from({ length: POSITION_SLOTS }, (_, n) => ({ type: 2, style: 2, custom_id: `mh_pos_${n + 1}`, label: String(n + 1) })) });
const openRow = (loc) => ({ type: 1, components: [{ type: 2, style: 3, custom_id: 'verify_open', label: t('verify.enterCode', loc) }] });

// ---- verify flow ----
async function handleVerify(env, i) {
  const g = i.guild_id, u = i.member.user.id, cid = i.data.custom_id;
  const cfg = await guildConfig(env, g);
  const loc = cfg.locale;
  const hasRole = cfg.verifiedRoleId && (i.member.roles || []).includes(cfg.verifiedRoleId);
  const perms = BigInt(i.member.permissions || '0');
  const isManager = (perms & (1n << 5n)) === (1n << 5n) || (perms & (1n << 3n)) === (1n << 3n);

  if (cid === 'verify_start') {
    if (!cfg.verifiedRoleId) return json(CB.MESSAGE, msg(t('verify.roleMissing', loc)));
    const test = Boolean(hasRole && isManager);
    if (hasRole && !test) return json(CB.MESSAGE, msg(t('verify.alreadyVerified', loc)));
    const prev = await getPending(env, g, u);
    if (prev && Date.now() < prev.cooldownUntil) return json(CB.MESSAGE, msg(t('verify.cooldown', loc)));
    const style = cfg.captchaStyle ?? 'position';
    if (style === 'choice') {
      await setPending(env, g, u, { style: 'choice', test, expires: Date.now() + VERIFY_TTL * 1000, cooldownUntil: Date.now() + VERIFY_COOLDOWN * 1000 });
      return json(CB.MESSAGE, msg((test ? t('verify.testMode', loc) + '\n' : '') + t('verify.pickStyle', loc), {
        components: [{ type: 1, components: [
          { type: 2, style: 1, custom_id: 'mh_style_text', label: t('verify.styleText', loc) },
          { type: 2, style: 1, custom_id: 'mh_style_pos', label: t('verify.stylePos', loc) },
        ] }],
      }));
    }
    const { rec, svg, data } = mint(g, u, cfg, style, test);
    await setPending(env, g, u, rec);
    return withImage(env, i, CB.MESSAGE, data, svg, renderSpec(rec, cfg.captchaDifficulty ?? 'easy'));
  }

  if (cid === 'mh_style_text' || cid === 'mh_style_pos') {
    const prev = await getPending(env, g, u);
    const test = prev?.test ?? false;
    const { rec, svg, data } = mint(g, u, cfg, cid === 'mh_style_pos' ? 'position' : 'text', test);
    await setPending(env, g, u, rec);
    return withImage(env, i, CB.UPDATE, data, svg, renderSpec(rec, cfg.captchaDifficulty ?? 'easy'));
  }

  if (cid.startsWith('mh_pos_')) {
    const rec = await getPending(env, g, u);
    if (!rec || rec.style !== 'position' || Date.now() > rec.expires) { await delPending(env, g, u); return json(CB.UPDATE, msg(t('verify.expired', loc), { attachments: [], components: [] })); }
    if (Number(cid.slice(7)) === rec.slot) {
      rec.round++;
      if (rec.round >= rec.rounds) return finish(env, i, cfg, rec);
      const { svg, slot } = positionCaptchaSVG(cfg.captchaDifficulty ?? 'easy');
      rec.slot = slot; await setPending(env, g, u, rec);
      return withImage(env, i, CB.UPDATE, msg(t('verify.posAgain', loc, { n: rec.round + 1, total: rec.rounds }), { attachments: [{ id: 0, filename: 'captcha.png' }], components: [posRow()] }), svg, renderSpec(rec, cfg.captchaDifficulty ?? 'easy'));
    }
    rec.attempts++; rec.round = 0;
    if (rec.attempts >= VERIFY_MAX_ATTEMPTS) { await delPending(env, g, u); return json(CB.UPDATE, msg(t('verify.tooMany', loc), { attachments: [], components: [] })); }
    const { svg, slot } = positionCaptchaSVG(cfg.captchaDifficulty ?? 'easy');
    rec.slot = slot; await setPending(env, g, u, rec);
    return withImage(env, i, CB.UPDATE, msg(t('verify.posWrong', loc, { left: VERIFY_MAX_ATTEMPTS - rec.attempts }), { attachments: [{ id: 0, filename: 'captcha.png' }], components: [posRow()] }), svg, renderSpec(rec, cfg.captchaDifficulty ?? 'easy'));
  }

  if (cid === 'verify_open') {
    return json(CB.MODAL, { custom_id: 'verify_answer', title: t('verify.modalTitle', loc), components: [{ type: 1, components: [{ type: 4, custom_id: 'ans', style: 1, label: t('verify.modalLabel', loc), required: true, max_length: 8 }] }] });
  }
  return json(CB.MESSAGE, msg(t('verify.expired', loc)));
}

async function handleVerifyModal(env, i) {
  const g = i.guild_id, u = i.member.user.id, cfg = await guildConfig(env, g), loc = cfg.locale;
  const rec = await getPending(env, g, u);
  const ans = i.data.components?.[0]?.components?.[0]?.value?.trim().toUpperCase();
  if (!rec || !rec.code || Date.now() > rec.expires) { await delPending(env, g, u); return json(CB.MESSAGE, msg(t('verify.expired', loc))); }
  if (ans === rec.code) return finish(env, i, cfg, rec);
  rec.attempts++;
  if (rec.attempts >= VERIFY_MAX_ATTEMPTS) { await delPending(env, g, u); return json(CB.MESSAGE, msg(t('verify.tooMany', loc))); }
  await setPending(env, g, u, rec);
  return json(CB.MESSAGE, msg(t('verify.wrong', loc, { left: VERIFY_MAX_ATTEMPTS - rec.attempts })));
}

// grant the role (unless staff test run), clear pending, report
async function finish(env, i, cfg, rec) {
  const g = i.guild_id, u = i.member.user.id, loc = cfg.locale;
  await delPending(env, g, u);
  if (rec.test) return json(CB.UPDATE, msg(t('verify.testPassed', loc), { attachments: [], components: [] }));
  const ok = await addRole(env, g, u, cfg.verifiedRoleId);
  if (!ok) return json(CB.UPDATE, msg(t('verify.roleMissing', loc), { attachments: [], components: [] }));
  // Greet them by server name. Only the gateway knows guild names, so it stamps
  // cfg.name (bot.js ClientReady / GuildCreate / GuildUpdate) and we read it from
  // there - the interaction payload's partial guild does not carry a name. If it is
  // genuinely unknown, use the greeting that needs no name: passing '' here is what
  // produced "Verified ✅ Welcome to ." for every member since the edge cutover.
  const gname = typeof cfg.name === 'string' ? cfg.name.trim() : '';
  const welcome = gname ? t('verify.success', loc, { guild: gname }) : t('verify.successPlain', loc);
  return json(CB.UPDATE, msg(welcome, { attachments: [], components: [] }));
}

// ---- delegation: actions that need the gateway bot (bulk/canvas) ----
// deploy-action buttons + the banner/bansync sub-commands. The worker ACKs
// deferred and the bot runs the job and edits the follow-up (see jobrunner.js).
const DEPLOY_JOB = {
  mh_grandfather: 'grandfather', mh_post_verify: 'post_verify', mh_post_banner: 'post_banner',
  mh_gate_dry: 'gate_dry', mh_gate_apply: 'gate_apply', mh_ungate: 'ungate',
};
const isDeployButton = (i) => i.type === T.COMPONENT && DEPLOY_JOB[i.data?.custom_id];
const isDelegatedCommand = (i) => i.type === T.COMMAND && i.data?.name === 'madhoney' && ['banner', 'bansync'].includes(i.data?.options?.[0]?.name);

async function handleDelegated(env, i) {
  // must be a manager (mirrors the bot's admin gate) before enqueueing work
  const perms = BigInt(i.member?.permissions || '0');
  if (!((perms & (1n << 5n)) === (1n << 5n) || (perms & (1n << 3n)) === (1n << 3n))) {
    return json(CB.MESSAGE, eph(t('reply.needManageServer', (await guildConfig(env, i.guild_id)).locale)));
  }
  if (isDeployButton(i)) {
    // deploy readiness guard (mirrors bot.js: role+verify+honeypot must be set)
    const cfg = await guildConfig(env, i.guild_id);
    if (!cfg.verifiedRoleId || !cfg.verifyChannelId || !cfg.honeypotChannelId) {
      return json(CB.MESSAGE, eph(t('deploy.incomplete', cfg.locale)));
    }
    return enqueueJob(env, i, DEPLOY_JOB[i.data.custom_id]);
  }
  const sub = i.data.options[0].name; // banner | bansync
  const args = sub === 'banner'
    ? { banner: Object.fromEntries((i.data.options[0].options ?? []).map((o) => [o.name, o.value])) }
    : {};
  return enqueueJob(env, i, sub === 'banner' ? 'banner_preview' : 'bansync', args);
}

export default {
  async fetch(req, env, ctx) {
    if (req.method !== 'POST') return new Response('madhoney-verify\n');
    // clear abandoned captcha rows off the critical path, ~2% of interactions
    if (Math.random() < 0.02) ctx?.waitUntil?.(sweepPending(env).catch(() => {}));
    const raw = await req.text();
    if (!(await verifyRequest(req, raw, env.DISCORD_PUBLIC_KEY))) return new Response('bad signature', { status: 401 });
    const i = JSON.parse(raw);
    if (i.type === T.PING) return json(CB.PONG);
    try {
      // 1. member verify flow (captcha render lives here)
      if (i.type === T.COMPONENT && isVerifyComponent(i.data.custom_id)) return await handleVerify(env, i);
      if (i.type === T.MODAL && i.data.custom_id === 'verify_answer') return await handleVerifyModal(env, i);
      // 1b. public /madhoney support — invite to the support server (no perms)
      if (i.type === T.COMMAND && i.data?.name === 'madhoney' && i.data?.options?.[0]?.name === 'support') {
        const cfg = await guildConfig(env, i.guild_id).catch(() => ({}));
        const invite = env.SUPPORT_INVITE || 'https://discord.gg/wVKHJbZrZ3';
        return json(CB.MESSAGE, eph(t('reply.support', cfg.locale, { invite })));
      }
      // 2. delegated bulk/canvas work -> gateway bot via the jobs queue
      if (isDeployButton(i) || isDelegatedCommand(i)) return await handleDelegated(env, i);
      // 3. admin setup/config (panels, selects, /madhoney subs)
      if (adminSetup.owns(i)) return await adminSetup.route(env, i);
      // 4. mod actions + appeals (review, unban, approve/deny)
      if (adminMod.owns(i)) return await adminMod.route(env, i, ctx);
      // unrecognized: acknowledge without changing anything
      return json(CB.MESSAGE, eph(t('common.broke', undefined)));
    } catch (e) {
      // Log the real cause for `wrangler tail`, but never put it in front of the
      // member. Interpolating e.message here is how someone trying to verify was
      // shown "KV put() limit exceeded for the day" - an internal quota message
      // that reads like they did something wrong and tells them nothing useful.
      console.error('[interaction]', i.type, i.data?.custom_id ?? i.data?.name ?? '', '->', e?.stack || e?.message || e);
      return json(CB.MESSAGE, eph('Something went wrong on our side — please click Verify and try again. If it keeps happening, let a moderator know.'));
    }
  },
};

const VERIFY_IDS = ['verify_start', 'verify_open', 'mh_style_text', 'mh_style_pos'];
const isVerifyComponent = (cid) => VERIFY_IDS.includes(cid) || cid.startsWith('mh_pos_');
