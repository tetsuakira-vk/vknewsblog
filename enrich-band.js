/**
 * enrich-band.js
 * Enriches band profile pages with sourced bios and structured discography.
 *
 * Sources (fetched in parallel):
 *   - Wikipedia  — intro extract for factual foundation
 *   - Last.fm    — bio, members, location, years active (page scrape, no API key)
 *   - MusicBrainz — full discography (albums + EPs) via free API
 *
 * Writes to _bands/{slug}.md:
 *   - File body → bio written by Claude from the sources only
 *   - Front matter: formed, origin, discography[]
 *
 * Usage:
 *   node enrich-band.js dir-en-grey        # single band
 *   node enrich-band.js --all              # all bands (with delay)
 *   node enrich-band.js dir-en-grey --dry  # print the new bio, write nothing
 *
 * The bio uses only facts from the sources, and its length follows how much
 * they say. When no source clearly describes the act, the bio is left alone,
 * and nothing is made up. A written bio records its sources in bio_sources.
 */

import 'dotenv/config';
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { pathToFileURL } from 'url';
import Anthropic from '@anthropic-ai/sdk';
import * as cheerio from 'cheerio';
import { isRefusal } from './lib/refusal.js';
import { siteRepo } from './lib/paths.js';

const BANDS_DIR     = `${siteRepo}/_bands`;
const SLUG_MAP_FILE = 'band-slugs.json';
const DELAY_MS      = 6000;
const DRY           = process.argv.includes('--dry'); // print the bio, write nothing
// A written bio is final: once a page has bio_sources it is never rewritten.
// Changes since (a break-up, a hiatus) are added by band-status-check.js.
// --rewrite overrides this for one page, on the owner's say-so only.
const REWRITE       = process.argv.includes('--rewrite');
const REPORT        = process.env.ENRICH_REPORT;      // dry run: also save old and new bios here (JSON)
const report        = []; // polite delay between bands when running --all

const HEADERS_BROWSER = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml',
};
const HEADERS_MB = { 'User-Agent': 'VKChronicle/1.0 (vkchronicle.com)' };

// ─── Slug map ─────────────────────────────────────────────────────────────────

function loadSlugMap() {
  if (!existsSync(SLUG_MAP_FILE)) return {};
  try { const { _comment, ...s } = JSON.parse(readFileSync(SLUG_MAP_FILE, 'utf8')); return s; }
  catch { return {}; }
}

// ─── Front matter helpers ─────────────────────────────────────────────────────

function parseFrontMatter(raw) {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) return { fm: '', body: raw };
  return { fm: m[1], body: m[2] };
}

function getFmField(fm, key) {
  const m = fm.match(new RegExp(`^${key}:\\s*["']?(.+?)["']?\\s*$`, 'm'));
  return m ? m[1].trim() : null;
}

function setFmField(fm, key, value) {
  const line = `${key}: ${JSON.stringify(value)}`;
  if (new RegExp(`^${key}:`, 'm').test(fm)) return fm.replace(new RegExp(`^${key}:.*$`, 'm'), line);
  return fm + `\n${line}`;
}

function setFmMultiline(fm, key, yamlBlock) {
  const fullEntry = `${key}:\n${yamlBlock}`;
  const lines = fm.split('\n');
  const startIdx = lines.findIndex(l => l.match(new RegExp(`^${key}:\\s*$`)));
  if (startIdx === -1) return fm + `\n${fullEntry}`;
  // Find the next top-level key (unindented line starting with a word char)
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (/^\w/.test(lines[i])) { endIdx = i; break; }
  }
  return [
    ...lines.slice(0, startIdx),
    ...fullEntry.split('\n'),
    ...lines.slice(endIdx),
  ].join('\n');
}

function reassemble(fm, body) {
  return `---\n${fm.trimEnd()}\n---\n${body}`;
}

// ─── Wikipedia ────────────────────────────────────────────────────────────────

