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
import Anthropic from '@anthropic-ai/sdk';
import * as cheerio from 'cheerio';
import { isRefusal } from './lib/refusal.js';
import { siteRepo } from './lib/paths.js';

const BANDS_DIR     = `${siteRepo}/_bands`;
const SLUG_MAP_FILE = 'band-slugs.json';
const DELAY_MS      = 2000;
const DRY           = process.argv.includes('--dry'); // print the bio, write nothing // polite delay between bands when running --all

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
  for (let i = 0; i < 4; i++) {
    const res = await fetch(url, { headers: HEADERS_MB, signal: AbortSignal.timeout(10000) });
    if (res.status !== 429) return res;
    await new Promise(r => setTimeout(r, 5000 * (i + 1)));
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

async function fetchWikipedia(bandName) {
  // REST summary API handles case and redirects automatically.
  const titleCase = bandName.charAt(0).toUpperCase() + bandName.slice(1).toLowerCase();
  // Most specific first: a bare name often lands on something else with that
  // name (Nightmare → the Fuseli painting, Petit Brabancon → the dog breed)
  const attempts = [
    bandName.replace(/ /g, '_') + '_(Japanese_band)',
    bandName.replace(/ /g, '_') + '_(band)',
    bandName.replace(/ /g, '_'),
    bandName.replace(/ /g, '_') + '_(musician)',
    titleCase.replace(/ /g, '_') + '_(musician)',
    titleCase.replace(/ /g, '_') + '_(band)',
  ];
  for (const title of attempts) {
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
      // The band is Japanese: an article that never says so is about someone else
      if (text && !/japan/i.test(text + ' ' + desc)) continue;
      if (text && text.length > 80) return { text: (await fetchWikipediaArticle(data.title)) || text, thumbnail: thumb };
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

async function mbSearch(query) {
  const res = await fetch(
    `https://musicbrainz.org/ws/2/artist/?query=${encodeURIComponent(query)}&limit=10&fmt=json`,
    { headers: HEADERS_MB, signal: AbortSignal.timeout(10000) }
  );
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
      return { releases: [], confident: false };
    }
    const mbid = artist.id;

    // Step 2: fetch release groups
    await new Promise(r => setTimeout(r, 1000)); // MB rate limit
    const releaseRes = await fetch(
      `https://musicbrainz.org/ws/2/release-group/?artist=${mbid}&type=album|ep&limit=100&fmt=json`,
      { headers: HEADERS_MB, signal: AbortSignal.timeout(10000) }
    );
    if (!releaseRes.ok) return { releases: [], confident: false };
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

    return { releases, confident: jpMatch };
  } catch { return { releases: [], confident: false }; }
}

// ─── Claude bio synthesis ─────────────────────────────────────────────────────

const words = t => (t || '').split(/\s+/).filter(Boolean).length;

// Bio from the sources only. Returns null when the sources don't clearly
// describe this act, or say too little to write anything.
async function synthesiseBio(anthropic, bandName, { wikipedia, lastfm, discography, status }) {
  const albumList = discography
    .filter(d => d.type === 'album')
    .map(d => `${d.year}: ${d.title}`)
    .join(', ');
  const sourceWords = words(wikipedia?.text) + words(lastfm?.bio);
  const target = Math.max(80, Math.min(400, Math.round(sourceWords * 0.5)));

  const prompt = `Write the profile bio for the Japanese visual kei act "${bandName}" on VKChronicle.com, an English-language site for fans.

Rules:
- Use ONLY facts stated in the source material below. Do not add members, dates, places, releases, achievements or descriptions of their sound that the sources don't state. Leave out anything the sources don't say.
- If the sources are not clearly about this Japanese act, or say almost nothing about it, reply with exactly: INSUFFICIENT
- Length: about ${target} words, and shorter if the sources say less. Never pad with general statements about visual kei.
- Plain paragraphs. No headers, markdown, source attributions or sign-off lines.
- Tone: clear and informative, written for fans who may be discovering them.

Output the bio text ONLY.

Source material:

${wikipedia?.text ? `WIKIPEDIA:\n${wikipedia.text}\n\n` : ''}${lastfm?.bio ? `LAST.FM BIO:\n${lastfm.bio.slice(0, 4000)}\n\n` : ''}${albumList ? `DISCOGRAPHY (albums, from MusicBrainz):\n${albumList}\n\n` : ''}STATUS: ${status || 'unknown'}`;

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

  // Fetch all sources in parallel
  const [wikipedia, lastfm, mbResult] = await Promise.all([
    fetchWikipedia(bandName).then(r => { console.log(`  Wikipedia: ${r ? `${r.text.length} chars${r.thumbnail ? ', thumbnail' : ''}` : 'not found'}`); return r; }),
    fetchLastfm(lastfmSlug, bandName).then(r => { console.log(`  Last.fm: ${r ? 'found' : 'not found'}`); return r; }),
    fetchMusicBrainzDiscography(bandName).then(r => { console.log(`  MusicBrainz: ${r.releases.length} releases${r.confident ? '' : ' (fallback)'}`); return r; }),
  ]);

  const { releases: discography, confident: mbConfident } = mbResult;
  // Last.fm's bio counts only on a page that looks like this Japanese act
  if (lastfm && !pageMatchesVkBand(lastfm.location, lastfm.bio)) lastfm.bio = null;
  const hasSource = words(wikipedia?.text) + words(lastfm?.bio) >= 60;
  const sources = [wikipedia?.text && 'wikipedia', lastfm?.bio && 'lastfm'].filter(Boolean);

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
    return { written: false };
  }

  // Synthesise bio with Claude
  console.log(`  Claude: synthesising bio...`);
  const bio = await synthesiseBio(anthropic, bandName, { wikipedia, lastfm, discography, status });

  if (!bio || isRefusal(bio)) {
    if (!DRY) writeFileSync(filePath, reassemble(newFm, body), 'utf8');
    console.log(`  ⚠ The sources don't say enough about this act — existing bio kept`);
    return { written: false };
  }

  newFm = setFmField(newFm, 'bio_sources', sources.join(', '));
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
  const arg       = process.argv.slice(2).find(a => a !== '--dry');

  if (!arg) {
    console.error('Usage: node enrich-band.js <slug>  OR  node enrich-band.js --all');
    process.exit(1);
  }

  if (arg === '--all') {

    const files = readdirSync(BANDS_DIR).filter(f => f.endsWith('.md')).sort();
    for (const file of files) {
      await enrichBand(anthropic, file, slugMap);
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

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
