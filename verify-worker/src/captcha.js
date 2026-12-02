// Captcha rendering as SVG, for the edge verification Worker. Rasterized to PNG
// by resvg-wasm (see index.js). Ported from the bot's captcha.js (@napi-rs/canvas)
// so the edge captchas are visually identical to the gateway bot's. Arcs are
// sampled to points so a piece and its matching slot-hole are identical shapes.
const BG = '#0c0e11';
const INK = ['#ff9d12', '#de9400', '#e9ecf1', '#ffb347'];
const NOISE = '#2a313b';
const DIFF = { easy: 0.55, normal: 1, hard: 1.6 };
export const POSITION_SLOTS = 5;
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no ambiguous chars (I,L,O,0,1)

const pick = (r, a) => a[Math.floor(r() * a.length)];
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const deg = (rad) => (rad * 180 / Math.PI).toFixed(2);

// ---- text code helpers (mirror captcha.js) ----
export const captchaLength = (difficulty, rand = Math.random) => {
  const [lo, hi] = ({ easy: [4, 5], normal: [5, 6], hard: [6, 7] })[difficulty] ?? [5, 6];
  return lo + Math.floor(rand() * (hi - lo + 1));
};
export const makeCode = (n, rand = Math.random) =>
  Array.from({ length: n }, () => ALPHA[Math.floor(rand() * ALPHA.length)]).join('');

function interferencePath(W, H, rand) {
  const y0 = rand() * H;
  let d = `M-5 ${y0.toFixed(1)}`;
  for (let x = 0; x <= W; x += 12) d += ` L${x} ${(y0 + Math.sin((x / W) * Math.PI * (2 + rand() * 3) + rand() * 6) * (10 + rand() * 14)).toFixed(1)}`;
  return d;
}

