// Incident model for the ban ledger — the keystone of the appeal overhaul.
//
// An "incident" is one spam/compromise event. The ORIGIN ban stamps a stable
// incidentId into its row; every propagated row (ban-share, bansync) copies it.
// Resolving an appeal appends ONE ledger row that clears the whole incident
// network-wide, so a recovered user isn't re-banned on rejoin and doesn't have
// to appeal each server separately.
//
// Deliberately reuses the existing append-only ban ledger + its fold semantics
// (latest-row-wins) instead of a new table: an incident is resolved iff a
// resolution row exists for its id. Pure functions here; each store
// (store.js, store.d1.js, verify-worker/src/store.js) imports and wires them.
// ponytail: incidentId is a plain field on the row JSON — no schema migration.

// Stamp an id on an origin ban. Stable, sortable, no RNG needed for uniqueness
// (guild+user+ms is unique enough for one origin event); callers pass the ms so
// this stays deterministic/testable (no Date.now() here).
export const makeIncidentId = (guildId, userId, atMs) => `inc_${guildId}_${userId}_${atMs}`;

// A resolution is recorded as a special ledger row: { incidentId, resolved:true,
// guildId:'incident', ... }. guildId:'incident' keeps it out of per-guild folds
// (it's not a ban/unban of any real guild) while still living in the one ledger.
export const RESOLUTION_GUILD = 'incident';
export const resolutionRow = (incidentId, by, atIso) =>
  ({ guildId: RESOLUTION_GUILD, incidentId, resolved: true, by, at: atIso });

// Set of incidentIds that have been resolved (appeal approved). One pass.
export function resolvedIncidents(rows) {
  const set = new Set();
  for (const r of rows) if (r.guildId === RESOLUTION_GUILD && r.resolved && r.incidentId) set.add(r.incidentId);
  return set;
}
export const isIncidentResolved = (incidentId, rows) =>
  Boolean(incidentId) && resolvedIncidents(rows).has(incidentId);

// The incident a user's CURRENT ban in a guild belongs to: the incidentId of the
// latest un-reversed ban row for (user,guild), or null. Mirrors banEpoch's fold
// but returns the incident tag instead of the timestamp.
export function incidentOf(userId, guildId, rows) {
  let inc = null;
  for (const r of rows) {
    if (r.id !== userId || r.guildId !== guildId) continue;
    inc = r.unbanned ? null : (r.incidentId ?? inc);
  }
  return inc;
}

// Rows a server wrote because ANOTHER server caught the user. Everything else
// (honeypot, review-ban, imported, manual-global) is an origin.
export const PROPAGATED = new Set(['(ban-share)', '(ban-sync)']);

// Which shared bans are still live. Built once per fold:
//   lifted     - incidents that no longer justify any propagated ban: an appeal
//                resolution row, OR the origin server undid its own ban (the
//                first ban row carrying the id is the origin; a later unban of
//                that user in that guild lifts it). Covers the edge worker's
//                Undo, which never writes a resolution row.
//   liveOrigin - users with a current, unlifted origin ban somewhere. Legacy
//                propagated rows (no incidentId) can't name their origin, so
//                they stay live only while the user has SOME live origin ban.
// reBanSource runs on every message in ban-share servers; the D1 store hands back
// the same cached array until it changes, so fold it once per (array, length).
let memo = { rows: null, len: -1, ctx: null };
export function shareContext(rows) {
  if (memo.rows === rows && memo.len === rows.length) return memo.ctx;
  const ctx = foldShare(rows);
  memo = { rows, len: rows.length, ctx };
  return ctx;
}
function foldShare(rows) {
  const lifted = resolvedIncidents(rows);
  const seen = new Set(); // incidentIds whose origin row we've passed
  const originsAt = new Map(); // `${userId}:${guildId}` -> incidentIds that originated there
  const latest = new Map(); // `${userId}:${guildId}` -> latest row
  for (const r of rows) {
    if (r.guildId === RESOLUTION_GUILD) continue;
    const key = `${r.id}:${r.guildId}`;
    if (r.incidentId && !r.unbanned && !PROPAGATED.has(r.channel) && !seen.has(r.incidentId)) {
      seen.add(r.incidentId);
      originsAt.set(key, [...(originsAt.get(key) ?? []), r.incidentId]);
    }
    if (r.unbanned) for (const inc of originsAt.get(key) ?? []) lifted.add(inc);
    latest.set(key, r);
  }
  const liveOrigin = new Set();
  for (const r of latest.values()) {
    if (!r.unbanned && !r.noShare && !PROPAGATED.has(r.channel) && !(r.incidentId && lifted.has(r.incidentId))) liveOrigin.add(r.id);
  }
  return { lifted, liveOrigin, latest };
}

// Is this (latest) row a ban other servers should act on?
export function isShareable(r, ctx) {
  if (r.unbanned || r.noShare) return false; // noShare: ungated+unverified origin opted out
  if (r.incidentId) return !ctx.lifted.has(r.incidentId);
  return !PROPAGATED.has(r.channel) || ctx.liveOrigin.has(r.id);
}

// Propagated bans whose reason is gone: the incident was lifted, or (legacy)
// the user has no live origin ban left anywhere. These are what a reversal must
// still undo in Discord. The ledger itself is the retry queue: a row stays here
// until a later unban row for that (user, guild) is written, so a failed or
// interrupted reversal is picked up by the next sweep. An independent or newer
// ban (different incident, or an origin) is never listed.
export function strandedBans(rows, ctx = shareContext(rows)) {
  const out = [];
  for (const r of ctx.latest.values()) {
    if (PROPAGATED.has(r.channel) && !r.unbanned && !isShareable(r, ctx)) out.push(r);
  }
  return out;
}

// The origin incident of a user's current ban in `guildId`, or null when that
// ban is itself a propagation (Undo in a receiving server stays local).
export function originIncidentOf(userId, guildId, rows) {
  let r = null;
  for (const x of rows) if (x.id === userId && x.guildId === guildId) r = x;
  return r && !r.unbanned && r.incidentId && !PROPAGATED.has(r.channel) ? r.incidentId : null;
}

// THE re-ban guard. ban-share (GuildMemberAdd) and bansync both call this before
// acting on the shared list. A user should be (re)banned in `guild` only if some
// OTHER guild holds a shareable ban for them (see isShareable). This kills the
// lockout loop: once an incident is lifted, or a legacy chain has lost its
// origin, no server re-applies it. Returns the blocking guildId, or null.
export function reBanSource(userId, guild, rows) {
  const ctx = shareContext(rows);
  for (const r of ctx.latest.values()) {
    if (r.id !== userId || r.guildId === guild) continue;
    if (isShareable(r, ctx)) return r.guildId;
  }
  return null;
}
