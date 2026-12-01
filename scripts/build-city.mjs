// Turns a city's GTFS timetable zip into one small file the app can read fast.
//
//   npm run city -- wroclaw                  (downloads the newest timetable)
//   npm run city -- wroclaw path/to/gtfs.zip (uses a zip you already have)
//
// Wrocław publishes it at https://open-data.cui.wroclaw.pl/hdb/ft/6/
// ("Rozkład jazdy transportu publicznego"), newest file first.
//
// GTFS is a zip of big text tables (stops.txt, trips.txt, stop_times.txt ...).
// Wrocław's stop_times.txt alone is ~47 MB, far too big for a phone to read
// on every start. Most buses on a line drive the same stops with the same
// gaps between them, so we store each "pattern" (line + direction + list of
// stops) once, each set of gaps ("profile") once, and then every trip is just
// 4 numbers: pattern, service (which days), start minute, profile.
//
// In Luau terms: instead of a giant array of rows, we build lookup tables and
// store indexes into them, like keeping a list of Parts and referring to them
// by number.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync, strFromU8, gzipSync } from 'fflate';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [cityId = 'wroclaw', zipPath] = process.argv.slice(2);

// Where each city's newest GTFS is listed (a page with download links, newest first).
const SOURCES = {
  wroclaw: { list: 'https://open-data.cui.wroclaw.pl/hdb/ft/6/', base: 'https://open-data.cui.wroclaw.pl' },
};

async function newestZip(id) {
  const src = SOURCES[id];
  if (!src) throw new Error(`No download source for ${id}; pass a zip path instead.`);
  const page = await (await fetch(src.list)).text();
  const m = page.match(/(OtwartyWroclaw_rozklad_jazdy_GTFS_\d+)[\s\S]*?href="(\/hdb\/download\/\d+\/)"/);
  if (!m) throw new Error('Could not find a GTFS link on ' + src.list);
  console.log(`Downloading ${m[1]} ...`);
  const res = await fetch(src.base + m[2]);
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

// ---------- reading the zip ----------

const files = unzipSync(zipPath ? new Uint8Array(readFileSync(zipPath)) : await newestZip(cityId));

// A small CSV reader that understands "quoted, fields".
function* rows(name) {
  const file = files[name];
  if (!file) return;
  const text = strFromU8(file).replace(/^﻿/, '');
  let header = null;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const row = [];
    let field = '';
    let inQuotes = false;
    for (; i < n; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i++;
          } else inQuotes = false;
        } else field += c;
      } else if (c === '"') inQuotes = true;
      else if (c === ',') {
        row.push(field);
        field = '';
      } else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        i++;
        break;
      } else field += c;
    }
    row.push(field);
    if (row.length === 1 && row[0] === '') continue;
    if (!header) {
      header = row;
      continue;
    }
    const obj = {};
    header.forEach((h, k) => (obj[h] = row[k] ?? ''));
    yield obj;
  }
}

const toMin = (t) => {
  const [h, m, s] = t.split(':').map(Number);
  return h * 60 + m + Math.round((s || 0) / 60);
};

// "PL. GRUNWALDZKI" -> "Pl. Grunwaldzki", "Zajezdnia OBORNICKA" -> "Zajezdnia Obornicka".
// Whole names in capitals, and capital words of 4+ letters, become Title Case.
function displayName(raw) {
  const name = raw.trim().replace(/\s+/g, ' ');
  const allCaps = name === name.toUpperCase();
  return name.replace(/\p{L}[\p{L}.'-]*/gu, (w) => {
    const letters = w.replace(/[^\p{L}]/gu, '');
    if (letters !== letters.toUpperCase() || (!allCaps && letters.length < 4)) return w;
    return w.charAt(0) + w.slice(1).toLowerCase();
  });
}

// ---------- stops ----------

const stopIndex = new Map();
const stops = { name: [], code: [], lat: [], lon: [] };
for (const s of rows('stops.txt')) {
  stopIndex.set(s.stop_id, stops.name.length);
  stops.name.push(displayName(s.stop_name));
  stops.code.push(s.stop_code || s.stop_id);
  stops.lat.push(Math.round(Number(s.stop_lat) * 1e5));
  stops.lon.push(Math.round(Number(s.stop_lon) * 1e5));
}