const MUSIC_WORDS = /\b(band|musician|singer|vocalist|guitarist|bassist|drummer|rock|metal|visual kei|album|single|record label)\b/i;

// Wikipedia answers 429 when busy: wait and ask again rather than treat the
// band as having no article
async function wikiFetch(url) {
  for (let i = 0; i < 6; i++) {
    const res = await fetch(url, { headers: HEADERS_MB, signal: AbortSignal.timeout(15000) });
    if (res.status !== 429 && res.status !== 503) return res;
    await new Promise(r => setTimeout(r, 10000 * (i + 1)));
  }
  throw new Error('Wikipedia rate limit');
}

// The whole article as plain text (the summary is often only 2 or 3 sentences)
async function fetchWikipediaArticle(title) {
  try {
    const url = `https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&redirects=1&format=json&titles=${encodeURIComponent(title)}`;
    const res = await wikiFetch(url);
    if (!res.ok) return null;
    const page = Object.values((await res.json()).query?.pages || {})[0];
    const text = (page?.extract || '')
      .split(/\n==\s*(See also|References|External links|Notes|Further reading)\s*==/)[0]
      .replace(/\n{3,}/g, '\n\n').trim();
    return text.length > 200 ? text.slice(0, 12000) : null;
  } catch { return null; }
}

// Japanese Wikipedia: usually much fuller for visual kei bands, and often the
// only article. Found through the English article's language link, or by a
// search that must name the band and say it is a band.
async function jaWikiFetch(params) {
  const url = `https://ja.wikipedia.org/w/api.php?format=json&${new URLSearchParams(params)}`;
  return (await (await wikiFetch(url)).json());
}

