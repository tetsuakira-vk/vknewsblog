// Read-only check that INSTAGRAM_ACCESS_TOKEN works. Posts nothing.
// Run: node instagram-check.js   (needs INSTAGRAM_ACCESS_TOKEN; INSTAGRAM_USER_ID optional)
import 'dotenv/config';

const token = process.env.INSTAGRAM_ACCESS_TOKEN;
const igId = process.env.INSTAGRAM_USER_ID || '17841414205807970'; // @vkchronicle
const GRAPH = 'https://graph.facebook.com/v21.0';

if (!token) {
  console.error('INSTAGRAM_ACCESS_TOKEN is not set.');
  process.exit(1);
}

async function get(path, fields) {
  const url = `${GRAPH}/${path}?fields=${encodeURIComponent(fields)}&access_token=${encodeURIComponent(token)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) {
    const e = body.error || {};
    throw new Error(`${path}: HTTP ${res.status} ${e.type || ''} ${e.code || ''} ${e.message || ''}`.trim());
  }
  return body;
}

let failed = false;
for (const [label, path, fields] of [
  ['Token owner', 'me', 'id,name'],
  ['Instagram account', igId, 'id,username,media_count'],
  ['Publishing limit (last 24h)', `${igId}/content_publishing_limit`, 'config,quota_usage'],
]) {
  try {
    console.log(`✓ ${label}:`, JSON.stringify(await get(path, fields)));
  } catch (err) {
    failed = true;
    console.error(`✗ ${label}: ${err.message}`);
  }
}
process.exit(failed ? 1 : 0);
