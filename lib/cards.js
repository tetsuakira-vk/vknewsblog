// Instagram cards drawn by the robot: 1080×1350 JPEGs in the site's colours.
// Text goes through sharp's text renderer (Pango), which wraps lines and falls
// back to a Japanese font for Japanese names. On GitHub's machine that font is
// Ubuntu's fonts-noto-cjk, installed by the workflow on days a card is made.
import sharp from 'sharp';

export const W = 1080;
export const H = 1350;
const BG = '#0a0a0a';
const GOLD = '#ecac0d';
const GREY = '#9a9a9a';
const FONT = 'Noto Sans CJK JP, Hiragino Sans, Helvetica Neue, DejaVu Sans, Sans';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// One block of wrapped text as a transparent PNG. Shrinks the type until the
// block fits in maxHeight. Returns { input, width, height }.
async function textBlock(text, { size, weight = 'Regular', color = '#fff', width = W - 160, maxHeight = 400, align = 'left', spacing }) {
  for (let s = size; s >= 18; s = Math.floor(s * 0.9)) {
    const { data, info } = await sharp({
      text: {
        text: `<span foreground="${color}">${esc(text)}</span>`,
        font: `${FONT} ${weight} ${s}`,
        width, align, rgba: true, dpi: 72, wrap: 'word', spacing: spacing ?? Math.round(s * 0.18),
      },
    }).png().toBuffer({ resolveWithObject: true });
    if (info.height <= maxHeight || s <= 20) return { input: data, width: info.width, height: info.height };
  }
}

// Lays text blocks down the card from `top`, each { text, ...style, gap }
async function stack(blocks, top, left = 80) {
  const out = [];
  let y = top;
  for (const b of blocks) {
    if (!b.text) continue;
    y += b.gap || 0;
    const t = await textBlock(b.text, b);
    const x = b.align === 'center' ? Math.round((W - t.width) / 2) : left;
    out.push({ input: t.input, left: x, top: Math.round(y) });
    y += t.height;
  }
  return { layers: out, bottom: y };
}

const rect = (w, h, color, opacity = 1) => sharp({ create: { width: w, height: h, channels: 4, background: color } })
  .png().toBuffer().then(buf => opacity === 1 ? buf : sharp(buf).ensureAlpha(opacity).png().toBuffer());

// A dark fade from transparent (top) to the background colour (bottom)
const fade = (w, h) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
  <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="${BG}" stop-opacity="0"/><stop offset="0.55" stop-color="${BG}" stop-opacity="0.85"/><stop offset="1" stop-color="${BG}" stop-opacity="1"/>
  </linearGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/></svg>`);

// The small header every card carries
async function header(label) {
  const brand = await textBlock('VK CHRONICLE', { size: 26, weight: 'Bold', color: GOLD });
  const right = label ? await textBlock(label, { size: 26, weight: 'Bold', color: '#fff', width: 700, align: 'right' }) : null;
  return [
    { input: brand.input, left: 80, top: 64 },
    ...(right ? [{ input: right.input, left: W - 80 - right.width, top: 64 }] : []),
  ];
}

async function finish(base, layers) {
  return sharp(base).composite(layers).flatten({ background: BG }).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
}

const blank = () => rect(W, H, BG);

// A picture from the web, through the image proxy so any format comes back as JPEG
export async function fetchImage(url) {
  const proxied = `https://images.weserv.nl/?url=${encodeURIComponent(url)}&output=jpg&q=92`;
  for (const u of [proxied, url]) {
    try {
      const res = await fetch(u, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
      if (!res.ok || !(res.headers.get('content-type') || '').startsWith('image/')) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      const meta = await sharp(buf).metadata();
      if (meta.width >= 200) return buf;
    } catch { /* try the next way */ }
  }
  return null;
}

// ─── Card types ───────────────────────────────────────────────────────────────

// Title card: big heading, a line under it, then a list (e.g. the month's releases)
export async function listCard({ label, kicker, heading, sub, items = [], footer }) {
  const top = await stack([
    { text: kicker, size: 34, weight: 'Bold', color: GOLD },
    { text: heading, size: 104, weight: 'Black', gap: 10, maxHeight: 260 },
    { text: sub, size: 34, color: GREY, gap: 14 },
  ], 170);
  const rule = { input: await rect(140, 6, GOLD), left: 80, top: Math.round(top.bottom + 40) };
  let y = top.bottom + 86;
  const room = H - 150 - y;
  const per = Math.min(64, Math.floor(room / Math.max(items.length, 1)));
  const size = Math.max(22, Math.min(36, Math.floor(per * 0.5)));
  const rows = [];
  for (const it of items) {
    const date = await textBlock(it.date, { size, weight: 'Bold', color: GOLD, width: 150 });
    const line = await textBlock(`${it.artist}  ·  ${it.title}`, { size, width: W - 160 - 170, maxHeight: per - 6 });
    rows.push({ input: date.input, left: 80, top: Math.round(y) }, { input: line.input, left: 250, top: Math.round(y) });
    y += Math.max(per, line.height + 10);
  }
  const foot = footer ? await textBlock(footer, { size: 28, color: GREY }) : null;
  return finish(await blank(), [
    ...await header(label), ...top.layers, rule, ...rows,
    ...(foot ? [{ input: foot.input, left: 80, top: H - 70 - foot.height }] : []),
  ]);
}

