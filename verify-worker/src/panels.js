// Setup/deploy PANEL BUILDERS, ported from the gateway bot (bot.js lines 127-214)
// into pure functions that return RAW Discord message JSON — no discord.js
// builders. The gateway versions took a discord.js `guild` and re-fetched cfg via
// getGuild(guild.id); the edge worker resolves cfg up front (store.js guildConfig)
// and passes it in, so these take (cfg, guildId) instead. Text is byte-for-byte the
// same via t() with cfg.locale, and every custom_id matches the bot so the same
// component handlers fire.
//
// Raw component JSON (vs. discord.js builders):
//   action row     -> { type: 1, components: [...] }
//   button         -> { type: 2, style, custom_id, label }
//   role select    -> { type: 6, custom_id, placeholder, default_values:[{id,type:'role'}], min_values, max_values }
//   channel select -> { type: 8, custom_id, placeholder, channel_types:[0], default_values:[{id,type:'channel'}] }
import { t } from './strings.js';
import { EPHEMERAL } from './respond.js';

// component type + style enums (raw gateway values, replacing discord.js constants)
const ROW = 1, BUTTON = 2, ROLE_SELECT = 6, CHANNEL_SELECT = 8;
const STYLE = { PRIMARY: 1, SECONDARY: 2, SUCCESS: 3, DANGER: 4, LINK: 5 }; // ButtonStyle
const GUILD_TEXT = 0; // ChannelType.GuildText

// ---------- ported helpers (bot.js dashLink; trap.js staffRoles/honeypotMode) ----------

// Staff / dashboard-admin roles: multiple allowed via staffRoleIds[], with
// back-compat for the legacy single staffRoleId. Deduped; empties dropped.
export const staffRoles = (cfg) => [...new Set([...(cfg?.staffRoleIds ?? []), cfg?.staffRoleId].filter(Boolean))];

// The honeypot's mode: 'armed' (auto-ban), 'review' (hold each hit for a mod), or
// 'disarmed' (off). Unset defaults to review during setup, auto-arming once every
// step is done - mirrors trap.js (gateway bot). Falls back to the legacy
// honeypotEnabled flag for configs saved before modes existed.
export function setupComplete(cfg) {
  if (!cfg?.honeypotChannelId) return false;
  const verifyOn = cfg.verificationEnabled !== false;
  if (!verifyOn) return Boolean(cfg.bannerPosted);
  return Boolean(cfg.verifiedRoleId && cfg.verifyChannelId)
    && (Boolean(cfg.grandfatheredAt) || Boolean(cfg.grandfatherSkipped))
    && Boolean(cfg.verifyPosted) && Boolean(cfg.bannerPosted)
    && (cfg.gatedChannels?.length ?? 0) > 0;
}
export function honeypotMode(cfg) {
  if (!cfg) return 'disarmed';
  if (['armed', 'review', 'disarmed'].includes(cfg.honeypotMode)) return cfg.honeypotMode;
  if (cfg.honeypotEnabled === false) return 'disarmed';
  return 'review'; // arming is a human decision - no auto-arm (mirror of src/trap.js)
}

// Markdown link to the web dashboard for a guild. In the gateway bot the base URL
// came from process.env.PUBLIC_URL; on the worker it's a runtime var read lazily
// (globalThis.process.env under nodejs_compat) so module-eval order doesn't matter.
// Empty/unset base -> the same plain English fallback the bot uses.
export const dashLink = (guildId) => {
  const DASH = (globalThis.process?.env?.PUBLIC_URL || '').replace(/\/$/, '');
  return DASH
    ? `**[${DASH.replace(/^https?:\/\//, '')}](${DASH}${guildId ? `/g/${guildId}` : ''})**`
    : 'the web dashboard';
};

// ---------- setup panel ----------

export function setupContent(cfg = {}, guildId) {
  const loc = cfg.locale;
  const ns = t('common.notSet', loc);
  const v = (id) => (id ? `<#${id}>` : ns);
  const role = (id) => (id ? `<@&${id}>` : ns);
  const roleList = (ids) => (ids.length ? ids.map((id) => `<@&${id}>`).join(' ') : ns);
  const hp = { armed: t('setup.hpArmed', loc), review: t('setup.hpReview', loc), disarmed: t('setup.hpDisarmed', loc) }[honeypotMode(cfg)];
  return [
    t('setup.title', loc),
    t('setup.dashHint', loc, { dash: dashLink(guildId) }),
    '',
    t('setup.verifiedRole', loc, { role: role(cfg.verifiedRoleId) }),
    t('setup.verifyChannel', loc, { channel: v(cfg.verifyChannelId) }),
    t('setup.honeypotChannel', loc, { channel: v(cfg.honeypotChannelId) }),
    t('setup.staffRole', loc, { role: roleList(staffRoles(cfg)) }),
    t('setup.logChannel', loc, { channel: v(cfg.logChannelId) }),
    t('setup.banSharing', loc, { mode: cfg.banShare ? t('setup.banShared', loc) : t('setup.banIsolated', loc) }),
    t('setup.honeypotLine', loc, { mode: hp }),
    '',
    t('setup.onboarding', loc),
    t('setup.accessibility', loc),
    t('setup.whenReady', loc),
  ].join('\n');
}

