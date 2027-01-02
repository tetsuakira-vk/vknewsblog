/**
 * pipeline.js - Main VKNews pipeline
 *
 * Fetches the merged RSS feed, filters for Visual Kei content,
 * enriches each post with Claude Haiku (translate + rewrite), and posts to Blogger.
 *
 * Usage: npm start
 * Cron:  0 * * * * cd /Users/robertnelson/vknewsblog && npm start
 */

import 'dotenv/config';
import Parser from 'rss-parser';
import Anthropic from '@anthropic-ai/sdk';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { execSync } from 'child_process';
import path from 'path';
import * as cheerio from 'cheerio';
import { fetchAndSavePopularAndBirthdays } from './fetch-popular.js';
import { pushWithRebase, proxiedImageUrl } from './lib/jekyll.js';
import { findPostImage, isBlockedImage, isImageAccessible, loadUsedImages, normalizeName, originalImageUrl } from './lib/images.js';
import { findDuplicateStory, findPostBySource, isInterview } from './lib/duplicates.js';
import { siteRepo } from './lib/paths.js';
import { loadBands } from './lib/bands.js';
import { loadVkdbBands, refreshVkdbBands } from './lib/vkdb-bands.js';
import { claudeText, stripTrailingFields } from './lib/claude-text.js';
import { logDecision, saveDecisions } from './lib/decisions.js';
import { needsPhoto, recordPhotoRequest } from './lib/photo-requests.js';

// ─── Config ───────────────────────────────────────────────────────────────────

const POSTED_FILE = './posted.json';
const REVIEWED_FILE = './reviewed-albums.json';
const MONTHLY_VIDEOS_FILE = './monthly-videos.json';
const RECENT_POSTS_FILE = './recent-posts.json';
const BAND_PROFILES_FILE = './band-profiles.json';
const SITE_REPO_PATH = siteRepo;
const SITE_BASE_URL = 'https://vkchronicle.com';
const MAX_POSTS_PER_RUN = 5;
const MAX_ITEM_AGE_DAYS = 30; // ignore feed items older than this

// These sources are VK-dedicated — every item passes through
// NOTE: jrockrevolution.com, jrocknews.com, jame-world.com, aramajapan.com, jpopgo.co.uk
// cover ALL J-rock/J-pop (not VK-only), so they go through keyword filtering instead.
const VK_DEDICATED_DOMAINS = [
  'vk.gy',
  // 'forum.jrockone.com' removed — covers all J-rock, not VK-only; goes through keyword filter
  'crimsonlotus.eu',   // French VK promo site — 100% VK content
  'vkdb.jp',           // Japanese VK database — 100% VK content
  'club-zy.com',       // VK magazine/news site — 100% VK content
  'vif-music.com',     // Vif — Japanese rock news, nearly all VK (the blocklist catches the rest)
];

// Known non-VK J-rock/J-pop bands — blocked at the filter stage regardless of source.
// These are mainstream J-rock acts that occasionally appear in VK-adjacent sources.
const NON_VK_BANDS = [
  // Mainstream J-rock — never VK
  'the back horn', 'back horn',
  'cloudy', // newer J-rock, not VK
  'wands', // 90s pop-rock, not VK (Vif covers them)
  'one ok rock',
  'radwimps',
  'mrs. green apple', 'mrs green apple',
  'the oral cigarettes', 'oral cigarettes',
  'king gnu',
  'official hige dandism', 'higedan',
  'yoasobi',
  'ado',
  'eve',
  'kenshi yonezu', 'hachi',
  'aimer',
  'lisa',
  'amazarashi',
  'asian kung-fu generation', 'akfg',
  'bump of chicken',
  'man with a mission', 'mwam',
  'the pillows',
  'ellegarden',
  'maximum the hormone',
  'golden bomber', // visual-style but comedy/not VK
  'bishonen', // idol not VK
  'my first story',
  'the oral cigarettes',
  'tricot',
  'kana-boon',
  'blue encount',
  'nico touches the walls',
  'sakanaction',
  'fling posse',
  'creepy nuts',
  'sekai no owari', 'sekai no owari',
  'kyary pamyu pamyu',
  'perfume',
  'babymetal', // metal-idol crossover, not VK
  'band-maid', // not VK
  'lovebites', // not VK
  'wagakki band', // Japanese instruments, not VK
  'silent siren',
  'scandal',
  'flow',
  'granrodeo',
  'high and mighty color',
  'sairui no ame',
  'straight angeli', // girl band, anime tie-ins (let through by mistake 1 Jan 2027)
  'cynhn',
];

// For barks.jp / tower.jp / natalie.mu / jrockrevolution.com / jrocknews.com / jame-world.com (general J-music/J-rock),
// only include if a VK keyword matches the title/snippet
const VK_KEYWORDS = [
  // Genre terms
  'visual kei', 'visual-kei', 'ヴィジュアル系', 'ビジュアル系',
  'kote-kei', 'angura-kei', 'oshare-kei', 'eroguro', 'nagoya-kei',
  // Established VK bands (add more as needed)
  'dir en grey', 'diru', 'the gazette', 'gazette', 'buck-tick',
  'sadie', 'mejibray', 'lynch.', 'exist†trace', 'versailles',
  'malice mizer', 'moi dix mois', 'nightmare', 'alice nine',
  'vistlip', 'kra', 'an cafe', 'lm.c', 'vidoll', 'merry',
  'girugamesh', 'kagrra', 'the black swan', 'suicide ali', 'kizu',
  'royz', 'kiryu', 'lycaon', 'born', 'deathgaze', 'ayabie',
  'baroque', 'vamps', 'gackt', 'hyde', 'l\'arc~en~ciel', 'laruku',
  'diaura', 'nazare', 'umbrella', 'rides in revellion',
  'fantome iris', 'the god and death stars', 'codomo dragon',
  'dadaroma', 'deviloof', 'razor', 'scapegoat', 'haisuinonasa',
  'jiluka', 'xaa-xaa', 'sarigia', 'megaromania', 'matenrou opera',
  // Additional active bands
  'luna sea', 'x japan', 'yoshiki', 'plastic tree', 'rentrer en soi',
  'angelo', 'kirito', 'develop one\'s faculties', 'dof',
  'the novembers', 'mucc', 'gazette', 'アルルカン', 'arlequin',
  'lycaon', 'viii', 'cali≠gari', 'sukekiyo', 'kyo',
  'la:sadie\'s', 'シド', 'sid', 'heidi.', 'pentagon',
  'dué le quartz', 'vidoll', 'fatima', 'no:name',
  'petit brabancon', 'chaidura', 'dimlim', 'memento mori',
  'hanabie', 'onmyo-za', 'onmyoza', 'd=out', 'dout', 'la:sadies',
  'miyavi', 'yoshiki', 'teru', 'sugizo', 'inoran',
  '甘い暴力', 'amai bouryoku',
  'alsdead', 'aiis', 'zeke deux',
];
// Most band names now come from vkdb.jp's directory (lib/vkdb-bands.js) and the
// band pages on the site; this list is only for ones missing from both.