// One release: blurred cover behind, the cover itself, then artist, title, details
export async function releaseCard({ label, cover, artist, title, details }) {
  const art = 820;
  const bg = await sharp(cover).resize(W, H, { fit: 'cover' }).blur(40).modulate({ brightness: 0.35 }).toBuffer();
  const front = await sharp(cover).resize(art, art, { fit: 'contain', background: BG }).toBuffer();
  const text = await stack([
    { text: artist, size: 64, weight: 'Black', color: GOLD, maxHeight: 150 },
    { text: title, size: 44, weight: 'Bold', gap: 8, maxHeight: 120 },
    { text: details, size: 32, color: '#cfcfcf', gap: 14 },
  ], 150 + art + 44);
  return finish(bg, [...await header(label), { input: front, left: (W - art) / 2, top: 150 }, ...text.layers]);
}

// A photo filling the top of the card, fading into the heading below it
export async function photoCard({ label, photo, kicker, heading, sub }) {
  const base = await sharp(photo).resize(W, H, { fit: 'cover', position: sharp.strategy.attention }).toBuffer();
  const fadeH = 760;
  const text = await stack([
    { text: kicker, size: 34, weight: 'Bold', color: GOLD },
    { text: heading, size: 92, weight: 'Black', gap: 6, maxHeight: 230 },
    { text: sub, size: 38, gap: 16, maxHeight: 200 },
  ], H - 520);
  return finish(base, [
    { input: await sharp(fade(W, fadeH)).png().toBuffer(), left: 0, top: H - fadeH },
    { input: await rect(W, 140, BG, 0.55), left: 0, top: 0 },
    ...await header(label), ...text.layers,
  ]);
}

// A pull quote
export async function quoteCard({ label, quote, who, n, of }) {
  const mark = await textBlock('“', { size: 300, weight: 'Black', color: GOLD });
  const body = await textBlock(quote, { size: 52, weight: 'Bold', maxHeight: 760 });
  const top = Math.max(360, Math.round((H - body.height) / 2) - 20);
  const by = await stack([{ text: `— ${who}`, size: 40, weight: 'Bold', color: GOLD }], top + body.height + 50);
  const count = n && of ? await textBlock(`${n} / ${of}`, { size: 28, color: GREY }) : null;
  return finish(await blank(), [
    ...await header(label),
    { input: mark.input, left: 64, top: top - 250 },
    { input: body.input, left: 80, top }, ...by.layers,
    ...(count ? [{ input: count.input, left: 80, top: H - 70 - count.height }] : []),
  ]);
}

// A plain card: heading and paragraphs, centred
export async function noteCard({ label, kicker, heading, lines = [] }) {
  const blocks = [
    { text: kicker, size: 34, weight: 'Bold', color: GOLD, align: 'center', width: W - 160 },
    { text: heading, size: 84, weight: 'Black', align: 'center', width: W - 160, gap: 10, maxHeight: 300 },
    ...lines.map((l, i) => ({ text: l, size: i === 0 ? 44 : 32, weight: i === 0 ? 'Bold' : 'Regular', color: i === 0 ? GOLD : '#cfcfcf', align: 'center', width: W - 200, gap: i === 0 ? 60 : 24 })),
  ];
  const probe = await stack(blocks, 0);
  const text = await stack(blocks, Math.round((H - probe.bottom) / 2));
  return finish(await blank(), [...await header(label), ...text.layers]);
}

// A setlist: band photo across the top, then name, show details and the songs
// (two columns when it's long). songs: [{ n, title, encore }]
export async function setlistCard({ label, photo, band, event, details, songs, credit }) {
  const layers = [];
  let base = await blank();
  const photoH = photo ? 480 : 0;
  if (photo) {
    const strip = await sharp(photo).resize(W, photoH, { fit: 'cover', position: sharp.strategy.attention }).toBuffer();
    base = await sharp(base).composite([{ input: strip, left: 0, top: 0 }]).png().toBuffer();
    layers.push({ input: await sharp(fade(W, 260)).png().toBuffer(), left: 0, top: photoH - 260 });
    layers.push({ input: await rect(W, 140, BG, 0.55), left: 0, top: 0 });
  }
  const head = await stack([
    { text: band, size: 72, weight: 'Black', color: GOLD, maxHeight: 170 },
    { text: event, size: 32, weight: 'Bold', gap: 6, maxHeight: 90 },
    { text: details, size: 30, color: '#cfcfcf', gap: 6, maxHeight: 80 },
  ], photo ? photoH - 90 : 170);
  const top = Math.round(head.bottom + 34);
  const bottom = H - 120;
  const twoCols = songs.length > 12;
  const perCol = twoCols ? Math.ceil(songs.length / 2) : songs.length;
  const row = Math.min(68, Math.floor((bottom - top) / Math.max(perCol, 1)));
  const size = Math.max(20, Math.min(35, Math.floor(row * 0.55)));
  const colW = twoCols ? (W - 160 - 40) / 2 : W - 160;
  for (const [i, s] of songs.entries()) {
    const col = twoCols && i >= perCol ? 1 : 0;
    const y = top + (col ? i - perCol : i) * row;
    const x = 80 + col * (colW + 40);
    const num = await textBlock(s.encore ? `EN${s.n}` : String(s.n), { size, weight: 'Bold', color: s.encore ? '#fff' : GOLD, width: 90 });
    const name = await textBlock(s.title, { size, width: colW - 80, maxHeight: row - 4 });
    layers.push({ input: num.input, left: Math.round(x), top: Math.round(y) }, { input: name.input, left: Math.round(x + 80), top: Math.round(y) });
  }
  const foot = credit ? await textBlock(credit, { size: 24, color: GREY, width: W - 160 }) : null;
  return finish(base, [
    ...layers, ...await header(label), ...head.layers,
    ...(foot ? [{ input: foot.input, left: 80, top: H - 60 - foot.height }] : []),
  ]);
}
