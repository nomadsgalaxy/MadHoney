// Admin SETUP/CONFIG interaction handlers, ported from the gateway bot
// (bot.js) to the edge Worker. Raw Discord HTTP interaction payloads (NOT
// discord.js): every handler is async (env, i) and returns an HTTP Response
// built via respond.js — the response IS the Discord interaction callback.
//
// Owns:
//   /madhoney sub-commands: setup, deploy, status, banshare, arm, disarm, honeypot
//   config selects/buttons: mh_role, mh_staffrole, mh_more, mh_logch,
//                           mh_verifych, mh_honeych, mh_text, mh_deploy_open
//   modal submit:           mh_text_modal
//
// Delegated to the gateway bot (see `delegated` / caveats): the `banner`
// sub-command (canvas render) and the `bansync` sub-command (bulk member job),
// plus every deploy-ACTION button (mh_post_verify, mh_post_banner, mh_gate_dry,
// mh_gate_apply, mh_ungate, mh_grandfather) — those need REST bulk ops / canvas
// and are handled elsewhere. owns() deliberately does NOT claim them, so index.js
// forwards them to the bot.

import { json, message, update, CB, T, isManager } from './respond.js';
import { guildConfig, saveGuild } from './store.js';
import { t } from './strings.js';
import { setupContent, setupComponents, morePanel, deployPanel } from './panels.js';

// English default verify text — mirrors actions.js: `t('verify.panelText','en')`.
// Used only as the edit-modal placeholder value; the posted panel renders in the
// guild's own locale via the bot/worker verify flow.
const DEFAULT_VERIFY_TEXT = t('verify.panelText', 'en');

// ---- ownership ----
// /madhoney sub-commands handled here; banner + bansync are delegated to the bot.
const HANDLED_SUBS = new Set(['setup', 'deploy', 'status', 'banshare', 'arm', 'disarm', 'honeypot']);
// exact component custom_ids owned (never a broad `mh_` prefix — that would wrongly
// swallow the delegated deploy-action buttons, unban, appeal + review handlers).
const COMPONENT_IDS = new Set([
  'mh_role', 'mh_staffrole', 'mh_more', 'mh_logch', 'mh_verifych', 'mh_honeych',
  'mh_text', 'mh_deploy_open', 'mh_xnotices',
]);
const MODAL_ID = 'mh_text_modal';

// ids/prefixes this module owns (for index.js registration)
export const IDS = [
  'madhoney',
  ...COMPONENT_IDS,
  MODAL_ID,
];

export function owns(i) {
  if (i.type === T.COMMAND) {
    return i.data?.name === 'madhoney' && HANDLED_SUBS.has(i.data?.options?.[0]?.name);
  }
  if (i.type === T.COMPONENT) return COMPONENT_IDS.has(i.data?.custom_id);
  if (i.type === T.MODAL) return i.data?.custom_id === MODAL_ID;
  return false;
}

// ---- small payload helpers ----
// value of a named option under the (single) sub-command of a /madhoney command
const subName = (i) => i.data?.options?.[0]?.name;
const subOpt = (i, name) => (i.data?.options?.[0]?.options ?? []).find((o) => o.name === name)?.value;
// selected id(s) from a role/channel select menu
const selected = (i) => i.data?.values ?? [];
// pull a modal text-input value by its custom_id (i.data.components[r].components[c])
function modalValue(i, cid) {
  for (const row of i.data?.components ?? []) {
    for (const c of row.components ?? []) if (c.custom_id === cid) return c.value;
  }
  return undefined;
}

// ---- dispatcher ----
export async function route(env, i) {
  // admin gate (mirrors bot.js): setup/config requires Manage Server / Administrator.
  if (!isManager(i)) {
    const cfg = await guildConfig(env, i.guild_id);
    return message(t('reply.needManageServer', cfg.locale));
  }
  if (i.type === T.COMMAND) return handleCommand(env, i);
  if (i.type === T.MODAL) return handleTextModal(env, i);
  if (i.type === T.COMPONENT) return handleComponent(env, i);
  return message(t('common.broke', undefined));
}

// ---- /madhoney sub-commands ----
async function handleCommand(env, i) {
  const gid = i.guild_id;
  const sub = subName(i);

  if (sub === 'setup') {
    const cfg = await guildConfig(env, gid);
    return message(setupContent(cfg, gid), { components: setupComponents(cfg) });
  }

  if (sub === 'deploy') {
    const cfg = await guildConfig(env, gid);
    const panel = deployPanel(cfg, gid);
    return message(panel.content, { components: panel.components });
  }

  if (sub === 'status') {
    const cfg = await guildConfig(env, gid);
    const { mine, pool } = await banCounts(env, gid);
    return message(setupContent(cfg, gid) + '\n\n' + t('setup.statusCounts', cfg.locale, { mine, pool }));
  }

  if (sub === 'banshare') {
    const shared = subOpt(i, 'mode') === 'shared';
    const cfg = await saveGuild(env, gid, { banShare: shared });
    return message(t(shared ? 'reply.banshareOn' : 'reply.banshareOff', cfg.locale));
  }

  if (sub === 'arm' || sub === 'disarm' || sub === 'honeypot') {
    const cfgNow = await guildConfig(env, gid);
    const loc = cfgNow.locale;
    const mode = sub === 'arm' ? 'armed' : sub === 'disarm' ? 'disarmed' : subOpt(i, 'mode');
    // can't arm/hold a honeypot that hasn't been located yet
    if (mode !== 'disarmed' && !cfgNow.honeypotChannelId) {
      return message(t('reply.noHoneypotYet', loc));
    }
    await saveGuild(env, gid, { honeypotMode: mode });
    const key = { armed: 'reply.modeArmed', review: 'reply.modeReview', disarmed: 'reply.modeDisarmed' }[mode];
    const warn = mode === 'review' && !cfgNow.logChannelId ? '\n' + t('reply.modeReviewNoLog', loc) : '';
    return message(t(key, loc) + warn);
  }

  // banner / bansync are delegated to the bot; owns() excludes them so we never
  // reach here for those. Any other sub-command is unknown.
  const cfg = await guildConfig(env, gid);
  return message(t('common.broke', cfg.locale));
}

