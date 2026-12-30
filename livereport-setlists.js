/**
 * livereport-setlists.js
 * Setlists from Japanese music press live reports (barks.jp and SPICE), for the
 * bands that have a profile on the site. LiveFans turns GitHub's machines away,
 * so this replaces it for shows the press covers.
 *
 * For each live report about one of our bands:
 *   1. find the setlist heading in the article (■セットリスト, SET LIST, ...)
 *   2. Claude reads the list: date, venue, event, each act's songs and encore
 *   3. the code checks every song title, the venue and the date against the
 *      article word for word, and drops anything it can't find
 *   4. a page in _setlists for each of our bands on the bill, crediting and
 *      linking the report
 * Reports that only link a Spotify/Apple playlist are skipped: there is no list
 * to check. natalie.mu is not a source: it answers scripts with a bot check.
 *
 * Usage:
 *   node livereport-setlists.js                 # last 8 feed pages (~3 days of barks)
 *   node livereport-setlists.js --pages 40      # look further back
 *   node livereport-setlists.js --dry           # show what it would write; writes nothing
 *
 * Needs ANTHROPIC_API_KEY. State: posted-livereport-setlists.json (owned by this script).
 */
import 'dotenv/config';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { execSync } from 'child_process';
import path from 'path';
import { pathToFileURL } from 'url';
import Anthropic from '@anthropic-ai/sdk';
import * as cheerio from 'cheerio';
import { siteRepo } from './lib/paths.js';
import { pushWithRebase } from './lib/jekyll.js';
import { loadBands } from './lib/bands.js';

const args = process.argv.slice(2);
const DRY = args.includes('--dry');
const PAGES = args.includes('--pages') ? Number(args[args.indexOf('--pages') + 1]) : 8;
// SPICE lists about 20 reports a page, roughly 5 days' worth
const SPICE_PAGES = Math.max(2, Math.round(PAGES / 3));
const TRACKING = 'posted-livereport-setlists.json';
const SETLISTS_DIR = path.join(siteRepo, '_setlists');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MIN_SONGS = 5;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const decode = s => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ');
const toText = html => decode(html.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, ''))
  .replace(/[\u200B-\u200D\u2060\uFEFF\uFE0E\uFE0F]/g, '') // invisible characters (barks puts them after track numbers, SPICE inside dates)
  .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
// For word-for-word checks: same characters, ignoring width, quote marks and spacing
const flat = s => String(s || '').normalize('NFKC').replace(/[「」『』“”"]/g, '').replace(/\s+/g, '').toLowerCase();

// ─── Our bands, matched as whole names ────────────────────────────────────────

let bandIndex;
function bandsIn(text) {
  if (!bandIndex) {
    bandIndex = [];
    for (const b of loadBands()) {
      for (const n of new Set([b.name, ...(b.aliases || [])].filter(Boolean))) {
        const name = n.normalize('NFKC');
        if (name.length < 2) continue;
        const re = new RegExp(`(?<![A-Za-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`, /[a-z]/i.test(name) ? 'i' : '');
        bandIndex.push({ band: b, name, re });
      }
    }
    bandIndex.sort((a, b) => b.name.length - a.name.length);
  }
  const t = String(text).normalize('NFKC');
  const found = new Map();
  for (const { band, re } of bandIndex) if (!found.has(band.slug) && re.test(t)) found.set(band.slug, band);
  return [...found.values()];
}

// ─── barks.jp ─────────────────────────────────────────────────────────────────

async function barksReports() {
  const out = [];
  for (let p = 1; p <= PAGES; p++) {
    const url = p === 1 ? 'https://barks.jp/feed/' : `https://barks.jp/feed/?paged=${p}`;
    let xml;
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
      if (!res.ok) break;
      xml = await res.text();
    } catch (err) { console.warn(`  ! barks page ${p}: ${err.message}`); break; }
    const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => m[1]);
    if (!items.length) break;
    for (const it of items) {
      const title = toText(it.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '').trim();
      if (!/ライ[ブヴ]レポ|ライブ・?レポート/.test(title)) continue;
      out.push({
        source: 'barks.jp',
        url: (it.match(/<link>([\s\S]*?)<\/link>/)?.[1] || '').trim(),
        title,
        published: new Date(it.match(/<pubDate>(.*?)<\/pubDate>/)?.[1] || Date.now()).toISOString(),
        text: toText(it.match(/<content:encoded>([\s\S]*?)<\/content:encoded>/)?.[1] || '').replace(/The post [\s\S]*$/, ''),
      });
    }
    await sleep(700);
  }
  return out;
}

