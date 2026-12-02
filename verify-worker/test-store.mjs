// Pure ban/appeal fold logic must match the bot's store.js exactly. No D1 needed.
import assert from 'node:assert/strict';
import { banEpochFromRows, appealableFromRows, currentlyBannedGuilds } from './src/store.js';

// banEpoch: latest un-reversed ban's `at` for the guild, else null
assert.equal(banEpochFromRows([{ guildId: 'A', unbanned: false, at: 't1' }], 'A'), 't1', 'single ban');
assert.equal(banEpochFromRows([{ guildId: 'A', at: 't1' }, { guildId: 'A', unbanned: true, at: 't2' }], 'A'), null, 'unbanned -> null');
assert.equal(banEpochFromRows([{ guildId: 'A', at: 't1' }, { guildId: 'A', unbanned: true, at: 't2' }, { guildId: 'A', at: 't3' }], 'A'), 't3', 're-ban -> new episode');
assert.equal(banEpochFromRows([{ guildId: 'B', at: 't1' }], 'A'), null, 'other guild ignored');

// appealable: currently banned AND appealEnabled AND logChannelId
const rows = [{ guildId: 'A', at: 't1' }, { guildId: 'B', at: 't2' }, { guildId: 'C', at: 't3', unbanned: true }];
const guilds = {
  A: { appealEnabled: true, logChannelId: '1' },
  B: { appealEnabled: false, logChannelId: '2' }, // opted out
  C: { appealEnabled: true, logChannelId: '3' },  // but unbanned
};
assert.deepEqual(appealableFromRows(rows, guilds).sort(), ['A'], 'only banned + opted-in + has log');

// currentlyBannedGuilds reflects latest state
const st = currentlyBannedGuilds([{ guildId: 'A', at: 't1' }, { guildId: 'A', unbanned: true, at: 't2' }]);
assert.equal(st.get('A'), false, 'latest state = unbanned');

console.log('ok - ban/appeal fold logic (6 cases) matches store.js');
