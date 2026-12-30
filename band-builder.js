/**
 * band-builder.js — new band pages, proposed on Telegram, built on "ok".
 *
 * Runs after every news run:
 *   1. Reads replies to its proposals from the news bot (@Visualkeinewsbot).
 *   2. Builds the bands you said ok to: a page with a sourced bio
 *      (enrich-band.js), the newest story's picture, and the Instagram
 *      handle Wikidata lists. No sourced bio, no page.
 *   3. Keeps every page's `aliases:` up to date with the spellings our posts
 *      use, so the site can link posts and band pages.
 *   4. Proposes new bands: a post label with 2+ news stories in 90 days, no
 *      page yet, a Wikipedia article that calls it visual kei, and not the
 *      same Wikidata item as a page we have.
 *
 * Replies: "ok" or "skip" in reply to a proposal, or "ok B3", "skip B3 B4".
 * A skipped band is never proposed again.
 *
 * Usage:
 *   node band-builder.js              # the normal run
 *   node band-builder.js --dry        # print what it would do; no Telegram, no writes
 *   node band-builder.js --backfill   # one-off: wikidata, Japanese names and
 *                                     # Instagram handles for pages without them
 */

import 'dotenv/config';
import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'fs';
import Anthropic from '@anthropic-ai/sdk';
import { batchUpdateJekyll } from './lib/jekyll.js';
import { BANDS_DIR, nameKey, splitPage, fmValue, setFm, loadBands, loadPosts, wikidataFor } from './lib/bands.js';
import { fetchWikipedia, fetchJaWikipedia, enrichBand } from './enrich-band.js';

const DRY = process.argv.includes('--dry');
const BACKFILL = process.argv.includes('--backfill');
const STATE_FILE = 'band-candidates.json';
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN; // the news bot: Instagram approvals use their own bot
const TG_CHAT = process.env.TELEGRAM_CHAT_ID;
const MIN_STORIES = 2;
const WINDOW_DAYS = 90;
const MAX_PROPOSALS_PER_RUN = 5;
const RECHECK_DAYS = 60; // a label with no article is looked up again after this
const today = new Date().toLocaleDateString('en-CA');
const daysAgo = n => new Date(Date.now() - n * 864e5).toLocaleDateString('en-CA');

// Post labels that are topics, not acts
const TOPIC = /^(news|visual kei|japanese visual kei|j-?rock|rock|pop|metal|punk|tokyo|osaka|nagoya|japan|interviews?|reviews?|cover|collaboration|announcements?)$|release|live|tour|review|interview|digest|roundup|month|music video|\bmv\b|stream|anniversary|debut|disband|reunion|hiatus|event|concert|festival|project|community|tie-in|single|album|ep\b|rock\b|metal\b|news|chart|ranking|award|label|records?\b|music\b|video|setlist|lineup|member|solo|merch|birthday|vocalist|guitarist|drummer|bassist/i;

const loadState = () => existsSync(STATE_FILE)
  ? JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  : { offset: 0, nextNum: 0, candidates: {} };

async function tg(method, payload) {
  if (DRY || !TG_TOKEN || !TG_CHAT) return null;
  const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(15000),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`${method}: ${data.description}`);
  return data.result;
}
const say = (text, extra = {}) => tg('sendMessage', { chat_id: TG_CHAT, text, disable_web_page_preview: true, ...extra }).catch(e => console.warn(`  Telegram: ${e.message}`));

// ─── 1. Replies ──────────────────────────────────────────────────────────────

const OK = /^(ok|yes|y|build|add|approve|✅|👍)$/i;
const SKIP = /^(skip|no|n|✖️|❌)$/i;

