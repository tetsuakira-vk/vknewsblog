/**
 * due-jobs.js
 * Decides which daily, weekly, monthly and yearly jobs are due, so they don't
 * depend on GitHub's own scheduler (which skips many slots). cron-job.org starts
 * the hourly run reliably; each hourly run asks this script what's due and runs
 * it. A job whose slot was missed runs on the next hourly run, within its
 * catch-up window. A failing job is tried at most 3 times per slot.
 *
 * Usage (from the workflow):
 *   node due-jobs.js                    # prints "jobs= a b c " for $GITHUB_OUTPUT
 *   node due-jobs.js --ran <job> <exit code>   # records a run
 *   node due-jobs.js --list             # when each job last ran, and what's due now
 *
 * All times UTC. State: job-runs.json (owned by this script).
 */
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { pathToFileURL } from 'url';

const STATE_FILE = 'job-runs.json';
const DAY = 864e5;
const MAX_TRIES = 3;

// every: daily | weekly (dow 0 = Sunday) | monthly (on day) | yearly (month, day)
// window: how long after the slot a missed run still happens
export const JOBS = {
  'update-upcoming-widget': { every: 'daily', hour: 7, window: 1 },
  'fetch-popular':          { every: 'daily', hour: 22, window: 1 },
  'livereport-setlists':    { every: 'daily', hour: 9, window: 1 }, // replaced livefans-pipeline (LiveFans refuses GitHub's machines)
  'weekly-digest':          { every: 'weekly', dow: 1, hour: 8, window: 2 },
  'interview-pipeline':     { every: 'weekly', dow: 3, hour: 8, window: 3 },
  'fetch-weekly-embeds':    { every: 'weekly', dow: 0, hour: 8, window: 2 },
  'update-releases-page':   { every: 'weekly', dow: 0, hour: 8, window: 2 },
  'update-tour-dates':      { every: 'weekly', dow: 0, hour: 9, window: 2 },
  'auto-review':            { every: 'weekly', dow: 0, hour: 10, window: 2 },
  'monthly-recap':          { every: 'monthly', day: 1, hour: 8, window: 3 },
  'monthly-video-roundup':  { every: 'monthly', day: 1, hour: 9, window: 3 },
  'auto-review-classic':    { every: 'monthly', day: 1, hour: 11, window: 3 },
  'band-status-check':      { every: 'yearly', month: 1, day: 3, hour: 6, window: 5 },
};

// The latest slot at or before `now`
export function lastSlot(job, now = new Date()) {
  const y = now.getUTCFullYear(), m = now.getUTCMonth(), d = now.getUTCDate();
  let slot;
  if (job.every === 'daily') {
    slot = Date.UTC(y, m, d, job.hour);
    if (slot > now) slot -= DAY;
  } else if (job.every === 'weekly') {
    slot = Date.UTC(y, m, d, job.hour) - ((now.getUTCDay() - job.dow + 7) % 7) * DAY;
    if (slot > now) slot -= 7 * DAY;
  } else if (job.every === 'monthly') {
    slot = Date.UTC(y, m, job.day, job.hour);
    if (slot > now) slot = Date.UTC(y, m - 1, job.day, job.hour);
  } else {
    slot = Date.UTC(y, job.month - 1, job.day, job.hour);
    if (slot > now) slot = Date.UTC(y - 1, job.month - 1, job.day, job.hour);
  }
  return new Date(slot);
}

export function dueJobs(state, now = new Date()) {
  return Object.entries(JOBS).filter(([name, job]) => {
    const slot = lastSlot(job, now);
    if (now - slot >= job.window * DAY) return false;
    const rec = state[name] || {};
    if (rec.slot === slot.toISOString() && (rec.ok || (rec.tries || 0) >= MAX_TRIES)) return false;
    return true;
  }).map(([name]) => name);
}

function load() { return existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {}; }

function main() {
  const args = process.argv.slice(2);
  const state = load();
  if (args[0] === '--ran') {
    const [, name, code] = args;
    if (!JOBS[name]) return;
    const slot = lastSlot(JOBS[name]).toISOString();
    const rec = state[name]?.slot === slot ? state[name] : { slot, tries: 0 };
    rec.tries = (rec.tries || 0) + 1;
    rec.ok = rec.ok || Number(code) === 0;
    rec.lastRun = new Date().toISOString();
    if (Number(code) === 0) rec.lastOk = rec.lastRun;
    state[name] = rec;
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
    console.log(`${name}: ${Number(code) === 0 ? 'done' : `failed (try ${rec.tries} of ${MAX_TRIES})`} for the ${slot.slice(0, 16)} slot`);
    return;
  }
  const due = dueJobs(state);
  if (args[0] === '--list') {
    for (const name of Object.keys(JOBS)) console.log(`${name.padEnd(24)} last ok ${state[name]?.lastOk?.slice(0, 16) || 'never (here)'}${due.includes(name) ? '  ← due' : ''}`);
    return;
  }
  // Spaces round every name, so the workflow can match ' name ' exactly
  console.log(`jobs= ${due.join(' ')} `);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