// ─── SPICE (spice.eplus.jp) ───────────────────────────────────────────────────

// Its report listing, then the full page of each report about one of our bands
async function spiceReports() {
  const out = [];
  const seen = new Set();
  for (let p = 1; p <= SPICE_PAGES; p++) {
    const url = p === 1 ? 'https://spice.eplus.jp/articles/reports' : `https://spice.eplus.jp/articles/reports?p=${p}`;
    let html;
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
      if (!res.ok) break;
      html = await res.text();
    } catch (err) { console.warn(`  ! SPICE page ${p}: ${err.message}`); break; }
    const links = [...html.matchAll(/href="\/articles\/(\d+)"[^>]*>([\s\S]*?)<\/a>/g)]
      .map(m => ({ id: m[1], text: m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() }))
      .filter(l => l.text && !seen.has(l.id) && seen.add(l.id));
    if (!links.length) break;
    for (const l of links) {
      if (!bandsIn(l.text).length) continue;
      try {
        const res = await fetch(`https://spice.eplus.jp/articles/${l.id}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
        if (!res.ok) continue;
        const $ = cheerio.load(await res.text());
        const title = $('h1').first().text().trim() || l.text;
        const body = $('.article-detail').first();
        body.find('script, style').remove();
        const day = l.text.match(/(20\d\d)\.(\d{1,2})\.(\d{1,2})/);
        out.push({
          source: 'SPICE',
          url: `https://spice.eplus.jp/articles/${l.id}`,
          title,
          published: day ? new Date(Date.UTC(day[1], day[2] - 1, day[3])).toISOString() : new Date().toISOString(),
          text: toText(body.html() || ''),
        });
      } catch (err) { console.warn(`  ! SPICE ${l.id}: ${err.message}`); }
      await sleep(700);
    }
    await sleep(700);
  }
  return out;
}

// ─── Finding and reading the setlist ──────────────────────────────────────────

// The setlist block: from a heading line to the links/footer that follow it
function setlistSection(text) {
  const heading = /^[ \t]*[■◆●▼◇★☆【\[〈＜<]?[ \t]*(?:セットリスト|セトリ|SET ?LIST|SETLIST).{0,80}$/gim; // a short heading line, not prose that mentions the setlist
  const starts = [...text.matchAll(heading)].map(m => m.index);
  if (!starts.length) return null;
  const start = starts[0];
  const rest = text.slice(start, start + 4000);
  const end = rest.search(/\n[ \t]*(?:関連リンク|関連記事|リリース情報|ライ[ブヴ]情報|ツアー情報|公演情報|◆.*オフィシャル|▼.*(?:チケット|詳細))/);
  return rest.slice(0, end > 0 ? end : rest.length).trim();
}

const PLAYLIST = /open\.spotify\.com|music\.apple\.com|music\.amazon|youtube\.com\/playlist|プレイリスト/i;

async function readSetlist(anthropic, report, section) {
  const msg = await anthropic.messages.create({
    model: 'claude-sonnet-5-5',
    max_tokens: 3000,
    messages: [{
      role: 'user',
      content: `This is the setlist block at the end of a Japanese live report from ${report.source}, plus the start of the report. Read it into JSON.

Rules:
- Song titles exactly as written in the setlist block, without the 「」 or 『』 around them. Keep their language and spelling.
- Leave out non-songs: SE, MC, -MC-, intro/outro tapes, solos, SESSION headings, "ENCORE" headings.
- If several acts played (a two-man or event), list each act separately with the act's name as written.
- "encore": songs after an encore heading (EN, ENCORE, アンコール, W EN, etc.), in order. Otherwise [].
- date: the show's date as YYYY-MM-DD, only if the article states it. venue: the venue name as written. event: the tour or event name as written. Use "" when not stated.
- If the block has no song list (for example it only links a playlist), return {"acts": []}.

Return JSON only: {"date": "", "venue": "", "event": "", "acts": [{"name": "", "songs": [], "encore": []}]}

Headline: ${report.title}

Start of the report:
${report.text.slice(0, 1500)}

Setlist block:
${section}`,
    }],
  });
  const raw = msg.content.find(b => b.type === 'text')?.text || '';
  return JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] || '{"acts":[]}');
}

