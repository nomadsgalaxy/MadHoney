// Edge Approve / Undo against an in-memory D1 and a fake Discord REST: the
// malcinator case (2026-12-02) through the worker, the way production runs it.
// Run: node test-mod.mjs
import assert from 'node:assert/strict';
import { route } from './src/admin-mod.js';
import adminSetup from './src/admin-setup.js';
import { makeIncidentId } from '../src/incident.js';

// ---- in-memory D1: just the statements the worker's store.js sends ----
const bans = []; // { user_id, guild_id, data, op_id }
const guilds = new Map(); // id -> { data, updated_at }
const events = []; // ordered log of ledger writes and Discord calls
const DB = {
  prepare(sql) {
    let args = [];
    const stmt = {
      bind(...a) { args = a; return stmt; },
      async all() {
        if (sql.startsWith('SELECT data FROM bans WHERE user_id=?')) return { results: bans.filter((b) => b.user_id === args[0]) };
        if (sql.startsWith('SELECT data FROM bans WHERE user_id IN')) return { results: bans.filter((b) => args.includes(b.user_id) && b.guild_id === 'incident') };
        throw new Error(`mock D1: unhandled all(): ${sql}`);
      },
      async first() {
        if (sql.startsWith('SELECT data FROM guilds WHERE id=?')) return guilds.get(args[0]) ?? null;
        throw new Error(`mock D1: unhandled first(): ${sql}`);
      },
      async run() {
        if (sql.startsWith('INSERT OR IGNORE INTO bans')) {
          const [user_id, guild_id, , , data, , op_id] = args;
          if (!bans.some((b) => b.op_id === op_id)) bans.push({ user_id, guild_id, data, op_id });
          const r = JSON.parse(data);
          events.push(r.resolved ? `resolve ${r.incidentId}` : `${r.unbanned ? 'unban-row' : 'ban-row'} ${guild_id}`);
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith('INSERT INTO guilds')) { guilds.set(args[0], { data: args[1], updated_at: args[2] }); return { meta: { changes: 1 } }; }
        throw new Error(`mock D1: unhandled run(): ${sql}`);
      },
    };
    return stmt;
  },
};
const env = { DB, DISCORD_TOKEN: 'test', APPEAL_KEY: 'test' };
const row = (r) => bans.push({ user_id: r.id, guild_id: r.guildId, data: JSON.stringify(r), op_id: `seed-${bans.length}` });
const latest = (uid, gid) => bans.filter((b) => b.user_id === uid && b.guild_id === gid).map((b) => JSON.parse(b.data)).at(-1);

// ---- fake Discord REST ----
const discordBans = new Map(); // `${guild}:${user}`
const failOnce = new Map(); // guild -> { status, code }
const notInGuild = new Set();
globalThis.fetch = async (url, init = {}) => {
  const m = String(url).match(/\/guilds\/(\w+)\/bans\/(\w+)$/);
  const res = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  if (m && init.method === 'DELETE') {
    const [, g, u] = m;
    events.push(`discord-unban ${g}`);
    if (notInGuild.has(g)) return res(404, { code: 10004, message: 'Unknown Guild' });
    const f = failOnce.get(g);
    if (f) { failOnce.delete(g); return res(f.status, { code: f.code, message: 'nope' }); }
    if (!discordBans.delete(`${g}:${u}`)) return res(404, { code: 10026, message: 'Unknown Ban' });
    return res(204);
  }
  return res(404, { code: 0, message: 'not mocked' }); // invites, DMs, guild name: best-effort paths
};

const MANAGE = String(1n << 5n);
const click = (gid, custom_id) => ({ type: 3, guild_id: gid, data: { custom_id }, member: { permissions: MANAGE, user: { id: 'mod1', username: 'mod' } }, message: { content: 'report' } });
const ctxOf = () => { const p = []; return { waitUntil: (x) => p.push(x), done: () => Promise.all(p) }; };

// ---- malcinator: origin + 4 copies, an independent ban, a failure, a missing guild ----
const U = '638244226039021579';
const X = makeIncidentId('babybelt', U, 1796219730753);
row({ id: U, tag: 'malcinator', guildId: 'babybelt', channel: 'general', at: 't0', incidentId: X });
discordBans.set(`babybelt:${U}`, 1);
for (const g of ['p1', 'p2', 'p3', 'p4', 'gone']) {
  row({ id: U, tag: 'malcinator', guildId: g, channel: '(ban-sync)', at: 't1', incidentId: X });
  if (g !== 'p4') discordBans.set(`${g}:${U}`, 1); // p4 was unbanned by hand already
}
row({ id: U, guildId: 'indep', channel: 'trap', at: 't2', incidentId: makeIncidentId('indep', U, 2) }); // its own catch
discordBans.set(`indep:${U}`, 1);
failOnce.set('p3', { status: 429, code: 0 });
notInGuild.add('gone');