// ─── Reviewed albums (for internal linking) ──────────────────────────────────

function loadReviewedAlbums() {
  if (!existsSync(REVIEWED_FILE)) return [];
  try { return JSON.parse(readFileSync(REVIEWED_FILE, 'utf8')); } catch { return []; }
}

function findRelatedReview(title, content, reviewedAlbums) {
  const haystack = (title + ' ' + content).toLowerCase();
  for (const r of reviewedAlbums) {
    if (!r.url || !r.artist) continue;
    const artist = r.artist.toLowerCase();
    if (artist.length > 3 && haystack.includes(artist)) return r;
  }
  return null;
}

// ─── Monthly video capture ────────────────────────────────────────────────────

function saveMonthlyVideo({ videoId, postTitle, postUrl, artist }) {
  if (!videoId) return;
  let videos = [];
  if (existsSync(MONTHLY_VIDEOS_FILE)) {
    try { videos = JSON.parse(readFileSync(MONTHLY_VIDEOS_FILE, 'utf8')); } catch { videos = []; }
  }
  // Deduplicate by videoId
  if (videos.some(v => v.videoId === videoId)) return;
  videos.push({ videoId, postTitle, postUrl, artist, addedAt: new Date().toISOString() });
  writeFileSync(MONTHLY_VIDEOS_FILE, JSON.stringify(videos, null, 2));
}

// ─── Recent posts (for related posts block) ───────────────────────────────────

function loadRecentPostsLocal() {
  if (!existsSync(RECENT_POSTS_FILE)) return [];
  try { return JSON.parse(readFileSync(RECENT_POSTS_FILE, 'utf8')); } catch { return []; }
}

function saveRecentPost({ title, url, published, labels, image }) {
  const posts = loadRecentPostsLocal();
  posts.unshift({ title, url, published, labels, image: image || null });
  writeFileSync(RECENT_POSTS_FILE, JSON.stringify(posts.slice(0, 60), null, 2));
}

function findRelatedPosts(postLabels, recentPosts) {
  if (!recentPosts?.length) return [];
  const artistLabel = (postLabels || []).find(l =>
    !['News', 'Visual Kei', 'Live Report', 'Album Release', 'Tour', 'Interview', 'Month in Review', 'Band Profile'].includes(l)
  );
  // Prefer posts sharing the same band/artist label, then fill with most recent
  const withSameArtist = artistLabel
    ? recentPosts.filter(p => (p.labels || []).includes(artistLabel))
    : [];
  const others = recentPosts.filter(p => !withSameArtist.includes(p));
  return [...withSameArtist, ...others].slice(0, 3);
}

// ─── Band profiles (for internal linking) ────────────────────────────────────

function normalizeBandName(name) {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function loadBandProfilesLocal() {
  // Returns Map: normalizedName → { name, url }
  if (!existsSync(BAND_PROFILES_FILE)) return new Map();
  try {
    const data = JSON.parse(readFileSync(BAND_PROFILES_FILE, 'utf8'));
    return new Map(Object.entries(data));
  } catch (err) {
    console.warn('  ! Could not load band profiles:', err.message);
  }
  return new Map();
}

function findBandProfile(postTitle, postContent, bandProfiles) {
  if (!bandProfiles?.size) return null;
  // Try extracting artist from title first (most reliable)
  const artist = extractArtistFromTitle(postTitle);
  if (artist) {
    const key = normalizeBandName(artist);
    if (bandProfiles.has(key)) return bandProfiles.get(key);
  }
  // Fallback: scan content for any known band name (longest match wins to avoid "the" matching "the GazettE")
  const haystack = postTitle.toLowerCase() + ' ' + postContent.toLowerCase();
  let best = null;
  for (const [key, profile] of bandProfiles) {
    if (key.length < 4) continue; // skip very short names
    if (haystack.includes(normalizeBandName(profile.name)) && (!best || profile.name.length > best.name.length)) {
      best = profile;
    }
  }
  return best;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function isVKDedicatedSource(link = '') {
  return VK_DEDICATED_DOMAINS.some(domain => link.includes(domain));
}

// vk.gy self-promotional posts — playlists, roundups, site features — not news
const VKGY_SELFPROMO_SLUGS = [
  'playlist', 'new-releases-playlist', 'roundup', 'best-of', 'top-releases',
  'monthly-picks', 'weekly-picks', 'our-picks', 'we-recommend',
];
function isVKGYSelfPromo(link = '', title = '') {
  if (!link.includes('vk.gy')) return false;
  const slug  = link.toLowerCase();
  const lower = title.toLowerCase();
  return VKGY_SELFPROMO_SLUGS.some(kw => slug.includes(kw) || lower.includes(kw));
}

// Keywords and the names of bands with a page on the site. Latin names must
// stand as whole words ("kyo" is not in "Tokyo", "eve" is not in "every");
// Japanese ones match anywhere. A short plain word ("merry", "born", "sid")
// only counts in the title: in a summary it is usually just English.
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const norm = s => String(s || '').toLowerCase().replace(/[’‘`´]/g, "'");
function matcher(word) {
  const w = norm(word).trim();
  if (/^[\x00-\x7f]+$/.test(w)) {
    return { re: new RegExp(`(?<![a-z0-9])${esc(w)}(?![a-z0-9])`), titleOnly: /^[a-z]{1,6}$/.test(w) };
  }
  return { re: { test: t => t.includes(w) }, titleOnly: false };
}
let VK_MATCHERS = null;
function vkMatchers() {
  if (VK_MATCHERS) return VK_MATCHERS;
  let bandNames = [];
  try { bandNames = loadBands().flatMap(b => [b.name, ...b.aliases]); } catch { /* no site checkout */ }
  const words = [...new Set([...VK_KEYWORDS, ...bandNames].map(w => norm(w).trim()).filter(w => w.length >= 2))];
  VK_MATCHERS = [...words.map(matcher), ...vkdbMatchers(new Set(words))];
  return VK_MATCHERS;
}

// vkdb.jp's directory has thousands of names, many of them ordinary words or
// places (HERO, GHOST, サリー, 北海道), so they are held to stricter rules:
// - they are only looked for in the title, never the summary;
// - a name of two or more Latin words ("Zeke Deux") can be anywhere in the title;
// - any other name counts only at the start of the title (after a 【tag】 or
//   opening quote), where headlines put the band, and a one-word Latin name
//   only spelled exactly as vkdb does;
// - names under 3 letters, and one-off session bands, are left out.
// Anything that gets through still goes to the AI check, which has the last word.
const KATAKANA = /^[\u30a0-\u30ffー・]+$/;
const TITLE_START = '^(?:【[^】]*】)?[\\s"\'“‘「『\\[(]*';
function vkdbMatchers(known) {
  let bands = [];
  try { bands = loadVkdbBands(); } catch { /* no list yet */ }
  const out = [];
  for (const b of bands) {
    if (b.type === 'session') continue;
    const name = String(b.name || '').replace(/[’‘`´]/g, "'").trim();
    const lower = norm(name);
    if (!name || known.has(lower)) continue;
    if (/^[\x00-\x7f]+$/.test(name)) {
      if (lower.replace(/[^a-z0-9]/g, '').length < 3) continue;
      if (/^[A-Za-z]+$/.test(name)) {
        const re = new RegExp(`${TITLE_START}${esc(name)}(?![A-Za-z0-9])`);
        out.push({ re, titleOnly: true, exactCase: true });
      } else {
        const re = /[a-z0-9]\s+[a-z0-9]/.test(lower)
          ? new RegExp(`(?<![a-z0-9])${esc(lower)}(?![a-z0-9])`)
          : new RegExp(`${TITLE_START}${esc(lower)}(?![a-z0-9])`);
        out.push({ re, titleOnly: true });
      }
    } else if (KATAKANA.test(name)) {
      if (name.length < 3) continue;
      out.push({ re: new RegExp(`${TITLE_START}${esc(name)}(?![\u30a0-\u30ffー])`), titleOnly: true });
    } else if (name.length >= 3) {
      out.push({ re: new RegExp(`${TITLE_START}${esc(lower)}`), titleOnly: true });
    }
  }
  return out;
}
const NON_VK_MATCHERS = NON_VK_BANDS.map(matcher);
// A band from the site's band pages or the hand-kept list leading the headline
// ("LUNA SEA Announce...", "甘い暴力、..."): chosen by hand, so no need to ask Sonnet
let SITE_BAND_MATCHERS = null;
function hasSiteBandInTitle(title = '') {
  if (!SITE_BAND_MATCHERS) {
    let names = [];
    try { names = loadBands().flatMap(b => [b.name, ...b.aliases]); } catch { /* no site checkout */ }
    const genre = /kei|ヴィジュアル|ビジュアル|eroguro/;
    SITE_BAND_MATCHERS = [...new Set([...names, ...VK_KEYWORDS].map(n => norm(n).trim()).filter(n => n.length >= 3 && !genre.test(n)))]
      .map(n => new RegExp(`${TITLE_START}(?:the\\s+)?${esc(n)}(?![a-z0-9\u30a0-\u30ffー])`));
  }
  const t = norm(title);
  return SITE_BAND_MATCHERS.some(re => re.test(t));
}