// ---------- lines ----------

const routeIndex = new Map();
const routes = [];
for (const r of rows('routes.txt')) {
  routeIndex.set(r.route_id, routes.length);
  const type = Number(r.route_type); // 0 = tram, 3 = bus
  const name = (r.route_short_name || r.route_id).trim();
  // Wrocław night buses are 2xx; others may mark them differently later.
  const night = cityId === 'wroclaw' && /^2\d\d$/.test(name);
  routes.push({ n: name, t: type === 0 ? 0 : 3, night });
}

// ---------- service days ----------

const serviceIndex = new Map();
const services = [];
const serviceOf = (id) => {
  if (!serviceIndex.has(id)) {
    serviceIndex.set(id, services.length);
    services.push({ id, days: '0000000', from: '', to: '', add: [], rm: [] });
  }
  return services[serviceIndex.get(id)];
};
for (const c of rows('calendar.txt')) {
  const s = serviceOf(c.service_id);
  s.days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map((d) => c[d]).join('');
  s.from = c.start_date;
  s.to = c.end_date;
}
for (const c of rows('calendar_dates.txt')) {
  const s = serviceOf(c.service_id);
  (c.exception_type === '1' ? s.add : s.rm).push(c.date);
}

// ---------- trips ----------

const tripInfo = new Map();
for (const t of rows('trips.txt')) {
  tripInfo.set(t.trip_id, {
    route: routeIndex.get(t.route_id),
    service: serviceOf(t.service_id) && serviceIndex.get(t.service_id),
    head: displayName(t.trip_headsign || ''),
    shape: t.shape_id || '',
    stops: [],
  });
}
for (const st of rows('stop_times.txt')) {
  const trip = tripInfo.get(st.trip_id);
  if (!trip) continue;
  trip.stops.push({
    seq: Number(st.stop_sequence),
    stop: stopIndex.get(st.stop_id),
    dep: toMin(st.departure_time || st.arrival_time),
    // 3 = "na żądanie": the bus only stops if you press the button / wave.
    req: st.pickup_type === '3' ? 1 : 0,
    noBoard: st.pickup_type === '1' ? 1 : 0,
  });
}

// ---------- patterns + profiles ----------

const patternIndex = new Map();
const patterns = [];
const profileIndex = new Map();
const profiles = [];
const tripRows = [];
const patternShape = []; // GTFS shape id of each pattern (for the map)

for (const trip of tripInfo.values()) {
  if (!trip.stops.length || trip.route === undefined) continue;
  trip.stops.sort((a, b) => a.seq - b.seq);
  const stopList = trip.stops.map((s) => s.stop);
  const req = trip.stops.flatMap((s, i) => (s.req ? [i] : []));
  const noBoard = trip.stops.flatMap((s, i) => (s.noBoard ? [i] : []));
  const pKey = `${trip.route}|${trip.head}|${stopList.join(',')}|${req.join(',')}|${noBoard.join(',')}`;
  if (!patternIndex.has(pKey)) {
    patternIndex.set(pKey, patterns.length);
    patterns.push({ r: trip.route, h: trip.head, s: stopList, req, nb: noBoard });
    patternShape.push(trip.shape);
  }
  const start = trip.stops[0].dep;
  const gaps = trip.stops.map((s) => s.dep - start);
  const gKey = gaps.join(',');
  if (!profileIndex.has(gKey)) {
    profileIndex.set(gKey, profiles.length);
    profiles.push(gaps);
  }
  tripRows.push([patternIndex.get(pKey), trip.service, start, profileIndex.get(gKey)]);
}

tripRows.sort((a, b) => a[0] - b[0] || a[2] - b[2]);

const feed = [...rows('feed_info.txt')][0] || {};
const out = {
  v: 1,
  city: cityId,
  feedStart: feed.feed_start_date || services.reduce((m, s) => (s.from && (!m || s.from < m) ? s.from : m), ''),
  feedEnd: feed.feed_end_date || services.reduce((m, s) => (s.to > m ? s.to : m), ''),
  built: new Date().toISOString(),
  stops,
  routes,
  services: services.map(({ days, from, to, add, rm }) => ({ days, from, to, add, rm })),
  patterns,
  profiles,
  trips: tripRows.flat(),
};

