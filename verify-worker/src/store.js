// D1 helpers for the edge worker — same tables the gateway bot uses
// (guilds/bans/appeals in the shared `madhoney` DB). Reads are live queries;
// writes match store.d1.js's schema (monotonic `ord` + unique `op_id`,
// INSERT OR IGNORE) so the two processes can't invert order or double-insert.
//
// CONSISTENCY: the bot serves honeypot/ban-share from an in-memory cache loaded
// at boot. For worker writes to reach the bot's live decisions, the bot must
// periodically re-hydrate from D1 (see bot-side beat loop). Staleness is then
// bounded by that interval (~10s), which is fine for config + ban-share.
import { resolutionRow, incidentOf as incidentOfRows, originIncidentOf } from '../../src/incident.js';

// ---- config ----
export async function guildConfig(env, guildId) {
  const row = await env.DB.prepare('SELECT data FROM guilds WHERE id=?').bind(guildId).first();
  return row ? JSON.parse(row.data) : {};
}
export async function allGuilds(env) {
  const { results } = await env.DB.prepare('SELECT id, data FROM guilds').all();
  const map = {};
  for (const r of results) map[r.id] = JSON.parse(r.data);
  return map;
}
// merge a patch into a guild's config; updated_at guard mirrors sendOp's upsert
export async function saveGuild(env, guildId, patch) {
  const cur = await guildConfig(env, guildId);
  const next = { ...cur, ...patch };
  const ts = Date.now();
  await env.DB.prepare(
    `INSERT INTO guilds(id,data,updated_at) VALUES(?,?,?)
     ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at
     WHERE excluded.updated_at > guilds.updated_at`,
  ).bind(guildId, JSON.stringify(next), ts).run();
  return next;
}

// ---- bans (read) ----
export async function bansForUser(env, userId) {
  const { results } = await env.DB.prepare('SELECT data FROM bans WHERE user_id=? ORDER BY COALESCE(ord, seq) ASC, seq ASC').bind(userId).all();
  return results.map((r) => JSON.parse(r.data));
}
// pure folds over a user's rows (mirrors store.js exactly) — unit-testable
export function banEpochFromRows(rows, guildId) {
  let epoch = null;
  for (const b of rows) { if (b.guildId !== guildId) continue; epoch = b.unbanned ? null : (b.at ?? epoch); }
  return epoch;
}
export function currentlyBannedGuilds(rows) {
  const state = new Map();
  for (const b of rows) state.set(b.guildId, !b.unbanned);
  return state; // guildId -> banned?
}
export function appealableFromRows(rows, guildsMap) {
  const state = currentlyBannedGuilds(rows);
  const out = [];
  for (const [g, banned] of state) if (banned && guildsMap[g]?.appealEnabled && guildsMap[g]?.logChannelId) out.push(g);
  return out;
}

// ---- bans (write) ----
const nextOrd = () => Date.now() * 1000 + Math.floor(Math.random() * 1000);
// dedup like store.js logBan: skip a fresh ban for a user already banned in the guild
export async function logBan(env, entry) {
  if (!entry.unbanned && entry.id && entry.guildId) {
    const rows = await bansForUser(env, entry.id);
    let banned = false;
    for (const b of rows) if (b.guildId === entry.guildId) banned = !b.unbanned;
    if (banned) return;
  }
  const opId = entry.opId || `edge-${entry.guildId}-${entry.id ?? 'x'}-${entry.unbanned ? 'u' : 'b'}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const e = { ...entry, opId };
  // user_id is NOT NULL and .bind() rejects undefined — an incident-resolution
  // row has no user (data.id absent, so JS folds ignore it); bind its incidentId
  // as the column value so the row persists.
  await env.DB.prepare('INSERT OR IGNORE INTO bans(user_id,guild_id,unbanned,at,data,ord,op_id) VALUES(?,?,?,?,?,?,?)')
    .bind(e.id ?? e.incidentId ?? '0', e.guildId, e.unbanned ? 1 : 0, String(e.at ?? ''), JSON.stringify(e), nextOrd(), opId).run();
}

// ---- incident model (see ../../incident.js) ----
// The incident tag of the user's current ban in a guild (read before writing the
// reversal, since the reversal flips their latest state).
export async function incidentForBan(env, userId, guildId) {
  return incidentOfRows(userId, guildId, await bansForUser(env, userId));
}
// The incident a user's current ban in `guildId` STARTED (the guild caught them),
// or null when that ban is itself a ban-share/ban-sync copy. Undo resolves only
// in the origin; Undo of a copy stays local.
export async function originIncidentForBan(env, userId, guildId) {
  return originIncidentOf(userId, guildId, await bansForUser(env, userId));
}
// A user's rows plus the resolution rows for their incidents. Resolution rows are
// stored with user_id = incidentId (see logBan), so bansForUser alone misses
// them. Both lookups hit idx_bans_user. Order of the resolution rows doesn't
// matter to the incident fold.
export async function userLedger(env, userId) {
  const rows = await bansForUser(env, userId);
  const incs = [...new Set(rows.map((r) => r.incidentId).filter(Boolean))];
  if (!incs.length) return rows;
  const { results } = await env.DB.prepare(`SELECT data FROM bans WHERE user_id IN (${incs.map(() => '?').join(',')}) AND guild_id='incident'`).bind(...incs).all();
  return [...rows, ...results.map((r) => JSON.parse(r.data))];
}
// Resolve an incident network-wide: append one resolution row so ban-share and
// bansync stop re-applying it. Lifting the copies already out there is
// liftStrandedForUser in admin-mod.js, plus the bot's periodic sweep.
export async function resolveIncident(env, incidentId, by) {
  if (!incidentId) return;
  await logBan(env, resolutionRow(incidentId, by, new Date().toISOString()));
}

// ---- appeals ----
export async function hasAppealed(env, userId, guildId, epoch) {
  const row = await env.DB.prepare('SELECT 1 FROM appeals WHERE user_id=? AND guild_id=? AND epoch=? LIMIT 1').bind(userId, guildId, String(epoch)).first();
  return Boolean(row);
}
// Atomic one-appeal-per-episode claim. INSERT OR IGNORE against the appeals
// UNIQUE(user_id,guild_id,epoch); returns true ONLY for the caller that actually
// inserted the row. This replaces the bot's (hasAppealed + in-memory in-flight)
// pair — at the edge there's no shared memory, so the DB unique row IS the lock.
// Claim BEFORE forwarding to the mod log; releaseAppeal() if the forward fails
// (keeps a failed send retryable, matching the bot's record-after-post intent).
export async function claimAppeal(env, userId, guildId, epoch) {
  const r = await env.DB.prepare('INSERT OR IGNORE INTO appeals(user_id,guild_id,epoch,at) VALUES(?,?,?,?)')
    .bind(userId, guildId, String(epoch), new Date().toISOString()).run();
  return (r.meta?.changes ?? 0) > 0;
}
export async function releaseAppeal(env, userId, guildId, epoch) {
  await env.DB.prepare('DELETE FROM appeals WHERE user_id=? AND guild_id=? AND epoch=?').bind(userId, guildId, String(epoch)).run();
}
export async function recordAppeal(env, userId, guildId, epoch) {
  await env.DB.prepare('INSERT OR IGNORE INTO appeals(user_id,guild_id,epoch,at) VALUES(?,?,?,?)').bind(userId, guildId, String(epoch), new Date().toISOString()).run();
}