// The vkdb.jp band named at the start of the headline, if any (a hint for Sonnet)
function vkdbBandInTitle(title = '') {
  const t = norm(title);
  let best = '';
  for (const b of loadVkdbBands()) {
    if (b.type === 'session') continue;
    const n = norm(b.name).trim();
    if (n.length >= 3 && n.length > best.length && new RegExp(`${TITLE_START}${esc(n)}(?![a-z0-9\u30a0-\u30ffー])`).test(t)) best = b.name;
  }
  return best;
}
const hits = (matchers, title, snippet) => {
  const t = norm(title), all = `${t} ${norm(snippet)}`;
  return matchers.some(m => m.re.test(m.exactCase ? String(title || '') : m.titleOnly ? t : all));
};

function hasVKKeyword(title = '', snippet = '') {
  return hits(vkMatchers(), title, snippet);
}

function isNonVKBand(title = '', snippet = '') {
  return hits(NON_VK_MATCHERS, title, snippet);
}

// Why a story is turned away before the AI sees it, or null to let it through
function notVKReason(item) {
  const snippet = item.contentSnippet || '';
  // Blocklist check first — known non-VK bands always rejected, regardless of source
  if (isNonVKBand(item.title, snippet)) return 'names a band on the not-visual-kei list';
  // vk.gy self-promotion (playlists, roundups) — not news, skip
  if (isVKGYSelfPromo(item.link, item.title)) return 'vk.gy promoting itself';
  if (isVKDedicatedSource(item.link)) return null;
  // For general sources: only check title + short snippet, NOT full article body.
  // Checking full body causes false positives (e.g. non-VK article that mentions a VK band in passing).
  return hasVKKeyword(item.title, snippet) ? null : 'no visual kei band or keyword in the title or summary';
}

// The interview script reads the same Barks V-ROCK interviews
function isBarksInterview(item) {
  return /barks\.jp/.test(item.link || '')
    && /【[^】]*インタビュー/.test(item.title || '')
    && (item.categories || []).some(c => c === 'V-ROCK' || String(c).includes('ヴィジュアル'));
}

function itemId(item) {
  return item.guid || item.link;
}

// Extract all usable image URLs from feed item HTML content
function extractImagesFromFeedContent(htmlContent) {
  if (!htmlContent) return [];
  const $ = cheerio.load(htmlContent);
  const urls = [];
  $('img').each((_, el) => {
    const src = $(el).attr('src') || $(el).attr('data-src');
    if (!src || !src.startsWith('http')) return;
    const width = parseInt($(el).attr('width') || '9999', 10);
    if (width < 200) return; // skip tiny icons/spacers
    if (!urls.includes(src)) urls.push(src);
  });
  return urls;
}

