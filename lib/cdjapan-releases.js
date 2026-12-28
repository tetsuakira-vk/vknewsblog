// Visual Kei releases from CDJapan's release calendar. vk.gy turns away every
// script with a Cloudflare check, so this is the release source now.
import * as cheerio from 'cheerio';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { siteRepo } from './paths.js';
import { isBlockedImage } from './images.js';

const CALENDAR = 'https://www.cdjapan.co.jp/release/music/j-pop/visualkei/month';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const isoDate = text => {
  const d = new Date(`${text} UTC`);
  return isNaN(d) ? null : d.toISOString().slice(0, 10);
};

// "Title [Limited Edition / Type A]" → "Title", so editions of one release group together
// and shop bonuses ("w/ Early Pre-Order Bonus: Trading Card") are dropped
export const baseTitle = title => title
  .replace(/\s+w\/\s.*$/i, '')
  .replace(/\s*[[(（【].*?[\])）】]\s*/g, ' ')
  .replace(/\s+/g, ' ').trim();

async function scrapeMonth(year, month) {
  const url = `${CALENDAR}/${year}/${String(month).padStart(2, '0')}`;
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`CDJapan ${res.status} for ${url}`);
  const $ = cheerio.load(await res.text());
  const out = [];
  $('li.item').each((_, el) => {
    const $a = $(el).find('a.item-wrap').first();
    const href = $a.attr('href');
    const title = $a.find('.title-text').first().text().trim();
    const artist = $a.find('i.artist').first().text().trim();
    const date = isoDate($a.find('li.release span').first().text().trim());
    if (!href || !title || !artist || !date) return;
    const src = $a.find('.thumbnail img').first().attr('src');
    const image = src ? (src.startsWith('//') ? `https:${src}` : src).replace('/pictures/s/', '/pictures/l/').replace(/\?.*$/, '') : null;
    out.push({
      artist, title, date, image,
      format: $a.find('.label.media').first().text().trim(),
      url: href.startsWith('http') ? href : `https://www.cdjapan.co.jp${href}`,
    });
  });
  return out;
}

// Releases dated from..to (YYYY-MM-DD, inclusive), one entry per release:
// limited and regular editions of the same title are merged, keeping the first
// edition that has a cover.
export async function fetchReleases(from, to) {
  const months = [];
  const cursor = new Date(`${from.slice(0, 7)}-01T00:00:00Z`);
  while (cursor.toISOString().slice(0, 7) <= to.slice(0, 7)) {
    months.push([cursor.getUTCFullYear(), cursor.getUTCMonth() + 1]);
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  const all = [];
  for (const [y, m] of months) {
    try { all.push(...await scrapeMonth(y, m)); }
    catch (err) { console.warn(`  ! ${err.message}`); }
    await new Promise(r => setTimeout(r, 800));
  }
  const groups = new Map();
  for (const r of all.filter(r => r.date >= from && r.date <= to)) {
    const key = `${r.artist.toLowerCase()}::${baseTitle(r.title).toLowerCase()}::${r.date}`;
    const have = groups.get(key);
    if (!have) groups.set(key, { ...r, title: baseTitle(r.title) || r.title });
    else if (!have.image && r.image) Object.assign(have, { image: r.image, url: r.url });
  }
  return [...groups.values()].sort((a, b) => a.date.localeCompare(b.date) || a.artist.localeCompare(b.artist));
}

// A band photo from the site's own profiles, for releases with no cover yet
let photos;
export function bandPhoto(artist) {
  if (!photos) {
    photos = new Map();
    const dir = path.join(siteRepo, '_bands');
    try {
      for (const f of readdirSync(dir).filter(f => f.endsWith('.md'))) {
        const fm = readFileSync(path.join(dir, f), 'utf8').split('---')[1] || '';
        const name = fm.match(/^name:\s*"?(.*?)"?\s*$/m)?.[1];
        const photo = fm.match(/^photo:\s*"?(https?:.*?)"?\s*$/m)?.[1];
        if (name && photo && !isBlockedImage(photo)) photos.set(name.toLowerCase(), photo);
      }
    } catch { /* no profiles: no fallback */ }
  }
  return photos.get(artist.toLowerCase()) || null;
}