async function readReplies(state) {
  if (DRY || !TG_TOKEN) return;
  const updates = await tg('getUpdates', { offset: state.offset, timeout: 0, allowed_updates: ['message'] });
  const proposed = () => Object.entries(state.candidates).filter(([, c]) => c.status === 'proposed');
  for (const u of updates || []) {
    state.offset = u.update_id + 1;
    const msg = u.message;
    if (!msg?.text || String(msg.chat?.id) !== String(TG_CHAT)) continue;
    const words = msg.text.trim().split(/[\s,]+/);
    const decisions = []; // [key, 'ok'|'skip']
    const replyTo = msg.reply_to_message?.message_id;
    const byReply = replyTo && proposed().find(([, c]) => c.messageId === replyTo);
    if (byReply && (OK.test(words[0]) || SKIP.test(words[0]))) {
      decisions.push([byReply[0], OK.test(words[0]) ? 'ok' : 'skip', words.some(w => /^noig$/i.test(w)) ? 'noig' : null]);
    } else {
      let action = null;
      for (const w of words) {
        if (/^noig$/i.test(w)) { const last = decisions[decisions.length - 1]; if (last) last[2] = 'noig'; }
        else if (OK.test(w)) action = 'ok';
        else if (SKIP.test(w)) action = 'skip';
        else if (action && /^#?b?\d+$/i.test(w)) {
          const num = Number(w.replace(/\D/g, ''));
          const hit = proposed().find(([, c]) => c.num === num);
          if (hit) decisions.push([hit[0], action]);
        }
      }
      // A bare "ok"/"skip" with only one band waiting
      if (!decisions.length && action && words.length === 1 && proposed().length === 1) decisions.push([proposed()[0][0], action]);
    }
    if (!decisions.length) {
      if (proposed().length) await say(`Band pages waiting: ${proposed().map(([, c]) => `B${c.num} ${c.name}`).join(', ')}\nReply "ok B${proposed()[0][1].num}" or "skip B${proposed()[0][1].num}" (several numbers are fine), or reply ok/skip to a proposal.`);
      continue;
    }
    for (const [key, action, flag] of decisions) {
      if (flag === 'noig') state.candidates[key].instagram = null;
      state.candidates[key].status = action === 'ok' ? 'approved' : 'skipped';
      state.candidates[key].decided = today;
    }
    await say(decisions.map(([k, a]) => `${a === 'ok' ? '✅ Building' : '✖️ Skipped'}: ${state.candidates[k].name}`).join('\n') +
      (decisions.some(([, a]) => a === 'ok') ? '\nThe page goes up within the hour if a sourced bio can be written.' : ''));
  }
}

// ─── 2. Build ────────────────────────────────────────────────────────────────

// Post images are stored wrapped in the image proxy; band pages wrap their
// photo themselves, so store the original (a double wrap doesn't load)
function unproxied(u) {
  try {
    const x = new URL(u);
    if (x.hostname !== 'images.weserv.nl' || !x.searchParams.get('url')) return u;
    const inner = x.searchParams.get('url').replace(/^ssl:/, '');
    return /^https?:\/\//.test(inner) ? inner : `https://${inner}`;
  } catch { return u; }
}

const slugFor = s => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

async function build(anthropic, c, posts, written) {
  const slug = slugFor(c.name) || slugFor(c.en || '');
  if (!slug) return 'no usable page name';
  const file = `${slug}.md`;
  if (existsSync(`${BANDS_DIR}/${file}`)) return `a page called ${slug} already exists`;
  // Newest story's picture (never a vk.gy one: it blocks our proxy)
  const photo = unproxied(posts.find(p => p.labels.some(l => nameKey(l) === nameKey(c.name)) && p.image && !/vk\.gy/i.test(decodeURIComponent(p.image)))?.image || '') || null;
  const aliases = [...new Set([c.name, ...(c.labels || []), c.jaName].filter(Boolean))];
  const lines = [
    'layout: band', `name: ${JSON.stringify(c.name)}`, `title: ${JSON.stringify(c.name)}`,
    `aliases: ${JSON.stringify(aliases)}`,
    c.qid && `wikidata: ${JSON.stringify(c.qid)}`,
    c.en && `wikipedia: ${JSON.stringify(c.en)}`,
    c.ja && `ja_wikipedia: ${JSON.stringify(c.ja)}`,
    c.instagram && `instagram: ${JSON.stringify(c.instagram)}`,
    photo && `photo: ${JSON.stringify(photo)}`,
    'tags: ["visual kei"]',
    `cdjapan_url: ${JSON.stringify(`https://www.cdjapan.co.jp/searches?term.artist_name_search=${encodeURIComponent(c.name)}&genre=JPOP&subgenre_id=VK`)}`,
    `added: ${JSON.stringify(today)}`,
  ].filter(Boolean);
  writeFileSync(`${BANDS_DIR}/${file}`, `---\n${lines.join('\n')}\n---\n`);
  await enrichBand(anthropic, file, {});
  const raw = readFileSync(`${BANDS_DIR}/${file}`, 'utf8');
  if (!fmValue(splitPage(raw).fm, 'bio_sources')) { unlinkSync(`${BANDS_DIR}/${file}`); return 'the sources were too thin for a bio'; }
  written.set(file, raw);
  c.slug = slug;
  return null;
}

// ─── 3. Aliases ──────────────────────────────────────────────────────────────