export function setupComponents(cfg = {}) {
  const loc = cfg.locale;
  const role = {
    type: ROLE_SELECT, custom_id: 'mh_role', placeholder: t('setup.phRole', loc),
    ...(cfg.verifiedRoleId ? { default_values: [{ id: cfg.verifiedRoleId, type: 'role' }] } : {}),
  };
  const verifyCh = {
    type: CHANNEL_SELECT, custom_id: 'mh_verifych', placeholder: t('setup.phVerifyCh', loc), channel_types: [GUILD_TEXT],
    ...(cfg.verifyChannelId ? { default_values: [{ id: cfg.verifyChannelId, type: 'channel' }] } : {}),
  };
  const honeyCh = {
    type: CHANNEL_SELECT, custom_id: 'mh_honeych', placeholder: t('setup.phHoneyCh', loc), channel_types: [GUILD_TEXT],
    ...(cfg.honeypotChannelId ? { default_values: [{ id: cfg.honeypotChannelId, type: 'channel' }] } : {}),
  };
  return [
    { type: ROW, components: [role] },
    { type: ROW, components: [verifyCh] },
    { type: ROW, components: [honeyCh] },
    { type: ROW, components: [
      { type: BUTTON, style: STYLE.SECONDARY, custom_id: 'mh_text', label: t('setup.btnEditVerify', loc) },
      { type: BUTTON, style: STYLE.SECONDARY, custom_id: 'mh_more', label: t('setup.btnStaffLog', loc) },
      { type: BUTTON, style: STYLE.PRIMARY, custom_id: 'mh_deploy_open', label: t('setup.btnDeploy', loc) },
    ] },
  ];
}

// Sub-panel: staff exemption role + ban-report log channel (Discord caps a message
// at 5 component rows, so these live behind the "Staff & log" button). Returns a
// full ephemeral message payload (content + components + flags), like the bot's EPH.
// guildId is accepted for signature parity with the other panels; unused here.
export function morePanel(cfg = {}, guildId) { // eslint-disable-line no-unused-vars
  const loc = cfg.locale;
  const ns = t('common.notSet', loc);
  const sr = staffRoles(cfg);
  const notices = cfg.crossServerNotices !== false; // on unless the server turned it off
  const staff = {
    type: ROLE_SELECT, custom_id: 'mh_staffrole', placeholder: t('more.phStaff', loc), min_values: 0, max_values: 25,
    ...(sr.length ? { default_values: sr.map((id) => ({ id, type: 'role' })) } : {}),
  };
  const logCh = {
    type: CHANNEL_SELECT, custom_id: 'mh_logch', placeholder: t('more.phLog', loc), channel_types: [GUILD_TEXT],
    ...(cfg.logChannelId ? { default_values: [{ id: cfg.logChannelId, type: 'channel' }] } : {}),
  };
  return {
    content: [
      t('more.title', loc),
      t('more.staffRole', loc, { role: sr.length ? sr.map((id) => `<@&${id}>`).join(' ') : ns }),
      t('more.logChannel', loc, { channel: cfg.logChannelId ? `<#${cfg.logChannelId}>` : ns }),
      t('more.crossNotices', loc, { state: notices ? t('more.crossOn', loc) : t('more.crossOff', loc) }),
    ].join('\n'),
    components: [{ type: ROW, components: [staff] }, { type: ROW, components: [logCh] },
      { type: ROW, components: [{ type: BUTTON, style: STYLE.SECONDARY, custom_id: 'mh_xnotices', label: t(notices ? 'more.btnCrossMute' : 'more.btnCrossUnmute', loc) }] }],
    flags: EPHEMERAL,
  };
}

export function deployPanel(cfg = {}, guildId) {
  const loc = cfg.locale;
  const ready = cfg.verifiedRoleId && cfg.verifyChannelId && cfg.honeypotChannelId;
  return {
    content: ready
      ? [t('deploy.title', loc), t('deploy.dashHint', loc, { dash: dashLink(guildId) }), '', t('deploy.order', loc),
        t('deploy.step1', loc), t('deploy.step2', loc), t('deploy.step3', loc), t('deploy.step4', loc)].join('\n')
      : t('deploy.incomplete', loc),
    // Discord caps a row at 5 buttons; the six deploy actions split across two
    // rows. (The gateway bot packs all six in one row — a latent 400 on its side;
    // fixed here so the edge deploy panel actually renders.)
    components: ready ? [
      { type: ROW, components: [
        { type: BUTTON, style: STYLE.SECONDARY, custom_id: 'mh_grandfather', label: t('deploy.btnGrandfather', loc) },
        { type: BUTTON, style: STYLE.PRIMARY, custom_id: 'mh_post_verify', label: t('deploy.btnPostVerify', loc) },
        { type: BUTTON, style: STYLE.PRIMARY, custom_id: 'mh_post_banner', label: t('deploy.btnPostBanner', loc) },
        { type: BUTTON, style: STYLE.SECONDARY, custom_id: 'mh_gate_dry', label: t('deploy.btnGateDry', loc) },
      ] },
      { type: ROW, components: [
        { type: BUTTON, style: STYLE.DANGER, custom_id: 'mh_gate_apply', label: t('deploy.btnGateApply', loc) },
        { type: BUTTON, style: STYLE.SECONDARY, custom_id: 'mh_ungate', label: t('deploy.btnRestore', loc) },
      ] },
    ] : [],
    flags: EPHEMERAL,
  };
}

export default { setupContent, setupComponents, morePanel, deployPanel, staffRoles, honeypotMode, dashLink };
