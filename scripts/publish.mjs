// Builds the newest timetable for each city and publishes it for the app.
//
//   <city>/manifest.json         what the app reads first (small)
//   <city>/<id>/timetable.json   the timetable in the app's format
//   <city>/<id>/shapes.json      the route lines for the map
//
// <id> is a short fingerprint of the files, so a phone never mixes a new
// timetable with old shapes. Only the newest 3 versions are kept.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CITIES = ['wroclaw'];
const KEEP = 3;

let changed = false;
for (const city of CITIES) {
  const tmp = mkdtempSync(join(tmpdir(), `${city}-`));
  execFileSync('node', [join(ROOT, 'scripts', 'build-city.mjs'), city], { stdio: 'inherit', env: { ...process.env, OUT_DIR: tmp } });
  const tt = readFileSync(join(tmp, `${city}.json`));
  const shapes = readFileSync(join(tmp, `${city}-shapes.json`));
  const parsed = JSON.parse(tt.toString('utf8'));
  const { feedStart, feedEnd, v } = parsed;
  // the fingerprint ignores the build time, so an unchanged timetable keeps its id
  const { built: _built, ...content } = parsed;
  const id = createHash('sha1').update(JSON.stringify(content)).update(shapes).digest('hex').slice(0, 10);

  const dir = join(ROOT, city);
  const manifestPath = join(dir, 'manifest.json');
  const old = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null;
  if (old?.id === id) {
    console.log(`${city}: no change (${id})`);
    continue;
  }
  mkdirSync(join(dir, id), { recursive: true });
  copyFileSync(join(tmp, `${city}.json`), join(dir, id, 'timetable.json'));
  copyFileSync(join(tmp, `${city}-shapes.json`), join(dir, id, 'shapes.json'));
  const manifest = {
    v: 1,
    city,
    id,
    format: v,
    feedStart,
    feedEnd,
    built: new Date().toISOString(),
    timetable: `${id}/timetable.json`,
    shapes: `${id}/shapes.json`,
    history: [id, ...(old?.history ?? []).filter((h) => h !== id)].slice(0, KEEP),
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  // tidy up versions no phone will ask for any more
  for (const name of readdirSync(dir)) {
    if (name !== 'manifest.json' && !manifest.history.includes(name)) rmSync(join(dir, name), { recursive: true, force: true });
  }
  console.log(`${city}: published ${id} (valid ${feedStart}-${feedEnd})`);
  changed = true;
}
if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`, { flag: 'a' });
