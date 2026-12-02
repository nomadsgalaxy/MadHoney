// Discord REST side-effects (bot token). Interaction *responses* go back as the
// HTTP response; these are the out-of-band actions (ban, role, DM, etc.).
const API = 'https://discord.com/api/v10';

async function dapi(env, method, path, body, reason) {
  const headers = { authorization: `Bot ${env.DISCORD_TOKEN}` };
  if (reason) headers['x-audit-log-reason'] = reason;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetch(`${API}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const ok = (r) => r.ok || r.status === 204;

export async function addRole(env, g, u, roleId, reason = 'MadHoney: passed verification (edge)') {
  return ok(await dapi(env, 'PUT', `/guilds/${g}/members/${u}/roles/${roleId}`, undefined, reason));
}
export async function banUser(env, g, u, reason, deleteSeconds = 0) {
  const r = await dapi(env, 'PUT', `/guilds/${g}/bans/${u}`, { delete_message_seconds: deleteSeconds }, reason);
  return { ok: ok(r), status: r.status, error: ok(r) ? null : await r.text().catch(() => '') };
}
export async function unbanUser(env, g, u, reason) {
  const r = await dapi(env, 'DELETE', `/guilds/${g}/bans/${u}`, undefined, reason);
  if (ok(r)) return { ok: true, status: r.status, error: null };
  const error = await r.text().catch(() => '');
  let code = null; // Discord JSON error code: 10026 Unknown Ban, 10004 Unknown Guild...
  try { code = JSON.parse(error).code ?? null; } catch { /* not JSON */ }
  return { ok: false, status: r.status, error, code };
}
export async function deleteMessage(env, ch, msgId) {
  return ok(await dapi(env, 'DELETE', `/channels/${ch}/messages/${msgId}`, undefined, 'MadHoney: removed trap post'));
}
export async function postMessage(env, ch, payload) {
  const r = await dapi(env, 'POST', `/channels/${ch}/messages`, payload);
  return r.ok ? r.json() : null;
}
export async function createInvite(env, ch) {
  const r = await dapi(env, 'POST', `/channels/${ch}/invites`, { max_age: 86400, max_uses: 1, unique: true }, 'MadHoney appeal approved');
  return r.ok ? (await r.json()).code : null;
}
// first text channel in the guild (fallback invite target when no verify channel
// is set). Best-effort: returns an id or null. Can't cheaply check per-channel
// view perms over REST, so createInvite's own failure is the effective guard.
export async function firstTextChannel(env, g) {
  const r = await dapi(env, 'GET', `/guilds/${g}/channels`);
  if (!r.ok) return null;
  const chans = await r.json();
  const c = chans.find((ch) => ch.type === 0); // GUILD_TEXT
  return c ? c.id : null;
}
export async function dmUser(env, u, content) {
  const dm = await dapi(env, 'POST', '/users/@me/channels', { recipient_id: u });
  if (!dm.ok) return false;
  const ch = (await dm.json()).id;
  return ok(await dapi(env, 'POST', `/channels/${ch}/messages`, { content }));
}
export { dapi };
