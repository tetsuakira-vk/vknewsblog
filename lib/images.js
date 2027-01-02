import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { siteRepo } from './paths.js';

// Finds a picture for a post. Used by pipeline.js and auto-review.js.
//
// vk.gy refuses requests from the image proxy, so its pictures load for a while
// (from the proxy's cache) and then die. Never use one on a post.

export const PLACEHOLDER_IMAGE = 'https://vkchronicle.com/assets/images/placeholder.jpg';

const BLOCKED_IMAGE_SOURCES = [
  '//vk.gy/', '.vk.gy/',
  'cdn.jrockone.com',
  'cdn.discoursecdn.com',      // Discourse forum CDN
  'pbs.twimg.com',             // Twitter CDN — blocks hotlinking
  'cdninstagram.com',          // Instagram CDN — blocks hotlinking
  'thefirsttimes.jp',          // tells browsers not to show its pictures on other sites
  'club-zy.com/assets/clubzy/ogp', // Club Zy's own logo, not a picture of the story
];

// Undo the weserv wrapper, so the same picture compares equal at any size
export function originalImageUrl(url = '') {
  try {
    const u = new URL(url);
    if (u.hostname === 'images.weserv.nl') return u.searchParams.get('url') || url;
  } catch { /* relative or malformed: compare as is */ }
  return url;
}

export function isBlockedImage(url) {
  if (!url) return true;
  const original = originalImageUrl(url);
  return BLOCKED_IMAGE_SOURCES.some(s => original.includes(s));
}

export async function isImageAccessible(url) {
  if (isBlockedImage(url)) return false;
  const proxied = `https://images.weserv.nl/?url=${encodeURIComponent(url)}&w=400&output=jpg`;
  try {
    // GET with Range, not HEAD: HEAD passes on many servers that block the real GET
    const res = await fetch(proxied, {
      headers: { Range: 'bytes=0-1023' },
      signal: AbortSignal.timeout(10000),
    });
    const ct = res.headers.get('content-type') || '';
    return res.ok && ct.startsWith('image/');
  } catch {
    return false;
  }
}

// ─── What the site already has ────────────────────────────────────────────────

const field = (fm, key) => fm.match(new RegExp(`^${key}:\\s*"?(.*?)"?\\s*$`, 'm'))?.[1] || null;

// Every picture already on a post. The site's quality check moves a post to
// _drafts if it reuses one.
export function loadUsedImages() {
  const dir = path.join(siteRepo, '_posts');
  const used = new Set();
  for (const f of readdirSync(dir).filter(f => f.endsWith('.md'))) {
    const image = field(readFileSync(path.join(dir, f), 'utf8').split(/^---\s*$/m)[1] || '', 'image');
    if (image) used.add(originalImageUrl(image));
  }
  return used;
}

