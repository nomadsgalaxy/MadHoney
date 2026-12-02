// MOD + APPEAL action handlers, ported from bot.js (gateway/discord.js) to the
// edge worker. These are the interaction-driven pieces of the appeal pipeline
// and the log-channel moderation buttons; they need no gateway socket, so they
// run fine here over Discord REST + shared D1.
//
//   - mh_appeal_<gid>_<sig>  : DM button the banned user clicks (NO manager gate)
//   - mh_unban_<uid>         : "Undo" on a ban report        (manager gate)
//   - mh_review_ban_<uid>[_<msgId>] / mh_review_dismiss_* : hold-for-review buttons
//   - mh_appok_<gid>_<uid> / mh_appno_<gid>_<uid>          : approve / deny an appeal
//
// index.js dispatch:
//   import { owns, route as adminRoute } from './admin-mod.js';
//   if (i.type === COMPONENT && owns(i)) return adminRoute(env, i);
import { json, CB, message, update, plain, isManager, userId } from './respond.js';
import { guildConfig, allGuilds, bansForUser, banEpochFromRows, appealableFromRows, logBan, claimAppeal, releaseAppeal, incidentForBan, resolveIncident } from './store.js';
import { unbanUser, banUser, deleteMessage, postMessage, createInvite, firstTextChannel, dmUser, dapi } from './rest.js';
import { t } from './strings.js';

// custom_id prefixes this module owns (all are `<prefix><ids>` forms).
export const IDS = ['mh_appeal_', 'mh_unban_', 'mh_review_ban_', 'mh_review_dismiss_', 'mh_appok_', 'mh_appno_'];
export function owns(i) {
  const cid = i?.data?.custom_id;
  return typeof cid === 'string' && IDS.some((p) => cid.startsWith(p));
}

// ---- helpers ----
const enc = new TextEncoder();

