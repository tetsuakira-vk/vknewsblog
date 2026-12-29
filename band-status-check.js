/**
 * band-status-check.js — once a year: has a band split up, paused or come back?
 *
 * A band's bio is written once (enrich-band.js) and never rewritten. This is
 * the only thing that touches it afterwards, and it only ever adds: when a
 * source says the band has broken up, gone on hiatus or returned since the
 * bio was written, it adds one short dated paragraph at the end and sets
 * `status`. New releases, tours and the like are left out on purpose.
 *
 * Kept light: per band, one Wikipedia look-up plus our own news since the
 * bio was written, and an AI call only when one of them mentions a break-up,
 * hiatus or return.
 *
 * Usage:
 *   node band-status-check.js            # all bands with a sourced bio
 *   node band-status-check.js dimlim     # one band
 *   node band-status-check.js --dry      # print what it would add, write nothing
 */

import 'dotenv/config';
import { readdirSync, readFileSync } from 'fs';
import Anthropic from '@anthropic-ai/sdk';
import { siteRepo } from './lib/paths.js';
import { batchUpdateJekyll } from './lib/jekyll.js';
import {
  fetchWikipedia, fetchJaWikipedia, ownStories,
  parseFrontMatter, getFmField, setFmField, reassemble,
} from './enrich-band.js';

const DRY = process.argv.includes('--dry');
const ONLY = process.argv.slice(2).find(a => !a.startsWith('--'));
const BANDS_DIR = `${siteRepo}/_bands`;
const DELAY_MS = 3000;
const today = new Date().toLocaleDateString('en-CA');

// Words that a break-up, a hiatus or a return show up as
const CHANGE_WORDS = /解散|活動休止|活動終了|無期限|再結成|活動再開|復活|disband|split up|broke up|break-up|breakup|hiatus|on hold|reunit|re-?form|final (show|live|concert)|last live|farewell/i;

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8000),
    });
  } catch { /* a missed message never stops the check */ }
}

async function askForChange(anthropic, name, status, written, bio, sources) {
  const prompt = `This is the profile bio of the Japanese visual kei act "${name}" on VKChronicle.com, written on ${written}. Its listed status is "${status || 'unknown'}". Today is ${today}.

BIO:
${bio}

SOURCES:
${sources}

Has the act broken up, gone on hiatus, or come back from a break-up or hiatus, in a way the bio does not already say? Count only those three kinds of change, and only if the sources clearly state it. Ignore releases, tours, shows, member changes and everything else.

Reply with JSON only:
- No such change: {"change": null}
- A change: {"change": "disbanded" | "paused" | "active", "text": "One or two plain sentences to add at the end of the bio, saying what happened and when, using only facts from the sources."}`;

  const msg = await anthropic.messages.create({
    model: 'claude-sonnet-5-5',
    max_tokens: 1000,
    messages: [{ role: 'user', content: prompt }],
  });
  const raw = (msg.content.find(b => b.type === 'text')?.text || '').trim();
  try {
    const out = JSON.parse(raw.match(/\{[^{}]*\}(?![\s\S]*\{)/)?.[0] || raw); // the last {...} in the answer
    if (!['disbanded', 'paused', 'active'].includes(out.change) || !out.text?.trim()) return null;
    return { status: out.change, text: out.text.trim() };
  } catch {
    console.log(`  Unreadable answer, skipped: ${raw.slice(0, 120)}`);
    return null;
  }
}

async function checkBand(anthropic, file) {
  const slug = file.replace(/\.md$/, '');
  const raw = readFileSync(`${BANDS_DIR}/${file}`, 'utf8');
  const { fm, body } = parseFrontMatter(raw);
  if (!getFmField(fm, 'bio_sources')) return null; // no checked bio: nothing to add to

  const name = getFmField(fm, 'name') || slug;
  const status = getFmField(fm, 'status');
  const written = getFmField(fm, 'bio_updated') || getFmField(fm, 'bio_written') || '2026-12-29';
  console.log(`\n── ${name} (${status || 'no status'}, bio from ${written}) ──`);

  // Our own news since the bio was written
  const news = ownStories(name, slug).filter(s => s.slice(0, 10) > written);
  // Wikipedia: the start of the article, where a break-up or hiatus is stated
  const en = await fetchWikipedia(name, getFmField(fm, 'wikipedia'));
  const ja = await fetchJaWikipedia(name, en?.title, getFmField(fm, 'ja_wikipedia'));
  const parts = [
    news.length && `VK CHRONICLE NEWS SINCE ${written}:\n${news.join('\n')}`,
    en?.text && `ENGLISH WIKIPEDIA (opening):\n${en.text.slice(0, 2500)}`,
    ja?.text && `JAPANESE WIKIPEDIA (opening):\n${ja.text.slice(0, 2500)}`,
  ].filter(Boolean);
  const sources = parts.join('\n\n');
  if (!CHANGE_WORDS.test(sources)) { console.log('  Nothing about a break-up, hiatus or return'); return null; }

  const change = await askForChange(anthropic, name, status, written, body.trim(), sources);
  if (!change) { console.log('  No change the bio is missing'); return null; }

  console.log(`  ${status} → ${change.status}: ${change.text}`);
  let newFm = setFmField(fm, 'status', change.status);
  newFm = setFmField(newFm, 'bio_updated', today);
  // Only ever add: the written bio stays exactly as it is
  const content = reassemble(newFm, `${body.trimEnd()}\n\n${change.text}\n`);
  return { slug, name, from: status, to: change.status, text: change.text, filePath: `_bands/${file}`, content };
}

async function main() {
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const files = readdirSync(BANDS_DIR).filter(f => f.endsWith('.md') && (!ONLY || f === `${ONLY}.md`)).sort();
  const changes = [];
  for (const file of files) {
    try {
      const c = await checkBand(anthropic, file);
      if (c) changes.push(c);
    } catch (err) { console.log(`  ✗ ${file}: ${err.message}`); }
    await new Promise(r => setTimeout(r, DELAY_MS));
  }

  console.log(`\n${changes.length} band(s) changed`);
  if (DRY || !changes.length) return;
  batchUpdateJekyll(changes, changes.map(c => `"${c.filePath}"`).join(' '),
    `Band profiles: yearly status check (${changes.length} updated)`);
  await sendTelegram(`Yearly band check: ${changes.length} band page(s) updated\n\n` +
    changes.map(c => `${c.name}: ${c.from || '?'} → ${c.to}\n${c.text}\nhttps://vkchronicle.com/bands/${c.slug}/`).join('\n\n'));
}

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