export function normalizeName(s = '') {
  return s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

// wiki_photo is left out: many are dead or of something else with the band's name
let bandImages; // normalized name → { photos, covers }
export function loadBandImages() {
  if (bandImages) return bandImages;
  bandImages = new Map();
  const dir = path.join(siteRepo, '_bands');
  for (const f of readdirSync(dir).filter(f => f.endsWith('.md'))) {
    const fm = readFileSync(path.join(dir, f), 'utf8').split(/^---\s*$/m)[1] || '';
    const name = field(fm, 'name');
    if (!name) continue;
    const covers = [...fm.matchAll(/^\s+mbid:\s*"?([0-9a-f-]{36})/gm)]
      .map(m => `https://coverartarchive.org/release-group/${m[1]}/front-500`)
      .reverse(); // newest release first
    bandImages.set(normalizeName(name), { photos: [field(fm, 'photo')].filter(Boolean), covers });
  }
  return bandImages;
}

// ─── Outside sources ──────────────────────────────────────────────────────────

const JAPANESE = /[\u3040-\u30ff\u4e00-\u9fff]/;

async function itunesAlbums(term, extra = '') {
  try {
    const res = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(term)}&country=jp&lang=en_us&entity=album${extra}`,
      { signal: AbortSignal.timeout(8000) });
    return res.ok ? (await res.json()).results || [] : [];
  } catch { return []; } // includes the empty reply iTunes sends when rate-limited
}

const coverUrl = r => r?.artworkUrl100?.replace('100x100bb', '600x600bb') || null;
const albumTitle = s => normalizeName((s || '').replace(/\s*-\s*(single|ep)$/i, ''));

// Many VK band names are ordinary words, so a loose match returns a stranger's
// record. The title must match, and so must the artist. For distinctive titles the
// artist may be listed in Japanese ("ナナ" for NANA) or with a suffix.
export async function fetchReleaseArt(artist, title) {
  if (!artist || !title) return null;
  const want = albumTitle(title);
  const name = normalizeName(artist);
  for (const term of [`${artist} ${title}`, title]) {
    const match = (await itunesAlbums(term, '&limit=10')).find(r => {
      if (!want || albumTitle(r.collectionName) !== want) return false;
      const found = normalizeName(r.artistName);
      return found === name || (want.length >= 12 && (JAPANESE.test(r.artistName) || found.startsWith(name)));
    });
    if (match) return coverUrl(match);
  }
  return null;
}

// The band's own covers, any named in the headline first, then newest. Used only if
// the name points to a single rock or J-pop act. An act listed in
// Japanese counts when it's the only one the search returns.
export async function fetchArtistCovers(artist, headline = "") {
  const name = normalizeName(artist || '');
  if (name.length < 4 && !JAPANESE.test(name)) return [];
  const results = (await itunesAlbums(artist, '&attribute=artistTerm&limit=50'))
    .filter(r => /Rock|Metal|Punk|Alternative|J-Pop/i.test(r.primaryGenreName));
  // Spelling has to match too ("Kuro-Mitsu" isn't KUROMITSU), except for bands we
  // have a profile for (BUCK∞TICK is BUCK-TICK)
  const known = loadBandImages().has(name);
  let albums = results.filter(r => r.artistName.toLowerCase() === artist.toLowerCase()
    || (known && normalizeName(r.artistName) === name));
  if (!albums.length && results.every(r => JAPANESE.test(r.artistName))) albums = results;
  if (new Set(albums.map(r => r.artistId)).size !== 1) return [];
  const inHeadline = r => {
    const t = albumTitle(r.collectionName);
    return t !== name && t.length >= 4 && normalizeName(headline).includes(t);
  };
  return albums
    .sort((a, b) => inHeadline(b) - inHeadline(a) || b.releaseDate.localeCompare(a.releaseDate))
    .map(coverUrl).filter(Boolean);
}

// maxresdefault doesn't exist for every video
export async function fetchYoutubeThumbnail(videoId, ok = isImageAccessible) {
  if (!videoId) return null;
  for (const q of ['maxresdefault', 'hqdefault', 'mqdefault']) {
    const url = `https://img.youtube.com/vi/${videoId}/${q}.jpg`;
    if (await ok(url)) return url;
  }
  return null;
}

// ─── The search ───────────────────────────────────────────────────────────────

// Cover of the release → video still → photo from the band's profile here → the
// band's other covers → site image. Skips anything dead or already used.
export async function findPostImage({ artist, release = null, headline = '', youtubeId = null, used = loadUsedImages() }) {
  const ok = async url => Boolean(url) && !used.has(originalImageUrl(url)) && await isImageAccessible(url);

  const cover = await fetchReleaseArt(artist, release);
  if (await ok(cover)) return { url: cover, via: 'release cover' };

  const still = await fetchYoutubeThumbnail(youtubeId, ok);
  if (still) return { url: still, via: 'YouTube' };

  const { photos, covers } = loadBandImages().get(normalizeName(artist || '')) || { photos: [], covers: [] };
  for (const url of photos) {
    if (await ok(url)) return { url, via: 'band photo' };
  }
  for (const url of (await fetchArtistCovers(artist, headline)).slice(0, 12)) {
    if (await ok(url)) return { url, via: 'iTunes cover' };
  }
  // Cover Art Archive is slow enough to time out, so it comes last
  for (const url of covers.slice(0, 4)) {
    if (await ok(url)) return { url, via: 'Cover Art Archive' };
  }

  return { url: PLACEHOLDER_IMAGE, via: 'site image' };
}