function syncAliases(bands, posts, written) {
  const byKey = new Map();
  for (const b of bands) for (const k of b.keys) byKey.set(k, b);
  for (const b of bands) {
    const matched = posts.flatMap(p => p.labels.filter(l => byKey.get(nameKey(l)) === b));
    const next = [...new Set([...b.aliases, b.name, ...matched])];
    if (next.length === b.aliases.length) continue; // nothing new
    const raw = written.get(b.file) || b.raw;
    const { fm, body } = splitPage(raw);
    written.set(b.file, `---\n${setFm(fm, 'aliases', next).trimEnd()}\n---\n${body}`);
    b.aliases = next;
  }
}

// ─── 4. Candidates ───────────────────────────────────────────────────────────

async function lookUp(name, bands) {
  const en = await fetchWikipedia(name);
  const ja = await fetchJaWikipedia(name, en?.title);
  if (!en && !ja) return { reason: 'no Wikipedia article' };
  if (!/visual kei|ヴィジュアル系|ビジュアル系/i.test(`${en?.text || ''} ${ja?.text || ''}`)) return { reason: "Wikipedia doesn't call it visual kei" };
  // The article must be the band's own: "GOTCHAROCKA" redirects to its
  // guitarist's page, which is not enough for a band page
  const own = t => t && nameKey(t) === nameKey(name);
  // ...unless the article is a solo artist's, under the name they perform as
  // (T.M.Revolution is Takanori Nishikawa's stage name)
  const lead = `${en?.text || ''}`.slice(0, 600).toLowerCase();
  const esc = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stageName = lead.includes(name.toLowerCase()) &&
    new RegExp(`(stage name|professionally known|better known|known by (his|her|the) (stage )?name|(one-man|solo)[a-z -]{0,20}project|performs? (as|under)|under the (stage )?name)[^.]{0,80}${esc}|${esc}[^.]{0,60}(stage name|solo project)`).test(lead);
  if (!own(en?.title) && !own(ja?.title) && !stageName) return { reason: `Wikipedia only has ${[en?.title, ja?.title].filter(Boolean).join(' / ')}, not a page of its own` };
  const wd = await wikidataFor({ enTitle: en?.title, jaTitle: ja?.title, name });
  const jaName = ja?.title?.replace(/\s*[(（][^)）]*[)）]\s*$/, '') || wd.jaLabel || null;
  const same = bands.find(b => (wd.qid && b.wikidata === wd.qid) || [en?.title, jaName, wd.jaLabel].some(t => t && b.keys.has(nameKey(t))));
  if (same) return { reason: `same band as the ${same.name} page`, sameAs: same.file };
  return { ok: true, en: en?.title || null, ja: ja?.title || null, qid: wd.qid, instagram: wd.instagram, instagramSource: wd.instagramSource, jaName };
}

async function findCandidates(state, bands, posts, written) {
  const known = new Set(bands.flatMap(b => [...b.keys]));
  const counts = new Map(); // key → { name, labels:Set, stories }
  for (const p of posts) {
    if (p.date < daysAgo(WINDOW_DAYS) || !p.labels.includes('News')) continue;
    for (const l of p.labels) {
      const k = nameKey(l);
      if (!k || TOPIC.test(l) || known.has(k)) continue;
      const e = counts.get(k) || { name: l, labels: new Set(), stories: 0 };
      e.labels.add(l); e.stories++; counts.set(k, e);
    }
  }
  let proposed = 0;
  for (const [key, e] of [...counts].sort((a, b) => b[1].stories - a[1].stories)) {
    if (e.stories < MIN_STORIES || proposed >= MAX_PROPOSALS_PER_RUN) continue;
    const prev = state.candidates[key];
    // A proposal Telegram never delivered is made again
    const unsent = prev?.status === 'proposed' && !prev.messageId;
    if (prev && !unsent && (prev.status !== 'rejected' || prev.checked > daysAgo(RECHECK_DAYS))) continue;
    console.log(`  Checking ${e.name} (${e.stories} stories)…`);
    const r = await lookUp(e.name, bands);
    if (!r.ok) {
      console.log(`    not proposed: ${r.reason}`);
      state.candidates[key] = { name: e.name, status: 'rejected', reason: r.reason, checked: today };
      // A spelling of a band we have: it becomes one of that page's aliases
      if (r.sameAs) {
        const b = bands.find(x => x.file === r.sameAs);
        b.aliases = [...new Set([...b.aliases, ...e.labels])];
        const { fm, body } = splitPage(written.get(b.file) || b.raw);
        written.set(b.file, `---\n${setFm(fm, 'aliases', b.aliases).trimEnd()}\n---\n${body}`);
      }
      continue;
    }
    const c = { name: e.name, labels: [...e.labels], stories: e.stories, ...r, status: 'proposed', checked: today, num: prev?.num || ++state.nextNum };
    const text = `🎸 New band page? B${c.num}: ${c.name}\n` +
      `${c.stories} news stories in the last ${WINDOW_DAYS} days\n` +
      `Wikipedia: ${[c.en && `${c.en} (English)`, c.ja && `${c.ja} (Japanese)`].filter(Boolean).join(', ')}\n` +
      `Instagram: ${c.instagram ? `@${c.instagram} (linked from ${c.instagramSource || 'its sources'}: check it's the band's own account)` : 'none listed'}\n\n` +
      `Reply ok or skip to this message, or send "ok B${c.num}" / "skip B${c.num}".` +
      (c.instagram ? `\n"ok B${c.num} noig" builds it without the Instagram handle.` : '');
    console.log(`  Proposing B${c.num} ${c.name}`);
    const sent = await say(text);
    c.messageId = sent?.message_id || null;
    state.candidates[key] = c;
    proposed++;
  }
}

