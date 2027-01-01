/**
 * monthly-recap.js — VK Month in Review
 *
 * On the 1st of each month, reads last month's posts from recent-posts.json,
 * uses Claude to write a "Month in Review" summary post, and publishes it as
 * a Jekyll markdown post.
 *
 * Usage:
 *   node monthly-recap.js             — auto-detects last month
 *   node monthly-recap.js --dry-run   — print post to console, don't publish
 *   node monthly-recap.js --force     — run even if today is not the 1st
 *   node monthly-recap.js --month 2026-11 --rewrite
 *                                     — write that month's post again in its
 *                                       existing file (same date, address and
 *                                       picture); doesn't commit or push
 *
 * Cron (1st of each month, 9am):
 *   0 9 1 * * cd /Users/robertnelson/vknewsblog && /usr/local/bin/node monthly-recap.js >> /tmp/vknews.log 2>&1
 */

import 'dotenv/config';
import Anthropic from '@anthropic-ai/sdk';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'fs';
import path from 'path';
import { publishToJekyll, SITE_REPO_PATH, SITE_BASE_URL } from './lib/jekyll.js';
import { isBlockedImage, originalImageUrl } from './lib/images.js';
import { claudeText } from './lib/claude-text.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const RECENT_POSTS_FILE = './recent-posts.json';

const DRY_RUN = process.argv.includes('--dry-run');
const FORCE   = process.argv.includes('--force');
const REWRITE = process.argv.includes('--rewrite');

// ─── Date helpers ─────────────────────────────────────────────────────────────

// --month 2026-11 makes that month's post (dated the 1st of the next month,
// when it was due); otherwise it's last month's
const MONTH_ARG = process.argv.includes('--month') ? process.argv[process.argv.indexOf('--month') + 1] : null;

function lastMonthRange() {
  const now   = MONTH_ARG ? new Date(Number(MONTH_ARG.slice(0, 4)), Number(MONTH_ARG.slice(5, 7)), 1) : new Date();
  const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const end   = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59);
  return { start, end };
}

// The post's date when it is made by --month
const backdate = () => (MONTH_ARG ? new Date(Date.UTC(Number(MONTH_ARG.slice(0, 4)), Number(MONTH_ARG.slice(5, 7)), 1, 9)).toISOString() : undefined);

// A post with this title already on the site (a catch-up run must not post twice)
function alreadyPosted(title) {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  return readdirSync(path.join(SITE_REPO_PATH, '_posts')).some(f => f.slice(11).startsWith(slug));
}

function monthName(date) {
  return date.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
}

// ─── Load last month's posts from local JSON ──────────────────────────────────

// Every post on the site in the range, read from _posts (the robot's own
// recent-posts.json only keeps 60, fewer than a month)
function fetchPostsInRange(start, end) {
  const dir = path.join(SITE_REPO_PATH, '_posts');
  const posts = [];
  for (const f of readdirSync(dir).filter(f => f.endsWith('.md'))) {
    const day = new Date(`${f.slice(0, 10)}T12:00:00Z`);
    if (isNaN(day) || day < new Date(start.getTime() - 864e5) || day > new Date(end.getTime() + 864e5)) continue;
    const fm = (readFileSync(path.join(dir, f), 'utf8').match(/^---\n([\s\S]*?)\n---/) || [])[1] || '';
    const get = k => fm.match(new RegExp(`^${k}:\\s*"?(.*?)"?\\s*$`, 'm'))?.[1] || null;
    let labels = [];
    try { labels = JSON.parse(fm.match(/^labels:\s*(\[.*\])\s*$/m)?.[1] || '[]'); } catch { /* none */ }
    const published = new Date(get('date') || day);
    if (published < start || published > end) continue;
    const title = (get('title') || '').replace(/\\"/g, '"');
    if (/Month in Review|Week in Review|This Week in Visual Kei|New Visual Kei Videos/.test(title)) continue;
    posts.push({ title, labels, published: published.toISOString(), image: get('image'),
      url: `${SITE_BASE_URL}/${f.slice(0, 4)}/${f.slice(5, 7)}/${f.slice(11).replace(/\.md$/, '')}/` });
  }
  return posts.sort((a, b) => a.published.localeCompare(b.published));
}

// ─── Summarise with Claude ────────────────────────────────────────────────────

async function generateRecap(posts, month) {
  const postList = posts.map((p, i) => {
    const labels = (p.labels || []).join(', ');
    return `${i + 1}. "${p.title}" [${labels}] — ${p.url}`;
  }).join('\n');

  const prompt = `You are the editor of VK Chronicle (vkchronicle.com), an English-language Visual Kei music blog.

Below is a list of all news stories we published during ${month}. Write a "Month in Review" blog post that:

1. Opens with a punchy 1-sentence intro summarising the month's vibe for the VK scene
2. Covers the top 5–8 most significant stories in editorial paragraph form — group by theme where natural (e.g. "Tours & Live Events", "New Releases", "Band News")
3. Mentions quieter news briefly in a "Also This Month" bullet list
4. Closes with a 1-sentence forward look ("Looking ahead to [next month]...")

Tone: enthusiastic, editorial, like a music journalist who loves VK. 300–500 words.

Stories from ${month}:
${postList || '(No posts this month)'}

Return ONLY raw HTML using: <h2>, <h3>, <p>, <ul>, <li>, <strong>, <em>, <a href="...">.
No wrappers. No markdown. No code fences.
Where you reference a story title, wrap it in a link using its URL from the list above.`;

  // Every story link is a full URL, so 500 words of HTML needs far more
  // than 500 words' worth of tokens
  return claudeText(anthropic, {
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 6000,
    messages: [{ role: 'user', content: prompt }],
  });
}

// The model sometimes "finishes" a web address that was cut short at 60
// characters. Point any link that isn't one of the month's posts back at the
// post it starts like; take the link off if none does.
function fixLinks(html, posts) {
  const urls = new Set(posts.map(p => p.url));
  return html.replace(/<a href="([^"]*)">([\s\S]*?)<\/a>/g, (all, href, text) => {
    if (urls.has(href) || !href.startsWith(SITE_BASE_URL)) return all;
    const stem = href.replace(/\/$/, '');
    const match = posts.find(p => stem.startsWith(p.url.replace(/-?\/$/, '')));
    return match ? `<a href="${match.url}">${text}</a>` : text;
  });
}