async function fetchJaWikipedia(bandName, enTitle, override = null) {
  try {
    let title = override;
    if (!title && enTitle) {
      const res = await wikiFetch(`https://en.wikipedia.org/w/api.php?action=query&prop=langlinks&lllang=ja&redirects=1&format=json&titles=${encodeURIComponent(enTitle)}`);
      const page = Object.values((await res.json()).query?.pages || {})[0];
      title = page?.langlinks?.[0]?.['*'] || null;
    }
    const key = nameKey(bandName);
    const candidates = title ? [title]
      : ((await jaWikiFetch({ action: 'query', list: 'search', srsearch: `${bandName} バンド`, srlimit: 5 })).query?.search || []).map(r => r.title);
    for (const t of candidates) {
      const data = await jaWikiFetch({ action: 'query', prop: 'extracts', explaintext: 1, redirects: 1, titles: t });
      const page = Object.values(data.query?.pages || {})[0];
      const text = (page?.extract || '').split(/\n==\s*(脚注|出典|関連項目|外部リンク|参考文献)\s*==/)[0].trim();
      if (text.length < 200) continue;
      // Found by search: the article must be this band's own page: its title is
      // the name, or its opening sentence names it (an article that only
      // mentions the band further down is about someone else: DIMLIM matched
      // DEVILOOF's page, Scapegoat a Bach piece)
      // (the subject of that sentence, before 「（」 or 「は」, must be exactly the
      // name: "Razor" is not "RAZOR SHARP")
      const subject = text.slice(0, 120).split(/[（(]|は、|は日本/)[0];
      const own = nameKey(page.title) === key || nameKey(subject) === key;
      if (!title && (!own || !/バンド|ヴィジュアル系|ミュージシャン|歌手|ボーカリスト/.test(text.slice(0, 1500)))) continue;
      return { title: page.title, text: text.slice(0, 12000) };
    }
  } catch { /* optional source */ }
  return null;
}

// Compare names the way people write them: no case, accents, spacing or
// punctuation, and no "(band)"-style qualifier (Kiryū (band) = Kiryu)
const nameKey = s => String(s || '').replace(/\s*[(（][^)）]*[)）]\s*$/, '').normalize('NFKD')
  .replace(/\p{M}/gu, '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

async function enSearchTitles(query) {
  const res = await wikiFetch(`https://en.wikipedia.org/w/api.php?action=query&list=search&srlimit=5&format=json&srsearch=${encodeURIComponent(query)}`);
  return ((await res.json()).query?.search || []).map(r => r.title);
}

// override: a title set by hand in the band page (wikipedia: "Kiryū (band)")
async function fetchWikipedia(bandName, override = null) {
  // REST summary API handles case and redirects automatically.
  const titleCase = bandName.charAt(0).toUpperCase() + bandName.slice(1).toLowerCase();
  // Most specific first: a bare name often lands on something else with that
  // name (Nightmare → the Fuseli painting, Petit Brabancon → the dog breed)
  const attempts = override ? [override.replace(/ /g, '_')] : [
    bandName.replace(/ /g, '_') + '_(Japanese_band)',
    bandName.replace(/ /g, '_') + '_(band)',
    bandName.replace(/ /g, '_'),
    bandName.replace(/ /g, '_') + '_(musician)',
    titleCase.replace(/ /g, '_') + '_(musician)',
    titleCase.replace(/ /g, '_') + '_(band)',
    titleCase.replace(/ /g, '_'),
  ];
  // Last, a search: only a title that is this name, give or take accents and
  // a qualifier, counts (DIMLIM → Dimlim, Kiryu → Kiryū (band))
  if (!override) {
    try {
      for (const t of await enSearchTitles(`${bandName} Japanese band`))
        if (nameKey(t) === nameKey(bandName) && !attempts.includes(t.replace(/ /g, '_'))) attempts.push(t.replace(/ /g, '_'));
    } catch { /* search is optional */ }
  }
  for (const title of [...new Set(attempts)]) {
    try {
      const res = await wikiFetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`);
      if (!res.ok) continue;
      const data = await res.json();
      // Skip disambiguation pages
      if (data.type === 'disambiguation') continue;
      // Skip articles clearly about non-music entities
      const desc = (data.description || '').toLowerCase();
      const NON_BAND_DESC = ['painter', 'sculptor', 'prophet', 'islamic', 'religious figure',
        'historical figure', 'fictional', 'antibiotic', 'drug compound', 'chemical compound',
        'comic character', 'television character', 'film character',
        'muhammad', 'daughter of', 'son of', 'bint ', 'ibn ', 'mathematician',
        'philosopher', 'politician', 'deity', 'goddess', 'god of'];
      if (NON_BAND_DESC.some(kw => desc.includes(kw))) continue;
      const text = data.extract?.trim();
      const rawThumb = data.thumbnail?.source || null;
      // Skip GIF and SVG-source thumbnails (maps, diagrams, logos)
      const thumb = rawThumb && !rawThumb.match(/\.gif[/?]|\.svg[/?]/i) ? rawThumb : null;
      // Skip same-name articles that aren't about a musical act (e.g. "Liz" the given name)
      if (text && !MUSIC_WORDS.test(text + ' ' + desc)) continue;
      // The act is Japanese or visual kei (a few, like Madmans Esprit, are from
      // elsewhere): an article that says neither is about someone else
      if (text && !/japan|visual kei/i.test(text + ' ' + desc)) continue;
      if (text && text.length > 80) return { title: data.title, text: (await fetchWikipediaArticle(data.title)) || text, thumbnail: thumb };
    } catch { continue; }
  }
  return null;
}

// ─── Last.fm ──────────────────────────────────────────────────────────────────

const VK_PAGE_INDICATORS = ['visual kei', 'visual-kei', 'nagoya', 'japan', 'japanese'];

function pageMatchesVkBand(location, bio) {
  // Require Japan in location, OR VK keywords in the actual bio text.
  // Deliberately exclude raw — sidebar/related-artist text causes false positives.
  const locOk  = location && /japan/i.test(location);
  const bioOk  = bio && VK_PAGE_INDICATORS.some(kw => bio.toLowerCase().includes(kw));
  return locOk || bioOk;
}

async function fetchLastfmPage(slug) {
  try {
    const res = await fetch(`https://www.last.fm/music/${encodeURIComponent(slug)}`, {
      headers: HEADERS_BROWSER, signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const $ = cheerio.load(html);

    let location = null, yearsActive = null;
    $('dt').each((_, el) => {
      const label = $(el).text().trim();
      const value = $(el).next('dd').text().trim();
      if (/founded in/i.test(label))   location    = value || null;
      if (/years active/i.test(label)) yearsActive = value || null;
    });

    let bio = null;
    const wikiText = $('.wiki-content').first().text().trim();
    if (wikiText.length > 50) bio = wikiText;

    const wikiIdx = html.indexOf('wiki-row');
    const raw = wikiIdx !== -1
      ? html.slice(wikiIdx, wikiIdx + 8000)
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/<style[\s\S]*?<\/style>/gi, '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ').trim().slice(0, 3000)
      : null;

    return { location, yearsActive, bio, raw };
  } catch { return null; }
}

async function searchLastfmCandidates(bandName) {
  try {
    const res = await fetch(
      `https://www.last.fm/search?q=${encodeURIComponent(bandName)}&type=artist`,
      { headers: HEADERS_BROWSER, signal: AbortSignal.timeout(12000) }
    );
    if (!res.ok) return [];
    const $ = cheerio.load(await res.text());
    const slugs = [];
    $('a[href^="/music/"]').each((_, el) => {
      const m = $(el).attr('href').match(/^\/music\/([^/]+)$/);
      if (m && !slugs.includes(m[1])) slugs.push(m[1]);
    });
    return slugs.slice(0, 8);
  } catch { return []; }
}

async function fetchLastfm(lastfmSlug, bandName) {
  const triedSlugs = new Set();

  // Try the configured slug first
  if (lastfmSlug) {
    triedSlugs.add(lastfmSlug);
    const result = await fetchLastfmPage(lastfmSlug);
    if (result && pageMatchesVkBand(result.location, result.bio)) return result;
    if (result) console.log(`    Last.fm: "${lastfmSlug}" found but doesn't look like VK band, searching...`);
  }

  // Search for alternative slugs and find one that matches a VK/Japanese band.
  // Only accept slugs where the normalized slug starts with the normalized band name
  // (prevents false positives like "For Tracy Hyde" matching search for "HYDE").
  const normName = (bandName || lastfmSlug).toLowerCase().replace(/[^a-z0-9]/g, '');
  const slugRelevant = slug => {
    const normSlug = decodeURIComponent(slug).toLowerCase().replace(/[^a-z0-9]/g, '');
    return normName.length >= 3 && (normSlug.startsWith(normName) || normName.startsWith(normSlug));
  };

  const candidates = await searchLastfmCandidates(bandName || lastfmSlug);
  for (const slug of candidates) {
    if (triedSlugs.has(slug)) continue;
    if (!slugRelevant(slug)) continue;
    triedSlugs.add(slug);
    const result = await fetchLastfmPage(slug);
    if (result && pageMatchesVkBand(result.location, result.bio)) {
      console.log(`    Last.fm: found VK match at slug "${slug}"`);
      return result;
    }
  }

  return null;
}

// ─── VK Chronicle's own news stories ──────────────────────────────────────────

// Headline and opening of our stories labelled with this band, newest first
function ownStories(bandName, fileSlug) {
  const key = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const keys = new Set([key(bandName), key(fileSlug)]);
  const dir = `${siteRepo}/_posts`;
  const out = [];
  for (const f of readdirSync(dir).filter(f => f.endsWith('.md')).sort().reverse()) {
    const raw = readFileSync(`${dir}/${f}`, 'utf8');
    const fm = raw.split('---')[1] || '';
    let labels = [];
    try { labels = JSON.parse(fm.match(/^labels:\s*(\[.*\])/m)?.[1] || '[]'); } catch { continue; }
    if (!labels.includes('News') || !labels.some(l => keys.has(key(l)))) continue;
    const title = (fm.match(/^title:\s*"?(.*?)"?\s*$/m)?.[1] || '').replace(/\\"/g, '"');
    const body = raw.split('---').slice(2).join('---').replace(/<[^>]+>/g, ' ').replace(/[#*_>`]|\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();
    out.push(`${f.slice(0, 10)}: ${title}. ${body.split(/(?<=[.!?])\s+/).slice(0, 3).join(' ')}`);
    if (out.length >= 12) break;
  }
  return out;
}

// ─── MusicBrainz ─────────────────────────────────────────────────────────────

function mbNameMatches(searchName, mbName) {
  const norm = s => s.toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
  const a = norm(searchName);
  const b = norm(mbName);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) return true;
  // Token overlap: require ≥80% of search tokens present in MB name
  const aToks = a.split(/\s+/).filter(t => t.length > 1);
  const bToks = new Set(b.split(/\s+/));
  if (aToks.length === 0) return false;
  return aToks.filter(t => bToks.has(t)).length / aToks.length >= 0.8;
}

// MusicBrainz allows one request a second and answers 503 when busy: wait
// and ask again, so a busy server isn't mistaken for an unknown band
async function mbFetch(url) {
  for (let i = 0; i < 5; i++) {
    await new Promise(r => setTimeout(r, 1100 * (i + 1)));
    const res = await fetch(url, { headers: HEADERS_MB, signal: AbortSignal.timeout(15000) });
    if (res.status !== 503 && res.status !== 429) return res;
    await new Promise(r => setTimeout(r, 5000 * (i + 1)));
  }
  throw new Error('MusicBrainz busy');
}

async function mbSearch(query) {
  const res = await mbFetch(`https://musicbrainz.org/ws/2/artist/?query=${encodeURIComponent(query)}&limit=10&fmt=json`);
  if (!res.ok) return [];
  return (await res.json()).artists || [];
}

async function fetchMusicBrainzDiscography(bandName) {
  try {
    // Step 1: find artist MBID — try Japan-scoped search first to avoid
    // same-name collisions with Western bands (e.g. "Alice Nine").
    let artist = null;
    let jpMatch = false;

    // Japan-scoped search: boost JP artists then strictly post-filter to
    // country=JP + real artist types (excludes "Various Artists", "[unknown]" etc.)
    const jpResults = await mbSearch(`artist:${bandName} AND country:JP`);
    artist = jpResults.find(a =>
      a.score >= 75 &&
      a.country === 'JP' &&
      (a.type === 'Group' || a.type === 'Person')
    );
    if (artist) jpMatch = true;

    if (!artist) {
      // Fallback: unscoped — strict name match AND reject artists with an
      // explicit non-JP country (prevents matching Western bands/labels that
      // share a romanized name with a VK act).
      const allResults = await mbSearch(`artist:${bandName}`);
      artist = allResults.find(a =>
        a.score >= 85 &&
        mbNameMatches(bandName, a.name) &&
        (!a.country || a.country === 'JP') &&
        (a.type === 'Group' || a.type === 'Person')
      );
    }

    if (!artist) {
      console.log(`    MusicBrainz: no confident match for "${bandName}"`);
      return { releases: [], confident: false, members: [] };
    }
    const mbid = artist.id;

    // Step 2: fetch release groups
    const releaseRes = await mbFetch(`https://musicbrainz.org/ws/2/release-group/?artist=${mbid}&type=album|ep&limit=100&fmt=json`);
    if (!releaseRes.ok) return { releases: [], confident: false, members: [] };
    const releaseData = await releaseRes.json();

    const releases = (releaseData['release-groups'] || [])
      .filter(g => g['first-release-date'] && g['primary-type'])
      .map(g => ({
        title: g.title,
        type: g['primary-type'].toLowerCase(),
        year: g['first-release-date'].slice(0, 4),
        mbid: g.id,
      }))
      .sort((a, b) => a.year.localeCompare(b.year));

    let members = [];
    if (jpMatch && artist.type === 'Group') {
      try {
        const relRes = await mbFetch(`https://musicbrainz.org/ws/2/artist/${mbid}?inc=artist-rels&fmt=json`);
        if (relRes.ok) {
          members = ((await relRes.json()).relations || [])
            .filter(r => r.type === 'member of band' && r.direction === 'backward' && r.artist?.name)
            .map(r => {
              const role = (r.attributes || []).filter(a => !/original/i.test(a)).join(', ');
              const years = `${r.begin?.slice(0, 4) || '?'}–${r.ended ? (r.end?.slice(0, 4) || '?') : 'present'}`;
              return `${r.artist.name}${role ? ` (${role})` : ''}, ${years}`;
            });
        }
      } catch { /* members are optional */ }
    }

    return { releases, confident: jpMatch, members };
  } catch { return { releases: [], confident: false, members: [] }; }
}

// ─── Claude bio synthesis ─────────────────────────────────────────────────────

const words = t => (t || '').split(/\s+/).filter(Boolean).length;

// Bio from the sources only. Returns null when the sources don't clearly
// describe this act, or say too little to write anything.
// Rough size in English words; Japanese runs about 2.5 characters a word
const sourceSize = ({ wikipedia, jaWikipedia, lastfm, stories = [] }) =>
  words(wikipedia?.text) + words(lastfm?.bio) + Math.round((jaWikipedia?.text.length || 0) / 2.5) + words(stories.join(' ')) / 2;

async function synthesiseBio(anthropic, bandName, { wikipedia, jaWikipedia, lastfm, discography, members = [], stories = [], status }) {
  const albumList = discography
    .filter(d => d.type === 'album')
    .map(d => `${d.year}: ${d.title}`)
    .join(', ');
  const target = Math.max(80, Math.min(450, Math.round(sourceSize({ wikipedia, jaWikipedia, lastfm, stories }) * 0.5)));

  const prompt = `Write the profile bio for the visual kei act "${bandName}" on VKChronicle.com, an English-language site for fans.

Rules:
- Use ONLY facts stated in the source material below. Do not add members, dates, places, releases, achievements or descriptions of their sound that the sources don't state. Leave out anything the sources don't say.
- If the sources are not clearly about this act (a Japanese or visual kei act), or say almost nothing about it, reply with exactly: INSUFFICIENT
- Length: about ${target} words, and shorter if the sources say less. Never pad with general statements about visual kei.
- Sources may disagree; prefer the encyclopedias, and leave out anything they contradict. Japanese sources: give names and titles in the usual English romanisation, keeping official English spellings.
- VK Chronicle news items are recent stories from this site: use them for recent activity only.
- Plain paragraphs. No headers, markdown, source attributions or sign-off lines.
- Tone: clear and informative, written for fans who may be discovering them.

Output the bio text ONLY.

Source material:

${wikipedia?.text ? `ENGLISH WIKIPEDIA:\n${wikipedia.text}\n\n` : ''}${jaWikipedia ? `JAPANESE WIKIPEDIA (${jaWikipedia.title}):\n${jaWikipedia.text}\n\n` : ''}${lastfm?.bio ? `LAST.FM BIO:\n${lastfm.bio.slice(0, 4000)}\n\n` : ''}${members.length ? `MEMBERS (MusicBrainz):\n${members.join('\n')}\n\n` : ''}${stories.length ? `VK CHRONICLE NEWS (newest first):\n${stories.join('\n')}\n\n` : ''}${albumList ? `DISCOGRAPHY (albums, from MusicBrainz):\n${albumList}\n\n` : ''}STATUS: ${status || 'unknown'}`;

  const message = await anthropic.messages.create({
    model: 'claude-sonnet-5-5',
    max_tokens: 4000,
    messages: [{ role: 'user', content: prompt }],
  });

  const text = (message.content.find(b => b.type === 'text')?.text || '').trim();
  if (!text) console.log(`  Claude returned no text (${message.stop_reason})`);
  if (/^INSUFFICIENT\b/.test(text) || words(text) < 40) return null;
  return text;
}

// ─── Discography YAML ─────────────────────────────────────────────────────────

function formatDiscographyYaml(releases) {
  return releases
    .filter(r => r.type === 'album' || r.type === 'ep')
    .map(r => {
      let entry = `  - title: ${JSON.stringify(r.title)}\n    type: "${r.type}"\n    year: ${r.year}`;
      if (r.mbid) entry += `\n    mbid: "${r.mbid}"`;
      return entry;
    })
    .join('\n');
}

// ─── Main per-band logic ──────────────────────────────────────────────────────

async function enrichBand(anthropic, file, slugMap) {
  const fileSlug = file.replace('.md', '');
  const filePath = `${BANDS_DIR}/${file}`;
  const raw = readFileSync(filePath, 'utf8');
  const { fm, body } = parseFrontMatter(raw);

  const bandName   = getFmField(fm, 'name') || fileSlug;
  const lastfmSlug = getFmField(fm, 'lastfm_slug') || bandName.replace(/ /g, '+');
  const tags       = (fm.match(/^tags:\s*(\[.+\])/m)?.[1] || '').replace(/[\[\]"]/g, '').split(',').map(t => t.trim()).filter(Boolean);
  const status     = getFmField(fm, 'status');

  console.log(`\n── ${bandName} ──`);
  if (getFmField(fm, 'bio_sources') && !REWRITE) {
    console.log('  Bio already written from sources: left as it is (locked)');
    return { written: false, locked: true };
  }

  // Fetch all sources in parallel
  const [wikipedia, lastfm, mbResult] = await Promise.all([
    fetchWikipedia(bandName, getFmField(fm, 'wikipedia')).then(r => { console.log(`  Wikipedia: ${r ? `${r.text.length} chars${r.thumbnail ? ', thumbnail' : ''}` : 'not found'}`); return r; }),
    fetchLastfm(lastfmSlug, bandName).then(r => { console.log(`  Last.fm: ${r ? 'found' : 'not found'}`); return r; }),
    fetchMusicBrainzDiscography(bandName).then(r => { console.log(`  MusicBrainz: ${r.releases.length} releases${r.confident ? '' : ' (fallback)'}`); return r; }),
  ]);

  const { releases: discography, confident: mbConfident, members } = mbResult;
  const jaWikipedia = await fetchJaWikipedia(bandName, wikipedia?.title, getFmField(fm, 'ja_wikipedia'));
  console.log(`  Japanese Wikipedia: ${jaWikipedia ? `${jaWikipedia.text.length} chars (${jaWikipedia.title})` : 'not found'}`);
  const stories = ownStories(bandName, fileSlug);
  console.log(`  MusicBrainz members: ${members.length}; our stories: ${stories.length}`);
  // Last.fm's bio counts only on a page that looks like this Japanese act
  if (lastfm && !pageMatchesVkBand(lastfm.location, lastfm.bio)) lastfm.bio = null;
  // Enough to write from: an encyclopedia or Last.fm bio, or several of our own stories
  const hasSource = sourceSize({ wikipedia, jaWikipedia, lastfm }) >= 60 || stories.length >= 3;
  const sources = [wikipedia?.text && 'wikipedia', jaWikipedia && 'ja.wikipedia', lastfm?.bio && 'lastfm',
    members.length && 'musicbrainz', stories.length && 'vkchronicle news'].filter(Boolean);

  // Update front matter
  let newFm = fm;
  if (wikipedia?.thumbnail) newFm = setFmField(newFm, 'wiki_photo', wikipedia.thumbnail);
  if (lastfm?.location && /japan/i.test(lastfm.location)) newFm = setFmField(newFm, 'origin', lastfm.location);
  if (lastfm?.yearsActive && lastfm?.location && /japan/i.test(lastfm.location)) {
    const formedYear = lastfm.yearsActive.match(/(\d{4})/)?.[1];
    if (formedYear) newFm = setFmField(newFm, 'formed', formedYear);
  }

  // Only write discography if we can verify it's the right band:
  // confident = Japan-scoped search matched, or fallback match cross-validated by bio source
  const discYaml = formatDiscographyYaml(discography);
  if (discYaml && (mbConfident || hasSource)) newFm = setFmMultiline(newFm, 'discography', discYaml);

  if (!hasSource) {
    // No bio sources — keep existing body, just update front matter
    const result = reassemble(newFm, body);
    if (!DRY) writeFileSync(filePath, result, 'utf8');
    console.log(`  ⚠ No sources found — front matter updated, existing bio kept (${discography.length} discography entries)`);
    report.push({ slug: fileSlug, name: bandName, sources, old: body.trim(), new: null, reason: 'no sources' });
    return { written: false };
  }

  // Synthesise bio with Claude
  console.log(`  Claude: synthesising bio...`);
  const bio = await synthesiseBio(anthropic, bandName, { wikipedia, jaWikipedia, lastfm, discography, members, stories, status });

  if (!bio || isRefusal(bio)) {
    if (!DRY) writeFileSync(filePath, reassemble(newFm, body), 'utf8');
    console.log(`  ⚠ The sources don't say enough about this act — existing bio kept`);
    report.push({ slug: fileSlug, name: bandName, sources, old: body.trim(), new: null, reason: 'sources too thin' });
    return { written: false };
  }

  newFm = setFmField(newFm, 'bio_sources', sources.join(', '));
  newFm = setFmField(newFm, 'bio_written', new Date().toLocaleDateString('en-CA'));
  report.push({ slug: fileSlug, name: bandName, sources, old: body.trim(), new: bio });
  if (DRY) { console.log(`\n${bio}\n`); return { written: true, dry: true }; }
  const result = reassemble(newFm, '\n' + bio + '\n');
  writeFileSync(filePath, result, 'utf8');
  console.log(`  ✓ Written (${words(bio)} word bio from ${sources.join(' + ')}, ${discography.length} discography entries)`);
  return { written: true };
}

// ─── Entry point ─────────────────────────────────────────────────────────────

async function main() {
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const slugMap   = loadSlugMap();
  const arg       = process.argv.slice(2).find(a => !a.startsWith('--') || a === '--all');

  if (!arg) {
    console.error('Usage: node enrich-band.js <slug>  OR  node enrich-band.js --all');
    process.exit(1);
  }

  if (arg === '--all') {

    const files = readdirSync(BANDS_DIR).filter(f => f.endsWith('.md')).sort();
    for (const file of files) {
      try { await enrichBand(anthropic, file, slugMap); }
      catch (err) { console.log(`  ✗ ${file}: ${err.message}`); report.push({ slug: file.replace('.md', ''), error: err.message }); }
      await new Promise(r => setTimeout(r, DELAY_MS));
    }
  } else {
    const file = arg.endsWith('.md') ? arg : `${arg}.md`;
    if (!existsSync(`${BANDS_DIR}/${file}`)) {
      console.error(`Band file not found: ${BANDS_DIR}/${file}`);
      process.exit(1);
    }
    await enrichBand(anthropic, file, slugMap);
  }
}

export { enrichBand, fetchWikipedia, fetchJaWikipedia, ownStories, parseFrontMatter, getFmField, setFmField, reassemble };

// Run only when started directly, not when band-status-check.js imports it
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
  .then(() => { if (DRY && REPORT) writeFileSync(REPORT, JSON.stringify(report, null, 1)); })
  .catch(err => { console.error('Fatal:', err.message); process.exit(1); });