// ─── One-off backfill ────────────────────────────────────────────────────────

async function backfill(bands, written) {
  for (const b of bands) {
    if (b.wikidata) continue;
    const { fm, body } = splitPage(written.get(b.file) || b.raw);
    const en = await fetchWikipedia(b.name, fmValue(fm, 'wikipedia'));
    const ja = await fetchJaWikipedia(b.name, en?.title, fmValue(fm, 'ja_wikipedia'));
    const wd = await wikidataFor({ enTitle: en?.title, jaTitle: ja?.title, name: b.name });
    console.log(`  ${b.name}: ${wd.qid || 'no Wikidata'}${ja ? `, ${ja.title}` : ''}${wd.instagram ? `, @${wd.instagram}` : ''}`);
    if (!wd.qid) continue;
    let next = setFm(fm, 'wikidata', wd.qid);
    const jaName = ja?.title?.replace(/\s*[(（][^)）]*[)）]\s*$/, '');
    b.aliases = [...new Set([b.name, ...b.aliases, jaName, wd.jaLabel].filter(Boolean))];
    next = setFm(next, 'aliases', b.aliases);
    // Handles are not added here, only listed for a person to check
    if (wd.instagram && !fmValue(fm, 'instagram')) console.log(`    Instagram found (${wd.instagramSource}), not added: @${wd.instagram}`);
    written.set(b.file, `---\n${next.trimEnd()}\n---\n${body}`);
    b.wikidata = wd.qid;
    await new Promise(r => setTimeout(r, 1500));
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const state = loadState();
  const bands = loadBands();
  const posts = loadPosts();
  const written = new Map(); // file → new content
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  if (BACKFILL) {
    await backfill(bands, written);
  } else {
    await readReplies(state);
    const built = [];
    for (const [key, c] of Object.entries(state.candidates).filter(([, c]) => c.status === 'approved')) {
      console.log(`  Building ${c.name}…`);
      const failed = DRY ? null : await build(anthropic, c, posts, written);
      c.status = failed ? 'failed' : 'built';
      c.reason = failed || undefined;
      if (!DRY) await say(failed ? `⚠ No page for ${c.name}: ${failed}.` : `✅ ${c.name} page built. It goes live when the site next rebuilds (about 10 minutes): https://vkchronicle.com/bands/${c.slug}/`);
      if (!failed) built.push(key);
    }
    // New pages count as bands from here on
    const all = built.length ? loadBands() : bands;
    syncAliases(all, posts, written);
    await findCandidates(state, all, posts, written);
  }

  console.log(`\n${written.size} band page(s) to save`);
  if (DRY) { for (const f of written.keys()) console.log(`  would save ${f}`); return; }
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
  if (written.size) {
    batchUpdateJekyll([...written].map(([f, content]) => ({ filePath: `_bands/${f}`, content })), '_bands',
      BACKFILL ? 'Band profiles: Wikidata IDs, Japanese names and Instagram handles' : 'Band profiles: new pages and aliases');
  }
}

// Telegram or Wikipedia out of reach for a moment: skip quietly, the next hour carries on
const unreachable = err => err?.name === 'TimeoutError' || err?.name === 'AbortError' ||
  /fetch failed|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up/i.test(`${err?.message} ${err?.cause?.code} ${err?.cause?.message}`);

main().catch(err => {
  if (unreachable(err)) { console.warn(`Skipped this run: couldn't reach a service (${err.cause?.code || err.message})`); process.exit(0); }
  console.error('Fatal:', err.message); process.exit(1);
});