// ─── Build final content ──────────────────────────────────────────────────────

function buildPostContent(bodyHtml, posts, month) {
  const truncatedBody = bodyHtml.replace('</p>', '</p>\n<!--more-->');
  return `${truncatedBody}

<p style="margin-top:2em;padding-top:1em;border-top:1px solid rgba(255,255,255,0.08);font-size:0.85rem;color:#999;">
  This roundup covers ${posts.length} post${posts.length !== 1 ? 's' : ''} published during ${month}.
  <a href="/">← Back to latest VK news</a>
</p>`;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const today = new Date();

  // Made on the 1st, or up to the 3rd when the 1st's run was missed
  if (today.getDate() > 3 && !FORCE && !MONTH_ARG) {
    console.log(`  → Skipping: today is the ${today.getDate()}, past the 1st to 3rd. Use --force or --month YYYY-MM.`);
    return;
  }

  const { start, end } = lastMonthRange();
  const month = monthName(start);
  console.log(`Building ${month} recap...`);

  const posts = fetchPostsInRange(start, end);
  console.log(`  → Found ${posts.length} posts from ${month}`);

  if (posts.length === 0) {
    console.log('  → Nothing to recap. Skipping.');
    return;
  }

  const bodyHtml = fixLinks(await generateRecap(posts, month), posts);
  const content  = buildPostContent(bodyHtml, posts, month);
  const title    = `Visual Kei ${month}: Month in Review`;
  if (REWRITE) {
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
    const dir = path.join(SITE_REPO_PATH, '_posts');
    const file = readdirSync(dir).find(f => f.slice(11).startsWith(slug));
    if (!file) { console.log(`  → No "${title}" on the site to rewrite.`); return; }
    const old = readFileSync(path.join(dir, file), 'utf8');
    const frontMatter = old.match(/^---\n[\s\S]*?\n---\n/)[0];
    writeFileSync(path.join(dir, file), `${frontMatter}\n${content}\n`);
    console.log(`  ✓ Rewrote ${file} (not committed)`);
    return;
  }
  if (alreadyPosted(title)) { console.log(`  → "${title}" is already on the site. Skipping.`); return; }

  if (DRY_RUN) {
    console.log('\n─────────────────────────────────────────────────────────');
    console.log(`TITLE: ${title}`);
    console.log('─────────────────────────────────────────────────────────');
    console.log(bodyHtml.slice(0, 1000), '\n...[truncated]');
    return;
  }

  const imageUrl = posts.map(p => originalImageUrl(p.image || '')).find(u => u && !isBlockedImage(u))
    || 'https://vkchronicle.com/assets/images/placeholder.jpg';

  const postUrl = publishToJekyll(
    title,
    ['Month in Review', 'Visual Kei', 'News'],
    content,
    { imageUrl, date: backdate() },
  );
  console.log(`  ✓ Published: ${postUrl}`);
}

main().catch(err => { console.error(err); process.exit(1); });
