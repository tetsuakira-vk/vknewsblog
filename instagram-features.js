/**
 * instagram-features.js
 * Makes the two monthly Instagram features, ready for instagram-poster.js to
 * send to Telegram for approval (nothing is posted from here):
 *
 *   12th          Interview of the month: the band photo, 2-3 pull quotes
 *                 checked word for word against our article, and a card crediting
 *                 the original Japanese site. If there is no interview to pick,
 *                 you get a Telegram message instead.
 *   21st          Setlists of the month: the 3 setlists from the past 5 weeks by
 *                 the bands we've covered most in the past year, one card each.
 *   Last day      "Out in <month>": the month's visual kei releases from
 *                 CDJapan's calendar, one slide per release, and a closing card
 *                 with what is already announced for next month.
 *
 * Each feature is made once, from 08:00 UTC on its day (a missed day is made on
 * the next run, up to 3 days late). The cards are saved in instagram-cards/ and
 * committed with the run's state, so Instagram can fetch them from GitHub.
 *
 * Usage:
 *   node instagram-features.js --due             # exit 0 if a feature is due now (the workflow then installs fonts)
 *   node instagram-features.js                   # make whatever is due
 *   node instagram-features.js --make releases 2026-12 --dry   # make one now; --dry writes cards to --out (default /tmp) only
 *   node instagram-features.js --make interview 2026-12 --dry
 *   node instagram-features.js --make setlists 2026-12 --dry
 *
 * Needs ANTHROPIC_API_KEY (interview picks); TELEGRAM_* for the "no interview" note.
 * State: instagram-features.json (owned by this script; read by instagram-poster.js).
 */
import 'dotenv/config';
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import Anthropic from '@anthropic-ai/sdk';
import { siteRepo } from './lib/paths.js';
import { fetchReleases, baseTitle, bandPhoto } from './lib/cdjapan-releases.js';
import { originalImageUrl, isBlockedImage } from './lib/images.js';
import { listCard, releaseCard, photoCard, quoteCard, noteCard, setlistCard, fetchImage } from './lib/cards.js';
import { loadBands, loadPosts, nameKey } from './lib/bands.js';

const STATE_FILE = 'instagram-features.json';
const CARDS_DIR = 'instagram-cards';
const RAW = 'https://raw.githubusercontent.com/tetsuakira-vk/vknewsblog/main';
const SITE = 'https://vkchronicle.com';
const START_HOUR = 8;        // UTC
const LATE_DAYS = 3;
const INTERVIEW_DAY = 12;
const SETLISTS_DAY = 21;
const SETLISTS_WINDOW_DAYS = 35;
const SETLISTS_PICK = 3;
const MAX_RELEASE_SLIDES = 8; // + title card + "coming next" card = 10, Instagram's limit
const FORMATS = /CD|DVD|Blu-ray|Vinyl|LP|Cassette/i;

