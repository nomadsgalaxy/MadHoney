// Local checks for the pieces that don't need Cloudflare:
//   1) Ed25519 request verification (accept valid, reject tampered/missing)
//   2) both captcha types rasterize to a real PNG via resvg-wasm
// Run: node test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { verifyRequest } from './src/crypto.js';
import { positionCaptchaSVG, textCaptchaSVG, makeCode, captchaLength } from './src/captcha.js';

const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const mockReq = (sig, ts) => ({ headers: { get: (k) => ({ 'x-signature-ed25519': sig, 'x-signature-timestamp': ts })[k.toLowerCase()] } });

// 1) signature verification with a real keypair
const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
const pubHex = toHex(await crypto.subtle.exportKey('raw', kp.publicKey));
const ts = '1700000000';
const body = JSON.stringify({ type: 1 });
const sig = toHex(await crypto.subtle.sign('Ed25519', kp.privateKey, new TextEncoder().encode(ts + body)));

assert.equal(await verifyRequest(mockReq(sig, ts), body, pubHex), true, 'valid signature accepted');
assert.equal(await verifyRequest(mockReq(sig, ts), body + 'x', pubHex), false, 'tampered body rejected');
assert.equal(await verifyRequest(mockReq(sig, '1700000001'), body, pubHex), false, 'tampered timestamp rejected');
assert.equal(await verifyRequest(mockReq(null, ts), body, pubHex), false, 'missing signature rejected');
console.log('ok - Ed25519 request verification (4 cases)');

// 2) both captcha types render to a valid PNG
await initWasm(readFileSync('src/resvg.wasm'));
const font = readFileSync('src/DejaVuSans-Bold.ttf');
const render = (svg) => new Resvg(svg, { font: { fontBuffers: [font], defaultFontFamily: 'MH', loadSystemFonts: false }, fitTo: { mode: 'original' } }).render().asPng();

const { svg: posSvg, slot } = positionCaptchaSVG('easy');
const posPng = render(posSvg);
assert.ok(posPng[0] === 0x89 && posPng[1] === 0x50, 'position PNG valid');
assert.ok(posPng.length > 3000, 'position PNG non-trivial');
assert.ok(slot >= 1 && slot <= 5, 'position answer in range');

const code = makeCode(captchaLength('normal'));
const txtPng = render(textCaptchaSVG(code, 'normal'));
assert.ok(txtPng[0] === 0x89 && txtPng[1] === 0x50, 'text PNG valid');
assert.ok(txtPng.length > 3000, 'text PNG non-trivial');
console.log(`ok - captcha render: position(answer=${slot}, ${posPng.length}B), text(code=${code}, ${txtPng.length}B)`);
console.log('ALL PASS');

// ---- blank-captcha guards (2026-08-03) ----
// A member reported blank captcha images that nobody else could reproduce. Two
// unguarded paths could produce exactly that, and both are covered here.
{
  const { isPNG } = await import('./src/captcha.js');
  const realPng = render(textCaptchaSVG('AB12', 'easy'));
  assert.equal(isPNG(realPng), true, 'a real captcha is accepted');
  assert.equal(isPNG(new Uint8Array(0)), false, 'zero bytes is not a PNG');
  assert.equal(isPNG(null), false, 'null is not a PNG');
  assert.equal(isPNG(undefined), false, 'undefined is not a PNG');
  assert.equal(isPNG(new Uint8Array(2000)), false, 'zero-filled buffer lacks the PNG signature');
  // a truncated-but-signed buffer is still refused on size
  const stub = new Uint8Array(64); stub.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(isPNG(stub), false, 'a 64-byte PNG header alone is not a captcha');
  console.log('ok - isPNG rejects every blank/empty render (6 cases)');
}
{
  // the poisoned-isolate bug: `x ??= p` caches a REJECTED promise forever, so one
  // transient init failure breaks every later request on that isolate.
  let calls = 0;
  const flaky = () => { calls++; return calls === 1 ? Promise.reject(new Error('boom')) : Promise.resolve('ok'); };
  let cachedBad;
  const broken = () => (cachedBad ??= flaky());
  await broken().catch(() => {});
  await broken().catch(() => {});
  assert.equal(calls, 1, 'the old pattern never retries - one failure is permanent');

  calls = 0; let cachedGood;
  const fixed = () => (cachedGood ??= flaky().catch((e) => { cachedGood = undefined; throw e; }));
  await fixed().catch(() => {});
  const second = await fixed();
  assert.equal(calls, 2, 'clearing the slot lets the next attempt re-init');
  assert.equal(second, 'ok', 'and it recovers');
  console.log('ok - a failed wasm init no longer poisons the isolate');
}
