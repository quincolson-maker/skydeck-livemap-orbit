# SkyDeck Orbit
3D satellite-view companion to [SkyDeck Live Map](https://skydeck-livemap.onrender.com): a CesiumJS globe with a slow automated orbital camera over CONUS, made for an unattended 75-inch hangar TV.

- **Real sun**: Cesium SunLight driven by the real clock. Day/night terminator, globe shading and atmosphere follow the actual solar position. Night side shows NASA Black Marble city lights.
- **Imagery**: Esri World Imagery (day), NASA GIBS VIIRS Black Marble (night). No Cesium ion token used.
- **Live data**: METAR flight categories (aviationweather.gov), GOES-East band-13 IR clouds (IEM), NEXRAD radar toggle (IEM).
- **Flight plans**: mirrored from the main Live Map (`PLAN_UPSTREAM`), so the same email inbox works; or POST `/api/inbound` here.
- **Spotlight**: with a plan loaded, orbit → departure → orbit → destination every `?cycle=` s. With no plan, the home airport every `?idle=` s.

Zero npm dependencies. `node server.js` (Node >= 18). `npm test` runs the offline parser checks.

## Hangar TV

Open once, with the display key in the URL **fragment**:

    https://skydeck-livemap-orbit.onrender.com/?radar=1&orbit=900#dk=<DISPLAY_KEY>

The fragment is never sent to the server, written to logs or leaked in `Referer`. The page stores the key on that device, removes it from the address bar and sends it as an `Authorization` header from then on. `#dk=off` forgets it. Without a valid key the globe and weather work normally and no flight plan is shown.

| Param | Default | Effect |
|---|---|---|
| `?radar=1` | off (remembered) | NEXRAD overlay |
| `?all=1` | off | Plot every CONUS METAR instead of the decluttered set |
| `?orbit=N` | 300 | Orbit period, seconds |
| `?cycle=N` | 15 (min 5) | Spotlight dwell / gap, seconds |
| `?idle=N` | 120 (min 30) | Gap between home-airport spotlights when no plan is loaded |
| `?home=KPAH` | server `HOME_AIRPORT` | Home airport for the idle spotlight; `?home=off` disables it |
| `?quality=` | `cinematic` on a large display, `standard` on phones | `eco` (~1080p, 24 fps, no bloom/MSAA), `standard` (30 fps, MSAA 2), `cinematic` (full look) |
| `?tz=` | `America/Chicago` | `UTC` or any IANA zone for the clock, plan times and spotlight times |
| `?time=<ISO>` | off | Offset the clock and sun, for testing |

Keys: `R`/Enter radar, `O` return to orbit, `T` toggle Central/UTC.

## Data honesty

- The title shows when NOAA METARs were last fetched **successfully**. A red banner appears when that is over 15 minutes old or a typical observation is over 90 minutes old. After 60 minutes without data the dots are removed and an outage is shown.
- The radar readout is the NEXRAD composite's own time (from IEM), or the server's last successful fetch if IEM does not report one. Stale warning after 10 minutes without a new image; the layer is removed after 30.
- Declutter keeps favourites, then LIFR, IFR, MVFR, VFR, so poor weather is never hidden behind a VFR dot. Observations over 90 minutes old are dimmed; over 3 hours they are not plotted.
- An ETA computed from ETE or TAS is labelled **ESTIMATE**. Waypoints and airways that could not be plotted are listed next to the filed route.

## Environment

| Var | Role |
|---|---|
| `PORT`, `HOST` | Listen address (Render sets `PORT`; `HOST=0.0.0.0`) |
| `INBOUND_KEY` | **Required for plan writes.** Secret for POST/DELETE `/api/plan` and POST `/api/inbound`. Unset = writes refused (403). Also allowed to read. |
| `DISPLAY_KEY` | Read-only secret the TV presents to GET `/api/plan`. Use a different value from `INBOUND_KEY`. |
| `PLAN_UPSTREAM` | Base URL of the 2D Live Map to mirror plans from |
| `PLAN_UPSTREAM_KEY` | Bearer secret sent to `PLAN_UPSTREAM` (defaults to `INBOUND_KEY`). Sent over https only. |
| `HOME_AIRPORT` | Idle-spotlight airport, default `KPAH` |
| `DEFAULT_TAS` | Knots used to estimate an ETA when a plan has no ETA, ETE or TAS. Default `400`. |
| `PLAN_TZ` | Zone for plan times written with no zone. Default `America/Chicago` (correct CST/CDT for the date). |
| `TMPDIR` | Where the current plan is kept (ephemeral on Render free) |

Never commit a key. `render.yaml` keeps the three secrets as `sync: false`.

## API

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/api/ping` | none | Render health check: process is up |
| GET | `/health/feeds` | none | Last success, age, stale flag and last error for METARs, radar, clouds and the upstream plan pull. Feeds are fetched on demand, so they read `idle` when no display is connected. |
| GET | `/api/metars` | none | `stations: [[id, lat, lon, cat, manual, obsTime]]` plus `fetchedAt`, `ageSec`, `fallback`, `stale`, `medianObsAgeSec`. 503 `{outage:true}` when no data newer than 60 min exists. |
| GET | `/api/radar`, `/api/clouds` | none | PNG. `X-Radar-Time` (+ `-Source: product\|fetch`), `X-Radar-Fetched`, `X-Radar-Age`, `X-Radar-Stale`. 503 past 30 min. |
| GET | `/api/spot?id=`, `/api/apd?id=`, `/api/aerial` | none | Spotlight data |
| GET | `/api/plan` | `DISPLAY_KEY` or `INBOUND_KEY` | 401/403 `{plan:null, locked:true}` otherwise |
| POST | `/api/plan`, `/api/inbound` | `INBOUND_KEY` | `?dry=1` parses without saving; `?tas=` overrides the default TAS |
| DELETE | `/api/plan` | `INBOUND_KEY` | |

Send keys as `Authorization: Bearer <key>` (or `X-Plan-Key`). Inbound mail hooks may instead sign the body: `X-Signature: sha256=<hex HMAC-SHA256 of the raw body keyed with INBOUND_KEY>`.

`?key=` in the query string still works for existing hooks but is **deprecated**: query strings end up in logs, browser history and `Referer`. It will be removed in a later release.

**Remaining exposure:** the 2D Live Map's own `GET /api/plan` is a separate service and is not changed by this repo.