// Everything kept must be in the article as written
function checked(parsed, report, section) {
  const all = flat(report.text);
  const problems = [];
  // Each song must be a whole line of the setlist (after its number, if any),
  // so one song is never split in two or two joined into one
  const lines = section.split('\n').map(l => flat(l.replace(/^[ \t]*(?:M-?\d{1,2}|EN-?\d{1,2}|E-?\d{1,2}|\d{1,2})[.．:：)）\s-]*/i, '')
    .replace(/[\s]*[※＊*].*$/, ''))).filter(Boolean);
  const keep = list => (list || []).map(s => String(s).replace(/^[「『]|[」』]$/g, '').trim()).filter(s => {
    const ok = s && lines.includes(flat(s));
    if (!ok) problems.push(`song isn't a line of the setlist as written: ${s}`);
    return ok;
  });
  const acts = (parsed.acts || []).map(a => ({ name: a.name, songs: keep(a.songs), encore: keep(a.encore) }));
  let date = /^\d{4}-\d{2}-\d{2}$/.test(parsed.date || '') ? parsed.date : '';
  if (date) {
    const [y, m, d] = date.split('-').map(Number);
    const forms = [`${m}月${d}日`, `${y}.${m}.${d}`, `${y}.${String(m).padStart(2, '0')}.${String(d).padStart(2, '0')}`, `${y}/${m}/${d}`, `${m}/${d}`].map(flat);
    if (!forms.some(f => all.includes(f))) { problems.push(`date ${date} not in the article`); date = ''; }
  }
  const venue = parsed.venue && all.includes(flat(parsed.venue)) ? parsed.venue.trim() : '';
  if (parsed.venue && !venue) problems.push(`venue not in the article: ${parsed.venue}`);
  const event = parsed.event && all.includes(flat(parsed.event)) ? parsed.event.trim() : '';
  return { date, venue, event, acts, problems };
}

// ─── Writing ──────────────────────────────────────────────────────────────────