// HMAC-SHA256(APPEAL_KEY, `${uid}:${gid}:${epoch}`) -> first 16 hex chars.
// Mirrors bot.js appealSig exactly so a signature minted by the gateway bot
// verifies here (and vice versa) — env.APPEAL_KEY must equal the bot's key.
async function appealSig(env, uid, gid, epoch) {
  const key = await crypto.subtle.importKey('raw', enc.encode(env.APPEAL_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${uid}:${gid}:${epoch}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

// discord.js `.tag` isn't in the raw payload — reconstruct it (cosmetic, used in
// the log-channel report line only).
function userTag(i) {
  const u = i.member?.user || i.user || {};
  if (u.discriminator && u.discriminator !== '0') return `${u.username}#${u.discriminator}`;
  return u.global_name || u.username || 'unknown';
}
// mention the acting mod (bot used `${i.user}` which serializes to <@id>)
const mention = (i) => `<@${userId(i)}>`;

// No guild name in D1 config; fetch it over REST for the user-facing strings,
// falling back to the id if the bot can't read the guild.
async function guildName(env, gid) {
  try {
    const r = await dapi(env, 'GET', `/guilds/${gid}`);
    if (r.ok) return (await r.json()).name || gid;
  } catch { /* fall through */ }
  return gid;
}

// ---- mh_appeal_<gid>_<sig> (DM: banned user asks the mod team to re-review) ----
// Every guard failure returns ONE identical reply (appeal.invalid) — no oracle
// that could reveal "am I banned here?". One appeal per ban episode via the
// appeals ledger; the durable dedup is hasAppealed + Discord's own button dedup
// (no in-memory in-flight guard at the edge).
async function handleAppeal(env, i) {
  const [gid, sig] = i.data.custom_id.slice('mh_appeal_'.length).split('_');
  const uid = userId(i);
  const guildsMap = await allGuilds(env);
  const cfg = (gid && guildsMap[gid]) || {};
  const loc = cfg.locale;
  const nope = json(CB.MESSAGE, plain(t('appeal.invalid', loc)));

  const rows = gid ? await bansForUser(env, uid) : [];
  const epoch = gid ? banEpochFromRows(rows, gid) : null;
  if (!epoch) return nope;
  const expected = await appealSig(env, uid, gid, epoch);
  if (sig !== expected || !appealableFromRows(rows, guildsMap).includes(gid)) return nope;

  // Atomic one-appeal-per-episode: claim the ledger row BEFORE forwarding. Only
  // the caller that inserted it (won the race) proceeds; a duplicate/replay loses
  // the claim and gets the same identical `nope` an already-appealed episode does.
  if (!(await claimAppeal(env, uid, gid, epoch))) return nope;

  // forward to the guild's log channel with Approve / Deny buttons
  const posted = await postMessage(env, cfg.logChannelId, {
    content: t('log.appealForward', loc, { id: uid, tag: userTag(i) }),
    components: [{
      type: 1,
      components: [
        { type: 2, style: 3, custom_id: `mh_appok_${gid}_${uid}`, label: t('log.approveBtn', loc) },
        { type: 2, style: 4, custom_id: `mh_appno_${gid}_${uid}`, label: t('log.denyBtn', loc) },
      ],
    }],
  });
  if (!posted) {
    // forward failed — release the claim so the user can retry (matches the bot's
    // record-only-after-successful-post behavior)
    await releaseAppeal(env, uid, gid, epoch);
    return json(CB.MESSAGE, plain(t('appeal.unreachable', loc, { error: '' })));
  }
  return json(CB.MESSAGE, plain(t('appeal.sent', loc, { guild: await guildName(env, gid) })));
}

// ---- mh_unban_<uid> (Undo on a ban report) ----
async function handleUnban(env, i) {
  const uid = i.data.custom_id.slice('mh_unban_'.length);
  const gid = i.guild_id;
  const loc = (await guildConfig(env, gid)).locale;
  const res = await unbanUser(env, gid, uid, `MadHoney: unbanned by ${userTag(i)} via log channel`);
  if (!res.ok) return message(t('reply.unbanFailed', loc, { error: res.error || res.status }));
  // reversal entry so ban-sharing servers stop acting on this ban
  await logBan(env, { id: uid, guildId: gid, channel: '(unban)', at: new Date().toISOString(), unbanned: true });
  return update(i.message.content + '\n' + t('log.unbannedBy', loc, { mod: mention(i) }), { components: [] });
}

// ---- mh_review_ban_<uid>[_<msgId>] (hold-for-review: approve as spam) ----
async function handleReviewBan(env, i) {
  const [uid, msgId] = i.data.custom_id.slice('mh_review_ban_'.length).split('_');
  const cfg = await guildConfig(env, i.guild_id);
  const deleteDays = Math.min(7, Math.max(0, cfg.banDeleteDays ?? 7));
  const res = await banUser(env, i.guild_id, uid, `MadHoney: approved from review by ${userTag(i)}`, deleteDays * 24 * 60 * 60);
  if (!res.ok) return message(t('reply.banFailed', cfg.locale, { error: res.error || res.status }));
  await logBan(env, { id: uid, guildId: i.guild_id, channel: '(review-ban)', at: new Date().toISOString() });
  // approved as spam -> remove the held trap post too (best-effort)
  if (msgId && cfg.honeypotChannelId) {
    try { await deleteMessage(env, cfg.honeypotChannelId, msgId); } catch { /* best-effort */ }
  }
  return update(i.message.content + '\n' + t('log.bannedBy', cfg.locale, { mod: mention(i) }), { components: [] });
}

// ---- mh_review_dismiss_* (hold-for-review: no action) ----
async function handleReviewDismiss(env, i) {
  const loc = (await guildConfig(env, i.guild_id)).locale;
  return update(i.message.content + '\n' + t('log.dismissedBy', loc, { mod: mention(i) }), { components: [] });
}

// ---- mh_appok_<gid>_<uid> (mod approves an appeal) ----
async function handleAppOk(env, i) {
  const uid = i.data.custom_id.split('_')[3]; // mh, appok, gid, uid
  const gid = i.guild_id;
  const cfg = await guildConfig(env, gid);
  const loc = cfg.locale;
  // Capture the incident BEFORE the reversal flips the user's latest state.
  const inc = await incidentForBan(env, uid, gid);
  const res = await unbanUser(env, gid, uid, `MadHoney: appeal approved by ${userTag(i)}`);
  // A 404 means they were already unbanned (e.g. a mod lifted it manually in
  // Discord) — still a success for the LEDGER, so we must not abort before the
  // reversal row (audit: "Approve after manual unban never writes reversal").
  if (!res.ok && res.status !== 404) return message(t('reply.unbanFailed', loc, { error: res.error || res.status }));
  await logBan(env, { id: uid, guildId: gid, channel: '(appeal-approved)', at: new Date().toISOString(), unbanned: true });
  // Incident-scoped: clear it network-wide so ban-share/bansync stop re-applying
  // it on rejoin (closes the permanent-lockout loop). NOTE: the proactive Discord
  // unban in OTHER affected guilds is a follow-up (delegated bot job); today this
  // guarantees no re-ban + full recovery of THIS guild.
  if (inc) await resolveIncident(env, inc, userTag(i));
  // best-effort fresh single-use invite: prefer the verify channel, else any
  // viewable text channel (so an approved user still gets a re-invite).
  let invite = null;
  let inviteCh = cfg.verifyChannelId || null;
  if (!inviteCh) inviteCh = await firstTextChannel(env, gid);
  if (inviteCh) {
    const code = await createInvite(env, inviteCh);
    if (code) invite = `https://discord.gg/${code}`;
  }
  const name = await guildName(env, gid);
  // Track whether the DM actually landed — a banned user with no mutual guild
  // can't be DMed, and the audit found we falsely logged "re-invited". Surface
  // the invite to the mod so it's recoverable when the DM fails.
  const delivered = await dmUser(env, uid, invite
    ? t('appeal.approvedInvite', loc, { guild: name, invite })
    : t('appeal.approvedNoInvite', loc, { guild: name }));
  const base = invite
    ? t('log.approvedReinvited', loc, { mod: mention(i) })
    : t('log.approvedNoInvite', loc, { mod: mention(i) });
  const tail = invite && !delivered ? `\n⚠️ Couldn't DM the invite — send it to <@${uid}> manually: ${invite}` : '';
  return update(i.message.content + '\n' + base + tail, { components: [] });
}

// ---- mh_appno_<gid>_<uid> (mod denies an appeal) ----
async function handleAppNo(env, i) {
  const uid = i.data.custom_id.split('_')[3];
  const gid = i.guild_id;
  const loc = (await guildConfig(env, gid)).locale;
  await dmUser(env, uid, t('appeal.denied', loc, { guild: await guildName(env, gid) }));
  return update(i.message.content + '\n' + t('log.deniedBy', loc, { mod: mention(i) }), { components: [] });
}

// ---- dispatcher ----
// Appeal runs in a DM for the banned user (no manager gate, mirrors bot.js which
// handles it before the admin gate). Everything else is a log-channel mod action
// gated on Manage Server / Administrator.
export async function route(env, i) {
  const cid = i.data.custom_id;
  if (cid.startsWith('mh_appeal_')) return handleAppeal(env, i);
  if (!isManager(i)) return message(t('reply.needManageServer', (await guildConfig(env, i.guild_id)).locale));
  if (cid.startsWith('mh_review_ban_')) return handleReviewBan(env, i);
  if (cid.startsWith('mh_review_dismiss_')) return handleReviewDismiss(env, i);
  if (cid.startsWith('mh_unban_')) return handleUnban(env, i);
  if (cid.startsWith('mh_appok_')) return handleAppOk(env, i);
  if (cid.startsWith('mh_appno_')) return handleAppNo(env, i);
  return message(t('common.broke', (await guildConfig(env, i.guild_id)).locale)); // unreachable when gated by owns()
}

export default { IDS, owns, route };