// ---- text captcha ----
export function textCaptchaSVG(code, difficulty = 'normal', rand = Math.random) {
  const k = DIFF[difficulty] ?? 1;
  const step = 46, startX = 40;
  const W = startX + Math.ceil(code.length * step * 1.25) + 20, H = 110;
  const el = [`<rect width="${W}" height="${H}" fill="${BG}"/>`];
  for (let i = 0; i < Math.round(10 * k); i++) {
    const gx = rand() * W, gy = rand() * H;
    el.push(`<text x="0" y="0" transform="translate(${gx.toFixed(1)} ${gy.toFixed(1)}) rotate(${deg((rand() - 0.5) * 1.4)})" font-family="MH" font-weight="bold" font-size="${(22 + rand() * 20).toFixed(0)}" fill="rgba(120,130,145,${(0.05 + rand() * 0.08).toFixed(2)})" text-anchor="middle" dominant-baseline="middle">${ALPHA[Math.floor(rand() * ALPHA.length)]}</text>`);
  }
  for (let i = 0; i < Math.round(5 * k); i++) el.push(`<line x1="${(rand() * W).toFixed(1)}" y1="${(rand() * H).toFixed(1)}" x2="${(rand() * W).toFixed(1)}" y2="${(rand() * H).toFixed(1)}" stroke="${i % 2 ? 'rgba(255,157,18,0.18)' : NOISE}" stroke-width="${(1 + rand() * 2).toFixed(1)}"/>`);
  el.push(`<path d="${interferencePath(W, H, rand)}" fill="none" stroke="${pick(rand, INK)}" stroke-width="${(2 + rand() * 2).toFixed(1)}"/>`);
  el.push(`<path d="${interferencePath(W, H, rand)}" fill="none" stroke="${NOISE}" stroke-width="${(2 + rand() * 2).toFixed(1)}"/>`);
  let x = startX;
  for (let i = 0; i < code.length; i++) {
    const y = H / 2 + (rand() * 22 - 11) * k;
    const tx = (x + (rand() * 8 - 4) * k).toFixed(1), b = ((rand() - 0.5) * 0.5 * k).toFixed(3), c = ((rand() - 0.5) * 0.5 * k).toFixed(3);
    el.push(`<text x="0" y="0" transform="translate(${tx} ${y.toFixed(1)}) matrix(1 ${b} ${c} 1 0 0) rotate(${deg((rand() - 0.5) * 0.8 * k)})" font-family="MH" font-weight="bold" font-size="${(44 + Math.floor(rand() * 16))}" fill="${pick(rand, INK)}" text-anchor="middle" dominant-baseline="middle">${esc(code[i])}</text>`);
    x += step * (0.8 + rand() * 0.4);
  }
  for (let i = 0; i < Math.max(1, Math.round(3 * k)); i++) el.push(`<path d="${interferencePath(W, H, rand)}" fill="none" stroke="${pick(rand, INK)}" stroke-width="${(1.5 + rand() * 2).toFixed(1)}"/>`);
  for (let i = 0; i < Math.round(260 * k); i++) el.push(`<rect x="${(rand() * W).toFixed(1)}" y="${(rand() * H).toFixed(1)}" width="2" height="2" fill="rgba(${140 + rand() * 60 | 0},${150 + rand() * 60 | 0},${160 + rand() * 40 | 0},${(rand() * 0.55).toFixed(2)})"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${el.join('')}</svg>`;
}

// ---- position ("fit the piece") captcha ----
const randEdge = (r) => [-1, 0, 1][Math.floor(r() * 3)];
const edgeKey = (e) => e.join(',');
function decoyEdges(target, diff, r) {
  const e = [...target];
  const idxs = [0, 1, 2, 3].sort(() => r() - 0.5).slice(0, diff);
  for (const i of idxs) { const o = [-1, 0, 1].filter((v) => v !== target[i]); e[i] = o[Math.floor(r() * o.length)]; }
  return e;
}
function arc(cx, cy, r, a0, a1, ccw, n = 10) {
  let da = a1 - a0;
  if (!ccw && da < 0) da += 2 * Math.PI;
  if (ccw && da > 0) da -= 2 * Math.PI;
  const out = [];
  for (let i = 0; i <= n; i++) { const t = a0 + (da * i) / n; out.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]); }
  return out;
}
function piecePoints(cx, cy, s, e) {
  const h = s / 2, r = s / 5, [top, right, bottom, left] = e, P = [];
  P.push([cx - h, cy - h]);
  if (top) { P.push([cx - r, cy - h]); arc(cx, cy - h, r, Math.PI, 0, top > 0).forEach((p) => P.push(p)); P.push([cx + h, cy - h]); } else P.push([cx + h, cy - h]);
  if (right) { P.push([cx + h, cy - r]); arc(cx + h, cy, r, -Math.PI / 2, Math.PI / 2, right < 0).forEach((p) => P.push(p)); P.push([cx + h, cy + h]); } else P.push([cx + h, cy + h]);
  if (bottom) { P.push([cx + r, cy + h]); arc(cx, cy + h, r, 0, Math.PI, bottom < 0).forEach((p) => P.push(p)); P.push([cx - h, cy + h]); } else P.push([cx - h, cy + h]);
  if (left) { P.push([cx - h, cy + r]); arc(cx - h, cy, r, Math.PI / 2, -Math.PI / 2, left < 0).forEach((p) => P.push(p)); P.push([cx - h, cy - h]); } else P.push([cx - h, cy - h]);
  return P;
}
const pathD = (pts) => 'M' + pts.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join(' L') + ' Z';

