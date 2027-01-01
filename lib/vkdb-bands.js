/**
 * The band directory on vkdb.jp (https://vkdb.jp/units), kept in
 * vkdb-bands.json so the news filter knows thousands of visual kei names
 * without anyone typing them in. Refreshed once a week; if vkdb can't be
 * reached, or the pages come back looking wrong, the old copy stays.
 */
import { readFileSync, writeFileSync, existsSync } from 'fs';

const FILE = './vkdb-bands.json';
const MAX_AGE_DAYS = 7;
const MAX_PAGES = 150;   // about 61 today; a guard against looping forever
const MIN_BANDS = 1000;  // fewer than this means the page layout changed
const UA = 'Mozilla/5.0 (compatible; VKNewsBot/1.0; +https://vkchronicle.com)';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const decode = s => s.replace(/&amp;/g, '&').replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();

// Each band is a card: <a class="group block ..." href="/slug"> name, reading, type, years </a>
export function parseUnitsPage(html) {
  const bands = [];
  const cards = html.matchAll(/<a class="group block[^>]*href="\/([a-z0-9-]+)">([\s\S]*?)<\/a>/g);
  for (const [, slug, body] of cards) {
    const text = [...body.replace(/<svg[\s\S]*?<\/svg>/g, '').matchAll(/>([^<>]+)</g)]
      .map(m => decode(m[1])).filter(Boolean);
    const [name, reading] = text;
    const type = text.find(t => /^(band|session|unit|solo)$/.test(t)) || '';
    if (name) bands.push({ slug, name, reading: reading && /^[\u30a0-\u30ffー・\s]+$/.test(reading) ? reading : '', type });
  }
  return bands;
}

export function loadVkdbBands() {
  if (!existsSync(FILE)) return [];
  try { return JSON.parse(readFileSync(FILE, 'utf8')).bands || []; } catch { return []; }
}

export async function refreshVkdbBands({ force = false } = {}) {
  let fetchedAt = 0;
  try { fetchedAt = Date.parse(JSON.parse(readFileSync(FILE, 'utf8')).fetchedAt) || 0; } catch { /* none yet */ }
  if (!force && Date.now() - fetchedAt < MAX_AGE_DAYS * 864e5) return;

  console.log('Refreshing the vkdb.jp band list...');
  const bands = [];
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await fetch(`https://vkdb.jp/units?page=${page}`, {
        headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`page ${page}: HTTP ${res.status}`);
      const found = parseUnitsPage(await res.text());
      if (!found.length) break;
      bands.push(...found);
      await sleep(1000);
    }
  } catch (err) {
    console.log(`  vkdb.jp band list not refreshed (${err.message}); keeping the old copy`);
    return;
  }
  const unique = [...new Map(bands.map(b => [b.slug, b])).values()];
  if (unique.length < MIN_BANDS) {
    console.log(`  vkdb.jp gave only ${unique.length} bands; keeping the old copy`);
    return;
  }
  writeFileSync(FILE, JSON.stringify({ fetchedAt: new Date().toISOString(), source: 'https://vkdb.jp/units', bands: unique }, null, 1));
  console.log(`  → ${unique.length} bands from vkdb.jp`);
}
