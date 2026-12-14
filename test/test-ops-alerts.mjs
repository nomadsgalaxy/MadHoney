import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOpsAlerts } from '../src/ops-alerts.js';

const dir = mkdtempSync(join(tmpdir(), 'madhoney-ops-'));
try {
  const stateFile = join(dir, 'outage');
  const sent = [];
  let ready = true, accepted = true;
  const make = () => createOpsAlerts({
    stateFile, canServe: () => ready,
    send: async (text) => { sent.push(text); return accepted; },
  });
  let alerts = make();
  await alerts.recovered('primary serving');
  assert.equal(sent.length, 0, 'ordinary boot is silent');

  await alerts.info('Standby handed back to primary');
  await alerts.recovered('primary serving');
  assert.deepEqual(sent, ['Standby handed back to primary'], 'planned drain needs no recovery');
  assert.equal(existsSync(stateFile), false);

  await alerts.outage('red fence');
  assert.ok(existsSync(stateFile), 'fence survives a process restart');
  alerts = make();
  ready = false;
  await alerts.recovered('not ready');
  assert.equal(sent.length, 2, 'boot gate or fence cannot announce recovery');
  ready = true;
  await Promise.all([alerts.recovered('primary serving'), alerts.recovered('primary serving')]);
  assert.equal(sent.length, 3, 'concurrent ready/heartbeat reports send one green');
  assert.equal(sent[2], '🟢 **MadHoney back online:** primary serving.');
  assert.equal(existsSync(stateFile), false);
  await make().recovered('ordinary restart');
  assert.equal(sent.length, 3, 'next ordinary restart stays silent');

  accepted = false;
  await alerts.outage('red offline and waiting');
  await alerts.recovered('primary serving');
  assert.ok(existsSync(stateFile), 'failed recovery delivery keeps the incident pending');
  accepted = true;
  await make().recovered('primary serving');
  assert.equal(existsSync(stateFile), false, 'recovery retries after restart');
  assert.equal(sent.length, 6, 'a second outage gets its own recovery');

  // A new fence during an in-flight green must be the last message, and must
  // retain a separate recovery even if the earlier green succeeded.
  let release;
  const messages = [];
  const racing = createOpsAlerts({ stateFile, send: async (text) => {
    messages.push(text);
    if (text.startsWith('🟢') && !release) await new Promise((r) => { release = r; });
    return true;
  } });
  await racing.outage('first fence');
  const recovering = racing.recovered('serving');
  await new Promise((r) => setImmediate(r));
  const refenced = racing.outage('second fence');
  release();
  await Promise.all([recovering, refenced]);
  assert.ok(existsSync(stateFile), 'new fence is not cleared by an older recovery');
  assert.equal(messages.at(-1), 'second fence');
  await racing.recovered('serving again');
  assert.equal(existsSync(stateFile), false);
  assert.equal(messages.filter((text) => text.startsWith('🟢')).length, 2);

  let attempts = 0;
  const throwing = createOpsAlerts({ stateFile, send: async () => {
    if (++attempts === 1) throw new Error('mock transport unavailable');
    return true;
  } });
  await throwing.outage('fence');
  await throwing.recovered('serving');
  assert.equal(existsSync(stateFile), false, 'transport exceptions do not poison the queue');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log('ok - ops outage, planned drain and recovery alerts');
