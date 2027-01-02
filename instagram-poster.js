/**
 * instagram-poster.js
 * Sends each new news story (and up to 2 interviews a month) to Telegram for
 * approval, then posts the approved ones to Instagram: the story's picture,
 * plus the band's photo as a second slide when the band has a profile on the
 * site. When the profile has an `instagram:` handle, the band is tagged and
 * named in the caption, and the approval message offers a collaborator invite.
 *
 * Approvals use their own Telegram bot (INSTAGRAM_TELEGRAM_BOT_TOKEN), so
 * nothing else reading the news bot can take the button presses. Without it
 * the news bot (TELEGRAM_BOT_TOKEN) is used.
 *
 * Each run:
 *   1. reads the approvals from Telegram: text replies (ok, skip, only, collab,
 *      or "ok 41 42 skip 43" by number), and button presses made just before
 *      the run (Telegram drops presses no bot answers within about 3 minutes)
 *   2. posts the approved stories to Instagram
 *   3. sends new eligible posts from the site's _posts to Telegram
 * It also runs the "Photo needed" requests (lib/photo-requests.js): reads the
 * answers, puts chosen photos on their posts, sends new requests, and holds a
 * post's approval until its photo is sorted.
 *
 * The monthly features made by instagram-features.js (interview of the month,
 * "Out in <month>") are sent the same way once their cards are on GitHub.
 *
 * Nothing goes to Instagram without a button press. Only posts newer than the
 * first run are considered, so the back catalogue is never sent.
 *
 * Usage:
 *   node instagram-poster.js         # normal run
 *   node instagram-poster.js --dry   # show what would be sent; sends and posts nothing
 *   node instagram-poster.js --peek  # how many button presses Telegram is holding; reads none
 *   node instagram-poster.js --dry --since 2026-12-27   # dry run over an earlier window
 *   INSTAGRAM_SEND_POST=<_posts file name> node instagram-poster.js   # also send that one post, whatever its age
 *
 * Needs INSTAGRAM_ACCESS_TOKEN, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, ANTHROPIC_API_KEY;
 * INSTAGRAM_TELEGRAM_BOT_TOKEN when the Instagram bot exists.
 * State: instagram-queue.json (owned by this script).
 */
import 'dotenv/config';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import Anthropic from '@anthropic-ai/sdk';
import { siteRepo } from './lib/paths.js';
import { originalImageUrl, isBlockedImage, PLACEHOLDER_IMAGE } from './lib/images.js';
import { sendPhotoRequests, handlePhotoUpdate, applyChosenPhotos, holdForPhoto } from './lib/photo-requests.js';

const DRY = process.argv.includes('--dry');
const STATE_FILE = 'instagram-queue.json';
const FEATURES_FILE = 'instagram-features.json'; // made by instagram-features.js
const IG_ID = process.env.INSTAGRAM_USER_ID || '17841414205807970'; // @vkchronicle
const IG_TOKEN = process.env.INSTAGRAM_ACCESS_TOKEN;
const MAIN_TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const IG_TG_TOKEN = process.env.INSTAGRAM_TELEGRAM_BOT_TOKEN;
const TG_TOKEN = IG_TG_TOKEN || MAIN_TG_TOKEN;
const TG_BOT = IG_TG_TOKEN ? 'instagram' : 'main';
const tokenFor = item => ((item.bot || 'main') === 'instagram' ? IG_TG_TOKEN : MAIN_TG_TOKEN);
const TG_CHAT = process.env.TELEGRAM_CHAT_ID;
const GRAPH = 'https://graph.facebook.com/v21.0';
const SITE = 'https://vkchronicle.com';

const MAX_INTERVIEWS_PER_MONTH = 2;
const MAX_NEW_PER_RUN = 6;
const MAX_POST_AGE_HOURS = 48;   // older posts are not sent for approval
const EXPIRE_PENDING_HOURS = 72; // unanswered approvals are dropped after this
const MAX_ATTEMPTS = 3;

// ─── Which posts go to Instagram ──────────────────────────────────────────────

// Round-ups, digests, recaps, reviews, birthdays and setlists stay off Instagram
const EXCLUDED_LABELS = /^(weekly digest|monthly roundup|month in review|monthly recap|reviews?|album review|single review|classic albums|setlists?|birthdays?)$/i;

function postKind(labels) {
  if (labels.some(l => EXCLUDED_LABELS.test(l))) return null;
  if (labels.some(l => /^interviews?$|^translated interview$/i.test(l))) return 'interview';
  if (labels.some(l => /^news$/i.test(l))) return 'news';
  return null;
}

// ─── Reading the site's posts ─────────────────────────────────────────────────

const field = (fm, key) => fm.match(new RegExp(`^${key}:\\s*"?(.*?)"?\\s*$`, 'm'))?.[1] || null;

