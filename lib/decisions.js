// What the news robot did with each story it saw, for the decisions dashboard.
//
// decisions-log.json keeps the past 14 days, newest first, one entry per story.
// A story seen again later keeps one entry: a final decision replaces a
// "waiting" one. Stories the keyword filter turns away are written once, when
// first seen, so the file only changes when there is something new.

import { readFileSync, writeFileSync } from 'fs';

const FILE = './decisions-log.json';
const KEEP_DAYS = 14;

let log = null;
let byId = null;
let changed = false;

function load() {
  if (log) return;
  try { log = JSON.parse(readFileSync(FILE, 'utf8')); } catch { log = []; }
  byId = new Map(log.map(e => [e.id, e]));
}

function host(link = '') {
  try { return new URL(link).hostname.replace(/^www\./, ''); } catch { return 'unknown'; }
}

// decision: published | filtered | too_old | interview | already_used |
//           not_vk | duplicate | error | waiting
export function logDecision(item, decision, detail = {}) {
  load();
  const id = item.guid || item.link;
  if (!id) return;
  const old = byId.get(id);
  if (old && old.decision === decision && old.reason === detail.reason) return;
  const entry = {
    id,
    at: new Date().toISOString(),
    first: old?.first || old?.at || new Date().toISOString(),
    source: host(item.link),
    title: String(item.title || '').slice(0, 200),
    link: item.link || null,
    published: item.isoDate || item.pubDate || null,
    decision,
    ...detail,
  };
  if (old) log.splice(log.indexOf(old), 1);
  log.unshift(entry);
  byId.set(id, entry);
  changed = true;
}

export function saveDecisions() {
  if (!log || !changed) return;
  const cutoff = Date.now() - KEEP_DAYS * 86400_000;
  log = log.filter(e => new Date(e.at).getTime() >= cutoff);
  writeFileSync(FILE, JSON.stringify(log, null, 1));
}