// OUT_DIR lets the weekly job in the odjazd-data repo write somewhere else
const outDir = process.env.OUT_DIR ? resolve(process.env.OUT_DIR) : resolve(ROOT, 'assets', 'cities');
mkdirSync(outDir, { recursive: true });

// ---------- shapes (the map's route lines), in a second file ----------
// Each line's path on the street, simplified (points closer than ~4 m to the
// line are dropped) and stored as differences, which are small numbers.
// For each pattern we also note which shape point each stop sits at, so the
// map can place a tram between two stops.

const rawShapes = new Map();
const wanted = new Set(patternShape);
for (const r of rows('shapes.txt')) {
  if (!wanted.has(r.shape_id)) continue;
  const list = rawShapes.get(r.shape_id) ?? [];
  list.push([Number(r.shape_pt_sequence), Math.round(Number(r.shape_pt_lat) * 1e5), Math.round(Number(r.shape_pt_lon) * 1e5)]);
  rawShapes.set(r.shape_id, list);
}

const KX = 0.63; // cos(51 deg): longitude units are shorter than latitude units here
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ay, ax] = pts[a];
    const dy = pts[b][0] - ay;
    const dx = (pts[b][1] - ax) * KX;
    const len = Math.hypot(dx, dy) || 1;
    let far = -1;
    let farD = tol;
    for (let i = a + 1; i < b; i++) {
      const py = pts[i][0] - ay;
      const px = (pts[i][1] - ax) * KX;
      const d = Math.abs(px * dy - py * dx) / len;
      if (d > farD) {
        farD = d;
        far = i;
      }
    }
    if (far >= 0) {
      keep[far] = 1;
      stack.push([a, far], [far, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

const shapeIndex = new Map();
const shapes = [];
const shapePts = [];
for (const [id, list] of rawShapes) {
  list.sort((a, b) => a[0] - b[0]);
  const pts = simplify(
    list.map(([, la, lo]) => [la, lo]),
    4,
  );
  shapeIndex.set(id, shapes.length);
  shapePts.push(pts);
  const flat = [];
  let py = 0;
  let px = 0;
  for (const [la, lo] of pts) {
    flat.push(la - py, lo - px);
    py = la;
    px = lo;
  }
  shapes.push(flat);
}

const dist = (a, b) => Math.hypot(a[0] - b[0], (a[1] - b[1]) * KX);
const patternMap = patterns.map((p, pi) => {
  const si = shapeIndex.get(patternShape[pi]);
  if (si === undefined) return [-1];
  const pts = shapePts[si];
  const at = [];
  let from = 0;
  for (const stop of p.s) {
    const sp = [stops.lat[stop], stops.lon[stop]];
    // The nearest shape point from where the last stop was, looking ahead
    // only a few km so a line that loops back does not jump to its end.
    let best = from;
    let bestD = Infinity;
    let walked = 0;
    for (let i = from; i < pts.length; i++) {
      if (i > from) walked += dist(pts[i - 1], pts[i]);
      if (walked > 4000) break;
      const d = dist(pts[i], sp);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    at.push(best);
    from = best;
  }
  return [si, ...at];
});

const shapeJson = JSON.stringify({ v: 1, shapes, patterns: patternMap });
writeFileSync(resolve(outDir, `${cityId}-shapes.json`), shapeJson);
console.log(`shapes: ${shapes.length} -> ${(shapeJson.length / 1e6).toFixed(2)} MB (${(gzipSync(new TextEncoder().encode(shapeJson)).length / 1e6).toFixed(2)} MB zipped)`);

const json = JSON.stringify(out);


writeFileSync(resolve(outDir, `${cityId}.json`), json);
console.log(
  `${cityId}: ${stops.name.length} stops, ${routes.length} lines, ${patterns.length} patterns, ` +
    `${profiles.length} profiles, ${tripRows.length} trips -> ${(json.length / 1e6).toFixed(2)} MB ` +
    `(${(gzipSync(new TextEncoder().encode(json)).length / 1e6).toFixed(2)} MB zipped)`,
);