function extractYoutubeId(html) {
  if (!html) return null;
  // Match embedded iframes first
  const iframeMatch = html.match(/youtube\.com\/embed\/([a-zA-Z0-9_-]{11})/);
  if (iframeMatch) return iframeMatch[1];
  // Match watch URLs
  const watchMatch = html.match(/youtube\.com\/watch\?(?:[^"'\s]*&)?v=([a-zA-Z0-9_-]{11})/);
  if (watchMatch) return watchMatch[1];
  // Match youtu.be short URLs
  const shortMatch = html.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/);
  if (shortMatch) return shortMatch[1];
  return null;
}

async function fetchArticleContent(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; VKNewsBot/1.0; +https://vknyusu.blogspot.com)' },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return { text: null, image: null, youtubeId: null };
    const html = await res.text();
    const $ = cheerio.load(html);

    // Collect all images — og:image first, then article body images
    const images = [];
    const ogImage = $('meta[property="og:image"]').attr('content');
    if (ogImage && ogImage.startsWith('http')) images.push(ogImage);

    $('article img, main img, .entry-content img, .post-body img, .article-body img').each((_, el) => {
      const src = $(el).attr('src') || $(el).attr('data-src');
      if (!src || !src.startsWith('http')) return;
      const width = parseInt($(el).attr('width') || '9999', 10);
      if (width < 100) return;
      if (!images.includes(src)) images.push(src);
    });

    // Extract YouTube video ID from raw HTML before we strip scripts/iframes
    const youtubeId = extractYoutubeId(html);

    $('nav, header, footer, script, style, .ad, .ads, .advertisement, .sidebar, .related').remove();
    const text = ($('article').text() || $('main').text() || $('body').text())
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 4000);

    return {
      text: text.length > 100 ? text : null,
      images,
      youtubeId,
    };
  } catch {
    return { text: null, image: null, youtubeId: null };
  }
}

// ─── Artist name ─────────────────────────────────────────────────────────────

// Extract the artist name from a Claude-generated post title (first 1-3 words before a verb/preposition)
function extractArtistFromTitle(title) {
  if (!title) return null;
  // vkdb.jp sometimes formats soundtrack entries as "Original Soundtrack (Music by ARTIST)"
  const soundtrackMatch = title.match(/Original Soundtrack\s*\(Music by ([^)]+)\)/i);
  if (soundtrackMatch) return soundtrackMatch[1].trim();
  // Titles are like "Dir En Grey Announce...", "the GazettE Release...", "LUNA SEA Honor..."
  // Split on known verbs/connectors and take the prefix
  const m = title.match(/^(.+?)\s+(?:announces?|releases?|shares?|drops?|reveals?|unveils?|returns?|streams?|posts?|debuts?|tours?|performs?|launches?|previews?|teases?|honors?|marks?|celebrates?|signs?|joins?|leaves?|disbands?|reforms?|confirms?|wins?|scores?|hits?|collaborates?|covers?|reimagines?|revisits?|presents?)\b/i);
  if (m) return m[1].trim();
  // Fallback: first 3 words
  return title.split(/\s+/).slice(0, 3).join(' ');
}

// The act a post is about: the label named in the headline, else a guess from the title
function findArtist(title, labels) {
  const headline = normalizeName(title);
  const topic = /^(visual kei|news|tour|live|single|album|ep|mv|cover|interview|music video|streaming|japan)$|release|announcement/i;
  const named = labels.filter(l => !topic.test(l) && normalizeName(l) && headline.includes(normalizeName(l)));
  return named.sort((a, b) => b.length - a.length)[0] || extractArtistFromTitle(title);
}

// ─── Telegram notifications ───────────────────────────────────────────────────

async function sendTelegram(message) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return; // silently skip if not configured
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: message, parse_mode: 'HTML' }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    // Non-fatal — don't let a Telegram hiccup break the pipeline
  }
}

// ─── Is it visual kei? (general sources only) ─────────────────────────────────

// Stories from general J-rock/J-pop sites get this one question, asked on its
// own and before anything is written: the writing prompt alone let a J-pop
// girl band through on 1 Jan 2027. Sonnet, because it knows the scene better.
const VK_CHECK_MODEL = 'claude-sonnet-5-5';
export async function checkVisualKei(anthropic, item, rawContent) {
  const text = String(rawContent || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 4000);
  const msg = await anthropic.messages.create({
    model: VK_CHECK_MODEL,
    max_tokens: 2000, // it thinks first, and the thinking counts
    messages: [{ role: 'user', content: `You screen news for VK Chronicle, a site that covers visual kei bands only.

Visual kei (ヴィジュアル系) is the Japanese rock scene of bands with theatrical make-up, costumes and stage looks: Dir en grey, the GazettE, BUCK-TICK, LUNA SEA, X JAPAN, MUCC, DIAURA, lynch., Plastic Tree, and the many indie bands of the scene. Solo work by a visual kei musician counts if it stays in the scene.

Not visual kei: J-pop, idol groups (even rock-styled ones), girl bands and boy bands outside the scene, anime and game music acts, Vocaloid, K-pop, mainstream J-rock (ONE OK ROCK, King Gnu, FLOW...), and metal or rock bands without a visual kei image (BABYMETAL, Band-MAID, LOVEBITES, Wagakki Band, Crossfaith...). A visual kei band mentioned in passing in a story about someone else does not count.

Story title: ${item.title}
Story text: ${text}${item.vkdbBand ? `\n\nNote: vkdb.jp, a visual kei database, lists a band called "${item.vkdbBand}". Its list includes some acts outside the scene, so weigh this with what you know.` : ''}

Is this story mainly about a visual kei band or musician? Reply with exactly one line:
VK: <band name> — <what shows it is visual kei>
or
NOT_VK: <who it is about> — <why it is not visual kei>
Write the line in English. If you are not sure, reply NOT_VK.` }],
  });
  const reply = (msg.content.find(b => b.type === 'text')?.text || '').trim();
  const line = reply.split('\n').map(l => l.replace(/^[*_\s]+/, '')).find(l => /^(NOT_)?VK:/.test(l)) || '';
  if (/^VK:/.test(line)) return { vk: true, note: line.slice(3).trim().slice(0, 160) };
  if (/^NOT_VK:/.test(line)) return { vk: false, note: line.slice(7).trim().slice(0, 160) };
  return { vk: false, note: 'check reply came back in the wrong format' };
}

// ─── Claude enrichment ────────────────────────────────────────────────────────

