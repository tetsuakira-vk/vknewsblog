import path from 'path';
import { fileURLToPath } from 'url';

// Where the website (the vkchronicle repo) is. GitHub Actions sets SITE_REPO_PATH;
// on a computer it's the vkchronicle folder next to this one.
export const siteRepo = process.env.SITE_REPO_PATH
  || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../vkchronicle');