const args = process.argv.slice(2);
const DRY = args.includes('--dry');
const argAfter = flag => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthName = ym => MONTHS[Number(ym.slice(5, 7)) - 1];
const lastDay = ym => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
const addMonths = (ym, n) => { const d = new Date(`${ym}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 7); };
const shortDate = iso => `${Number(iso.slice(8, 10))} ${monthName(iso).slice(0, 3)}`;
const longDate = iso => `${Number(iso.slice(8, 10))} ${monthName(iso)}`;

// ─── Bands ────────────────────────────────────────────────────────────────────

const norm = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const fmField = (fm, key) => fm.match(new RegExp(`^${key}:\\s*"?(.*?)"?\\s*$`, 'm'))?.[1] || null;
let bandMap;
function band(name) {
  if (!bandMap) {
    bandMap = new Map();
    const dir = path.join(siteRepo, '_bands');
    for (const f of existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.md')) : []) {
      const fm = readFileSync(path.join(dir, f), 'utf8').split('---')[1] || '';
      const handle = (fmField(fm, 'instagram') || '').replace(/^@/, '').replace(/^https?:\/\/(www\.)?instagram\.com\//, '').replace(/\/.*$/, '');
      const b = { name: fmField(fm, 'name'), photo: fmField(fm, 'photo'), instagram: /^[A-Za-z0-9._]{1,30}$/.test(handle) ? handle : null };
      let aliases = [];
      try { aliases = JSON.parse(fm.match(/^aliases:\s*(\[.*\])\s*$/m)?.[1] || '[]'); } catch { /* none */ }
      for (const k of [b.name, f.replace(/\.md$/, ''), ...aliases].map(norm)) if (k && !bandMap.has(k)) bandMap.set(k, b);
    }
  }
  return bandMap.get(norm(name)) || null;
}

// ─── Saving cards ─────────────────────────────────────────────────────────────

function saver(key) {
  const dir = DRY ? (argAfter('--out') || '/tmp') : CARDS_DIR;
  mkdirSync(dir, { recursive: true });
  let n = 0;
  return buf => {
    const name = `${key}-${String(++n).padStart(2, '0')}.jpg`;
    writeFileSync(path.join(dir, name), buf);
    return DRY ? path.join(dir, name) : `${RAW}/${CARDS_DIR}/${name}`;
  };
}

const BASE_TAGS = ['#visualkei', '#ヴィジュアル系', '#vkei', '#jrock'];
const tagFor = s => '#' + String(s).replace(/[^\p{L}\p{N}_]/gu, '');
const uniqTags = tags => tags.filter((t, i) => t && tags.findIndex(u => u && u.toLowerCase() === t.toLowerCase()) === i);
const clip = (s, n = 46) => (s.length > n ? `${s.slice(0, n - 1).replace(/[\s·,-]+$/, '')}…` : s);

// ─── Out this month ───────────────────────────────────────────────────────────

// "-10994m A-TYPE" and "-10994m B-TYPE" are one release
const releaseKey = r => `${norm(r.artist)}::${norm(baseTitle(r.title).replace(/[\s-]*(?:[A-Z]-?TYPE|TYPE[\s-]?[A-Z]|初回限定盤|通常盤)$/i, ''))}`;

async function monthReleases(ym) {
  const list = (await fetchReleases(`${ym}-01`, `${ym}-${String(lastDay(ym)).padStart(2, '0')}`))
    .filter(r => FORMATS.test(r.format) && !/lorem ipsum/i.test(r.title));
  const groups = new Map();
  for (const r of list) {
    const k = releaseKey(r);
    const have = groups.get(k);
    if (!have) groups.set(k, { ...r, title: r.title.replace(/[\s-]*(?:[A-Z]-?TYPE|TYPE[\s-]?[A-Z])$/i, '').trim() || r.title });
    else if (!have.image && r.image) have.image = r.image;
  }
  return [...groups.values()];
}

const formatWord = f => f.replace(/\(.*?\)/g, '').replace(/\bAlbum\b/, 'album').replace(/\bMaxi\b/, 'single').replace(/\bEP\b/, 'EP').trim();

async function makeReleases(ym) {
  const key = `releases-${ym}`;
  const releases = await monthReleases(ym);
  const next = addMonths(ym, 1);
  const coming = await monthReleases(next).catch(() => []);
  console.log(`  ${releases.length} releases in ${ym}, ${coming.length} announced for ${next}`);
  if (releases.length < 3) return { key, status: 'none', reason: `only ${releases.length} release(s) on CDJapan's calendar` };

  const label = `OUT IN ${monthName(ym).toUpperCase()}`;
  const save = saver(key);
  const slides = [];
  const slideTags = [];
  const artists = new Set(releases.map(r => norm(r.artist))).size;

  // Release slides: those with a picture, albums and singles before live DVDs
  const pictured = [];
  for (const r of releases) {
    const pic = r.image || bandPhoto(r.artist);
    const cover = pic && !isBlockedImage(pic) ? await fetchImage(pic) : null;
    if (cover) pictured.push({ ...r, cover });
  }
  const rank = r => (/DVD|Blu-ray/i.test(r.format) ? 1 : 0);
  const chosen = pictured.sort((a, b) => rank(a) - rank(b) || a.date.localeCompare(b.date)).slice(0, MAX_RELEASE_SLIDES)
    .sort((a, b) => a.date.localeCompare(b.date));

  slides.push(save(await listCard({
    label, kicker: 'VISUAL KEI RELEASES', heading: `${monthName(ym)} ${ym.slice(0, 4)}`,
    sub: `${releases.length} releases from ${artists} artist${artists === 1 ? '' : 's'}`,
    items: releases.map(r => ({ date: shortDate(r.date), artist: r.artist, title: clip(r.title) })),
    footer: chosen.length ? 'Swipe for the covers →' : null,
  })));
  slideTags.push(null);
  for (const r of chosen) {
    slides.push(save(await releaseCard({ label, cover: r.cover, artist: r.artist, title: r.title, details: `${formatWord(r.format)}  ·  ${longDate(r.date)}` })));
    slideTags.push(band(r.artist)?.instagram || null);
  }
  if (coming.length) {
    slides.push(save(await listCard({
      label: `COMING IN ${monthName(next).toUpperCase()}`, kicker: 'ALREADY ANNOUNCED', heading: `Coming in ${monthName(next)}`,
      sub: 'More are added through the month: release calendar at vkchronicle.com',
      items: coming.slice(0, 14).map(r => ({ date: shortDate(r.date), artist: r.artist, title: clip(r.title) })),
    })));
    slideTags.push(null);
  }

  const handles = [...new Set(slideTags.filter(Boolean))];
  const lines = releases.map(r => {
    const h = band(r.artist)?.instagram;
    return `${shortDate(r.date)}: ${r.artist}, ${r.title} (${formatWord(r.format)})${h ? ` @${h}` : ''}`;
  });
  const tags = uniqTags([...chosen.slice(0, 5).map(r => tagFor(r.artist)), ...BASE_TAGS]).join(' ');
  let caption = `Visual kei releases out in ${monthName(ym)} ${ym.slice(0, 4)}.\n\n${lines.join('\n')}`;
  if (coming.length) caption += `\n\nAlready announced for ${monthName(next)}: ${coming.slice(0, 6).map(r => r.artist).join(', ')}${coming.length > 6 ? ' and more' : ''}.`;
  caption += `\n\nRelease calendar at vkchronicle.com, link in bio.\n\n${tags}`;
  if (caption.length > 2100) caption = caption.slice(0, 2100);

  return {
    key, kind: 'releases', status: 'ready', month: ym,
    title: `Out in ${monthName(ym)}: ${releases.length} releases`,
    url: `${SITE}/releases/`,
    caption, slides, slideTags, handles,
  };
}

// ─── Interview of the month ───────────────────────────────────────────────────

const INTERVIEW_LABEL = /^interviews?$|^translated interview$/i;

function readInterview(file) {
  const raw = readFileSync(path.join(siteRepo, '_posts', file), 'utf8');
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return null;
  let labels = [];
  try { labels = JSON.parse(m[1].match(/^labels:\s*(\[.*\])\s*$/m)?.[1] || '[]'); } catch { /* none */ }
  if (!labels.some(l => INTERVIEW_LABEL.test(l))) return null;
  const d = file.slice(0, 10);
  return {
    file, labels, date: d,
    title: (fmField(m[1], 'title') || '').replace(/\\"/g, '"'),
    image: fmField(m[1], 'image'),
    sourceName: fmField(m[1], 'source_name'),
    url: `${SITE}/${d.slice(0, 4)}/${d.slice(5, 7)}/${file.slice(11).replace(/\.md$/, '')}/`,
    body: m[2],
    band: labels.map(band).find(Boolean) || null,
  };
}

// Quotes must appear in the article exactly (ignoring spacing and quote-mark style)
const flat = s => String(s).normalize('NFKC').replace(/[“”„"]/g, '"').replace(/[‘’']/g, "'").replace(/[*_]/g, '').replace(/\s+/g, ' ').trim();

async function makeInterview(ym, state) {
  const key = `interview-${ym}`;
  const since = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 2, INTERVIEW_DAY)).toISOString().slice(0, 10);
  const featured = new Set(Object.values(state.made || {}).map(f => f.file).filter(Boolean));
  let onInstagram = new Set();
  try {
    const queue = JSON.parse(readFileSync('instagram-queue.json', 'utf8'));
    onInstagram = new Set(Object.values(queue.items || {}).filter(i => i.status === 'posted').map(i => i.file));
  } catch { /* no queue yet */ }

  const all = readdirSync(path.join(siteRepo, '_posts'))
    .filter(f => f.endsWith('.md') && f.slice(0, 10) >= since)
    .map(readInterview)
    .filter(p => p && !featured.has(p.file) && p.body.length > 1500 && originalImageUrl(p.image || ''));
  const fresh = all.filter(p => !onInstagram.has(p.file));
  const pool = (fresh.length ? fresh : all).slice(-8);
  console.log(`  ${all.length} interview(s) since ${since}, ${fresh.length} not yet on Instagram`);
  if (!pool.length) return { key, status: 'none', reason: `no interview on the site since ${longDate(since)}` };

  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const list = pool.map((p, i) => `### Interview ${i + 1}\nHeadline: ${p.title}\n\n${p.body.slice(0, 7000)}`).join('\n\n');
  const msg = await anthropic.messages.create({
    model: 'claude-sonnet-5-5',
    max_tokens: 4000,
    messages: [{
      role: 'user',
      content: `These are visual kei interviews published on VK Chronicle (English translations of Japanese interviews). Pick the one that makes the best Instagram "interview of the month" post: the most interesting things said, about something fans care about. Then pick 3 short quotes from it.

Rules for quotes:
- Copy them exactly, character for character, from an answer in the article. You may start and end mid-answer, but at the start and end of a sentence. Never change, join or shorten words inside a quote.
- Each quote 70 to 230 characters. Only things a band member said, not the interviewer's questions or narration.
- "speaker" is the name exactly as the article writes it before that answer (for example the text before the colon).
- "role" is that person's part in the band if the article says it (vocals, guitar, bass, drums), otherwise "".

Return JSON only:
{"interview": <number>, "band": "<band name as in the headline>", "line": "<one plain sentence under 90 characters saying who talks about what, no hype>", "quotes": [{"text": "...", "speaker": "...", "role": "..."}]}

${list}`,
    }],
  });
  const raw = msg.content.find(b => b.type === 'text')?.text || '';
  const json = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] || '{}');
  const post = pool[(json.interview || 0) - 1];
  if (!post) throw new Error(`Couldn't tell which interview was picked: ${raw.slice(0, 200)}`);
  const body = flat(post.body);
  const quotes = (json.quotes || []).filter(q => {
    const ok = q?.text && q.text.length <= 260 && body.includes(flat(q.text)) && q.speaker && body.includes(flat(q.speaker));
    if (!ok) console.log(`  Quote not found word for word in the article, left out: ${String(q?.text).slice(0, 80)}`);
    return ok;
  }).slice(0, 3);
  console.log(`  Picked: ${post.title} (${quotes.length} quotes checked)`);
  if (quotes.length < 2) return { key, status: 'none', reason: `the quotes picked from "${post.title}" couldn't be matched to the article`, file: post.file };

  const photo = await fetchImage(originalImageUrl(post.image));
  const bandPic = !photo && post.band?.photo ? await fetchImage(originalImageUrl(post.band.photo)) : null;
  if (!photo && !bandPic) return { key, status: 'none', reason: `no usable picture for "${post.title}"`, file: post.file };

  const bandName = post.band?.name || json.band || post.labels.find(l => !INTERVIEW_LABEL.test(l) && !/^news$/i.test(l)) || '';
  const label = `INTERVIEW · ${bandName}`.slice(0, 40);
  const save = saver(key);
  const slides = [save(await photoCard({ label: 'INTERVIEW', photo: photo || bandPic, kicker: 'INTERVIEW OF THE MONTH', heading: bandName, sub: json.line || '' }))];
  const who = q => `${q.speaker}${q.role ? ` (${q.role.toLowerCase()})` : ''}${bandName && !flat(q.speaker).includes(flat(bandName)) ? `, ${bandName}` : ''}`;
  for (const [i, q] of quotes.entries()) slides.push(save(await quoteCard({ label, quote: q.text, who: who(q), n: i + 1, of: quotes.length })));
  const credit = post.sourceName ? `Originally published in Japanese on ${post.sourceName}. Translated by VK Chronicle.` : 'Translated by VK Chronicle.';
  slides.push(save(await noteCard({ label, kicker: 'READ THE FULL INTERVIEW', heading: 'vkchronicle.com', lines: ['Link in bio', credit] })));

  const handle = post.band?.instagram || null;
  const tags = uniqTags([bandName && tagFor(bandName), ...BASE_TAGS]).join(' ');
  const caption = `Interview of the month: ${bandName}${handle ? ` @${handle}` : ''}\n\n${json.line || post.title}\n\n` +
    quotes.map(q => `"${q.text}" (${who(q)})`).join('\n\n') +
    `\n\n${credit} Full interview at vkchronicle.com, link in bio.\n\n${tags}`;

  return {
    key, kind: 'interview-feature', status: 'ready', month: ym, file: post.file,
    title: `Interview of the month: ${post.title}`, url: post.url,
    caption: caption.slice(0, 2200), slides,
    slideTags: slides.map((_, i) => (i === 0 ? handle : null)),
    handles: handle ? [handle] : [],
    instagram: handle,
  };
}

