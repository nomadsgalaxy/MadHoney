// Delegation queue for actions the edge worker CAN'T do itself — bulk member
// iteration (grandfather, bansync), channel gating (needs the live channel
// tree), and canvas banner rendering. The worker enqueues a job in D1; the
// gateway bot polls, runs it, and posts the result to the interaction's
// follow-up webhook (that's why we stash app_id + token).
//
// The interaction token is valid for 15 min and the worker must respond within
// 3s, so these handlers ACK immediately (deferred ephemeral) and the bot edits
// the deferred reply when the job finishes.

export const DEFERRED_EPHEMERAL = 5; // DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE - new ephemeral reply
export const DEFERRED_UPDATE = 6;    // DEFERRED_UPDATE_MESSAGE - keep editing the message already on screen
const EPHEMERAL = 64;

// enqueue and return the deferred-ACK Response. The bot fills in the result via
// the follow-up webhook using app_id + token.
//
// deferType matters when the interaction is already showing the member a message
// (the captcha): type 5 would post a SECOND ephemeral beside it, while type 6
// tells Discord an edit to the existing one is coming.
export async function enqueueJob(env, i, kind, args = {}, deferType = DEFERRED_EPHEMERAL) {
  await env.DB.prepare(
    'INSERT INTO jobs(guild_id, kind, args, status, app_id, token, requested_by, created_at) VALUES(?,?,?,?,?,?,?,?)',
  ).bind(
    i.guild_id, kind, JSON.stringify(args), 'pending',
    i.application_id, i.token, i.member?.user?.id ?? null, Date.now(),
  ).run();
  // DEFERRED_UPDATE_MESSAGE carries no data payload; DEFERRED_CHANNEL_MESSAGE does.
  const body = deferType === DEFERRED_UPDATE ? { type: deferType } : { type: deferType, data: { flags: EPHEMERAL } };
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
}

// Is a gateway runner actually alive to pick a job up? A deferred interaction that
// nobody ever completes leaves the member on a spinner until it times out, which is
// worse than an honest error. Primary and standby each write a heartbeat every 10s
// (BEAT_MS in store.d1.js), so either one beating recently means jobs get drained.
const BEAT_STALE_MS = 45_000;
export async function runnerAlive(env) {
  try {
    const { results } = await env.DB
      .prepare("SELECT value FROM control WHERE key IN ('primary_heartbeat','standby_heartbeat')").all();
    const now = Date.now();
    return (results ?? []).some((r) => now - Number(r.value) < BEAT_STALE_MS);
  } catch { return false; }
}

// bot-side: claim the oldest pending job atomically (UPDATE ... RETURNING).
// Exposed for the bot's poller (imported there), kept here so the schema
// contract lives in one file.
export const CLAIM_SQL = `UPDATE jobs SET status='running', updated_at=? WHERE id=(SELECT id FROM jobs WHERE status='pending' ORDER BY id LIMIT 1) RETURNING *`;
export const FINISH_SQL = `UPDATE jobs SET status=?, result=?, updated_at=? WHERE id=?`;
