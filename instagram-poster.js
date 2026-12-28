/**
 * instagram-poster.js
 * Sends each new news story (and up to 2 interviews a month) to Telegram for
 * approval, then posts the approved ones to Instagram as a single picture.
 *
 * Each run:
 *   1. reads the Approve / Skip button presses from Telegram
 *   2. posts the approved stories to Instagram
 *   3. sends new eligible posts from the site's _posts to Telegram
 *
 * Nothing goes to Instagram without a button press. Only posts newer than the
 * first run are considered, so the back catalogue is never sent.
 *
 * Usage:
 *   node instagram-poster.js         # normal run
 *   node instagram-poster.js --dry   # show what would be sent; sends and posts nothing
 *   node instagram-poster.js --dry --since 2026-12-27   # dry run over an earlier window
 *   INSTAGRAM_SEND_POST=<_posts file name> node instagram-poster.js   # also send that one post, whatever its age
 *
 * Needs INSTAGRAM_ACCESS_TOKEN, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, ANTHROPIC_API_KEY.
 * State: instagram-queue.json (owned by this script).
 */
import 'dotenv/config';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import Anthropic from '@anthropic-ai/sdk';
import { siteRepo } from './lib/paths.js';
import { originalImageUrl, isBlockedImage, PLACEHOLDER_IMAGE } from './lib/images.js';

const DRY = process.argv.includes('--dry');
const STATE_FILE = 'instagram-queue.json';
const IG_ID = process.env.INSTAGRAM_USER_ID || '17841414205807970'; // @vkchronicle
const IG_TOKEN = process.env.INSTAGRAM_ACCESS_TOKEN;
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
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

// Instagram wants a public JPEG between 4:5 (tall) and 1.91:1 (wide). Keep the
// picture's own shape when it fits; crop around the subject only when it doesn't.
async function instagramImage(image) {
  const original = originalImageUrl(image || '');
  if (!original || original === PLACEHOLDER_IMAGE || /placeholder/i.test(original) || isBlockedImage(original)) return null;
  const base = `https://images.weserv.nl/?url=${encodeURIComponent(original)}`;
  try {
    const res = await fetch(`${base}&output=json`, { signal: AbortSignal.timeout(20000) });
    const { width, height } = await res.json();
    if (!width || !height || width < 320) return null;
    const ratio = width / height;
    const size = ratio < 0.8 ? '&w=1080&h=1350&fit=cover&a=attention'
      : ratio > 1.91 ? '&w=1080&h=566&fit=cover&a=attention'
      : '&w=1080';
    const url = `${base}${size}&output=jpg&q=90`;
    const check = await fetch(url, { signal: AbortSignal.timeout(20000) });
    return check.ok && (check.headers.get('content-type') || '').startsWith('image/jpeg') ? url : null;
  } catch { return null; }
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

async function tg(method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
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
  const head = status || `📸 <b>Instagram?</b> (${item.kind})`;
  const text = `${head}\n<a href="${item.url}">${esc(item.title)}</a>\n\n${esc(item.caption)}`;
  return text.length <= 1024 ? text : `${head}\n<a href="${item.url}">${esc(item.title)}</a>\n\n${esc(item.caption.slice(0, 1024 - head.length - item.url.length - item.title.length - 60))}…`;
}

async function setStatus(item, status) {
  if (DRY || !item.messageId) return;
  try {
    await tg('editMessageCaption', {
      chat_id: TG_CHAT, message_id: item.messageId,
      caption: approvalText(item, status), parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [] },
    });
  } catch (err) {
    console.warn(`  → Couldn't update the Telegram message: ${err.message}`);
  }
}

// Button presses since the last run. Telegram keeps them for 24 hours.
async function readButtonPresses(state) {
  const updates = await tg('getUpdates', { offset: state.offset || 0, timeout: 0, allowed_updates: ['callback_query'] });
  for (const u of updates) {
    state.offset = u.update_id + 1;
    const cb = u.callback_query;
    if (!cb?.data?.startsWith('ig:')) continue;
    // Only presses in our own chat count
    if (String(cb.message?.chat?.id) !== String(TG_CHAT)) continue;
    const [, action, key] = cb.data.split(':');
    const item = state.items[key];
    let reply = 'Already handled';
    if (item && item.status === 'pending') {
      if (action === 'p') {
        item.status = 'approved';
        reply = 'Approved: posting shortly';
        await setStatus(item, '⏳ <b>Approved</b>: posting to Instagram…');
      } else if (action === 's') {
        item.status = 'skipped';
        reply = 'Skipped';
        await setStatus(item, '✖️ <b>Skipped</b>');
      }
      item.decidedAt = new Date().toISOString();
      console.log(`  ${item.status}: ${item.title}`);
    }
    try { await tg('answerCallbackQuery', { callback_query_id: cb.id, text: reply }); } catch { /* the press may be too old to answer */ }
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

async function postToInstagram(item) {
  const { id: containerId } = await graph('POST', `${IG_ID}/media`, { image_url: item.igImage, caption: item.caption });
  // Wait for Instagram to fetch the picture
  for (let i = 0; i < 24; i++) {
    const { status_code } = await graph('GET', containerId, { fields: 'status_code' });
    if (status_code === 'FINISHED') break;
    if (status_code === 'ERROR' || status_code === 'EXPIRED') throw new Error(`Container ${status_code}`);
    await new Promise(r => setTimeout(r, 5000));
  }
  const { id: mediaId } = await graph('POST', `${IG_ID}/media_publish`, { creation_id: containerId });
  const { permalink } = await graph('GET', mediaId, { fields: 'permalink' }).catch(() => ({}));
  return { mediaId, permalink };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  if (!TG_TOKEN || !TG_CHAT || !IG_TOKEN) {
    console.log('Instagram or Telegram not configured, nothing to do.');
    return;
  }

  const firstRun = !existsSync(STATE_FILE);
  const state = firstRun
    ? { since: new Date().toISOString(), offset: 0, items: {} }
    : JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  const sinceArg = process.argv[process.argv.indexOf('--since') + 1];
  if (DRY && process.argv.includes('--since')) state.since = new Date(sinceArg).toISOString();
  if (firstRun) console.log(`First run: only posts published after ${state.since} will be sent.`);

  // 1. Button presses
  if (!DRY) await readButtonPresses(state);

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
    const igImage = await instagramImage(post.image);
    if (!igImage) {
      state.items[key] = { file: post.file, title: post.title, kind, status: 'no-image' };
      console.log(`  No usable picture, not sending: ${post.title}`);
      continue;
    }

    const item = {
      file: post.file, title: post.title, url: post.url, kind, igImage,
      caption: await writeCaption(anthropic, post),
      status: 'pending', queuedAt: new Date().toISOString(),
    };
    if (DRY) {
      console.log(`\n── would send (${kind}): ${post.title}\n${igImage}\n${item.caption}\n`);
      continue;
    }
    try {
      const msg = await tg('sendPhoto', {
        chat_id: TG_CHAT, photo: igImage, parse_mode: 'HTML',
        caption: approvalText(item),
        reply_markup: { inline_keyboard: [[
          { text: '✅ Post to Instagram', callback_data: `ig:p:${key}` },
          { text: '✖️ Skip', callback_data: `ig:s:${key}` },
        ]] },
      });
      item.messageId = msg.message_id;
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

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
