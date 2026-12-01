# odjazd-data

Timetable files for the Odjazd app, rebuilt every day from public open data
and downloaded by the app, so it always has the current timetable without an
app update.

- `wroclaw/manifest.json` - the newest version (id, valid from/to, file paths)
- `wroclaw/<id>/timetable.json` - stops, lines and every trip, in the app's compact format
- `wroclaw/<id>/shapes.json` - route lines for the map

Source: Wrocław open data (Urząd Miejski Wrocławia, open-data.cui.wroclaw.pl), GTFS timetable.

Updated by `.github/workflows/update.yml` (`scripts/publish.mjs`, which runs
`scripts/build-city.mjs`, a copy of the one in the app repo).