async function enrichWithClaude(anthropic, item, rawContent, knownVKSource = false, extraImages = []) {
  const vkCheckInstructions = knownVKSource
    ? `1. This article is from a confirmed Visual Kei source. Write the post — do NOT output NOT_VK.`
    : `1. Determine if this article is about Visual Kei.
   Visual Kei is a Japanese rock movement defined by theatrical makeup, elaborate costumes, and androgynous aesthetics — think Dir En Grey, the GazettE, Buck-Tick, Malice Mizer, LUNA SEA, X Japan, Alice Nine, Versailles, DIAURA, KIZU, Nightmare, An Cafe, etc.

   Respond with only NOT_VK, then a colon and a few words saying why (e.g. "NOT_VK: idol group"), if the article is about ANY of the following:
   - Mainstream J-rock that is NOT Visual Kei: ONE OK ROCK, RADWIMPS, The Back Horn, Cloudy, The Oral Cigarettes, Mrs. GREEN APPLE, King Gnu, Official HIGE DANdism, YOASOBI, Eve, Kenshi Yonezu, Aimer, LiSA, amazarashi, Asian Kung-Fu Generation, BUMP OF CHICKEN, MAN WITH A MISSION, The Pillows, Ellegarden, Maximum the Hormone, My First Story, Tricot, Kana-Boon, Blue Encount, Sakanaction, FLOW, GRANRODEO, High and Mighty Color
   - Idol-adjacent acts even if they have visual elements: BABYMETAL, Band-MAID, LOVEBITES, Wagakki Band, Golden Bomber, Silent Siren, SCANDAL
   - J-pop artists, even if they have a VK background or roots (e.g. solo work by former VK members that is clearly pop)
   - K-pop, anime music, idol groups, Vocaloid
   - An artist whose CURRENT work is pop/mainstream, even if they once dressed in VK style
   - General music industry news (awards, streaming milestones) where a VK band is only mentioned in passing
   - Any article where Visual Kei is not the PRIMARY focus

   IMPORTANT: "Has VK roots" or "used to be in a VK band" does NOT make someone VK. Judge by their CURRENT music and image.
   DO NOT describe non-VK bands as Visual Kei in your write-up even if the source website covers VK.
   When in doubt, respond NOT_VK — this blog covers active Visual Kei only.`;

  const prompt = `You are the editor of VKNews (vknyusu.blogspot.com), an English-language Visual Kei music news blog for Western fans.

Article title: ${item.title}
Source: ${item.link}
${rawContent ? `Article body:\n${rawContent}` : '(No article body — work from the title only)'}

Instructions:
${vkCheckInstructions}

2. Write a full blog post for Western VK fans:
   - Translate all Japanese to English (keep band names, album/song titles in their original form)
   - 250–400 words
   - Opening line should hook the reader without restating the title verbatim
   - Add brief context about the band for fans who may not know them
   - Preserve all factual details: dates, venues, ticket prices, links
   - End with a call to action directing readers to the band's own channels (official site, ticket link, streaming, etc.) — written in YOUR voice
   - Tone: enthusiastic but editorial, not a press release copy-paste
   - Do NOT include YouTube embeds, iframes, or any raw HTML — write plain prose only
   - Do NOT name, reference, or link to the source website anywhere in the post (not vk.gy, barks.jp, jame-world, JRR, natalie.mu, tower.jp, aramajapan, or any other news site)
   - Do NOT include ANY of these: "let us know in the comments", "follow us", "subscribe", "share this article", "check [site] for updates", "support us on Patreon", or any other call-to-action that belongs to the original source — this blog does not have comments
   - Do NOT reproduce boilerplate PR phrases verbatim — rewrite in your own editorial voice
${extraImages.length > 0 ? `   - The following additional images are available from the source article. Insert them naturally in the article body using Markdown: ![descriptive alt text](url). Space them out — one per section, not all at the start. Use only images that are relevant to the surrounding text:
${extraImages.map((u, i) => `     ${i + 1}. ${u}`).join('\n')}` : ''}

3. Write an SEO-optimised post title:
   - Front-load the band name and the key news hook
   - Be specific, not vague (e.g. "Dir En Grey Announce 2026 Japan Tour Dates" not "A New Journey Begins")
   - 60 characters max

4. Suggest 3–6 blog labels (e.g. "News", "Live Report", "Album Release", band name, subgenre)

Respond in EXACTLY this format — no extra text before or after:
TITLE: [English post title]
LABELS: [comma-separated labels]
CONTENT:
[post body]`;

  // Image links from some sites run to hundreds of characters, so leave room
  const text = await claudeText(anthropic, {
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 3000,
    messages: [{ role: 'user', content: prompt }],
  });

  if (text.startsWith('NOT_VK')) return { notVK: text.slice(6).replace(/^[\s:—-]+/, '').split('\n')[0].slice(0, 120) || null };

  const titleMatch = text.match(/^TITLE:\s*(.+)/m);
  const labelsMatch = text.match(/^LABELS:\s*(.+)/m);
  const contentMatch = text.match(/^CONTENT:\n([\s\S]+)/m);

  if (!titleMatch || !contentMatch) {
    console.warn('  → Unexpected response format, skipping');
    return { notVK: null, unusable: true };
  }

  return {
    title: titleMatch[1].trim(),
    labels: [...new Set(['Visual Kei', ...(labelsMatch ? labelsMatch[1].split(',').map(l => l.trim()) : ['News'])])],
    content: stripTrailingFields(contentMatch[1]),
  };
}