const slugify = s => s.normalize('NFKC').toLowerCase().replace(/[^\w\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
const yamlSafe = s => String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');

function pageFor(band, show, act, report) {
  const [y, m, d] = show.date.split('-').map(Number);
  const dateEn = `${MONTHS_EN[m - 1]} ${d}, ${y}`;
  const venue = show.venue || 'Live';
  const total = act.songs.length + act.encore.length;
  const filename = `${show.date}-${slugify(`${band.slug}-setlist-${venue}`) || `${band.slug}-setlist`}.md`;
  const list = act.songs.map((s, i) => `${i + 1}. ${s}`).join('\n');
  const encore = act.encore.length ? `\n## Encore\n\n${act.encore.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n` : '';
  const content = `---
layout: post
title: "${yamlSafe(`${band.name} Setlist — ${venue} (${dateEn})`)}"
date: ${show.date}
labels: [Setlists, "${yamlSafe(band.name)}"]
band: "${yamlSafe(band.name)}"
venue: "${yamlSafe(show.venue)}"
tour: "${yamlSafe(show.event)}"
song_count: ${total}
source_url: ${report.url}
source_name: ${report.source}
---

${show.event ? `**Tour/Event:** ${show.event}  \n` : ''}**Venue:** ${show.venue || '—'}
**Date:** ${dateEn}
**Songs:** ${total}${act.encore.length ? ` (including ${act.encore.length}-song encore)` : ''}

## Setlist

${list}
${encore}
*Setlist from the live report on [${report.source}](${report.url}) (in Japanese), where you can read the full review of the show.*
`;
  return { filename, content };
}

// The same band on the same day is already on the site (from LiveFans or an earlier report)
const alreadyHave = (band, date) => {
  try {
    return execSync(`ls "${SETLISTS_DIR}"`, { encoding: 'utf8' }).split('\n').some(f => f.startsWith(`${date}-${band.slug}-setlist`));
  } catch { return false; }
};

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const tracking = existsSync(TRACKING) ? JSON.parse(readFileSync(TRACKING, 'utf8')) : {};
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  console.log(`Reading live reports: barks.jp (${PAGES} feed pages), SPICE (${SPICE_PAGES} pages)...`);
  const barks = await barksReports();
  const spice = await spiceReports();
  const reports = [...barks, ...spice];
  console.log(`  ${barks.length} barks live reports, ${spice.length} SPICE reports about our bands`);

  const written = [];
  for (const report of reports) {
    if (tracking[report.url]) continue;
    const bands = bandsIn(report.title);
    if (!bands.length) continue;
    const note = reason => { console.log(`  – ${report.title.slice(0, 60)}: ${reason}`); if (!DRY) tracking[report.url] = { checked: new Date().toISOString(), result: reason }; };
    const section = setlistSection(report.text);
    if (!section) { note('no setlist in the report'); continue; }
    if (PLAYLIST.test(section) && section.split('\n').filter(l => l.trim()).length < 6) { note('setlist is only a playlist link'); continue; }

    let show;
    try { show = checked(await readSetlist(anthropic, report, section), report, section); }
    catch (err) { console.warn(`  ! ${report.title.slice(0, 60)}: ${err.message}`); continue; }
    for (const p of show.problems) console.log(`    left out: ${p}`);
    if (!show.date) { note('the show date isn\'t in the article'); continue; }

    let made = 0;
    for (const act of show.acts) {
      const band = bandsIn(act.name)[0];
      if (!band) continue;
      if (act.songs.length + act.encore.length < MIN_SONGS) { console.log(`    ${act.name}: only ${act.songs.length + act.encore.length} songs checked, not posted`); continue; }
      if (alreadyHave(band, show.date)) { console.log(`    ${band.name} ${show.date}: already on the site`); continue; }
      // The name as the report writes it ("DEZERT"), which our band page's aliases match
      const page = pageFor({ ...band, name: act.name.trim() || band.name }, show, act, report);
      made++;
      if (DRY) { console.log(`\n── ${page.filename}\n${page.content}`); continue; }
      writeFileSync(path.join(SETLISTS_DIR, page.filename), page.content);
      written.push(page.filename);
      console.log(`  ✓ ${page.filename}`);
    }
    if (!made) note('no setlist of one of our bands with enough checked songs');
    else if (!DRY) tracking[report.url] = { checked: new Date().toISOString(), result: `${made} setlist(s)` };
  }

  if (DRY) { console.log('\nDry run: nothing written.'); return; }
  writeFileSync(TRACKING, JSON.stringify(tracking, null, 2) + '\n');
  if (written.length) {
    execSync(`git -C "${siteRepo}" add ${written.map(f => `"_setlists/${f}"`).join(' ')}`);
    execSync(`git -C "${siteRepo}" commit -m "Add ${written.length} setlist(s) from live reports"`);
    pushWithRebase();
  }
  console.log(`Done. ${written.length} setlist(s) published.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error('Fatal:', err); process.exit(1); });
}
