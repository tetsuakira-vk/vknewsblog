import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { siteRepo } from './paths.js';
import { normalizeName } from './images.js';

// Stops the same story being posted twice. Reads the posts themselves rather than
// a state file, so every script sees what the others have published.

const WINDOW_DAYS = 14;
const MAX_CANDIDATES = 10;
// Reviews, translated interviews and round-ups cover the same bands on purpose
const NOT_NEWS = /review|interview|month in review|round-?up|digest|setlist|this week/i;

// Interviews add new material even when the news behind them was already posted
const INTERVIEW = /インタビュー|対談|鼎談|interview/i;
export function isInterview(...titles) {
  return titles.some(t => INTERVIEW.test(t || ''));
}

export function normalizeUrl(url = '') {
  return url.trim().toLowerCase()
    .replace(/^https?:\/\/(www\.)?/, '')
    .replace(/#.*$/, '')
    .replace(/([?&])utm_[^&]*/g, '$1').replace(/[?&]+$/, '')
    .replace(/\/+$/, '');
}

export function loadSitePosts() {
  const dir = path.join(siteRepo, '_posts');
  return readdirSync(dir).filter(f => f.endsWith('.md')).map(f => {
    const [, fm = '', ...body] = readFileSync(path.join(dir, f), 'utf8').split(/^---\s*$/m);
    const get = key => fm.match(new RegExp(`^${key}:\\s*(.*)$`, 'm'))?.[1].trim() || '';
    const unquote = s => s.replace(/^"(.*)"$/, '$1').replace(/\\"/g, '"');
    return {
      file: f,
      title: unquote(get('title')),
      date: new Date(unquote(get('date'))),
      source: normalizeUrl(unquote(get('source') || get('source_url'))),
      labels: [...get('labels').matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(m => m[1]),
      text: body.join('---').replace(/!\[[^\]]*\]\([^)]*\)|<[^>]+>/g, '').replace(/\s+/g, ' ').trim(),
    };
  });
}

// The post that already used this source article, if any
export function findPostBySource(url, posts = loadSitePosts()) {
  const key = normalizeUrl(url);
  return key ? posts.find(p => p.source === key) || null : null;
}

// Recent news that names the same band (or event). A label counts as the subject
// when it appears in a headline, which leaves out "News", "Tour" and so on.
export function sameSubjectPosts({ title, labels }, posts = loadSitePosts(), now = Date.now()) {
  const newTitle = normalizeName(title);
  const newLabels = new Set(labels.map(normalizeName));
  const generic = new Set(['visualkei', 'news', '']);
  return posts.filter(p => {
    const age = now - p.date.getTime();
    if (!(age < WINDOW_DAYS * 86400_000) || age < 0) return false;
    if (NOT_NEWS.test([p.title, ...p.labels].join(' '))) return false;
    const oldTitle = normalizeName(p.title);
    const oldLabels = p.labels.map(normalizeName);
    return oldLabels.some(l => !generic.has(l) && newTitle.includes(l))
      || [...newLabels].some(l => !generic.has(l) && oldTitle.includes(l));
  }).sort((a, b) => b.date - a.date).slice(0, MAX_CANDIDATES);
}

// Returns the post this repeats, or null. Throws if Claude can't be reached or
// answers oddly, so the caller can try again later instead of guessing.
export async function findDuplicateStory(anthropic, article, posts = loadSitePosts(), now = Date.now()) {
  const candidates = sameSubjectPosts(article, posts, now);
  if (!candidates.length) return null;

  const list = candidates.map((p, i) => `${i + 1}. ${p.title}\n${p.text.slice(0, 900)}`).join('\n\n');
  const message = await anthropic.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 10,
    messages: [{
      role: 'user',
      content: `A music news site is about to publish the NEW article. Decide whether it reports the same announcement as one of the PUBLISHED articles.

Same: both are built on the same announcement, even if the headline, angle or details differ.
Not the same: the main news is different, for example a new tour date, a new video, a label signing or a line-up change, even if it is the same band or mentions the same release.

NEW
${article.title}
${article.content.slice(0, 1500)}

PUBLISHED
${list}

Reply with only the number of the published article it repeats, or NONE.`,
    }],
  });
  const answer = message.content[0]?.text?.trim() || '';
  if (/^NONE\b/i.test(answer)) return null;
  const match = candidates[Number(answer.match(/^\d+/)?.[0]) - 1];
  if (!match) throw new Error(`Unexpected duplicate-check answer: "${answer}"`);
  return match;
}