let ctx = ctxOf();
let resp = await (await route(env, click('babybelt', `mh_appok_babybelt_${U}`), ctx)).json();
assert.equal(resp.type, 7, 'approve updates the appeal message');
assert.deepEqual(events.slice(0, 2), [`resolve ${X}`, 'discord-unban babybelt'], 'Approve resolves the incident BEFORE the Discord unban');
await ctx.done();
for (const g of ['p1', 'p2']) assert.ok(!discordBans.has(`${g}:${U}`), `${g} unbanned`);
assert.equal(latest(U, 'p4').channel, '(incident-reversal)', 'p4 (Unknown Ban) still gets the reversal row');
assert.equal(latest(U, 'p3').unbanned, undefined, 'p3 (rate-limited) stays stranded for the retry');
assert.equal(latest(U, 'gone').unbanned, undefined, 'a guild the bot left is NOT marked lifted (Unknown Guild is not Unknown Ban)');
assert.ok(discordBans.has(`indep:${U}`), 'the independent ban stays');
assert.equal(latest(U, 'p1').incidentId, X, 'reversal rows name the incident');

// a second trigger (or the bot's sweep) picks up exactly the leftovers
const { liftStrandedForUser } = await import('./src/admin-mod.js');
const again = await liftStrandedForUser(env, U);
assert.equal(again.lifted, 1, 'retry lifts p3');
assert.equal(again.failed.length, 1, 'gone is still reported, not dropped');
assert.ok(!discordBans.has(`p3:${U}`), 'p3 unbanned on retry');

// ---- Undo: in a receiving server stays local, in the origin lifts the copies ----
const V = '1262057954069315615';
const Z = makeIncidentId('babybelt', V, 1795429562480);
row({ id: V, guildId: 'babybelt', channel: 'general', at: 't0', incidentId: Z });
discordBans.set(`babybelt:${V}`, 1);
for (const g of ['p1', 'p2']) { row({ id: V, guildId: g, channel: '(ban-share)', at: 't1', incidentId: Z }); discordBans.set(`${g}:${V}`, 1); }
events.length = 0;
ctx = ctxOf();
await route(env, click('p1', `mh_unban_${V}`), ctx);
await ctx.done();
assert.ok(!events.some((e) => e.startsWith('resolve')), 'Undo of a copy writes no resolution');
assert.ok(discordBans.has(`p2:${V}`) && discordBans.has(`babybelt:${V}`), 'Undo of a copy stays local');

events.length = 0;
ctx = ctxOf();
await route(env, click('babybelt', `mh_unban_${V}`), ctx);
assert.deepEqual(events.slice(0, 2), [`resolve ${Z}`, 'discord-unban babybelt'], 'origin Undo resolves BEFORE the Discord unban');
await ctx.done();
assert.ok(!discordBans.has(`p2:${V}`), 'origin Undo lifts the remaining copy');

// Undo after a manual unban still writes the reversal row now
const W = 'manual-user';
row({ id: W, guildId: 'p1', channel: 'trap', at: 't0', incidentId: makeIncidentId('p1', W, 3) });
resp = await (await route(env, click('p1', `mh_unban_${W}`), ctxOf())).json();
assert.equal(resp.type, 7, 'Unknown Ban on Undo is not an error');
assert.equal(latest(W, 'p1').unbanned, true, 'and the reversal row is written');

// ---- Staff & log panel: notices-from-other-servers toggle ----
const setupClick = (cid) => ({ ...click('p9', cid), type: 3 });
let panel = await (await adminSetup.route(env, setupClick('mh_more'))).json();
const btn = (p) => p.data.components.flatMap((r) => r.components).find((c) => c.custom_id === 'mh_xnotices');
assert.equal(btn(panel).label, 'Mute notices from other servers', 'default: notices on');
panel = await (await adminSetup.route(env, setupClick('mh_xnotices'))).json();
assert.equal(JSON.parse(guilds.get('p9').data).crossServerNotices, false, 'toggle saves crossServerNotices=false');
assert.equal(btn(panel).label, 'Show notices from other servers', 'button flips');
await adminSetup.route(env, setupClick('mh_xnotices'));
assert.equal(JSON.parse(guilds.get('p9').data).crossServerNotices, true, 'and back on');

console.log('ok - edge Approve/Undo resolve first, lift copies, keep independent bans; notices toggle persists');
