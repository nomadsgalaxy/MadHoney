// Interaction response helpers (shared by verify + admin handlers).
// A handler returns an HTTP Response that IS the Discord interaction callback.
export const EPHEMERAL = 64;
// interaction types
export const T = { PING: 1, COMMAND: 2, COMPONENT: 3, MODAL: 5 };
// callback types
export const CB = { PONG: 1, MESSAGE: 4, UPDATE: 7, MODAL: 9 };

export const json = (type, data) => new Response(JSON.stringify(data ? { type, data } : { type }), { headers: { 'content-type': 'application/json' } });
// ephemeral message payload (flag ignored in DM context, which is fine)
export const eph = (content, extra = {}) => ({ content, flags: EPHEMERAL, ...extra });
// plain (non-ephemeral) message payload — for DM replies (appeals)
export const plain = (content, extra = {}) => ({ content, ...extra });
// quick helpers
export const message = (content, extra) => json(CB.MESSAGE, eph(content, extra));
export const update = (content, extra = {}) => json(CB.UPDATE, { content, ...extra });

// guild-interaction manager check: ManageGuild (1<<5) or Administrator (1<<3)
export const isManager = (i) => {
  const p = BigInt(i.member?.permissions || '0');
  return (p & (1n << 5n)) === (1n << 5n) || (p & (1n << 3n)) === (1n << 3n);
};
// the user id works for both guild (member.user) and DM (user) interactions
export const userId = (i) => i.member?.user?.id ?? i.user?.id;
