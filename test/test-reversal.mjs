// The malcinator incident (2026-12-02), end to end against the real file store:
// a honeypot catch in one server, auto ban-sync spreads it to several more, the
// appeal is approved in the origin, and the propagated bans must come off too.
// Also covers the per-server opt-out of notices that start in other servers.
// Run: node test/test-reversal.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'mh-reversal-'));
process.env.MADHONEY_DATA_DIR = dir; // must be set before the store loads
const store = await import('../src/store.js');
const { liftStranded, syncBans } = await import('../src/actions.js');
const { makeIncidentId, strandedBans, reBanSource } = await import('../src/incident.js');
const { PermissionFlagsBits } = await import('discord.js');

try {
  const U = '638244226039021579';
  const ORIGIN = 'babybelt';
  const X = makeIncidentId(ORIGIN, U, 1796219730753);
  const at = (n) => new Date(Date.UTC(2026, 11, 2, 0, n)).toISOString();

  // --- fake Discord: per-guild ban sets, with scripted failures ---
  const discordBans = new Map(); // guildId -> Set(userId)
  const failNext = new Map(); // guildId -> error to throw on the next unban
  const posted = new Map(); // guildId -> [log channel messages]
  const fakeGuild = (id) => ({
    id, name: id,
    members: { fetchMe: async () => ({ permissions: { has: (p) => p === PermissionFlagsBits.BanMembers } }) },
    channels: { fetch: async () => ({ send: async (m) => { (posted.get(id) ?? posted.set(id, []).get(id)).push(m.content); } }) },
    bans: {
      fetch: async () => new Map([...(discordBans.get(id) ?? [])].map((u) => [u, {}])),
      create: async (u) => { (discordBans.get(id) ?? discordBans.set(id, new Set()).get(id)).add(u); },
      remove: async (u) => {
        const err = failNext.get(id);
        if (err) { failNext.delete(id); throw err; }
        if (!discordBans.get(id)?.delete(u)) throw Object.assign(new Error('Unknown Ban'), { code: 10026 });
      },
    },
  });
  const propagated = ['p1', 'p2', 'p3', 'p4'];
  const client = { guilds: { cache: new Map([ORIGIN, ...propagated, 'indep'].map((g) => [g, fakeGuild(g)])) } };
  const ban = (g) => (discordBans.get(g) ?? discordBans.set(g, new Set()).get(g)).add(U);

  // origin honeypot catch, then the auto ban-sync spreads it
  store.logBan({ id: U, tag: 'malcinator', guildId: ORIGIN, channel: 'general', at: at(0), incidentId: X });
  ban(ORIGIN);
  for (const g of propagated) {
    store.logBan({ id: U, tag: 'malcinator', guildId: g, channel: '(ban-sync)', at: at(1), incidentId: X });
    if (g !== 'p4') ban(g); // p4: a mod already lifted it by hand in Discord
  }
  // 'indep' caught the same user in its OWN honeypot later: a separate incident
  const Y = makeIncidentId('indep', U, 1796219999999);
  store.logBan({ id: U, tag: 'malcinator', guildId: 'indep', channel: 'trap', at: at(2), incidentId: Y });
  ban('indep');
  // 'gone' got the propagation but the bot has since left that server
  store.logBan({ id: U, tag: 'malcinator', guildId: 'gone', channel: '(ban-sync)', at: at(1), incidentId: X });

  assert.equal(strandedBans(store.bans()).length, 0, 'nothing to lift before any reversal');

  // --- appeal approved in the origin (same order as the mh_appok_ handler) ---
  store.resolveIncident(X, 'mod#0001'); // 1. resolve first
  discordBans.get(ORIGIN).delete(U); // 2. Discord unban in origin
  store.logBan({ id: U, guildId: ORIGIN, channel: '(appeal-approved)', at: at(3), unbanned: true }); // 3. reversal row

  // p3 is rate-limited on the first pass
  failNext.set('p3', Object.assign(new Error('You are being rate limited'), { code: 429 }));
  let res = await liftStranded(client);
  assert.equal(res.lifted, 3, 'p1, p2 lifted; p4 already absent (10026) still gets its row');
  assert.equal(res.failed.length, 1, 'p3 failure is reported');
  assert.equal(res.absent, 1, 'the guild the bot left is counted, not dropped');
  assert.ok(!discordBans.get('p1').has(U) && !discordBans.get('p2').has(U), 'p1/p2 unbanned in Discord');
  assert.ok(discordBans.get('p3').has(U), 'p3 still banned after its failure');
  assert.ok(discordBans.get('indep').has(U), 'independent ban in indep is untouched');
  const p4rows = store.bans('p4');
  assert.equal(p4rows.at(-1).channel, '(incident-reversal)', 'p4 (Unknown Ban) still gets the reversal row');
  assert.deepEqual(strandedBans(store.bans()).map((r) => r.guildId).sort(), ['gone', 'p3'], 'p3 and gone stay pending in the ledger');

  // retry on the next pass picks up exactly what's left
  res = await liftStranded(client);
  assert.equal(res.lifted, 1, 'retry lifts p3');
  assert.ok(!discordBans.get('p3').has(U), 'p3 unbanned on retry');
  assert.deepEqual(strandedBans(store.bans()).map((r) => r.guildId), ['gone'], 'only the unreachable guild remains');
  res = await liftStranded(client);
  assert.equal(res.lifted, 0, 'idempotent: nothing more to do');

  // every reversal row went through logBan with the incident tag
  for (const g of propagated) {
    const last = store.bans(g).at(-1);
    assert.equal(last.unbanned, true, `${g} latest row is an unban`);
    assert.equal(last.incidentId, X, `${g} reversal row names the incident`);
  }
  assert.equal(store.bans('indep').at(-1).unbanned, undefined, 'indep keeps its own ban row');

  // ban-share / ban-sync can't strand them again: X is dead, only Y is live
  assert.equal(reBanSource(U, 'p1', store.bans()), 'indep', 'only the independent incident can still block a rejoin');
  store.logBan({ id: U, guildId: 'indep', channel: '(unban)', at: at(9), unbanned: true });
  for (const g of [ORIGIN, ...propagated]) assert.equal(reBanSource(U, g, store.bans()), null, `${g}: free to rejoin`);

  // --- Undo in the origin without a resolution row (the edge worker's path) ---
  const V = '1262057954069315615';
  const Z = makeIncidentId(ORIGIN, V, 1795429562480);
  store.logBan({ id: V, guildId: ORIGIN, channel: 'general', at: at(10), incidentId: Z });
  store.logBan({ id: V, guildId: 'p1', channel: '(ban-share)', at: at(11), incidentId: Z });
  discordBans.get('p1').add(V);
  store.logBan({ id: V, guildId: 'p1', channel: '(unban)', at: at(12), unbanned: true }); // Undo in a RECEIVING server: local only
  store.logBan({ id: V, guildId: 'p2', channel: '(ban-sync)', at: at(13), incidentId: Z });
  discordBans.get('p2').add(V);
  assert.equal(strandedBans(store.bans()).filter((r) => r.id === V).length, 0, 'Undo in a receiving server does not lift the incident');
  store.logBan({ id: V, guildId: ORIGIN, channel: '(unban)', at: at(14), unbanned: true }); // Undo in the ORIGIN
  res = await liftStranded(client);
  assert.ok(!discordBans.get('p2').has(V), 'origin Undo lifts the propagated ban without a resolution row');

  // --- legacy chain: rows without incidentId ---
  const L = 'legacy-user';
  store.logBan({ id: L, guildId: 'p3', channel: 'general', at: at(20) }); // legacy origin
  store.logBan({ id: L, guildId: 'p4', channel: '(ban-sync)', at: at(21) });
  (discordBans.get('p4') ?? discordBans.set('p4', new Set()).get('p4')).add(L);
  assert.equal(reBanSource(L, 'p1', store.bans()) !== null, true, 'legacy origin still propagates');
  store.logBan({ id: L, guildId: 'p3', channel: '(unban)', at: at(22), unbanned: true });
  assert.equal(reBanSource(L, 'p1', store.bans()), null, 'legacy chain dies with its last origin');
  await liftStranded(client);
  assert.ok(!discordBans.get('p4').has(L), 'legacy propagated ban lifted');

  // --- notices from other servers: opt-out mutes only the cross-server summary ---
  const W = 'spammer-w';
  store.logBan({ id: W, tag: 'w', guildId: 'p1', channel: 'trap', at: at(30), incidentId: makeIncidentId('p1', W, 1) });
  store.saveGuild('p2', { banShare: true, logChannelId: 'log', crossServerNotices: false });
  store.saveGuild('p3', { banShare: true, logChannelId: 'log' }); // default: notices on
  posted.clear();
  await syncBans(client.guilds.cache.get('p2'), store.getGuild('p2'));
  await syncBans(client.guilds.cache.get('p3'), store.getGuild('p3'));
  assert.ok(discordBans.get('p2').has(W) && discordBans.get('p3').has(W), 'the shared list is still enforced either way');
  assert.equal(posted.get('p2'), undefined, 'muted guild gets no shared-list notice');
  assert.equal(posted.get('p3')?.length, 1, 'default guild still gets the shared-list notice');
  assert.equal(discordBans.get('p2').has(U), false, 'sync never re-applies the reversed incident');

  console.log('ok - reversal reaches propagated bans, survives partial failure, and the notice opt-out holds');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
