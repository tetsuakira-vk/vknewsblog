/**
 * lib/bands.js — the site's band pages, as the robot sees them.
 *
 * Every page has `aliases:`, the spellings our posts use for the band
 * ("BUCK∞TICK", "Buck-Tick", "己龍"). The site matches post labels against
 * them exactly (cheap in Liquid), so posts link to band pages and band pages
 * list their posts. band-builder.js keeps them up to date.
 */

import { readdirSync, readFileSync } from 'fs';
import { siteRepo } from './paths.js';

export const BANDS_DIR = `${siteRepo}/_bands`;
export const POSTS_DIR = `${siteRepo}/_posts`;

// Compare names the way people write them: no case, accents, spacing or
// punctuation, and no "(band)"-style qualifier
export const nameKey = s => String(s || '').replace(/\s*[(（][^)）]*[)）]\s*$/, '').normalize('NFKD')
  .replace(/\p{M}/gu, '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

export function splitPage(raw) {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  return m ? { fm: m[1], body: m[2] } : { fm: '', body: raw };
}

export function fmValue(fm, key) {
  const m = fm.match(new RegExp(`^${key}:\\s*(.+?)\\s*$`, 'm'));
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return m[1].replace(/^["']|["']$/g, ''); }
}

// Set a one-line field (JSON is valid YAML), leaving the rest of the page as it is
export function setFm(fm, key, value) {
  const line = `${key}: ${JSON.stringify(value)}`;
  return new RegExp(`^${key}:`, 'm').test(fm) ? fm.replace(new RegExp(`^${key}:.*$`, 'm'), line) : `${fm.trimEnd()}\n${line}`;
}

export function loadBands() {
  return readdirSync(BANDS_DIR).filter(f => f.endsWith('.md')).map(file => {
    const raw = readFileSync(`${BANDS_DIR}/${file}`, 'utf8');
    const { fm } = splitPage(raw);
    const slug = file.slice(0, -3);
    const name = fmValue(fm, 'name') || slug;
    const aliases = [].concat(fmValue(fm, 'aliases') || []);
    const keys = new Set([name, fmValue(fm, 'title'), slug, ...aliases].filter(Boolean).map(nameKey).filter(Boolean));
    return { file, slug, name, aliases, keys, wikidata: fmValue(fm, 'wikidata'), raw };
  });
}

// Posts with their labels, newest first
export function loadPosts() {
  return readdirSync(POSTS_DIR).filter(f => f.endsWith('.md')).sort().reverse().map(file => {
    const head = readFileSync(`${POSTS_DIR}/${file}`, 'utf8').slice(0, 6000);
    const fm = splitPage(head).fm || head;
    let labels = [];
    try { labels = JSON.parse(fm.match(/^labels:\s*(\[.*\])/m)?.[1] || '[]'); } catch { /* no labels */ }
    return { file, date: file.slice(0, 10), labels, image: fmValue(fm, 'image'), title: fmValue(fm, 'title') };
  });
}

const HEADERS = { 'User-Agent': 'VKChronicle/1.0 (+https://vkchronicle.com)' };

async function getJson(url) {
  for (let i = 1; i <= 5; i++) {
    const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(15000) });
    if (res.ok) return res.json();
    if (res.status !== 429 && res.status < 500) return null;
    await new Promise(r => setTimeout(r, 8000 * i));
  }
  return null;
}

// The Wikidata item behind a Wikipedia article, and the Instagram handle
// Wikidata lists for it (P2003). Never guessed: no item, no handle.
export async function wikidataFor({ enTitle, jaTitle }) {
  let qid = null;
  for (const [host, title] of [['en', enTitle], ['ja', jaTitle]]) {
    if (!title || qid) continue;
    const d = await getJson(`https://${host}.wikipedia.org/w/api.php?action=query&prop=pageprops&ppprop=wikibase_item&redirects=1&format=json&titles=${encodeURIComponent(title)}`);
    qid = Object.values(d?.query?.pages || {})[0]?.pageprops?.wikibase_item || null;
  }
  if (!qid) return { qid: null, instagram: null, jaLabel: null };
  const d = await getJson(`https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${qid}&props=claims|labels&languages=ja&format=json`);
  const ent = d?.entities?.[qid];
  const ig = ent?.claims?.P2003?.find(c => c.rank !== 'deprecated')?.mainsnak?.datavalue?.value || null;
  return { qid, instagram: /^[A-Za-z0-9._]{1,30}$/.test(ig || '') ? ig : null, jaLabel: ent?.labels?.ja?.value || null };
}