// ─── Setlists of the month ────────────────────────────────────────────────────

function readSetlist(file) {
  const raw = readFileSync(path.join(siteRepo, '_setlists', file), 'utf8');
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return null;
  const [, fm, body] = m;
  const list = heading => {
    const part = body.split(new RegExp(`^## ${heading}\\s*$`, 'm'))[1];
    if (!part) return [];
    return part.split(/^## /m)[0].split('\n').map(l => l.match(/^\s*\d+\.\s+(.+?)\s*$/)?.[1]).filter(Boolean);
  };
  return {
    file,
    date: String(fmField(fm, 'date') || file.slice(0, 10)).slice(0, 10),
    band: fmField(fm, 'band'),
    venue: fmField(fm, 'venue'),
    tour: fmField(fm, 'tour'),
    sourceName: fmField(fm, 'source_name'),
    sourceUrl: fmField(fm, 'source_url'),
    songs: list('Setlist'),
    encore: list('Encore'),
    slug: file.replace(/\.md$/, ''),
  };
}

async function makeSetlists(ym, state) {
  const key = `setlists-${ym}`;
  const end = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1, SETLISTS_DAY));
  const from = new Date(end - SETLISTS_WINDOW_DAYS * 864e5).toISOString().slice(0, 10);
  const to = end.toISOString().slice(0, 10);
  const featured = new Set(Object.values(state.made || {}).flatMap(f => f.setlists || []));

  // How much we've covered each band in the past year: its stories on the site
  const bands = loadBands();
  const yearAgo = new Date(end - 365 * 864e5).toISOString().slice(0, 10);
  const stories = new Map();
  for (const p of loadPosts().filter(p => p.date >= yearAgo && p.date <= to)) {
    const keys = new Set(p.labels.map(nameKey));
    for (const b of bands) if ([...b.keys].some(k => keys.has(k))) stories.set(b.slug, (stories.get(b.slug) || 0) + 1);
  }
  const bandOf = name => bands.find(b => b.keys.has(nameKey(name))) || null;

  const all = readdirSync(path.join(siteRepo, '_setlists')).filter(f => f.endsWith('.md')).map(readSetlist)
    .filter(s => s && s.date >= from && s.date <= to && !featured.has(s.file) && s.songs.length + s.encore.length >= 5);
  const ranked = all.map(s => ({ ...s, page: bandOf(s.band) }))
    .map(s => ({ ...s, score: stories.get(s.page?.slug) || 0 }))
    .sort((a, b) => b.score - a.score || (b.songs.length + b.encore.length) - (a.songs.length + a.encore.length));
  const chosen = [];
  for (const s of ranked) if (!chosen.some(c => (c.page?.slug || c.band) === (s.page?.slug || s.band))) chosen.push(s);
  const pick = chosen.slice(0, SETLISTS_PICK);
  console.log(`  ${all.length} setlists from ${from} to ${to}; picked: ${pick.map(s => `${s.band} (${s.score} stories)`).join(', ')}`);
  if (pick.length < 2) return { key, status: 'none', reason: `only ${pick.length} setlist(s) from the past 5 weeks` };

  const label = 'SETLISTS OF THE MONTH';
  const save = saver(key);
  const showLine = s => [s.venue, longDate(s.date)].filter(Boolean).join('  ·  ');
  const slides = [save(await listCard({
    label, kicker: 'SETLISTS OF THE MONTH', heading: `${monthName(ym)} ${ym.slice(0, 4)}`,
    sub: `${pick.length} shows, every song in order`,
    items: pick.map(s => ({ date: shortDate(s.date), artist: s.band, title: clip(s.venue || s.tour || 'Live', 40) })),
    footer: 'Swipe for the setlists →',
  }))];
  const slideTags = [null];
  for (const s of pick) {
    const page = band(s.band);
    const photo = page?.photo ? await fetchImage(originalImageUrl(page.photo)) : null;
    const songs = [...s.songs.map((t, i) => ({ n: i + 1, title: t })), ...s.encore.map((t, i) => ({ n: i + 1, title: t, encore: true }))];
    slides.push(save(await setlistCard({
      label, photo, band: s.band, event: s.tour || '', details: showLine(s), songs,
      credit: s.sourceName ? `Setlist: ${s.sourceName}${/livefans/i.test(s.sourceName) ? '' : ' live report'}` : null,
    })));
    slideTags.push(page?.instagram || null);
  }

  const handles = [...new Set(slideTags.filter(Boolean))];
  const tags = uniqTags([...pick.map(s => tagFor(s.band)), '#setlist', ...BASE_TAGS]).join(' ');
  const lines = pick.map(s => {
    const h = band(s.band)?.instagram;
    return `${s.band}${h ? ` @${h}` : ''}: ${showLine(s)}${s.tour ? ` (${s.tour})` : ''}, ${s.songs.length + s.encore.length} songs`;
  });
  const credits = [...new Set(pick.map(s => s.sourceName).filter(Boolean))].join(', ');
  const caption = `Setlists of the month: ${pick.map(s => s.band).join(', ')}.\n\n${lines.join('\n')}\n\n` +
    `Setlists via ${credits}. Every setlist is at vkchronicle.com, link in bio.\n\n${tags}`;
  return {
    key, kind: 'setlists', status: 'ready', month: ym,
    title: `Setlists of the month: ${pick.map(s => s.band).join(', ')}`,
    url: `${SITE}/setlists/`,
    caption: caption.slice(0, 2200), slides, slideTags, handles,
    setlists: pick.map(s => s.file),
  };
}