// Returns { svg, slot } — slot (1-based) is the answer, kept server-side only.
export function positionCaptchaSVG(difficulty = 'easy', rand = Math.random) {
  const k = DIFF[difficulty] ?? 1;
  const diffRange = ({ easy: [2, 4], normal: [1, 3], hard: [1, 1] })[difficulty] ?? [2, 4];
  const W = 480, H = 190;
  const slot = 1 + Math.floor(rand() * POSITION_SLOTS);
  let target;
  do { target = [randEdge(rand), randEdge(rand), randEdge(rand), randEdge(rand)]; } while (target.every((v) => v === 0));
  const shapes = []; const used = new Set([edgeKey(target)]);
  while (shapes.length < POSITION_SLOTS - 1) {
    const diff = diffRange[0] + Math.floor(rand() * (diffRange[1] - diffRange[0] + 1));
    const d = decoyEdges(target, diff, rand);
    if (!used.has(edgeKey(d))) { used.add(edgeKey(d)); shapes.push(d); }
  }
  const el = [`<rect width="${W}" height="${H}" fill="${BG}"/>`];
  for (let i = 0; i < Math.round(4 * k); i++) el.push(`<line x1="${(rand() * W).toFixed(1)}" y1="${(rand() * H).toFixed(1)}" x2="${(rand() * W).toFixed(1)}" y2="${(rand() * H).toFixed(1)}" stroke="${i % 2 ? 'rgba(255,157,18,0.15)' : NOISE}" stroke-width="${(1 + rand() * 2).toFixed(1)}"/>`);
  // interference passes + stroke width scale with difficulty (easy 1, hard 3),
  // mirroring the bot-side renderer so the setting is visible on this style too
  for (let q = 0; q < Math.max(1, Math.round(k * 2 - 0.1)); q++) { const y0 = rand() * 40; let d = `M-5 ${y0.toFixed(1)}`; for (let x = 0; x <= W; x += 12) d += ` L${x} ${(y0 + Math.sin((x / W) * Math.PI * (2 + rand() * 3) + rand() * 6) * (6 + rand() * 8)).toFixed(1)}`; el.push(`<path d="${d}" fill="none" stroke="${pick(rand, INK)}" stroke-width="${((1.5 + rand() * 1.5) * k).toFixed(1)}"/>`); }
  const s = 48, px = 70 + rand() * (W - 140);
  el.push(`<g transform="translate(${px.toFixed(1)} 44) rotate(${deg((rand() - 0.5) * 0.14 * k)})"><path d="${pathD(piecePoints(0, 0, s, target))}" fill="${pick(rand, INK)}" stroke="rgba(0,0,0,0.35)" stroke-width="2"/></g>`);
  const pitch = W / POSITION_SLOTS; let di = 0;
  for (let n = 1; n <= POSITION_SLOTS; n++) {
    const cx = pitch * (n - 0.5), cy = 118, jx = (rand() - 0.5) * 8 * k, jy = (rand() - 0.5) * 6 * k;
    el.push(`<g transform="translate(${(cx + jx).toFixed(1)} ${(cy + jy).toFixed(1)}) rotate(${deg((rand() - 0.5) * 0.1 * k)})"><rect x="${(-pitch / 2 + 8).toFixed(1)}" y="-34" width="${(pitch - 16).toFixed(1)}" height="68" rx="8" fill="#232a34"/><path d="${pathD(piecePoints(0, 0, s, n === slot ? target : shapes[di++]))}" fill="${BG}"/></g>`);
    el.push(`<text x="${(cx + (rand() - 0.5) * 6).toFixed(1)}" y="${(172 + (rand() - 0.5) * 4).toFixed(1)}" transform="rotate(${deg((rand() - 0.5) * 0.3)} ${cx.toFixed(1)} 172)" font-family="MH" font-weight="bold" font-size="${21 + Math.floor(rand() * 5)}" fill="${pick(rand, INK)}" text-anchor="middle" dominant-baseline="middle">${n}</text>`);
  }
  for (let i = 0; i < Math.round(160 * k); i++) el.push(`<rect x="${(rand() * W).toFixed(1)}" y="${(rand() * H).toFixed(1)}" width="2" height="2" fill="rgba(${140 + rand() * 60 | 0},${150 + rand() * 60 | 0},${160 + rand() * 40 | 0},${(rand() * 0.4).toFixed(2)})"/>`);
  return { svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${el.join('')}</svg>`, slot };
}

// A rasterisation that produces no bytes, or bytes that are not a PNG, must never
// reach Discord: it attaches the file happily and the member is left staring at a
// blank image with no way to continue. Check the signature and a plausible size.
// Lives here rather than in index.js so it is reachable from the test suite -
// index.js imports .wasm/.ttf through wrangler rules that plain Node cannot load.
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
export function isPNG(b) {
  if (!b || b.length < 512) return false;                       // real captchas are 15-55 KB
  for (let i = 0; i < PNG_MAGIC.length; i++) if (b[i] !== PNG_MAGIC[i]) return false;
  return true;
}
