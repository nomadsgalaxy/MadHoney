import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

// The marker belongs to one instance and survives systemd's fence recovery restart.
// send returns true only when the transport accepted the message.
export function createOpsAlerts({ stateFile, send, canServe = () => true }) {
  let tail = Promise.resolve();
  let pending = null;
  const enqueue = (fn) => {
    const next = tail.then(fn);
    tail = next.catch((e) => console.error('[ops] alert failed:', e.message));
    return tail;
  };
  return {
    outage(text) {
      pending = randomUUID();
      try { writeFileSync(stateFile, pending, { mode: 0o600 }); }
      catch (e) { console.error('[ops] cannot persist outage:', e.message); }
      return enqueue(() => send(text));
    },
    info(text) { return enqueue(() => send(text)); },
    recovered(reason) {
      return enqueue(async () => {
        if (!canServe()) return;
        const incident = pending ?? (existsSync(stateFile) ? readFileSync(stateFile, 'utf8') : null);
        if (!incident) return;
        const sent = await send(`🟢 **MadHoney back online:** ${reason}.`);
        // A new fence while sending must keep its own recovery pending.
        if (sent && (!pending || pending === incident)) {
          if (existsSync(stateFile)) unlinkSync(stateFile);
          pending = null;
        }
      });
    },
  };
}
