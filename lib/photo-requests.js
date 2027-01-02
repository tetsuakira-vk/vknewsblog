/**
 * Photo requests: when a news post goes up with the site placeholder or an
 * old CD cover, the robot asks on Telegram for a better picture.
 *
 *   pipeline.js        records a request (recordPhotoRequest) with the photos
 *                      it could find in the story and the story's X links
 *   instagram-poster.js sends it (sendPhotoRequests), reads the answer
 *                      (handlePhotoUpdate) and, once a photo is chosen, puts it
 *                      on the post (applyChosenPhotos). The post's Instagram
 *                      approval waits until then (holdForPhoto).
 *
 * The answer is a reply to the Telegram message:
 *   a number       use that photo from the album
 *   a photo        (saved from the band's X post, say) goes on the post
 *   an image link  is downloaded and goes on the post
 *   keep           leave the picture as it is
 *
 * X turns away scripts, so the robot can't fetch photos from X posts itself:
 * the message shows the X post as a link preview, and you send the photo.
 * Photos you send or link are saved on the site (assets/images/posts/), as
 * X's image server refuses the image proxy the site uses.
 *
 * State: photo-requests.json (owned by these functions).
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import * as cheerio from 'cheerio';
import sharp from 'sharp';
import { siteRepo } from './paths.js';
import { proxiedImageUrl, pushWithRebase } from './jekyll.js';
import {
  PLACEHOLDER_IMAGE, isBlockedImage, isImageAccessible, loadUsedImages, originalImageUrl,
  fetchYoutubeThumbnail, loadBandImages, fetchArtistCovers, normalizeName,
} from './images.js';

const FILE = './photo-requests.json';
const SITE = 'https://vkchronicle.com';
const ASSET_DIR = 'assets/images/posts';
const UA = 'Mozilla/5.0 (compatible; VKNewsBot/1.0; +https://vkchronicle.com)';
const MAX_OPTIONS = 9;          // a Telegram album holds 10; one number per photo
const EXPIRE_HOURS = 36;        // Instagram only takes posts under 48 hours old
const LIVE_WAIT_MINUTES = 60;   // how long Instagram waits for a new photo to be online

// Pictures that are a stand-in rather than a photo of the story
const STAND_IN = new Set(['site image', 'release cover', 'iTunes cover', 'Cover Art Archive']);
export const needsPhoto = via => STAND_IN.has(via);

// ─── State ────────────────────────────────────────────────────────────────────

export function loadRequests() {
  if (!existsSync(FILE)) return { nextNum: 0, items: {} };
  try { return JSON.parse(readFileSync(FILE, 'utf8')); } catch { return { nextNum: 0, items: {} }; }
}
export function saveRequests(state) {
  writeFileSync(FILE, JSON.stringify(state, null, 2) + '\n');
}

// ─── Finding photos ───────────────────────────────────────────────────────────

const JUNK_IMAGE = /logo|icon|avatar|emoji|sprite|banner|badge|button|spacer|blank|placeholder|ogp-trend|images-amazon|amazon\.com|\.svg(\?|$)|\.gif(\?|$)/i;

function absolute(src, base) {
  try { return new URL(src, base).href; } catch { return null; }
}

// Photos and X post links from the story's own page
export async function storyPhotos(sourceUrl) {
  const out = { images: [], xLinks: [] };
  if (!sourceUrl) return out;
  let html;
  try {
    const res = await fetch(sourceUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return out;
    html = await res.text();
  } catch { return out; }
  const $ = cheerio.load(html);
  const add = src => {
    const url = src && absolute(src.trim(), sourceUrl);
    if (url && /^https?:/.test(url) && !JUNK_IMAGE.test(url) && !out.images.includes(url)) out.images.push(url);
  };
  add($('meta[property="og:image"]').attr('content'));
  $('article img, main img, .entry-content img, .post-body img, .article-body img, .news-body img').each((_, el) => {
    const width = parseInt($(el).attr('width') || '9999', 10);
    if (width < 200) return;
    const srcset = ($(el).attr('srcset') || '').split(',').map(s => s.trim().split(/\s+/)[0]).filter(Boolean);
    add(srcset.at(-1) || $(el).attr('data-src') || $(el).attr('src'));
  });
  const seen = new Set();
  for (const m of html.matchAll(/https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d{5,25})/g)) {
    if (seen.has(m[2])) continue;
    seen.add(m[2]);
    out.xLinks.push(`https://x.com/${m[1]}/status/${m[2]}`);
  }
  out.xLinks = out.xLinks.slice(0, 3);
  return out;
}

// Photos to offer, best first: the story's own, the video's, the band's
// photo from its page here, then its CD covers
export async function gatherPhotoOptions({ sourceUrl, artist, headline, youtubeId, current }) {
  const used = loadUsedImages();
  const { images, xLinks } = await storyPhotos(sourceUrl);
  const candidates = images.map(url => ({ url, from: 'story' }));
  const still = youtubeId ? await fetchYoutubeThumbnail(youtubeId) : null;
  if (still) candidates.push({ url: still, from: 'video' });
  const band = loadBandImages().get(normalizeName(artist || ''));
  for (const url of band?.photos || []) candidates.push({ url, from: 'band photo' });
  for (const url of (await fetchArtistCovers(artist, headline).catch(() => [])).slice(0, 3)) candidates.push({ url, from: 'CD cover' });

  const now = originalImageUrl(current || '');
  const options = [];
  for (const c of candidates) {
    if (options.length >= MAX_OPTIONS) break;
    if (c.url === now || used.has(c.url) || isBlockedImage(c.url) || options.some(o => o.url === c.url)) continue;
    if (await isImageAccessible(c.url)) options.push(c);
  }
  return { options, xLinks };
}

export async function recordPhotoRequest({ file, title, url, sourceUrl, current, via, artist, youtubeId }) {
  const state = loadRequests();
  if (state.items[file]) return;
  const { options, xLinks } = await gatherPhotoOptions({ sourceUrl, artist, headline: title, youtubeId, current });
  state.items[file] = {
    file, title, url, source: sourceUrl || null, current: current || null, via,
    options, xLinks, status: 'new', createdAt: new Date().toISOString(),
  };
  saveRequests(state);
  console.log(`  → Photo request recorded (${options.length} photo(s) found, ${xLinks.length} X link(s))`);
}

// ─── Telegram ─────────────────────────────────────────────────────────────────

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const NOW_NAME = { 'site image': 'the site placeholder', 'release cover': 'a CD cover', 'iTunes cover': 'an old CD cover', 'Cover Art Archive': 'an old CD cover' };

function promptText(r, status = '') {
  const lines = [`🖼 <b>#P${r.num} ${status || 'Photo needed'}</b>`, `<a href="${r.url}">${esc(r.title)}</a>`];
  if (status) return lines.join('\n');
  lines.push(`Now: ${NOW_NAME[r.via] || 'a stand-in picture'}.`);
  lines.push(r.options.length > 1 ? `Photos from the story and the band: <b>1 to ${r.options.length}</b> in the album above.`
    : r.options.length ? 'One photo from the story or the band: <b>1</b>, above.'
    : 'The robot found no photos it can use in the story.');
  if (r.xLinks.length) {
    lines.push(`\nThe band's X post${r.xLinks.length > 1 ? 's' : ''} (the robot can't fetch photos from X; the preview shows them):`);
    for (const l of r.xLinks) lines.push(l);
  } else if (r.source) {
    lines.push(`\nStory: ${r.source}`);
  }
  lines.push('\nReply to this message with:');
  if (r.options.length) lines.push('• a number, to use that photo');
  lines.push('• a photo, or an image link, to use that instead');
  lines.push('• <b>keep</b>, to leave it as it is');
  return lines.join('\n');
}

function promptButtons(r) {
  const nums = r.options.map((_, i) => ({ text: String(i + 1), callback_data: `ph:${i + 1}:${r.num}` }));
  const rows = [];
  for (let i = 0; i < nums.length; i += 5) rows.push(nums.slice(i, i + 5));
  rows.push([{ text: 'Keep as it is', callback_data: `ph:k:${r.num}` }]);
  return rows;
}

// Send the requests not yet sent; drop the ones nobody answered
export async function sendPhotoRequests({ tg, chat, bot, dry = false }) {
  const state = loadRequests();
  const now = Date.now();
  let changed = false;
  for (const r of Object.values(state.items)) {
    if (r.status === 'asked' && now - Date.parse(r.createdAt) > EXPIRE_HOURS * 3600e3) {
      r.status = 'expired';
      changed = true;
      if (!dry) await tg('editMessageText', { chat_id: chat, message_id: r.messageId, parse_mode: 'HTML', text: promptText(r, '⌛ Expired: picture left as it is'), link_preview_options: { is_disabled: true } }).catch(() => {});
    }
    if (r.status !== 'new') continue;
    if (!existsSync(path.join(siteRepo, '_posts', r.file))) { r.status = 'gone'; changed = true; continue; }
    if (dry) { console.log(`  would ask for a photo: ${r.title} (${r.options.length} options, ${r.xLinks.length} X links)`); continue; }
    r.num = state.nextNum = (state.nextNum || 0) + 1;
    try {
      let albumIds = [];
      if (r.options.length) {
        const album = await tg('sendMediaGroup', {
          chat_id: chat,
          media: r.options.map((o, i) => ({
            type: 'photo', media: proxiedImageUrl(o.url, 1000),
            caption: i === 0 ? `#P${r.num} photo 1${r.options.length > 1 ? ` of ${r.options.length}` : ''}` : `${i + 1}`,
          })),
        });
        albumIds = album.map(m => m.message_id);
      }
      const msg = await tg('sendMessage', {
        chat_id: chat, parse_mode: 'HTML', text: promptText(r),
        reply_markup: { inline_keyboard: promptButtons(r) },
        link_preview_options: r.xLinks.length ? { url: r.xLinks[0], prefer_large_media: true } : { is_disabled: true },
        ...(albumIds.length ? { reply_parameters: { message_id: albumIds[0] } } : {}),
      });
      Object.assign(r, { status: 'asked', messageId: msg.message_id, albumIds, bot, askedAt: new Date().toISOString() });
      console.log(`  Asked for a photo: #P${r.num} ${r.title}`);
    } catch (err) {
      console.warn(`  → Couldn't send the photo request for ${r.title}: ${err.message}`);
      delete r.num;
    }
    changed = true;
  }
  if (changed && !dry) saveRequests(state);
}

// Reads one Telegram update. Returns true when it was about a photo request.
export async function handlePhotoUpdate(u, { tg, chat, token, bot }) {
  const state = loadRequests();
  const open = Object.values(state.items).filter(r => r.status === 'asked' && (r.bot || bot) === bot);
  const reply = (msg, text) => tg('sendMessage', { chat_id: chat, text, reply_parameters: { message_id: msg.message_id } }).catch(() => {});

  // Button press
  const cb = u.callback_query;
  if (cb?.data?.startsWith('ph:')) {
    if (String(cb.message?.chat?.id) !== String(chat)) return true;
    const [, pick, num] = cb.data.split(':');
    const r = open.find(x => String(x.num) === num);
    let text = 'Already handled';
    if (r) text = choose(r, pick === 'k' ? { keep: true } : { option: Number(pick) }) || text;
    saveRequests(state);
    await tg('answerCallbackQuery', { callback_query_id: cb.id, text }).catch(() => {});
    return true;
  }

  const msg = u.message;
  if (!msg || String(msg.chat?.id) !== String(chat)) return false;
  const to = msg.reply_to_message?.message_id;
  let r = to && open.find(x => x.messageId === to || x.albumIds?.includes(to));
  const photo = msg.photo?.at(-1) || (msg.document?.mime_type?.startsWith('image/') ? msg.document : null);
  // A photo sent without replying: fine when only one request is waiting
  if (!r && photo && open.length === 1) r = open[0];
  if (!r) {
    if (photo) await reply(msg, open.length
      ? `Which post is that photo for? Reply to its "Photo needed" message (${open.map(x => `#P${x.num}`).join(' ')}) with the photo.`
      : 'No post is waiting for a photo just now.');
    return Boolean(photo);
  }

  const text = (msg.text || msg.caption || '').trim();
  let done;
  if (photo) {
    try {
      const file = await tg('getFile', { file_id: photo.file_id });
      const res = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`download ${res.status}`);
      done = choose(r, { bytes: Buffer.from(await res.arrayBuffer()) });
    } catch (err) { done = null; await reply(msg, `Couldn't get that photo from Telegram (${err.message}). Try sending it again.`); }
  } else if (/^https?:\/\/\S+$/i.test(text)) {
    done = await fromLink(r, text).catch(err => { reply(msg, `Couldn't use that link: ${err.message}. Save the photo and send it instead.`); return null; });
  } else if (/^(keep|skip|no|leave)\b/i.test(text)) {
    done = choose(r, { keep: true });
  } else if (/^#?\d{1,2}$/.test(text)) {
    done = choose(r, { option: Number(text.replace('#', '')) });
    if (!done) await reply(msg, `There's no photo ${text}. Pick 1 to ${r.options.length}, send a photo, or reply keep.`);
  } else {
    await reply(msg, `For #P${r.num}, reply with a number${r.options.length ? ` (1 to ${r.options.length})` : ''}, a photo, an image link, or keep.`);
  }
  if (done) {
    saveRequests(state);
    await reply(msg, `#P${r.num}: ${done}`);
  }
  return true;

  // Marks the request; the picture itself goes on the post in applyChosenPhotos
  function choose(req, { keep, option, bytes }) {
    if (keep) { Object.assign(req, { status: 'kept', answeredAt: new Date().toISOString() }); return 'Keeping the picture as it is.'; }
    if (option) {
      const o = req.options[option - 1];
      if (!o) return null;
      Object.assign(req, { status: 'chosen', chosen: { url: o.url }, answeredAt: new Date().toISOString() });
      return `Using photo ${option}. It goes on the post in a few minutes.`;
    }
    if (bytes) {
      const name = saveAsset(req, bytes);
      Object.assign(req, { status: 'chosen', chosen: { asset: name }, answeredAt: new Date().toISOString() });
      return 'Got the photo. It goes on the post in a few minutes.';
    }
    return null;
  }

  async function fromLink(req, link) {
    const res = await fetch(link, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`the site answered ${res.status}`);
    if (!(res.headers.get('content-type') || '').startsWith('image/')) throw new Error("it isn't a picture (it's a page)");
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > 20e6) throw new Error('the picture is too big');
    return choose(req, { bytes });
  }
}

// Written to disk now, committed by applyChosenPhotos
const pendingAssets = new Map();
function saveAsset(r, bytes) {
  const name = `${ASSET_DIR}/${r.file.replace(/\.md$/, '')}-${Date.now().toString(36)}.jpg`;
  pendingAssets.set(name, bytes);
  return name;
}

// Puts the chosen pictures on their posts and pushes them to the site
export async function applyChosenPhotos() {
  const state = loadRequests();
  const chosen = Object.values(state.items).filter(r => r.status === 'chosen');
  if (!chosen.length) return;
  const changed = [];
  for (const r of chosen) {
    const postPath = path.join(siteRepo, '_posts', r.file);
    if (!existsSync(postPath)) { r.status = 'gone'; continue; }
    let original;
    if (r.chosen.asset) {
      const bytes = pendingAssets.get(r.chosen.asset);
      if (!bytes) { r.status = 'asked'; continue; } // lost between runs: ask again by leaving it open
      const jpg = await sharp(bytes).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 85, mozjpeg: true }).toBuffer();
      mkdirSync(path.join(siteRepo, ASSET_DIR), { recursive: true });
      writeFileSync(path.join(siteRepo, r.chosen.asset), jpg);
      changed.push(r.chosen.asset);
      original = `${SITE}/${r.chosen.asset}`;
    } else {
      original = r.chosen.url;
    }
    const raw = readFileSync(postPath, 'utf8');
    const line = `image: "${proxiedImageUrl(original, 800)}"`;
    const updated = /^image:.*$/m.test(raw.split(/^---\s*$/m)[1] || '')
      ? raw.replace(/^image:.*$/m, line)
      : raw.replace(/^(source:.*)$/m, `$1\n${line}`);
    writeFileSync(postPath, updated);
    changed.push(`_posts/${r.file}`);
    Object.assign(r, { status: 'done', image: original, doneAt: new Date().toISOString() });
    console.log(`  Photo put on ${r.file}`);
  }
  if (changed.length) {
    execSync(`git -C "${siteRepo}" add ${changed.map(f => `"${f}"`).join(' ')}`, { stdio: 'pipe' });
    execSync(`git -C "${siteRepo}" commit -m "New photo for ${chosen.length} post(s), chosen on Telegram"`, { stdio: 'pipe' });
    pushWithRebase();
  }
  saveRequests(state);
}

// Should the Instagram approval for this post wait? Yes while the photo is
// being asked for, and for a while after one is chosen until it is online.
export async function holdForPhoto(file) {
  const r = loadRequests().items[file];
  if (!r) return false;
  if (['new', 'asked', 'chosen'].includes(r.status)) return true;
  if (r.status === 'done' && Date.now() - Date.parse(r.doneAt) < LIVE_WAIT_MINUTES * 60e3) {
    return !(await isImageAccessible(r.image));
  }
  return false;
}

export { PLACEHOLDER_IMAGE };