function readPost(file) {
  const raw = readFileSync(path.join(siteRepo, '_posts', file), 'utf8');
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return null;
  const [, fm, body] = m;
  const labelsLine = field(fm, 'labels') || '';
  let labels = [];
  try { labels = JSON.parse(fm.match(/^labels:\s*(\[.*\])\s*$/m)?.[1] || '[]'); }
  catch { labels = labelsLine.replace(/[[\]"]/g, '').split(',').map(s => s.trim()).filter(Boolean); }
  const fileDate = file.slice(0, 10);
  const date = new Date(field(fm, 'date') || fileDate);
  const slug = file.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.md$/, '');
  return {
    file,
    title: (field(fm, 'title') || '').replace(/\\"/g, '"'),
    labels,
    date: isNaN(date) ? new Date(fileDate) : date,
    image: field(fm, 'image'),
    url: `${SITE}/${fileDate.slice(0, 4)}/${fileDate.slice(5, 7)}/${slug}/`,
    text: body.replace(/<[^>]+>/g, ' ').replace(/[#*_>`]|\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim(),
  };
}

const keyFor = file => createHash('sha1').update(file).digest('hex').slice(0, 12);

// ─── Band profiles ────────────────────────────────────────────────────────────

// "BUCK∞TICK", "Buck-Tick" and "buck-tick" all become "bucktick"
const norm = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
let bands = null;

function loadBands() {
  bands = new Map();
  const dir = path.join(siteRepo, '_bands');
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir).filter(f => f.endsWith('.md'))) {
    const fm = readFileSync(path.join(dir, f), 'utf8').split('---')[1] || '';
    const name = field(fm, 'name');
    if (!name) continue;
    const handle = (field(fm, 'instagram') || '').replace(/^@/, '').replace(/^https?:\/\/(www\.)?instagram\.com\//, '').replace(/\/.*$/, '');
    const band = {
      name,
      photo: field(fm, 'photo'),
      instagram: /^[A-Za-z0-9._]{1,30}$/.test(handle) ? handle : null,
    };
    for (const k of [norm(name), norm(f.replace(/\.md$/, ''))]) if (k && !bands.has(k)) bands.set(k, band);
  }
}

// The band a post is about: the first of its labels that names a band profile
function bandFor(post) {
  if (!bands) loadBands();
  for (const label of post.labels || []) {
    const band = bands.get(norm(label));
    if (band) return band;
  }
  return null;
}

// ─── Pictures ─────────────────────────────────────────────────────────────────

const LASTFM_BLANK = /2a96cbd8b46e442fc41c2b86b821562f/; // Last.fm's grey star

function usableOriginal(image) {
  const original = originalImageUrl(image || '');
  if (!original || original === PLACEHOLDER_IMAGE || /placeholder/i.test(original) || isBlockedImage(original) || LASTFM_BLANK.test(original)) return null;
  return original;
}

async function imageSize(base) {
  const res = await fetch(`${base}&output=json`, { signal: AbortSignal.timeout(20000) });
  const { width, height } = await res.json();
  return width && height ? { width, height } : null;
}

async function checkedJpeg(url) {
  const check = await fetch(url, { signal: AbortSignal.timeout(20000) });
  return check.ok && (check.headers.get('content-type') || '').startsWith('image/jpeg') ? url : null;
}

// Instagram wants a public JPEG between 4:5 (tall) and 1.91:1 (wide). Keep the
// picture's own shape when it fits; crop around the subject only when it doesn't.
// Returns { url, width, height } of the picture Instagram will get.
async function instagramImage(image) {
  const original = usableOriginal(image);
  if (!original) return null;
  const base = `https://images.weserv.nl/?url=${encodeURIComponent(original)}`;
  try {
    const size = await imageSize(base);
    if (!size || size.width < 320) return null;
    const ratio = size.width / size.height;
    const [w, h, crop] = ratio < 0.8 ? [1080, 1350, true]
      : ratio > 1.91 ? [1080, 566, true]
      : [1080, Math.round(1080 / ratio), false];
    const url = await checkedJpeg(`${base}&w=${w}${crop ? `&h=${h}&fit=cover&a=attention` : ''}&output=jpg&q=90`);
    return url ? { url, original, width: w, height: h } : null;
  } catch { return null; }
}

// A second slide cut to the first slide's shape, because Instagram crops every
// slide of a carousel to the shape of the first.
async function slideLike(image, first) {
  const original = usableOriginal(image);
  if (!original || original === first.original) return null;
  const base = `https://images.weserv.nl/?url=${encodeURIComponent(original)}`;
  try {
    const size = await imageSize(base);
    if (!size || size.width < 500) return null; // too small to look good full width
    // Crop to fill the frame when little is lost; otherwise show the whole
    // photo on black, so faces are never cut off
    const own = size.width / size.height;
    const target = first.width / first.height;
    const kept = Math.min(own, target) / Math.max(own, target);
    const fit = kept >= 0.7 ? 'fit=cover&a=attention' : 'fit=contain&cbg=black';
    return await checkedJpeg(`${base}&w=${first.width}&h=${first.height}&${fit}&output=jpg&q=90`);
  } catch { return null; }
}

// Band photo slide, handle and caption mention for an item
async function addBandExtras(item, post, first) {
  const band = bandFor(post);
  item.band = band?.name || null;
  item.instagram = band?.instagram || null;
  const second = band?.photo ? await slideLike(band.photo, first) : null;
  item.slides = second ? [first.url, second] : [first.url];
  if (item.instagram && !item.caption.includes(`@${item.instagram}`)) {
    item.caption = item.caption.replace('\n\nFull story at', `\n\nFollow @${item.instagram}\nFull story at`);
  }
}

// ─── Caption ──────────────────────────────────────────────────────────────────

const BASE_TAGS = ['#visualkei', '#ヴィジュアル系', '#vkei', '#jrock'];

function fallbackCaption(post) {
  const summary = post.text.split(/(?<=[.!?])\s+/).slice(0, 2).join(' ').slice(0, 400);
  return `${post.title}\n\n${summary}`;
}

async function writeCaption(anthropic, post) {
  let lead = fallbackCaption(post);
  let tags = [];
  try {
    const msg = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 400,
      messages: [{
        role: 'user',
        content: `Write an Instagram caption for this visual kei news story from VK Chronicle.

Return JSON only: {"summary": "...", "hashtags": ["#..."]}
- summary: 2 or 3 short sentences in plain English, under 350 characters. Only facts from the article. No emoji, no hype words, no "link in bio".
- hashtags: 1 to 3 tags: the band or artist name, and the release title if there is one, each exactly as written in the article with spaces and punctuation removed (for example #DEZERT, #PANDRA). Nothing else: no venues, tours, years, campaigns, site names or genre tags.

Headline: ${post.title}
Article: ${post.text.slice(0, 2500)}`,
      }],
    });
    const json = JSON.parse(msg.content[0]?.text?.match(/\{[\s\S]*\}/)?.[0] || '{}');
    if (json.summary && json.summary.length > 40) lead = `${post.title}\n\n${json.summary.trim()}`;
    if (Array.isArray(json.hashtags)) {
      tags = json.hashtags.map(t => '#' + String(t).replace(/^#/, '').replace(/[^\p{L}\p{N}_]/gu, '')).filter(t => t.length > 2).slice(0, 3);
    }
  } catch (err) {
    console.warn(`  → Caption from Claude failed, using the article's opening: ${err.message}`);
  }
  const seen = new Set();
  const allTags = [...tags.filter(t => !/chronicle|visualkei|vkei/i.test(t)), ...BASE_TAGS]
    .filter(t => !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase())).join(' ');
  return `${lead}\n\nFull story at vkchronicle.com, link in bio.\n\n${allTags}`.slice(0, 1000);
}

// ─── Telegram ─────────────────────────────────────────────────────────────────

async function tg(method, payload, token = TG_TOKEN) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  if (!body.ok) throw new Error(`Telegram ${method}: ${body.description || res.status}`);
  return body.result;
}

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function approvalText(item, status = '') {
  const kindName = { releases: 'monthly releases', 'interview-feature': 'interview of the month', setlists: 'setlists of the month' }[item.kind] || item.kind;
  const head = (item.num ? `<b>#${item.num}</b> ` : '') + (status || `📸 <b>Instagram?</b> (${kindName})`);
  const slides = item.feature ? `${item.slides.length} slides: this one, the rest below`
    : (item.slides?.length || 1) > 1 ? `2 pictures: this one, then the ${esc(item.band)} photo below` : '1 picture';
  const tags = item.feature ? (item.handles?.length ? `Tags ${item.handles.map(h => `@${esc(h)}`).join(', ')}` : 'No band tags')
    : item.instagram ? `Tags @${esc(item.instagram)}` : 'No band tag (no Instagram on the band profile)';
  const how = status ? '' : `\nReply <b>ok</b>, <b>skip</b>${!item.feature && (item.slides?.length || 1) > 1 ? ', <b>only</b>' : ''}${item.instagram ? ', <b>collab</b>' : ''} to this message.`;
  const top = `${head}\n<a href="${item.url}">${esc(item.title)}</a>\n<i>${slides}. ${tags}.</i>${how}\n\n`;
  const room = 1024 - top.replace(/<[^>]+>/g, '').length - 2;
  return top + (item.caption.length <= room ? esc(item.caption) : `${esc(item.caption.slice(0, room))}…`);
}

function approvalButtons(item, key) {
  const rows = [[
    { text: '✅ Post to Instagram', callback_data: `ig:p:${key}` },
    { text: '✖️ Skip', callback_data: `ig:s:${key}` },
  ]];
  if (!item.feature && (item.slides?.length || 1) > 1) rows.push([{ text: '🖼 Post story picture only', callback_data: `ig:o:${key}` }]);
  if (item.instagram) rows.push([{ text: `🤝 Post + invite @${item.instagram} to collaborate`, callback_data: `ig:c:${key}` }]);
  return rows;
}

async function sendApproval(item, key, state) {
  if (!item.num) item.num = state.nextNum = (state.nextNum || 0) + 1;
  const msg = await tg('sendPhoto', {
    chat_id: TG_CHAT, photo: item.slides?.[0] || item.igImage, parse_mode: 'HTML',
    caption: approvalText(item),
    reply_markup: { inline_keyboard: approvalButtons(item, key) },
  });
  item.messageId = msg.message_id;
  item.bot = TG_BOT;
  if (item.feature && item.slides.length > 1) {
    try {
      const group = await tg('sendMediaGroup', {
        chat_id: TG_CHAT, reply_parameters: { message_id: msg.message_id },
        media: item.slides.slice(1, 10).map((url, i) => ({ type: 'photo', media: url, ...(i === 0 ? { caption: `#${item.num} slides 2 to ${item.slides.length}` } : {}) })),
      });
      item.slideMessageIds = group.map(m => m.message_id);
    } catch (err) { console.warn(`  → Couldn't show the other slides: ${err.message}`); }
  } else if (item.slides?.length > 1) {
    try {
      const second = await tg('sendPhoto', {
        chat_id: TG_CHAT, photo: item.slides[1], caption: `#${item.num} picture 2: ${item.band}`,
        reply_parameters: { message_id: msg.message_id },
      });
      item.slideMessageId = second.message_id;
    } catch (err) { console.warn(`  → Couldn't show picture 2: ${err.message}`); }
  }
}

async function setStatus(item, status) {
  if (DRY || !item.messageId || !tokenFor(item)) return;
  try {
    await tg('editMessageCaption', {
      chat_id: TG_CHAT, message_id: item.messageId,
      caption: approvalText(item, status), parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [] },
    }, tokenFor(item));
  } catch (err) {
    console.warn(`  → Couldn't update the Telegram message: ${err.message}`);
  }
}

// Approvals still waiting on the news bot move to the Instagram bot once it exists
async function moveToInstagramBot(state) {
  if (TG_BOT !== 'instagram') return;
  for (const [key, item] of Object.entries(state.items)) {
    if (item.status !== 'pending' || item.bot === 'instagram') continue;
    try {
      if (!item.slides && existsSync(path.join(siteRepo, '_posts', item.file))) {
        const post = readPost(item.file);
        const first = await instagramImage(post.image);
        if (first) await addBandExtras(item, post, first);
      }
      const oldMessage = item.messageId;
      await sendApproval(item, key, state);
      if (oldMessage && MAIN_TG_TOKEN) {
        await tg('editMessageReplyMarkup', { chat_id: TG_CHAT, message_id: oldMessage, reply_markup: { inline_keyboard: [] } }, MAIN_TG_TOKEN)
          .catch(() => {});
      }
      console.log(`  Moved to the Instagram bot: ${item.title}`);
    } catch (err) {
      console.warn(`  → Couldn't move ${item.title} to the Instagram bot: ${err.message}`);
    }
  }
}

// ─── Approvals ────────────────────────────────────────────────────────────────

// Telegram drops a button press after about 3 minutes unless a bot answers it,
// and the robot only runs every 20 minutes, so presses are a bonus. Text
// replies wait for 24 hours, and are the main way to approve:
//   a reply to one approval message:  ok · skip · only · collab
//   one message for several:          ok 41 42 skip 43 · ok all · ok all except 44
const ACTION_WORDS = {
  ok: 'p', post: 'p', yes: 'p', y: 'p', approve: 'p', '✅': 'p', '👍': 'p',
  skip: 's', no: 's', n: 's', '✖️': 's', '❌': 's',
  only: 'o', single: 'o', collab: 'c',
};

function decide(item, action) {
  if (!item || item.status !== 'pending') return null;
  if (action === 'c' && !item.instagram) action = 'p';
  if (action === 's') {
    item.status = 'skipped';
  } else {
    item.status = 'approved';
    item.storyPictureOnly = action === 'o';
    item.collab = action === 'c';
  }
  item.decidedAt = new Date().toISOString();
  console.log(`  ${item.status}${action === 'o' ? ' (story picture only)' : action === 'c' ? ' (with invite)' : ''}: ${item.title}`);
  return action;
}

const statusFor = (item, action) => action === 's' ? '✖️ <b>Skipped</b>'
  : `⏳ <b>Approved${action === 'o' ? ' (story picture only)' : action === 'c' ? ` (inviting @${esc(item.instagram)})` : ''}</b>: posting to Instagram…`;

// Reads one text message; returns [{ item, action }] or null when it can't tell
function parseReply(text, replyTo, items, bot) {
  const pending = items.filter(i => i.status === 'pending' && (i.bot || 'main') === bot);
  const words = text.toLowerCase().replace(/[,.;:!]+/g, ' ').split(/\s+/).filter(Boolean);
  const replied = replyTo && pending.find(i => i.messageId === replyTo || i.slideMessageId === replyTo || i.slideMessageIds?.includes(replyTo));
  if (replied) {
    const action = ACTION_WORDS[words[0]];
    return action ? [{ item: replied, action }] : null;
  }
  // A bare "ok" when only one approval is waiting means that one
  if (words.length === 1 && ACTION_WORDS[words[0]] && pending.length === 1) return [{ item: pending[0], action: ACTION_WORDS[words[0]] }];
  const byNum = new Map(pending.filter(i => i.num).map(i => [i.num, i]));
  const picks = new Map();
  let action = null, all = null, except = false;
  const excluded = new Set();
  for (const w of words) {
    if (ACTION_WORDS[w]) { action = ACTION_WORDS[w]; except = false; continue; }
    if (w === 'all') { if (!action) return null; all = action; continue; }
    if (w === 'except' || w === 'but') { except = true; continue; }
    const m = w.match(/^#?(\d{1,4})$/);
    if (!m) return null;
    const num = Number(m[1]);
    if (!byNum.has(num)) return null;
    if (except) excluded.add(num);
    else if (action) picks.set(num, action);
    else return null;
  }
  if (all) for (const i of pending) if (i.num && !picks.has(i.num) && !excluded.has(i.num)) picks.set(i.num, all);
  return picks.size ? [...picks].map(([num, a]) => ({ item: byNum.get(num), action: a })) : null;
}

const LABEL = { p: 'Posting', o: 'Posting (story picture only)', c: 'Posting with invite', s: 'Skipped' };

async function readApprovals(state, bot = TG_BOT, token = TG_TOKEN) {
  state.offsets ||= { main: state.offset || 0 };
  delete state.offset;
  try {
    const [me, hook] = await Promise.all([tg('getMe', {}, token), tg('getWebhookInfo', {}, token)]);
    console.log(`  Telegram @${me.username}: ${hook.pending_update_count} waiting${hook.url ? ', webhook set (presses go there, not here)' : ''}`);
  } catch (err) { console.warn(`  → Telegram check failed: ${err.message}`); }
  const updates = await tg('getUpdates', { offset: state.offsets[bot] || 0, timeout: 0, allowed_updates: ['callback_query', 'message'] }, token);
  if (updates.length) console.log(`  ${updates.length} update(s) read from the ${bot === 'main' ? 'news' : 'Instagram'} bot`);
  const items = Object.values(state.items);
  for (const u of updates) {
    state.offsets[bot] = u.update_id + 1;

    // An answer to a "Photo needed" message (lib/photo-requests.js)
    if (bot === TG_BOT && await handlePhotoUpdate(u, { tg, chat: TG_CHAT, token, bot })) continue;

    // A button press (only arrives if it was made just before this run)
    const cb = u.callback_query;
    if (cb?.data?.startsWith('ig:')) {
      if (String(cb.message?.chat?.id) !== String(TG_CHAT)) continue;
      const [, action, key] = cb.data.split(':');
      const item = state.items[key];
      const done = (item?.bot || 'main') === bot ? decide(item, action) : null;
      if (done) await setStatus(item, statusFor(item, done));
      try { await tg('answerCallbackQuery', { callback_query_id: cb.id, text: done ? LABEL[done] : 'Already handled' }, token); } catch { /* too old to answer */ }
      continue;
    }

    // A text reply
    const msg = u.message;
    if (!msg?.text || String(msg.chat?.id) !== String(TG_CHAT) || msg.text.startsWith('/')) continue;
    const picks = parseReply(msg.text.trim(), msg.reply_to_message?.message_id, items, bot);
    const pendingNums = items.filter(i => i.status === 'pending' && (i.bot || 'main') === bot && i.num).map(i => `#${i.num}`);
    let answer;
    if (!picks) {
      answer = `I couldn't work that out, so nothing changed.\nReply to an approval with ok, skip, only or collab, or send for example: ok ${pendingNums.slice(0, 2).join(' ').replace(/#/g, '') || '41 42'} skip ${pendingNums[2]?.slice(1) || '43'}` +
        (pendingNums.length ? `\nWaiting: ${pendingNums.join(' ')}` : '\nNothing is waiting for approval.');
    } else {
      const lines = [];
      for (const { item, action } of picks) {
        const done = decide(item, action);
        if (done) { await setStatus(item, statusFor(item, done)); lines.push(`${LABEL[done]}: #${item.num} ${item.title}`); }
      }
      const left = items.filter(i => i.status === 'pending' && (i.bot || 'main') === bot && i.num).map(i => `#${i.num}`);
      answer = (lines.join('\n') || 'Those were already handled.') + (left.length ? `\nStill waiting: ${left.join(' ')}` : '');
    }
    try { await tg('sendMessage', { chat_id: TG_CHAT, text: answer, reply_parameters: { message_id: msg.message_id } }, token); }
    catch (err) { console.warn(`  → Couldn't answer the reply: ${err.message}`); }
  }
}

// ─── Instagram ────────────────────────────────────────────────────────────────

async function graph(method, pathPart, params) {
  const qs = new URLSearchParams({ ...params, access_token: IG_TOKEN });
  const res = await fetch(`${GRAPH}/${pathPart}${method === 'GET' ? `?${qs}` : ''}`, {
    method,
    ...(method === 'POST' ? { body: qs } : {}),
    signal: AbortSignal.timeout(30000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) throw new Error(body.error?.message || `HTTP ${res.status}`);
  return body;
}

// Wait for Instagram to fetch a picture
async function waitReady(containerId) {
  for (let i = 0; i < 24; i++) {
    const { status_code } = await graph('GET', containerId, { fields: 'status_code' });
    if (status_code === 'FINISHED') return;
    if (status_code === 'ERROR' || status_code === 'EXPIRED') throw new Error(`Container ${status_code}`);
    await new Promise(r => setTimeout(r, 5000));
  }
  throw new Error('Instagram took too long to fetch the picture');
}

// Builds the post, ready to publish. The band tag goes on the band photo (the
// last slide), or on the only picture.
async function buildContainer(item, { slides, tag, collab }) {
  const userTags = tag && item.instagram ? { user_tags: JSON.stringify([{ username: item.instagram, x: 0.5, y: 0.5 }]) } : {};
  const collaborators = collab && item.instagram ? { collaborators: JSON.stringify([item.instagram]) } : {};
  if (slides.length === 1) {
    const { id } = await graph('POST', `${IG_ID}/media`, { image_url: slides[0], caption: item.caption, ...userTags, ...collaborators });
    await waitReady(id);
    return id;
  }
  const children = [];
  for (const [i, url] of slides.entries()) {
    const own = item.slideTags ? (tag && item.slideTags[i] ? { user_tags: JSON.stringify([{ username: item.slideTags[i], x: 0.5, y: 0.5 }]) } : {})
      : (i === slides.length - 1 ? userTags : {});
    const { id } = await graph('POST', `${IG_ID}/media`, { image_url: url, is_carousel_item: 'true', ...own });
    children.push(id);
  }
  for (const id of children) await waitReady(id);
  const { id } = await graph('POST', `${IG_ID}/media`, { media_type: 'CAROUSEL', children: children.join(','), caption: item.caption, ...collaborators });
  await waitReady(id);
  return id;
}

async function postToInstagram(item) {
  const all = item.storyPictureOnly ? [(item.slides || [item.igImage])[0]] : (item.slides || [item.igImage]);
  // If Instagram refuses the tag, the invite or the second picture, try again
  // with less, before anything is published
  const tries = [
    { slides: all, tag: true, collab: item.collab },
    { slides: all, tag: true, collab: false },
    { slides: all, tag: false, collab: false },
    { slides: all.slice(0, 1), tag: false, collab: false },
  ].filter(t => !item.feature || t.slides.length === all.length) // a feature is all its slides or nothing
    .map(t => (item.instagram || item.slideTags?.some(Boolean) ? t : { ...t, tag: false, collab: false }))
    .filter((t, i, list) => list.findIndex(u => JSON.stringify(u) === JSON.stringify(t)) === i);
  let containerId;
  let lastErr;
  for (const t of tries) {
    try {
      containerId = await buildContainer(item, t);
      if (t !== tries[0]) item.postedWithLess = `${t.slides.length} picture(s), tag ${t.tag ? 'on' : 'off'}, invite ${t.collab ? 'on' : 'off'}: ${lastErr?.message || ''}`.slice(0, 300);
      break;
    } catch (err) {
      lastErr = err;
      console.warn(`  → Instagram refused (${t.slides.length} picture(s), tag ${t.tag}, invite ${t.collab}): ${err.message}`);
    }
  }
  if (!containerId) throw lastErr;
  const { id: mediaId } = await graph('POST', `${IG_ID}/media_publish`, { creation_id: containerId });
  const { permalink } = await graph('GET', mediaId, { fields: 'permalink' }).catch(() => ({}));
  return { mediaId, permalink };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  // --peek: how many presses Telegram is holding, without reading them
  if (process.argv.includes('--peek')) {
    const [me, hook] = await Promise.all([tg('getMe', {}), tg('getWebhookInfo', {})]);
    console.log(`Telegram @${me.username}: ${hook.pending_update_count} waiting${hook.url ? ', webhook set' : ''}${hook.last_error_message ? `, last error: ${hook.last_error_message}` : ''}`);
    return;
  }
  if (!DRY && (!TG_TOKEN || !TG_CHAT || !IG_TOKEN)) {
    console.log('Instagram or Telegram not configured, nothing to do.');
    return;
  }

  const firstRun = !existsSync(STATE_FILE);
  const state = firstRun
    ? { since: new Date().toISOString(), offsets: {}, items: {} }
    : JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  const sinceArg = process.argv[process.argv.indexOf('--since') + 1];
  if (DRY && process.argv.includes('--since')) state.since = new Date(sinceArg).toISOString();
  if (firstRun) console.log(`First run: only posts published after ${state.since} will be sent.`);

  // 1. Button presses. While approvals are moving to the Instagram bot, the
  // news bot's last presses are read too, then its waiting approvals move.
  if (!DRY) {
    const waitingOnNewsBot = Object.values(state.items).some(i => i.status === 'pending' && (i.bot || 'main') === 'main');
    if (TG_BOT === 'instagram' && MAIN_TG_TOKEN && waitingOnNewsBot) {
      await readApprovals(state, 'main', MAIN_TG_TOKEN).catch(err => console.warn(`  → News bot: ${err.message}`));
      await moveToInstagramBot(state);
    }
    await readApprovals(state);
    // Approvals sent before numbering get a number, so replies can name them
    for (const [key, item] of Object.entries(state.items)) {
      if (item.status !== 'pending' || item.num || (item.bot || 'main') !== TG_BOT || !item.messageId) continue;
      item.num = state.nextNum = (state.nextNum || 0) + 1;
      await tg('editMessageCaption', {
        chat_id: TG_CHAT, message_id: item.messageId, caption: approvalText(item), parse_mode: 'HTML',
        reply_markup: { inline_keyboard: approvalButtons(item, key) },
      }).catch(err => console.warn(`  → Couldn't number ${item.title}: ${err.message}`));
    }
  }

  // Photos chosen on Telegram go on their posts; new photo requests go out
  if (!DRY) await applyChosenPhotos().catch(err => console.warn(`  → Couldn't put the chosen photos on: ${err.message}`));
  await sendPhotoRequests({ tg, chat: TG_CHAT, bot: TG_BOT, dry: DRY }).catch(err => console.warn(`  → Photo requests: ${err.message}`));

  // 2. Post the approved ones
  for (const item of Object.values(state.items).filter(i => i.status === 'approved')) {
    if (DRY) { console.log(`  would post: ${item.title}`); continue; }
    item.attempts = (item.attempts || 0) + 1;
    try {
      const { mediaId, permalink } = await postToInstagram(item);
      Object.assign(item, { status: 'posted', mediaId, permalink, postedAt: new Date().toISOString() });
      console.log(`  ✓ Posted to Instagram: ${item.title} ${permalink || ''}`);
      await setStatus(item, `✅ <b>Posted</b>${permalink ? `: <a href="${permalink}">view on Instagram</a>` : ''}`);
    } catch (err) {
      console.error(`  ✗ Instagram post failed (${item.attempts}/${MAX_ATTEMPTS}): ${err.message}`);
      item.error = err.message;
      if (item.attempts >= MAX_ATTEMPTS) {
        item.status = 'failed';
        await setStatus(item, `⚠️ <b>Instagram post failed</b>: ${esc(err.message.slice(0, 200))}`);
      }
    }
  }

  // 3. Drop approvals nobody answered
  const now = Date.now();
  for (const item of Object.values(state.items)) {
    if (item.status === 'pending' && now - new Date(item.queuedAt) > EXPIRE_PENDING_HOURS * 3600e3) {
      item.status = 'expired';
      await setStatus(item, '⌛ <b>Expired</b>: not posted');
    }
  }

  // 4. Send new posts for approval
  const since = new Date(state.since);
  const month = new Date().toISOString().slice(0, 7);
  const interviewsThisMonth = () => Object.values(state.items)
    .filter(i => i.kind === 'interview' && (i.queuedAt || '').startsWith(month) && ['pending', 'approved', 'posted'].includes(i.status)).length;

  let candidates = readdirSync(path.join(siteRepo, '_posts'))
    .filter(f => f.endsWith('.md') && f.slice(0, 10) >= since.toISOString().slice(0, 10))
    .map(readPost)
    .filter(p => p && p.date > since && (DRY || now - p.date < MAX_POST_AGE_HOURS * 3600e3) && !state.items[keyFor(p.file)])
    .sort((a, b) => a.date - b.date);
  // A post picked by hand, for a test or a late send
  const picked = process.env.INSTAGRAM_SEND_POST?.trim();
  if (picked && existsSync(path.join(siteRepo, '_posts', picked)) && !state.items[keyFor(picked)]) {
    const post = readPost(picked);
    if (post) candidates.unshift(post);
  } else if (picked) {
    console.log(`  INSTAGRAM_SEND_POST: ${picked} not found, or already sent`);
  }

  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  let sent = 0;

  // Monthly features from instagram-features.js, once their cards are on GitHub
  // (they're committed at the end of the run that made them)
  let features = {};
  try { features = JSON.parse(readFileSync(FEATURES_FILE, 'utf8')).made || {}; } catch { /* none made yet */ }
  for (const f of Object.values(features)) {
    const key = `feature:${f.key}`;
    if (f.status !== 'ready' || state.items[key]) continue;
    if (Date.now() - new Date(f.madeAt) > EXPIRE_PENDING_HOURS * 3600e3) continue;
    const online = await fetch(f.slides[0], { method: 'HEAD', signal: AbortSignal.timeout(20000) }).then(r => r.ok).catch(() => false);
    if (!online) { console.log(`  ${f.title}: cards not on GitHub yet, next run`); continue; }
    const item = {
      feature: true, kind: f.kind, title: f.title, url: f.url, caption: f.caption,
      slides: f.slides, slideTags: f.slideTags, handles: f.handles || [], instagram: f.instagram || null,
      igImage: f.slides[0], status: 'pending', queuedAt: new Date().toISOString(),
    };
    if (DRY) { console.log(`\n── would send feature: ${f.title} (${f.slides.length} slides)\n${f.caption}\n`); continue; }
    try {
      await sendApproval(item, key, state);
      state.items[key] = item;
      sent++;
      console.log(`  Sent for approval: ${f.title}`);
    } catch (err) {
      console.warn(`  → Telegram send failed, will retry next run: ${err.message}`);
    }
  }
  for (const post of candidates) {
    if (sent >= MAX_NEW_PER_RUN) break;
    const key = keyFor(post.file);
    const kind = postKind(post.labels);
    if (!kind) { state.items[key] = { file: post.file, title: post.title, status: 'not-eligible' }; continue; }
    if (kind === 'interview' && interviewsThisMonth() >= MAX_INTERVIEWS_PER_MONTH) {
      state.items[key] = { file: post.file, title: post.title, kind, status: 'interview-limit' };
      console.log(`  Interview limit reached this month, not sending: ${post.title}`);
      continue;
    }
    // A better photo is being asked for on Telegram: wait for it
    if (await holdForPhoto(post.file)) {
      console.log(`  Waiting for a photo before Instagram: ${post.title}`);
      continue;
    }
    const first = await instagramImage(post.image);
    if (!first) {
      state.items[key] = { file: post.file, title: post.title, kind, status: 'no-image' };
      console.log(`  No usable picture, not sending: ${post.title}`);
      continue;
    }

    const item = {
      file: post.file, title: post.title, url: post.url, kind, igImage: first.url,
      caption: await writeCaption(anthropic, post),
      status: 'pending', queuedAt: new Date().toISOString(),
    };
    await addBandExtras(item, post, first);
    if (DRY) {
      console.log(`\n── would send (${kind}): ${post.title}\n${item.slides.join('\n')}\nband: ${item.band || '-'}  instagram: ${item.instagram || '-'}\n${item.caption}\n`);
      continue;
    }
    try {
      await sendApproval(item, key, state);
      state.items[key] = item;
      sent++;
      console.log(`  Sent for approval: ${post.title}`);
    } catch (err) {
      console.warn(`  → Telegram send failed, will retry next run: ${err.message}`);
    }
  }

  if (!DRY) writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
  console.log(`Done. ${sent} sent for approval.`);
}

// A service that can't be reached (Telegram, Instagram: a network blip on
// GitHub's side) skips this run quietly: the queue is untouched and the next
// run, 20 minutes later, carries on. Real errors still fail the run.
const unreachable = err => err?.name === 'TimeoutError' || err?.name === 'AbortError' ||
  /fetch failed|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up/i.test(`${err?.message} ${err?.cause?.code} ${err?.cause?.message}`);

main().catch(err => {
  if (unreachable(err)) {
    console.warn(`Skipped this run: couldn't reach a service (${err.cause?.code || err.message}). The next run carries on.`);
    process.exit(0);
  }
  console.error('Fatal error:', err);
  process.exit(1);
});
