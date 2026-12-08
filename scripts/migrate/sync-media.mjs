// After the legacy image folders have been copied into public/uploads/, this
// fills in each registered image's real width, height and file size, and lists
// the files that are still missing. It only reads files; it never downloads.
//
//   npm run migrate:media
//   npm run migrate:media -- --refresh editions/miss-earth-2025
//
//   npm run migrate:media -- --folder editions/miss-earth-2025
//
// --folder <folder> only looks at the images in public/uploads/<folder>/: much faster than
// going through the whole Media Library after importing one folder.
// --refresh <folder> does the same and measures them again even when they already have a size:
// use it after replacing pictures in that folder (for example re-cropped ones).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { loadStrapi } from './lib/app.mjs';

const sharp = createRequire(import.meta.url)('sharp');
const FILE_UID = 'plugin::upload.file';
const { values } = parseArgs({ options: { refresh: { type: 'string' }, folder: { type: 'string' } } });
const tidy = (folder) => folder?.replace(/^\/+|\/+$/g, '');
const refresh = tidy(values.refresh);
const folder = refresh ?? tidy(values.folder);

const strapi = await loadStrapi();
try {
  const uploads = path.join(strapi.dirs.static.public, 'uploads');
  const files = await strapi.db.query(FILE_UID).findMany({
    where: { provider: 'local', ...(folder ? { hash: { $startsWith: `${folder}/` } } : {}) },
  });
  const stats = { registered: files.length, found: 0, updated: 0, missing: 0, unreadable: 0 };
  const missing = [];

  for (const file of files) {
    const relative = `${file.hash}${file.ext}`;
    const absolute = path.join(uploads, relative);
    if (!fs.existsSync(absolute)) {
      stats.missing += 1;
      missing.push(relative);
      continue;
    }
    stats.found += 1;
    const remeasure = refresh && relative.startsWith(`${refresh}/`);
    if (!remeasure && file.width && file.height && Number(file.size) > 0) continue;
    try {
      const { width, height } = await sharp(absolute).metadata();
      const size = Math.round((fs.statSync(absolute).size / 1024) * 100) / 100;
      await strapi.db.query(FILE_UID).update({ where: { id: file.id }, data: { width, height, size } });
      stats.updated += 1;
    } catch {
      stats.unreadable += 1;
      missing.push(`${relative} (unreadable)`);
    }
  }

  const outDir = path.resolve('migration-output');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'media-missing.txt'), `${missing.join('\n')}\n`);
  console.log(JSON.stringify({ uploads, ...stats }, null, 2));
} finally {
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await strapi.destroy().catch((error) => console.warn(`Strapi shutdown: ${error.message}`));
}
process.exit(0);