// ─── What is due ──────────────────────────────────────────────────────────────

function dueNow(state, now = new Date()) {
  const due = [];
  const made = state.made || {};
  const ym = now.toISOString().slice(0, 7);
  const day = now.getUTCDate();
  const startedToday = now.getUTCHours() >= START_HOUR;
  // Interview: from the 12th, up to 3 days late
  if (!made[`interview-${ym}`] && day >= INTERVIEW_DAY && day <= INTERVIEW_DAY + LATE_DAYS && (day > INTERVIEW_DAY || startedToday)) due.push(['interview', ym]);
  // Setlists: from the 21st, up to 3 days late
  if (!made[`setlists-${ym}`] && day >= SETLISTS_DAY && day <= SETLISTS_DAY + LATE_DAYS && (day > SETLISTS_DAY || startedToday)) due.push(['setlists', ym]);
  // Releases: on the month's last day, or up to 3 days into the next month
  const last = lastDay(ym);
  if (!made[`releases-${ym}`] && day === last && startedToday) due.push(['releases', ym]);
  const prev = addMonths(ym, -1);
  if (!made[`releases-${prev}`] && day <= LATE_DAYS) due.push(['releases', prev]);
  return due;
}

async function telegram(text) {
  const token = process.env.INSTAGRAM_TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !process.env.TELEGRAM_CHAT_ID) return;
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text }),
    signal: AbortSignal.timeout(20000),
  }).catch(err => console.warn(`  → Telegram: ${err.message}`));
}

