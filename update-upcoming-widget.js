/**
 * update-upcoming-widget.js — Upcoming VK Releases sidebar data
 *
 * Reads CDJapan's Visual Kei release calendar for the next few weeks and writes
 * _data/upcoming.json in the site repo. The sidebar reads it as site.data.upcoming.
 * (vk.gy was the source until it began turning scripts away in Dec 2026.)
 *
 * Usage: node update-upcoming-widget.js
 * Runs daily, so releases drop off the list once they're out.
 */

import 'dotenv/config';
import { updateJekyllData, proxiedImageUrl } from './lib/jekyll.js';
import { fetchReleases, bandPhoto } from './lib/cdjapan-releases.js';

const WEEKS_AHEAD = 6;
const FORMATS = /CD|DVD|Blu-ray|Vinyl|LP|Cassette/i; // not books or goods

function formatDate(iso) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

async function main() {
  const today = new Date().toISOString().slice(0, 10);
  const until = new Date(Date.now() + WEEKS_AHEAD * 7 * 86400000).toISOString().slice(0, 10);
  console.log(`Reading CDJapan's VK release calendar, ${today} to ${until}...`);

  const releases = (await fetchReleases(today, until))
    .filter(r => FORMATS.test(r.format))
    .map(r => ({
      artist: r.artist,
      title: r.title,
      date: formatDate(r.date),
      image: (r.image || bandPhoto(r.artist)) ? proxiedImageUrl(r.image || bandPhoto(r.artist), 120) : null,
      url: r.url,
    }));
  console.log(`  → ${releases.length} releases`);

  // An empty result is far more likely a fetch problem than a quiet six weeks:
  // keep the old list rather than blanking the widget.
  if (!releases.length) {
    console.log('Nothing found, keeping the current widget data.');
    return;
  }
  updateJekyllData('upcoming.json', releases, 'Update upcoming releases widget data');
  console.log('Done.');
}

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
