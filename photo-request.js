/**
 * photo-request.js
 * Asks on Telegram for a better photo for posts already on the site, the same
 * way pipeline.js does for new posts with a stand-in picture. This only
 * records the requests in photo-requests.json; the next instagram-poster.js
 * run sends them.
 *
 * Usage: node photo-request.js <_posts file name> [more file names]
 */
import 'dotenv/config';
import { readFileSync, existsSync } from 'fs';
import path from 'path';
import { siteRepo } from './lib/paths.js';
import { recordPhotoRequest } from './lib/photo-requests.js';
import { PLACEHOLDER_IMAGE, originalImageUrl } from './lib/images.js';

const field = (fm, key) => fm.match(new RegExp(`^${key}:\\s*"?(.*?)"?\\s*$`, 'm'))?.[1] || null;

for (const file of process.argv.slice(2)) {
  const full = path.join(siteRepo, '_posts', file);
  if (!existsSync(full)) { console.log(`Not found: ${file}`); continue; }
  const fm = readFileSync(full, 'utf8').split(/^---\s*$/m)[1] || '';
  const title = (field(fm, 'title') || '').replace(/\\"/g, '"');
  const image = field(fm, 'image');
  let labels = [];
  try { labels = JSON.parse(fm.match(/^labels:\s*(\[.*\])\s*$/m)?.[1] || '[]'); } catch { /* none */ }
  const artist = labels.find(l => !['News', 'Visual Kei', 'Live Report', 'Album Release', 'Tour', 'Interview', 'Reunion', 'Disbandment', 'Member Change', 'Lineup Change'].includes(l)) || '';
  const url = `https://vkchronicle.com/${file.slice(0, 4)}/${file.slice(5, 7)}/${file.slice(11).replace(/\.md$/, '')}/`;
  console.log(`${file}`);
  await recordPhotoRequest({
    file, title, url, sourceUrl: field(fm, 'source'), current: image, artist, youtubeId: field(fm, 'youtube_id'),
    via: originalImageUrl(image || '') === PLACEHOLDER_IMAGE ? 'site image' : 'iTunes cover',
  });
}