async function main() {
  const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : { made: {} };
  state.made ||= {};

  if (args.includes('--due')) {
    const due = dueNow(state);
    console.log(due.length ? `Due: ${due.map(d => d.join(' ')).join(', ')}` : 'Nothing due.');
    process.exit(due.length ? 0 : 1);
  }

  const make = argAfter('--make');
  const jobs = make ? [[make, argAfter(make) || new Date().toISOString().slice(0, 7)]] : dueNow(state);
  if (!jobs.length) { console.log('Nothing due.'); return; }

  for (const [kind, ym] of jobs) {
    console.log(`Making ${kind} for ${ym}...`);
    const feature = kind === 'releases' ? await makeReleases(ym) : kind === 'setlists' ? await makeSetlists(ym, state) : await makeInterview(ym, state);
    feature.madeAt = new Date().toISOString();
    if (DRY) { console.log(JSON.stringify(feature, null, 2)); continue; }
    state.made[feature.key] = feature;
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
    if (feature.status === 'ready') {
      console.log(`  ✓ ${feature.slides.length} cards made; instagram-poster sends them for approval once they're on GitHub`);
    } else {
      console.log(`  Nothing to post: ${feature.reason}`);
      const what = kind === 'releases' ? `"Out in ${monthName(ym)}"` : kind === 'setlists' ? `Setlists of the month (${monthName(ym)})` : `Interview of the month (${monthName(ym)})`;
      await telegram(`📸 ${what}: not made this month, ${feature.reason}.`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error('Fatal error:', err); process.exit(1); });
}
export { dueNow };