// Raw ban-log entry counts, mirroring bot.js status: `mine = bans(gid).length`,
// `pool = bans().length` (raw stored rows, incl. unban reversals — NOT distinct
// trapped users). store.js exposes no ban-count helper, so query the shared D1
// `bans` table directly here.
async function banCounts(env, gid) {
  const row = await env.DB
    .prepare('SELECT (SELECT COUNT(*) FROM bans WHERE guild_id=?) AS mine, (SELECT COUNT(*) FROM bans) AS pool')
    .bind(gid)
    .first();
  return { mine: row?.mine ?? 0, pool: row?.pool ?? 0 };
}

// ---- config selects / navigation buttons ----
async function handleComponent(env, i) {
  const gid = i.guild_id;
  const cid = i.data.custom_id;

  if (cid === 'mh_role') {
    const cfg = await saveGuild(env, gid, { verifiedRoleId: selected(i)[0] });
    return update(setupContent(cfg, gid), { components: setupComponents(cfg) });
  }

  if (cid === 'mh_staffrole') {
    // multi-select; also clear the legacy single-role field
    const cfg = await saveGuild(env, gid, { staffRoleIds: selected(i), staffRoleId: '' });
    const panel = morePanel(cfg, gid);
    return update(panel.content, { components: panel.components });
  }

  if (cid === 'mh_more') {
    const cfg = await guildConfig(env, gid);
    const panel = morePanel(cfg, gid);
    return message(panel.content, { components: panel.components });
  }

  if (cid === 'mh_xnotices') {
    // notices from other servers: on unless turned off (same field the dashboard sets)
    const cfg = await saveGuild(env, gid, { crossServerNotices: (await guildConfig(env, gid)).crossServerNotices === false });
    const panel = morePanel(cfg, gid);
    return update(panel.content, { components: panel.components });
  }

  if (cid === 'mh_logch') {
    const cfg = await saveGuild(env, gid, { logChannelId: selected(i)[0] });
    const panel = morePanel(cfg, gid);
    return update(panel.content, { components: panel.components });
  }

  if (cid === 'mh_verifych' || cid === 'mh_honeych') {
    const key = cid === 'mh_verifych' ? 'verifyChannelId' : 'honeypotChannelId';
    const cfg = await guildConfig(env, gid);
    const picked = selected(i)[0];
    // verify and honeypot must be different channels
    const other = key === 'verifyChannelId' ? cfg.honeypotChannelId : cfg.verifyChannelId;
    if (picked && picked === other) {
      return update(setupContent(cfg, gid) + '\n\n' + t('setup.clash', cfg.locale), { components: setupComponents(cfg) });
    }
    const next = await saveGuild(env, gid, { [key]: picked });
    return update(setupContent(next, gid), { components: setupComponents(next) });
  }

  if (cid === 'mh_text') {
    const cfg = await guildConfig(env, gid);
    return json(CB.MODAL, textModal(cfg));
  }

  if (cid === 'mh_deploy_open') {
    const cfg = await guildConfig(env, gid);
    const panel = deployPanel(cfg, gid);
    return message(panel.content, { components: panel.components });
  }

  return message(t('common.broke', undefined));
}

// modal shown by the mh_text button: edit the verify-panel message
function textModal(cfg) {
  return {
    custom_id: MODAL_ID,
    title: 'Verify message',
    components: [{
      type: 1,
      components: [{
        type: 4,              // TEXT_INPUT
        custom_id: 'txt',
        style: 2,             // PARAGRAPH
        label: 'Shown above the Verify button',
        required: true,
        max_length: 1500,
        value: cfg.verifyText || DEFAULT_VERIFY_TEXT,
      }],
    }],
  };
}

// ---- modal submit: save custom verify text ----
async function handleTextModal(env, i) {
  const txt = modalValue(i, 'txt') ?? '';
  await saveGuild(env, i.guild_id, { verifyText: txt });
  // confirmation text is hardcoded English in the bot; kept identical here.
  return message('Verify message saved. Re-post the panel from `/madhoney deploy` to update it.');
}

export default { IDS, owns, route };
