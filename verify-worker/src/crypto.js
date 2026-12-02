// Ed25519 verification of Discord's signed interaction requests. Web Crypto,
// works in Workers and Node 20+. Kept wasm-free so it's unit-testable in Node.
export const hex = (s) => {
  const a = new Uint8Array(s.length / 2);
  for (let i = 0; i < a.length; i++) a[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return a;
};
export async function verifyRequest(req, rawBody, publicKeyHex) {
  const sig = req.headers.get('x-signature-ed25519');
  const ts = req.headers.get('x-signature-timestamp');
  if (!sig || !ts) return false;
  try {
    const key = await crypto.subtle.importKey('raw', hex(publicKeyHex), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, hex(sig), new TextEncoder().encode(ts + rawBody));
  } catch { return false; }
}