// vkdb.jp's "trends" (動向): one entry per band event (formed, disbanded,
// member joined or left, a revival show), listed by when it was last updated.
// Many updates are old history being filled in, so only events from the past
// two months or still to come count as news. (The site was rebuilt in
// September 2026; the old NEWS.html now redirects here.)
async function fetchVKDBNewsItems() {
  const BASE = 'https://www.vkdb.jp';
  const UPDATED_DAYS = 14;
  const EVENT_PAST_DAYS = 60;
  const now = Date.now();
  const items = [];
  const seen = new Set();
  try {
    for (let page = 1; page <= 3; page++) {
      const res = await fetch(`${BASE}/trends?sort=update${page > 1 ? `&page=${page}` : ''}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; VKNewsBot/1.0)' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const $ = cheerio.load(await res.text());
      let older = false;
      $('a[href^="/trends/"]').each((_, el) => {
        const href = $(el).attr('href');
        if (!/^\/trends\/\d+$/.test(href) || seen.has(href)) return;
        seen.add(href);
        const row = $(el).closest('div.grow');
        const updated = row.text().match(/更新日:\s*(\d{4})\/(\d{1,2})\/(\d{1,2})/);
        const event = row.parent().find('a[href^="/date/"]').first().text().trim().match(/^(\d{4})(?:\/(\d{1,2}))?(?:\/(\d{1,2}))?/);
        if (!updated || !event) return;
        const updatedAt = Date.UTC(updated[1], updated[2] - 1, updated[3]);
        if (updatedAt < now - UPDATED_DAYS * 86400_000) { older = true; return; }
        // A month or year with no day: take its last day, so recent ones still count
        const eventAt = event[3] ? Date.UTC(event[1], event[2] - 1, event[3])
          : event[2] ? Date.UTC(event[1], event[2], 0) : Date.UTC(event[1], 11, 31);
        if (eventAt < now - EVENT_PAST_DAYS * 86400_000) return;
        const band = row.find('a').not('[href^="/trends"]').first().text().trim();
        const what = $(el).text().trim();
        if (!band || !what) return;
        const link = `${BASE}${href}`;
        items.push({ title: `${band} ${what}`, link, guid: link, isoDate: new Date(updatedAt).toISOString() });
      });
      if (older) break;
    }
    console.log(`→ ${items.length} items from vkdb.jp trends (updated in ${UPDATED_DAYS} days, events from the past ${EVENT_PAST_DAYS} days or to come)`);
    return items;
  } catch (err) {
    console.warn(`  → vkdb.jp scrape failed: ${err.message}`);
    return items;
  }
}

async function fetchVKDBBirthdays() {
  const BASE = 'http://www.vkdb.jp';
  try {
    const res = await fetch(`${BASE}/`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    const html = new TextDecoder('euc-jp').decode(buf);
    const $ = cheerio.load(html);

    const items = [];
    // Birthday section: <h3>M/D が誕生日のアーティスト</h3> followed by <h4> member entries
    $('h4').each((_, h4el) => {
      const memberLink = $(h4el).find('a').first();
      if (!memberLink.length) return;

      // Raw member name may include Japanese reading in parens — take text before first (
      const rawName = memberLink.text().trim();
      const memberName = rawName.split('(')[0].trim();
      if (!memberName) return;

      // The <p> after the <h4> contains the band history as links separated by →
      // The LAST band link is their most recent band
      const p = $(h4el).next('p');
      if (!p.length) return;

      const bandLinks = p.find('a');
      if (!bandLinks.length) return;

      // Most recent band = last link; decode the band name
      const lastBand = bandLinks.last();
      const bandName = lastBand.text().trim();
      if (!bandName || bandName.includes('個人') || bandName.includes('不明')) return;

      // Only keep ASCII-readable band names (avoids posting about obscure Japanese-only names)
      if (!/^[\x20-\x7E]+$/.test(bandName)) return;

      const guid = `vkdb-birthday-${memberName}-${new Date().toISOString().slice(0, 10)}`;
      items.push({
        title: `${memberName} (${bandName}) Birthday`,
        link: `${BASE}${memberLink.attr('href') || '/'}`,
        guid,
        isoDate: new Date().toISOString(),
        _birthday: { memberName, bandName },
      });
    });

    console.log(`→ ${items.length} birthday items from vkdb.jp`);
    return items;
  } catch (err) {
    console.warn(`  → vkdb.jp birthday scrape failed: ${err.message}`);
    return [];
  }
}

async function fetchClubZyNewsItems() {
  const BASE = 'https://www.club-zy.com';
  const PAGES = 2;
  const seen = new Set();
  const items = [];

  try {
    for (let page = 1; page <= PAGES; page++) {
      const url = page === 1
        ? `${BASE}/contents/news`
        : `${BASE}/contents/news/page/${page}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; VKNewsBot/1.0; +https://vkchronicle.com)' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = await res.text();
      const $ = cheerio.load(html);

      $('a[href]').each((_, el) => {
        const href = $(el).attr('href');
        // Only numeric content pages like /contents/1071238
        if (!href || !/^\/contents\/\d+$/.test(href)) return;
        const link = `${BASE}${href}`;
        if (seen.has(link)) return;
        seen.add(link);

        const title = $(el).find('h3').text().trim() || $(el).text().trim();
        if (!title) return;

        // Skip their own magazine announcement articles
        if (/vijuttoke|dollttoke/i.test(title)) {
          console.log(`  → Skipping club-zy.com magazine article: ${title.slice(0, 60)}`);
          return;
        }

        // Skip notices about their own site (holiday closure, maintenance)
        if (/休業|メンテナンス|お問い合わせ|利用規約|プライバシーポリシー/.test(title)) {
          console.log(`  → Skipping club-zy.com site notice: ${title.slice(0, 60)}`);
          return;
        }

        // Parse date from <time datetime="YYYY-MM-DD"> inside the link
        const datetime = $(el).find('time').attr('datetime'); // "2026-05-08"
        const isoDate = datetime
          ? new Date(`${datetime}T00:00:00Z`).toISOString()
          : new Date().toISOString();

        items.push({ title, link, guid: link, isoDate });
      });
    }
    console.log(`→ ${items.length} items scraped from club-zy.com`);
    return items;
  } catch (err) {
    console.warn(`  → club-zy.com scrape failed: ${err.message}`);
    return [];
  }
}

async function pingGoogle() {
  try {
    await fetch(`https://www.google.com/ping?sitemap=${SITE_BASE_URL}/sitemap.xml`,
      { signal: AbortSignal.timeout(8000) });
    console.log('  → Google sitemap pinged');
  } catch {
    // Non-fatal
  }
}

async function publishToJekyll({ title, labels, content }, item, imageUrl, relatedReview = null, bandProfile = null, youtubeId = null, relatedPosts = []) {
  const date = new Date();
  const dateStr = date.toISOString().split('T')[0]; // YYYY-MM-DD
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);

  const filename = `${dateStr}-${slug}.md`;
  const filepath = path.join(SITE_REPO_PATH, '_posts', filename);
  const year = dateStr.slice(0, 4);
  const month = dateStr.slice(5, 7);
  const postUrl = `${SITE_BASE_URL}/${year}/${month}/${slug}/`;

  const safeTitle = title.replace(/"/g, '\\"');
  const labelsYaml = `[${labels.map(l => `"${l.replace(/"/g, '\\"')}"`).join(', ')}]`;

  let frontMatter = `---\nlayout: post\ntitle: "${safeTitle}"\ndate: ${date.toISOString()}\nlabels: ${labelsYaml}\nsource: "${item.link}"\n`;
  if (imageUrl)      frontMatter += `image: "${proxiedImageUrl(imageUrl, 800)}"\n`;
  if (youtubeId)     frontMatter += `youtube_id: "${youtubeId}"\n`;
  if (bandProfile)   frontMatter += `band_profile_url: "${bandProfile.url}"\nband_profile_name: "${bandProfile.name}"\n`;
  if (relatedReview) frontMatter += `related_review_url: "${relatedReview.url}"\nrelated_review_title: "${relatedReview.title?.replace(/"/g, '\\"')}"\n`;
  if (relatedPosts?.length) {
    frontMatter += `related_posts:\n${relatedPosts.map(p => `  - title: "${p.title?.replace(/"/g, '\\"')}"\n    url: "${p.url}"`).join('\n')}\n`;
  }
  frontMatter += `---\n\n`;

  writeFileSync(filepath, frontMatter + content + '\n');
  item.postFile = filename;

  execSync(
    `git -C "${SITE_REPO_PATH}" add "_posts/${filename}" && git -C "${SITE_REPO_PATH}" commit -m "Post: ${safeTitle.slice(0, 60)}"`,
    { stdio: 'pipe' }
  );

  pushWithRebase();

  console.log(`  ✓ Published: "${title}"`);
  return postUrl;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const TEST_VKDB = process.argv.includes('--test-vkdb');
  const TEST_CLUBZY = process.argv.includes('--test-clubzy');

  // Validate env
  const required = ['ANTHROPIC_API_KEY'];
  const missing = required.filter(k => !process.env[k]);
  if (missing.length) {
    console.error(`Missing env vars: ${missing.join(', ')}`);
    process.exit(1);
  }

  // Load posted history
  const posted = existsSync(POSTED_FILE)
    ? new Set(JSON.parse(readFileSync(POSTED_FILE, 'utf8')))
    : new Set();

  // Load reviewed albums for internal linking
  const reviewedAlbums = loadReviewedAlbums();

  // Load band profile URLs for internal linking
  const bandProfiles = loadBandProfilesLocal();
  console.log(`→ ${bandProfiles.size} band profiles loaded`);

  // Load recent posts for the related posts block
  const recentPosts = loadRecentPostsLocal();
  console.log(`→ ${recentPosts.length} recent posts loaded`);

  // Setup Anthropic
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  // Fetch RSS feeds directly (no bridge — fetch all in parallel)
  const RSS_FEEDS = [
    'https://barks.jp/feed/',
    'https://tower.jp/feeds/article/news',
    'https://feeds.feedburner.com/jpurecords',
    'https://www.jame-world.com/rss/jame-article-en.xml',
    'https://vk.gy/rss',
    'https://jrockrevolution.com/feed/',
    'https://jrocknews.com/feed',
    'https://natalie.mu/music/feed/news',
    // 'https://forum.jrockone.com/c/news.rss', // disabled — too much non-VK content slipping through
    'https://crimsonlotus.eu/feed/',
    'https://aramajapan.com/tag/visual-kei/feed/',
    'https://www.jpopgo.co.uk/feed/',
    'https://vif-music.com/feed/',
    'https://gekirock.com/news/index.xml',
  ];

  let feed = { items: [] };
  if (!TEST_VKDB && !TEST_CLUBZY) {
    console.log(`Fetching ${RSS_FEEDS.length} RSS feeds...`);
    const parser = new Parser({ timeout: 15000 });
    const results = await Promise.allSettled(RSS_FEEDS.map(url => parser.parseURL(url)));
    let successCount = 0;
    for (let i = 0; i < results.length; i++) {
      if (results[i].status === 'fulfilled') {
        feed.items.push(...results[i].value.items);
        successCount++;
      } else {
        console.warn(`  ! Feed failed (${RSS_FEEDS[i].split('/')[2]}): ${results[i].reason?.message}`);
      }
    }
    console.log(`→ ${feed.items.length} total items from ${successCount}/${RSS_FEEDS.length} feeds`);
  }

  await refreshVkdbBands();
  const vkdbItems = await fetchVKDBNewsItems();
  const clubZyItems = await fetchClubZyNewsItems();
  feed.items = [...feed.items, ...vkdbItems, ...clubZyItems];
  console.log(`→ ${feed.items.length} total items after adding vkdb.jp and club-zy.com`);

  // Filter: new items only, VK content only, not too old
  const cutoff = new Date(Date.now() - MAX_ITEM_AGE_DAYS * 24 * 60 * 60 * 1000);
  const candidates = feed.items.filter(item => {
    const id = itemId(item);
    if (!id) return false;
    if (TEST_VKDB) return item.link && item.link.includes('vkdb.jp');
    if (TEST_CLUBZY) return item.link && item.link.includes('club-zy.com');
    if (posted.has(id)) return false;
    const reason = notVKReason(item);
    if (reason) { logDecision(item, 'filtered', { reason }); return false; }
    const pubDate = new Date(item.pubDate || item.isoDate || '');
    if (!isNaN(pubDate.getTime()) && pubDate < cutoff) {
      posted.add(id); // mark old items as seen so we don't recheck them
      logDecision(item, 'too_old', { reason: `older than ${MAX_ITEM_AGE_DAYS} days` });
      return false;
    }
    return true;
  });
  console.log(`→ ${candidates.length} new VK candidates`);

  if (candidates.length === 0) {
    console.log('Nothing new to post.');
    saveDecisions();
    return;
  }

  let postedCount = 0;
  const maxPosts = (TEST_VKDB || TEST_CLUBZY) ? 2 : MAX_POSTS_PER_RUN;

  for (const item of candidates) {
    if (postedCount >= maxPosts) {
      console.log(`Reached max posts per run (${maxPosts}). Stopping.`);
      for (const rest of candidates.slice(candidates.indexOf(item))) {
        logDecision(rest, 'waiting', { reason: `${maxPosts} posts a run already made; next run` });
      }
      break;
    }

    console.log(`\nProcessing: ${item.title}`);
    const id = itemId(item);

    // interview-pipeline.js publishes these in full
    if (isBarksInterview(item)) {
      console.log('  → Left for the interview script');
      logDecision(item, 'interview', { reason: 'barks interview: the interview job translates it in full' });
      posted.add(id);
      continue;
    }

    const sameSource = findPostBySource(item.link);
    if (sameSource) {
      console.log(`  → Already used this article: ${sameSource.file}`);
      logDecision(item, 'already_used', { reason: 'this article is already on the site', post: sameSource.file });
      posted.add(id);
      continue;
    }

    // Get raw content and images — from feed first, then scrape if needed
    const feedHtml = item.content || item['content:encoded'] || '';
    let rawContent = feedHtml || item.contentSnippet || '';
    let imageUrls = extractImagesFromFeedContent(feedHtml);

    let youtubeId = extractYoutubeId(feedHtml);

    if (rawContent.length < 150 || imageUrls.length === 0 || !youtubeId) {
      console.log('  → Fetching source article...');
      const fetched = await fetchArticleContent(item.link);
      if (rawContent.length < 150 && fetched.text) rawContent = fetched.text;
      // vkdb.jp og:image is always the site icon — skip it, use artist lookup instead
      if (imageUrls.length === 0 && fetched.images?.length && !item.link.includes('vkdb.jp')) {
        imageUrls = fetched.images;
      }
      if (!youtubeId && fetched.youtubeId) youtubeId = fetched.youtubeId;
    }
    if (youtubeId) console.log(`  → YouTube video found: ${youtubeId}`);

    // General sources: ask Sonnet whether it's visual kei before anything is written,
    // unless the headline names a band that has a page on the site (chosen by hand)
    if (!isVKDedicatedSource(item.link) && !hasSiteBandInTitle(item.title)) {
      let check;
      try {
        item.vkdbBand = vkdbBandInTitle(item.title);
        check = await checkVisualKei(anthropic, item, rawContent);
      } catch (err) {
        console.warn('  → Visual kei check failed, trying next run:', err.message);
        logDecision(item, 'waiting', { reason: `visual kei check failed (${err.message.slice(0, 80)}); next run` });
        continue;
      }
      if (!check.vk) {
        console.log(`  → Not VK (check): ${check.note}`);
        logDecision(item, 'not_vk', { reason: `Sonnet check: ${check.note}` });
        posted.add(id);
        continue;
      }
      console.log(`  → VK check passed: ${check.note}`);
      item.vkCheck = check.note;
    }

    // Validate all candidate images through the proxy (GET check, not HEAD)
    const validImages = [];
    for (const url of imageUrls.filter(u => !isBlockedImage(u)).slice(0, 6)) { // cap at 6 to avoid too many requests
      const ok = await isImageAccessible(url);
      if (ok) {
        validImages.push(url);
        console.log(`  → Image verified: ${url.slice(0, 80)}`);
      } else {
        console.log(`  → Image blocked/unreachable: ${url.slice(0, 80)}`);
      }
    }

    // The site rejects a post whose main image is already on another post
    const usedImages = loadUsedImages();
    let imageUrl = validImages.find(u => !usedImages.has(originalImageUrl(u))) || null;
    const extraImages = validImages.filter(u => u !== imageUrl).map(u => proxiedImageUrl(u, 800));

    // Enrich with Claude
    let enriched;
    try {
      enriched = await enrichWithClaude(anthropic, item, rawContent, isVKDedicatedSource(item.link), extraImages);
    } catch (err) {
      console.warn('  → Claude error:', err.message);
      logDecision(item, 'error', { reason: err.message.slice(0, 160) });
      posted.add(id); // skip it next time too
      continue;
    }

    if (!enriched || enriched.notVK !== undefined) {
      console.log('  → Not VK content, skipping');
      logDecision(item, 'not_vk', { reason: enriched?.unusable ? 'AI reply came back in the wrong format' : enriched?.notVK ? `AI: ${enriched.notVK}` : 'AI judged it not visual kei' });
      posted.add(id);
      continue;
    }

    // Same news as a recent post, from another source? Interviews are let through.
    try {
      const duplicate = isInterview(item.title, enriched.title) ? null : await findDuplicateStory(anthropic, enriched);
      if (duplicate) {
        console.log(`  → Same story as ${duplicate.file}, skipping: "${enriched.title}"`);
        logDecision(item, 'duplicate', { reason: 'same story as a recent post', post: duplicate.file, written: enriched.title });
        posted.add(id);
        continue;
      }
    } catch (err) {
      console.warn(`  → Duplicate check failed, will retry next run: ${err.message}`);
      logDecision(item, 'waiting', { reason: 'duplicate check failed; tries again next run' });
      continue;
    }

    // Nothing usable in the source article
    let imageVia = 'story';
    if (!imageUrl) {
      const found = await findPostImage({
        artist: findArtist(enriched.title, enriched.labels),
        release: enriched.title.match(/["“](.+?)["”]/)?.[1],
        headline: enriched.title,
        youtubeId,
        used: usedImages,
      });
      imageUrl = found.url;
      imageVia = found.via;
      console.log(`  → Image from ${found.via}: ${imageUrl.slice(0, 80)}`);
    }

    // Check for related review to link internally
    const relatedReview = findRelatedReview(enriched.title, enriched.content, reviewedAlbums);
    if (relatedReview) console.log(`  → Related review found: "${relatedReview.title}"`);

    // Find matching band profile for internal linking
    const bandProfile = findBandProfile(enriched.title, enriched.content, bandProfiles);
    if (bandProfile) console.log(`  → Band profile found: "${bandProfile.name}"`);

    // Pick related posts (prefer same artist, fallback to recent)
    const relatedPostsForItem = findRelatedPosts(enriched.labels, recentPosts);

    // Publish to GitHub Pages
    try {
      const postUrl = await publishToJekyll(enriched, item, imageUrl, relatedReview, bandProfile, youtubeId, relatedPostsForItem);
      posted.add(id);
      postedCount++;
      logDecision(item, 'published', { post: postUrl, written: enriched.title, ...(item.vkCheck && { reason: `Sonnet check: ${item.vkCheck}` }) });
      saveRecentPost({ title: enriched.title, url: postUrl, published: new Date().toISOString(), labels: enriched.labels, image: imageUrl });
      // A stand-in picture (placeholder, CD cover): ask on Telegram for a real photo
      if (needsPhoto(imageVia) && item.postFile) {
        await recordPhotoRequest({
          file: item.postFile, title: enriched.title, url: postUrl, sourceUrl: item.link,
          current: imageUrl, via: imageVia, artist: findArtist(enriched.title, enriched.labels), youtubeId,
        }).catch(err => console.warn(`  → Couldn't record a photo request: ${err.message}`));
      }
      // Save YouTube ID for monthly video roundup
      if (youtubeId) {
        const artist = extractArtistFromTitle(enriched.title);
        saveMonthlyVideo({ videoId: youtubeId, postTitle: enriched.title, postUrl, artist });
        console.log(`  → Video saved for monthly roundup`);
      }
    } catch (err) {
      console.error('  → Publish failed:', err.message);
      logDecision(item, 'waiting', { reason: `publish failed (${err.message.slice(0, 80)}); tries again next run` });
      // Don't mark as posted — will retry next run
    }

    // Polite delay between posts
    if (postedCount < MAX_POSTS_PER_RUN) {
      await new Promise(r => setTimeout(r, 3000));
    }
  }

  // Save updated history
  writeFileSync(POSTED_FILE, JSON.stringify([...posted], null, 2));
  saveDecisions();
  console.log(`\nDone. Posted ${postedCount} new item(s).`);

  if (postedCount > 0) {
    await pingGoogle();
    await sendTelegram(`🎸 <b>VKNews</b>: posted ${postedCount} new article${postedCount > 1 ? 's' : ''}.`);
  }

  await fetchAndSavePopularAndBirthdays();
}

main().catch(async err => {
  console.error('Fatal error:', err);
  await sendTelegram(`⚠️ <b>VKNews pipeline error:</b> ${err.message}`);
  process.exit(1);
});
