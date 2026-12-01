// SkyDeck Orbit — 3D satellite-view globe. Zero dependencies (Node >= 18).
const http = require('http'), fs = require('fs'), path = require('path'), zlib = require('zlib'), crypto = require('crypto');
const PORT = +process.env.PORT || 8080, HOST = process.env.HOST || '127.0.0.1';
const KEY = process.env.INBOUND_KEY || '';          // write secret: POST/DELETE /api/plan, POST /api/inbound (also allowed to read)
const DKEY = process.env.DISPLAY_KEY || '';         // read-only secret the hangar display presents to GET /api/plan
const UPKEY = process.env.PLAN_UPSTREAM_KEY || KEY; // sent (server to server) when pulling plans from PLAN_UPSTREAM
const PUB = path.join(__dirname, 'public');
const PLAN_FILE = path.join(process.env.TMPDIR || '/tmp', 'skydeck-livemap-plan.json');
const UA = { 'User-Agent': 'SkyDeckLiveMapOrbit/1.0 (personal wx wall map)' };
const HOME = (process.env.HOME_AIRPORT || 'KPAH').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4) || 'KPAH'; // idle spotlight airport
const UP = (process.env.PLAN_UPSTREAM || '').replace(/\/+$/, ''); // share flight plans with the main Live Map (its email inbound)
const sleep = ms => new Promise(r => setTimeout(r, ms));
const MIN = 6e4, iso = t => (t ? new Date(t).toISOString() : null), sec = ms => Math.max(0, Math.round(ms / 1000));
// How old fallback data may get before we stop serving it and report an outage instead.
const MAX_STALE = { metars: 60 * MIN, radar: 30 * MIN, clouds: 30 * MIN, spotWx: 60 * MIN, upstream: 10 * MIN };
// When /health/feeds (and the display) call a feed stale.
const STALE_AFTER = { metars: 15 * MIN, radar: 10 * MIN, clouds: 20 * MIN, plan_upstream: 5 * MIN };

// ---------- outbound fetch: explicit timeout + one controlled retry ----------
// read(response) runs inside the retry loop so a stalled body is covered by the same timeout.
async function fx(url, opts, read) {
  const { timeout = 12000, retries = 1, headers } = opts || {};
  const where = (() => { try { const u = new URL(url); return u.host + u.pathname; } catch { return 'url'; } })();
  let last;
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fetch(url, { headers: { ...UA, ...headers }, signal: AbortSignal.timeout(timeout) });
      if (r.status >= 500) { try { await r.body?.cancel(); } catch {} throw new Error('HTTP ' + r.status); }
      return await read(r);
    } catch (e) { last = e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? new Error(`timeout after ${timeout / 1000}s`) : e; }
    if (i < retries) { console.warn(`[fetch] ${where}: ${last.message}; retrying`); await sleep(600); }
  }
  console.warn(`[fetch] ${where}: ${last.message}; giving up`);
  throw new Error(`${where}: ${last.message}`);
}
const asBuf = async r => Buffer.from(await r.arrayBuffer());

// ---------- feed health (reported by /health/feeds) ----------
const feeds = {};
for (const n of ['metars', 'radar', 'clouds', 'plan_upstream']) feeds[n] = { lastOk: 0, lastErrAt: 0, err: null };
const tracked = (name, fn) => async () => {
  try { const v = await fn(); feeds[name].lastOk = Date.now(); feeds[name].err = null; return v; }
  catch (e) { feeds[name].lastErrAt = Date.now(); feeds[name].err = e.message; throw e; }
};

// ---------- bounded LRU cache with in-flight de-dupe and a capped fallback age ----------
const cache = new Map(), inflight = new Map(), fails = new Map();
const CACHE_MAX = 300, CACHE_MAX_BYTES = 48 * 1048576, FAIL_BACKOFF = 20e3, PIN = new Set(['metars', 'dtpp', 'clouds']);
let cacheBytes = 0;
const sizeOf = v => (Buffer.isBuffer(v) ? v.length : v && Buffer.isBuffer(v.b) ? v.b.length : typeof v === 'string' ? v.length : 2048);
function cacheDel(key) { const e = cache.get(key); if (e) { cacheBytes -= e.n; cache.delete(key); } }
function cachePut(key, v) {
  cacheDel(key); const e = { t: Date.now(), v, n: sizeOf(v) }; cache.set(key, e); cacheBytes += e.n;
  for (const k of cache.keys()) { if (cache.size <= CACHE_MAX && cacheBytes <= CACHE_MAX_BYTES) break; if (k !== key && !PIN.has(k)) cacheDel(k); }
}
// Resolves { v, t (time of the last SUCCESSFUL fetch), stale (true = fallback after a failed refresh), err }.
// Fallback older than maxStale is never served: the entry is dropped and the error is thrown with e.outage = true.
async function cachedMeta(key, ttl, fn, maxStale = Infinity) {
  const c = cache.get(key);
  if (c && Date.now() - c.t < ttl) { cache.delete(key); cache.set(key, c); return { v: c.v, t: c.t, stale: false }; }
  let err = null; const f = fails.get(key);
  if (f && Date.now() - f.t < FAIL_BACKOFF) err = f.e; // upstream just failed: don't hammer it on every request
  else {
    let p = inflight.get(key);
    if (!p) { p = (async () => { const v = await fn(); cachePut(key, v); fails.delete(key); return v; })().finally(() => inflight.delete(key)); inflight.set(key, p); }
    try { const v = await p; return { v, t: (cache.get(key) || { t: Date.now() }).t, stale: false }; }
    catch (e) { err = e; if (fails.size > 500) fails.clear(); fails.set(key, { t: Date.now(), e }); }
  }
  const c2 = cache.get(key);
  if (c2 && Date.now() - c2.t < maxStale) return { v: c2.v, t: c2.t, stale: true, err: err.message };
  if (c2) cacheDel(key);
  const out = new Error(err.message); out.outage = true; out.lastOk = c2 ? c2.t : 0; throw out;
}
const cached = async (key, ttl, fn, maxStale) => (await cachedMeta(key, ttl, fn, maxStale)).v;
// ---------- METARs (bulk cache CSV, every station in one request) ----------
function csvRow(line) { const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) { const ch = line[i];
    if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true; else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch; }
  out.push(cur); return out; }
async function metars() { // resolves { v: { count, stations, medObs }, t, stale }
  return cachedMeta('metars', 240e3, tracked('metars', () => fx('https://aviationweather.gov/data/cache/metars.cache.csv.gz', { timeout: 20000 }, async r => {
    if (!r.ok) throw new Error('awc ' + r.status);
    const txt = zlib.gunzipSync(await asBuf(r)).toString();
    const lines = txt.split('\n'), hi = lines.findIndex(l => l.startsWith('raw_text'));
    if (hi < 0) throw new Error('awc: unexpected METAR file format');
    const H = csvRow(lines[hi]), ix = n => H.indexOf(n);
    const I = { raw: ix('raw_text'), id: ix('station_id'), t: ix('observation_time'), la: ix('latitude'), lo: ix('longitude'), cat: ix('flight_category'), auto: ix('auto') };
    const st = [], obs = [];
    for (const l of lines.slice(hi + 1)) { if (!l) continue; const c = csvRow(l);
      const la = +c[I.la], lo = +c[I.lo];
      if (!(la > 23 && la < 51 && lo > -127 && lo < -65)) continue;
      const ts = Date.parse(c[I.t]); if (isFinite(ts)) obs.push(ts);
      st.push({ id: c[I.id], la, lo, c: c[I.cat] || '', t: c[I.t], m: c[I.auto] ? 0 : 1, raw: c[I.raw] }); }
    if (st.length < 200) throw new Error(`awc: only ${st.length} CONUS stations in METAR file`); // truncated file is not a success
    obs.sort((a, b) => a - b);
    return { count: st.length, stations: st, medObs: obs.length ? obs[obs.length >> 1] : 0 };
  })), MAX_STALE.metars);
}
// ---------- Location lookup (AWC airport / navaid / fix) ----------
async function awc(kind, id) {
  return cached(kind + id, 864e5, () => fx(`https://aviationweather.gov/api/data/${kind}?ids=${encodeURIComponent(id)}&format=json`, {}, async r => {
    if (!r.ok) { if (r.status === 400 || r.status === 404) return null; throw new Error('awc ' + r.status); } // 5xx/429 must not be cached as "no such fix"
    const t = await r.text(); if (!t.trim()) return null;
    const j = JSON.parse(t); return Array.isArray(j) && j[0] ? { id, name: (j[0].name || '').trim(), lat: +j[0].lat, lon: +j[0].lon } : null; }));
}
async function locate(tok, airportOnly) {
  if (/^[A-Z]{4}$/.test(tok) || /^[A-Z0-9]{3,4}$/.test(tok) && /\d/.test(tok)) { const a = await awc('airport', tok); if (a) return { ...a, kind: 'apt' }; }
  if (/^[A-Z]{3}$/.test(tok)) { const a = await awc('airport', 'K' + tok); if (a) return { ...a, id: 'K' + tok, kind: 'apt' }; }
  if (airportOnly) return null;
  if (/^[A-Z]{2,3}$/.test(tok)) { const n = await awc('navaid', tok); if (n) return { ...n, kind: 'nav' }; }
  if (/^[A-Z]{5}$/.test(tok)) { const f = await awc('fix', tok); if (f) return { ...f, kind: 'fix' }; }
  return null;
}
// ---------- Flight plan parsing ----------
const STOP = new Set('CT ET MT PT THE AND FOR FROM WITH YOUR THIS THAT DCT DIRECT ROUTE TIME DATE ETD ETA ETE UTC GMT CDT CST EDT EST MDT MST PDT PST FUEL PLAN TRIP FLIGHT NOTE SENT VIA ALT TAS GPH SPEED KTS NM DEP DEST ARR DEPART DEPARTURE DESTINATION ARRIVAL ARRIVE AIRCRAFT TYPE PILOT FWD RE FW VFR IFR MVFR LIFR CRUISE RULES REMARKS SUBJECT TO CC BCC PM AM ONLY LOCAL ZULU ON AT IN OF TOTAL HRS HR MIN'.split(' '));
const ZONES = { UTC: 0, GMT: 0, Z: 0, ZULU: 0, CDT: -5, CST: -6, EDT: -4, EST: -5, MDT: -6, MST: -7, PDT: -7, PST: -8 };
// Zone words that are not a fixed offset: resolved for the date in question, so CST/CDT (etc.) is always right.
const TZNAMES = { CT: 'America/Chicago', ET: 'America/New_York', MT: 'America/Denver', PT: 'America/Los_Angeles' };
// A plan time with NO zone is read as wall-clock time here (never a hard-coded "CDT").
const PLAN_TZ = (() => { const z = process.env.PLAN_TZ || 'America/Chicago'; try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return z; } catch { console.warn('[plan] bad PLAN_TZ, using America/Chicago'); return 'America/Chicago'; } })();
const DEFAULT_TAS = (() => { const v = +process.env.DEFAULT_TAS; return v >= 60 && v <= 700 ? v : 400; })(); // kt; CJ3-class default, used only when a plan gives no ETA, ETE or TAS
function tzOffset(tz, t) { // hours east of UTC in IANA zone tz at instant t
  const o = {}; for (const x of new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(new Date(t))) o[x.type] = +x.value;
  return (Date.UTC(o.year, o.month - 1, o.day, o.hour % 24, o.minute) - Math.floor(t / 6e4) * 6e4) / 36e5;
}
function wallToUtc(tz, Y, Mo, D, h, mi) { const w = Date.UTC(Y, Mo - 1, D, h, mi); let t = w - tzOffset(tz, w) * 36e5; return w - tzOffset(tz, t) * 36e5; }
const ZRE = '(Z|ZULU|UTC|GMT|[CEMP][SD]?T|LOCAL|[+-]\\d{2}:?\\d{2})';
const T_ISO = new RegExp('(\\d{4})-(\\d{2})-(\\d{2})[T ](\\d{1,2}):(\\d{2})(?::\\d{2})?\\s*' + ZRE + '?(?![A-Za-z])', 'i');
const T_MDY = new RegExp('(\\d{1,2})\\/(\\d{1,2})(?:\\/(\\d{2,4}))?\\s*(?:at\\s*)?(\\d{1,2}):?(\\d{2})\\s*(AM|PM)?\\s*' + ZRE + '?(?![A-Za-z])', 'i');
const T_HM = new RegExp('\\b(\\d{1,2}):?(\\d{2})\\s*(AM|PM)?\\s*' + ZRE + '?(?![A-Za-z])', 'i');
// Returns { t (ms UTC), zone, assumed } or null. assumed = the text gave no zone, so PLAN_TZ was used.
function parseTimeEx(s, ref) {
  if (!s) return null; s = s.trim();
  let m, Y, Mo, D, h, mi, z, ap;
  if ((m = s.match(T_ISO))) { [, Y, Mo, D, h, mi, z] = m; }
  else if ((m = s.match(T_MDY))) { [, Mo, D, Y, h, mi, ap, z] = m; }
  else if ((m = s.match(T_HM))) { [, h, mi, ap, z] = m; }
  else return null;
  if (ap) h = (+h % 12) + (/p/i.test(ap) ? 12 : 0);
  h = +h; mi = +mi; if (h > 23 || mi > 59) return null;
  z = (z || '').toUpperCase(); const assumed = !z || z === 'LOCAL';
  let conv, zone;
  if (/^[+-]/.test(z)) { const zz = z.replace(':', ''), off = (zz[0] === '-' ? -1 : 1) * (+zz.slice(1, 3) + +zz.slice(3) / 60); conv = (y, mo, d) => Date.UTC(y, mo - 1, d, h, mi) - off * 36e5; zone = z; }
  else if (z in ZONES) { conv = (y, mo, d) => Date.UTC(y, mo - 1, d, h, mi) - ZONES[z] * 36e5; zone = z; }
  else { const tz = TZNAMES[z] || PLAN_TZ; conv = (y, mo, d) => wallToUtc(tz, y, mo, d, h, mi); zone = tz; }
  const now = new Date(ref);
  if (Mo) {
    if (+Mo < 1 || +Mo > 12 || +D < 1 || +D > 31) return null;
    if (Y) return { t: conv(+Y < 100 ? 2000 + +Y : +Y, +Mo, +D), zone, assumed };
    // no year given: pick the year that puts the date closest to "now" (a Jan 2 plan filed on Dec 30 is next year)
    const y0 = now.getUTCFullYear(); let best = null;
    for (const y of [y0 - 1, y0, y0 + 1]) { const t = conv(y, +Mo, +D); if (best == null || Math.abs(t - ref) < Math.abs(best - ref)) best = t; }
    return { t: best, zone, assumed };
  }
  // time only: the first occurrence no more than 3 h in the past
  for (let d = -2; d <= 2; d++) { const t = conv(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate() + d); if (t >= ref - 3 * 36e5) return { t, zone, assumed }; }
  return null;
}
function parseTime(s, ref = Date.now()) { const r = parseTimeEx(s, ref); return r ? r.t : null; } // ms or null
function hav(a, b) { const R = 3440.065, r = Math.PI / 180, dLa = (b.lat - a.lat) * r, dLo = (b.lon - a.lon) * r;
  const x = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLo / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); }
async function parsePlan(text, now = Date.now(), opts = {}) {
  text = String(text || '').replace(/\r/g, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/=\n/g, '');
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const grab = re => { for (const l of lines) { const m = l.match(re); if (m) return m[1].trim(); } return null; };
  const grabTime = (re, ref) => { for (const l of lines) { const m = l.match(re), r = m && parseTimeEx(m[1], ref); if (r) return r; } return null; }; // first matching line that really holds a time
  let routeStr = grab(/^(?:route|rte|filed route|flight plan route)\s*[:\-]\s*(.+)$/i); const explicitRoute = !!routeStr;
  let dep = grab(/^(?:dep(?:arture)?|from|origin)\s*(?:airport)?\s*[:\-]\s*([A-Z0-9]{3,4})\b/i);
  let dest = grab(/^(?:dest(?:ination)?|to|arr(?:ival)?)\s*(?:airport)?\s*[:\-]\s*([A-Z0-9]{3,4})\b/i);
  if (!routeStr) { const subj = grab(/^subject\s*:\s*(.+)$/i) || ''; const m = (subj + '\n' + text).match(/\b([A-Z][A-Z0-9]{2,3})\s+(?:to|-|–|>|→)\s+([A-Z][A-Z0-9]{2,3})\b/); if (m) { dep = dep || m[1]; dest = dest || m[2]; } }
  if (!routeStr) { // first line with >=2 upper-case tokens that look like airports
    for (const l of lines) { const toks = l.toUpperCase().match(/\b[A-Z][A-Z0-9]{2,4}\b/g) || []; if (toks.filter(t => /^K[A-Z]{3}$/.test(t)).length >= 2 && toks.length <= 25) { routeStr = l; break; } } }
  // Classify every filed token. Nothing is dropped silently any more: airways and anything we cannot plot are reported.
  const toks = [], airways = [], unresolved = [], note = (list, t) => { if (!list.includes(t)) list.push(t); };
  for (const t of (routeStr || '').toUpperCase().replace(/[^A-Z0-9 .\/]/g, ' ').split(/[\s.\/]+/).filter(Boolean)) {
    if (STOP.has(t) || !/[A-Z]/.test(t)) continue;                                   // words, altitudes, times
    if (/^[NKM]\d{3,4}[FASM]\d{3,4}$/.test(t)) continue;                             // ICAO speed/level group
    if (/^[VJTQ]\d+$/.test(t)) { note(airways, t); continue; }                        // airway: not expanded into its fixes
    if (/^[A-Z0-9]{2,5}$/.test(t)) { toks.push(t); continue; }
    if (/^[A-Z]{3,6}\d[A-Z]?$/.test(t) || /^\d{2,4}[NS]\d{3,5}[EW]$/.test(t)) note(unresolved, t); // SID/STAR name or lat/long: not plotted
  }
  if (dep && toks[0] !== dep.toUpperCase()) toks.unshift(dep.toUpperCase());
  if (dest && toks[toks.length - 1] !== dest.toUpperCase()) toks.push(dest.toUpperCase());
  const pts = []; let lookupFailed = false;
  for (let i = 0; i < toks.length; i++) { const end = i === 0 || i === toks.length - 1; let p = null;
    try { p = await locate(toks[i], end); } catch { lookupFailed = true; }
    if (p) { if (!(pts.length && pts[pts.length - 1].id === p.id)) pts.push(p); }
    else if (!end && (explicitRoute || /^(?:[A-Z]{3}|[A-Z]{5})$/.test(toks[i]) || /\d/.test(toks[i]))) note(unresolved, toks[i]); }
  if (pts.length < 2 || pts[0].kind !== 'apt' || pts[pts.length - 1].kind !== 'apt') throw new Error(lookupFailed ? 'Airport lookup failed (aviationweather.gov did not answer). Try again in a minute.' : 'Could not find a departure and destination airport. Include a line like "Route: KPAH DCT KJVY".');
  const etdR = grabTime(/\b(?:etd|departure time|dep(?:art(?:ure)?)?\s*time|depart(?:ing)?|proposed(?: departure)?(?: time)?|off ?blocks?)\s*[:\-]?\s*(.+)$/i, now);
  const etd = etdR ? etdR.t : now;
  const etaR = grabTime(/\b(?:eta|arrival time|arrive|arrival|on ?blocks?)\s*[:\-]?\s*(.+)$/i, etd);
  const eteS = grab(/\b(?:ete|time enroute|time en route|en ?route time|flight time)\s*[:\-]?\s*(\d{1,2}[:h ]\s*\d{2}|\d+\s*min)/i);
  const tasS = grab(/\b(?:tas|true airspeed|cruise speed|speed)\s*[:\-]?\s*(\d{2,3})\b/i);
  const dist = pts.slice(1).reduce((s, p, i) => s + hav(pts[i], p), 0);
  let ete = null; if (eteS) { const m = eteS.match(/(\d+)\s*min/i); ete = m ? +m[1] * 6e4 : (() => { const [a, b] = eteS.split(/[:h ]\s*/); return (+a * 60 + +b) * 6e4; })(); }
  const tasFiled = +tasS >= 60 ? +tasS : 0, tas = tasFiled || (+opts.tas >= 60 && +opts.tas <= 700 ? +opts.tas : DEFAULT_TAS);
  let eta = etaR ? etaR.t : null, etaSource = 'filed'; if (eta && eta < etd) eta += 864e5;
  if (!eta) { if (ete) { eta = etd + ete; etaSource = 'ete'; } else { eta = etd + dist / tas * 36e5; etaSource = tasFiled ? 'tas' : 'default-tas'; } }
  const simplified = airways.length > 0 || unresolved.length > 0, tzAssumed = !!((etdR && etdR.assumed) || (etaR && etaR.assumed));
  const warnings = [];
  if (!etdR) warnings.push('No departure time found: ETD assumed to be when the plan was received.');
  if (tzAssumed) warnings.push(`No time zone given: times read as ${PLAN_TZ} local time.`);
  if (etaSource !== 'filed') warnings.push('ETA is an estimate ' + (etaSource === 'ete' ? 'from the filed time en route.' : `at ${tas} kt ${tasFiled ? 'filed TAS' : 'default TAS'}, no wind.`));
  if (unresolved.length) warnings.push(`Not plotted (could not be located${lookupFailed ? ' / lookup failed' : ''}): ${unresolved.join(' ')}.`);
  if (airways.length) warnings.push(`Airways drawn as straight lines between plotted fixes: ${airways.join(' ')}.`);
  if (simplified) warnings.push('Distance is along the plotted line and may be shorter than the filed route.');
  const gs = dist / Math.max(1, eta - etd) * 36e5; if (etaSource === 'filed' && dist > 50 && (gs > 650 || gs < 60)) warnings.push(`Filed times imply ${Math.round(gs)} kt over the ground: check the times and their zone.`);
  return { dep: pts[0], dest: pts[pts.length - 1], route: pts,
    routeText: pts.map(p => p.id).join(' '),                                   // what is drawn
    filedRoute: explicitRoute ? routeStr.replace(/\s+/g, ' ').slice(0, 400) : null, // what was filed, verbatim
    airways, unresolved, simplified, distNm: Math.round(dist), distApprox: simplified,
    etd, etdAssumed: !etdR, eta, etaSource, etaEstimated: etaSource !== 'filed', tas, tasSource: tasFiled ? 'filed' : 'default',
    tz: (etdR || etaR || {}).zone || null, tzAssumed, warnings, expires: eta + 45 * 6e4, received: now };
}

// ---------- Airport Spotlight: decoded METAR + TAF (aviationweather.gov), FAA d-TPP airport diagram, USGS aerial ----------
async function getJ(url, ttl, maxStale) { return cached(url, ttl, () => fx(url, {}, async r => { if (!r.ok) throw new Error('HTTP ' + r.status); const t = await r.text(); return t.trim() ? JSON.parse(t) : []; }), maxStale); }
async function dtppIndex() { // icao -> APD pdf, from the current FAA d-TPP metafile (cached 12 h)
  return cached('dtpp', 432e5, async () => {
    const info = await fx('https://external-api.faa.gov/apra/dtpp/info?edition=current', { headers: { Accept: 'application/json' } }, async r => { if (!r.ok) throw new Error('faa ' + r.status); return r.json(); });
    const e = info.edition[0], cycle = e.editionDate.slice(-2) + String(e.editionNumber).padStart(2, '0');
    const xml = await fx(`https://aeronav.faa.gov/d-tpp/${cycle}/xml_data/d-tpp_Metafile.xml`, { timeout: 45000 }, async r => { if (!r.ok) throw new Error('dtpp ' + r.status); return r.text(); });
    const idx = {}; const re = /<airport_name [^>]*icao_ident="([A-Z0-9]*)"[^>]*>([\s\S]*?)<\/airport_name>/g; let m;
    while ((m = re.exec(xml))) { const a = m[2].match(/<chart_code>APD<\/chart_code>\s*<chart_name>[^<]*<\/chart_name>[\s\S]*?<pdf_name>([^<]+)<\/pdf_name>/); if (m[1] && a) idx[m[1]] = a[1]; }
    return { cycle, from: e.editionDate, idx };
  });
}
async function spot(id) {
  const A = 'https://aviationweather.gov/api/data/';
  // each piece fails on its own: a dead TAF endpoint must not blank the METAR, and fallback weather is age-capped
  const [metR, aptR, tafR] = await Promise.allSettled([getJ(`${A}metar?ids=${id}&format=json`, 120e3, MAX_STALE.spotWx), getJ(`${A}airport?ids=${id}&format=json`, 864e5), getJ(`${A}taf?ids=${id}&format=json`, 300e3, MAX_STALE.spotWx)]);
  const ok = r => (r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : []);
  const a = ok(aptR)[0] || {}, m = ok(metR)[0] || null, lat = +(a.lat ?? m?.lat), lon = +(a.lon ?? m?.lon);
  let taf = ok(tafR)[0] || null, tafNear = false, tafError = tafR.status === 'rejected';
  if (!taf && !tafError && isFinite(lat)) { // no TAF at this field: use the nearest TAF within ~40 NM, clearly labelled
    try { const near = await getJ(`${A}taf?bbox=${(lat - .7).toFixed(2)},${(lon - .8).toFixed(2)},${(lat + .7).toFixed(2)},${(lon + .8).toFixed(2)}&format=json`, 300e3, MAX_STALE.spotWx);
      let best = null; for (const t of near) { const d = hav({ lat, lon }, { lat: t.lat, lon: t.lon }); if (d < 40 && (!best || d < best.d)) best = { t, d }; }
      if (best) { taf = best.t; tafNear = Math.round(best.d); } } catch { tafError = true; } }
  let apd = null; try { const d = await dtppIndex(); if (d.idx[id]) apd = { cycle: d.cycle, from: d.from, pdf: d.idx[id], url: `https://aeronav.faa.gov/d-tpp/${d.cycle}/${d.idx[id]}` }; } catch {}
  return { id, name: a.name || m?.name || id, lat, lon, elev: a.elev ?? m?.elev, runways: a.runways || [], metar: m, metarError: metR.status === 'rejected', taf, tafNear, tafError, apd, serverTime: Date.now() };
}
const BOOT = Date.now().toString(36), VERSION = process.env.RENDER_GIT_COMMIT || BOOT;
let plan = null; try { plan = JSON.parse(fs.readFileSync(PLAN_FILE, 'utf8')); } catch {}
function currentPlan() { if (plan && Date.now() > plan.expires) { plan = null; try { fs.unlinkSync(PLAN_FILE); } catch {} } return plan; }
function savePlan(p) { plan = p; try { fs.writeFileSync(PLAN_FILE, JSON.stringify(p), { mode: 0o600 }); } catch (e) { console.warn('[plan] could not persist to disk:', e.message); } }
// Only send the upstream secret over TLS (or to localhost during development).
const upAuth = () => (UPKEY && /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)[:/])/.test(UP) ? { Authorization: 'Bearer ' + UPKEY } : {});
// IEM publishes the valid time of the current n0q composite next to the image. If that lookup fails we fall back to our fetch time.
async function radarProductTime() {
  try { return await fx('https://mesonet.agron.iastate.edu/data/gis/images/4326/USCOMP/n0q_0.json', { timeout: 6000, retries: 0 }, async r => { if (!r.ok) return 0; const j = await r.json(); const t = Date.parse(j?.meta?.valid || j?.valid || ''); return isFinite(t) && t <= Date.now() + 10 * MIN ? t : 0; }); }
  catch { return 0; }
}
const outage = (what, f, e) => ({ outage: true, error: `${what} unavailable: no usable data from the upstream feed`, detail: e.message, lastOk: iso(f.lastOk), serverTime: Date.now() });
function feedHealth() {
  const now = Date.now(), out = {}; let ok = true;
  for (const [n, f] of Object.entries(feeds)) {
    if (n === 'plan_upstream' && !UP) { out[n] = { status: 'disabled' }; continue; }
    const age = f.lastOk ? sec(now - f.lastOk) : null, stale = f.lastOk ? now - f.lastOk > STALE_AFTER[n] : false;
    // feeds are fetched on demand, so with no display connected they sit at "idle"/"stale" without anything being wrong
    const status = !f.lastOk ? (f.err ? 'error' : 'idle') : stale ? (f.lastErrAt > f.lastOk ? 'error' : 'stale') : 'ok';
    if (status === 'error') ok = false;
    out[n] = { status, lastOk: iso(f.lastOk), ageSec: age, stale, staleAfterSec: STALE_AFTER[n] / 1000, lastError: f.err, lastErrorAt: iso(f.lastErrAt) };
  }
  return { ok, t: now, version: VERSION, uptimeSec: sec(process.uptime() * 1000), cache: { entries: cache.size, bytes: cacheBytes }, feeds: out };
}
// ---------- plan auth ----------
// Secrets are compared in constant time and never logged. Preferred transport is "Authorization: Bearer <key>".
// "?key=" still works for existing mail hooks but is DEPRECATED: query strings end up in logs, history and Referer.
const same = (a, b) => { if (!a || !b) return false; const h = x => crypto.createHash('sha256').update(String(x)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
let warnedQueryKey = false;
function presented(req, u) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(\S+)\s*$/i); if (m) return m[1];
  if (req.headers['x-plan-key']) return String(req.headers['x-plan-key']);
  const q = u.searchParams.get('key');
  if (q && !warnedQueryKey) { warnedQueryKey = true; console.warn('[auth] a client sent the plan key as ?key= (deprecated); switch it to an Authorization: Bearer header'); }
  return q || '';
}
// Optional signed webhook for inbound mail: X-Signature (or X-Hub-Signature-256): sha256=<hex HMAC-SHA256 of the raw body, keyed with INBOUND_KEY>
function signedOk(req, raw) { const sig = String(req.headers['x-signature'] || req.headers['x-hub-signature-256'] || '').replace(/^sha256=/i, '').trim().toLowerCase(); return !!(KEY && sig && raw != null && same(sig, crypto.createHmac('sha256', KEY).update(raw).digest('hex'))); }
const badAuth = new Map(); // ip -> { n, t }: slows down key guessing
const ipOf = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
function throttled(req) { const b = badAuth.get(ipOf(req)); return !!(b && b.n >= 20 && Date.now() - b.t < 10 * MIN); }
function noteBad(req) { const ip = ipOf(req), b = badAuth.get(ip); if (badAuth.size > 2000) badAuth.clear(); if (b && Date.now() - b.t < 10 * MIN) b.n++; else badAuth.set(ip, { n: 1, t: Date.now() }); }
// Returns null when allowed, else [status, message]. mode 'write' needs INBOUND_KEY (or a valid signature); 'read' accepts DISPLAY_KEY or INBOUND_KEY.
function denied(req, u, mode, raw) {
  if (mode === 'write' && !KEY) return [403, 'Flight-plan writes are disabled: INBOUND_KEY is not set on this server.'];
  if (mode === 'read' && !KEY && !DKEY) return [403, 'Flight plans are locked: set DISPLAY_KEY (and INBOUND_KEY) on this server.'];
  if (throttled(req)) return [429, 'Too many bad keys; try again in a few minutes.'];
  const k = presented(req, u);
  if (same(k, KEY) || (mode === 'read' && same(k, DKEY)) || (mode === 'write' && signedOk(req, raw))) return null;
  if (k || req.headers['x-signature'] || req.headers['x-hub-signature-256']) { noteBad(req); return [403, 'bad key']; }
  return [401, 'key required'];
}
// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.geojson': 'application/json', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const SEC = { 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
const json = (res, code, o) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...SEC }); res.end(JSON.stringify(o)); };
const body = req => new Promise((ok, no) => { let b = []; let n = 0; req.on('error', no); req.on('data', d => { n += d.length; if (n > 2e6) { no(new Error('too big')); req.destroy(); } else b.push(d); }); req.on('end', () => ok(Buffer.concat(b).toString())); });
function extractText(raw, ct) { // JSON / form / plain / raw MIME
  if (/json/.test(ct)) { try { const j = JSON.parse(raw); return [j.subject, j.plain, j.text, j.body, j.html, j.route, j.TextBody, j.Subject, j.HtmlBody, j.headers?.subject, j.envelope && '', j.raw].filter(Boolean).join('\n'); } catch {} }
  if (/x-www-form-urlencoded/.test(ct)) { const q = new URLSearchParams(raw); return ['subject', 'plain', 'text', 'body-plain', 'body', 'stripped-text', 'html', 'route'].map(k => q.get(k)).filter(Boolean).join('\n'); }
  if (/multipart\/form-data/.test(ct)) return raw.replace(/^--.*$/gm, '').replace(/^Content-[^\n]*$/gim, '');
  // raw RFC822: decode quoted-printable / base64 text parts roughly
  let t = raw; const b64 = [...raw.matchAll(/Content-Transfer-Encoding:\s*base64[\s\S]*?\n\n([A-Za-z0-9+\/=\n]+)/gi)].map(m => Buffer.from(m[1].replace(/\s/g, ''), 'base64').toString());
  if (b64.length) t += '\n' + b64.join('\n');
  return t.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), p = u.pathname;
  try {
    if (p === '/api/ping') return json(res, 200, { ok: true, t: Date.now() });
    if (p === '/health/feeds') return json(res, 200, feedHealth());
    if (p === '/api/metars') { let m; try { m = await metars(); } catch (e) { return json(res, 503, outage('METARs', feeds.metars, e)); }
      const now = Date.now(), age = sec(now - m.t), obsAge = m.v.medObs ? sec(now - m.v.medObs) : null;
      // "updated"/"fetchedAt" = last SUCCESSFUL NOAA fetch, never the time fallback data was re-served
      return json(res, 200, { updated: iso(m.t), fetchedAt: iso(m.t), ageSec: age, fallback: m.stale, stale: m.stale || age > STALE_AFTER.metars / 1000 || (obsAge != null && obsAge > 5400), staleAgeSec: m.stale ? age : 0, medianObsAgeSec: obsAge, serverTime: now, count: m.v.count, stations: m.v.stations.map(s => [s.id, s.la, s.lo, s.c, s.m, s.t]) }); }
    if (p === '/api/metar') { const id = (u.searchParams.get('id') || '').toUpperCase(); let m; try { m = await metars(); } catch (e) { return json(res, 503, outage('METARs', feeds.metars, e)); }
      const s = m.v.stations.find(x => x.id === id); return json(res, s ? 200 : 404, s ? { ...s, fetchedAt: iso(m.t), fallback: m.stale } : {}); }
    if (p === '/api/radar') { // IEM NEXRAD n0q composite, EPSG:4326 over CONUS, proxied + cached 4 min
      let bb = [-127, 22, -64, 52], RW = 3150, RH = 1500; const qb = (u.searchParams.get('bbox') || '').split(',').map(Number);
      if (qb.length === 4 && qb.every(isFinite) && qb[2] > qb[0] && qb[3] > qb[1]) { bb = [Math.max(-130, qb[0]), Math.max(18, qb[1]), Math.min(-60, qb[2]), Math.min(55, qb[3])].map(v => +v.toFixed(2)); RW = Math.min(2400, Math.max(200, Math.round((+u.searchParams.get('w') || 1600) / 100) * 100)); RH = Math.min(2400, Math.max(200, Math.round(RW * (bb[3] - bb[1]) / (bb[2] - bb[0])))); }
      let img; try { img = await cachedMeta('radar' + bb + RW, 240e3, tracked('radar', async () => {
        const [b, product] = await Promise.all([
          fx(`https://mesonet.agron.iastate.edu/cgi-bin/wms/nexrad/n0q.cgi?SERVICE=WMS&REQUEST=GetMap&VERSION=1.1.1&LAYERS=nexrad-n0q-900913&STYLES=&SRS=EPSG:4326&BBOX=${bb}&WIDTH=${RW}&HEIGHT=${RH}&FORMAT=image/png&TRANSPARENT=true`, { timeout: 25000 }, async r => { if (!r.ok) throw new Error('iem ' + r.status); return asBuf(r); }),
          radarProductTime()]);
        return { b, product }; }), MAX_STALE.radar); } catch (e) { return json(res, 503, outage('Radar', feeds.radar, e)); }
      // X-Radar-Time is the IEM composite's own valid time when IEM reports it, else the last successful server fetch
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'X-Radar-Time': iso(img.v.product || img.t), 'X-Radar-Time-Source': img.v.product ? 'product' : 'fetch', 'X-Radar-Fetched': iso(img.t), 'X-Radar-Age': String(sec(Date.now() - img.t)), 'X-Radar-Stale': img.stale ? '1' : '0', 'X-Server-Time': String(Date.now()) }); return res.end(img.v.b); }
    if (p === '/api/spot') { const id = (u.searchParams.get('id') || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); return json(res, 200, await spot(id)); }
    if (p === '/api/apd') { const id = (u.searchParams.get('id') || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); const d = await dtppIndex(); if (!d.idx[id]) return json(res, 404, { error: 'no FAA airport diagram' });
      const b = await cached('apd' + id + d.cycle, 864e5, () => fx(`https://aeronav.faa.gov/d-tpp/${d.cycle}/${d.idx[id]}`, { timeout: 30000 }, async r => { if (!r.ok) throw new Error('dtpp ' + r.status); return asBuf(r); }));
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'public, max-age=86400', 'X-DTPP-Cycle': d.cycle }); return res.end(b); }
    if (p === '/api/aerial') { const la = +u.searchParams.get('lat'), lo = +u.searchParams.get('lon'), sp = Math.min(.1, Math.max(.005, +u.searchParams.get('span') || .025));
      if (!isFinite(la) || !isFinite(lo) || Math.abs(la) > 85 || Math.abs(lo) > 180) return json(res, 400, {}); const dx = sp / Math.cos(la * Math.PI / 180) * 4 / 3;
      const url = `https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/export?bbox=${lo - dx},${la - sp},${lo + dx},${la + sp}&bboxSR=4326&imageSR=3857&size=1600,1200&format=jpg&f=image`;
      const b = await cached(url, 864e5, () => fx(url, { timeout: 30000 }, async r => { if (!r.ok || !/image/.test(r.headers.get('content-type') || '')) throw new Error('usgs ' + r.status); return asBuf(r); }));
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' }); return res.end(b); }
    if (p === '/api/plan' && req.method === 'GET') { // LADD: route, times and airports are only returned to a caller holding DISPLAY_KEY or INBOUND_KEY
      const no = denied(req, u, 'read'); if (no) return json(res, no[0], { plan: null, locked: true, error: no[1], boot: BOOT, version: VERSION });
      let pl = currentPlan(), boot = BOOT;
      if (UP) try { const j = await cached('up', 30e3, tracked('plan_upstream', () => fx(UP + '/api/plan', { timeout: 8000, headers: upAuth() }, async r => { if (!r.ok) throw new Error('upstream ' + r.status); return r.json(); })), MAX_STALE.upstream); if (j.plan && !(j.plan.expires < Date.now()) && (!pl || (j.plan.received || 0) >= (pl.received || 0))) { pl = j.plan; boot = 'up-' + j.boot; } } catch {}
      return json(res, 200, { plan: pl, boot, version: VERSION }); }
    if (p === '/api/clouds') { // GOES-East ABI band 13 (10.3 um IR) CONUS from IEM, EPSG:4326, cached 5 min
      let img; try { img = await cachedMeta('clouds', 300e3, tracked('clouds', () => fx('https://mesonet.agron.iastate.edu/cgi-bin/wms/goes_east.cgi?SERVICE=WMS&REQUEST=GetMap&VERSION=1.1.1&LAYERS=conus_ch13&STYLES=&SRS=EPSG:4326&BBOX=-135,18,-58,55&WIDTH=2310&HEIGHT=1110&FORMAT=image/png&TRANSPARENT=true', { timeout: 25000 }, async r => { if (!r.ok) throw new Error('iem ' + r.status); return { b: await asBuf(r) }; })), MAX_STALE.clouds); } catch (e) { return json(res, 503, outage('Clouds', feeds.clouds, e)); }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'X-Time': iso(img.t), 'X-Age': String(sec(Date.now() - img.t)), 'X-Stale': img.stale ? '1' : '0' }); return res.end(img.v.b); }
    if (p === '/api/version') return json(res, 200, { version: VERSION, boot: BOOT, home: HOME, defaultTas: DEFAULT_TAS, planTz: PLAN_TZ });
    if (p === '/api/plan' && req.method === 'DELETE') { const no = denied(req, u, 'write'); if (no) return json(res, no[0], { error: no[1] }); plan = null; try { fs.unlinkSync(PLAN_FILE); } catch {} return json(res, 200, { ok: true }); }
    if ((p === '/api/plan' || p === '/api/inbound') && req.method === 'POST') {
      if (!KEY) return json(res, 403, { error: denied(req, u, 'write')[1] }); // refuse before reading the body
      const raw = await body(req); const no = denied(req, u, 'write', raw); if (no) return json(res, no[0], { error: no[1] });
      const text = extractText(raw, req.headers['content-type'] || '');
      const po = { tas: u.searchParams.get('tas') };
      if (u.searchParams.get('dry')) return json(res, 200, { plan: await parsePlan(text, Date.now(), po) });
      try { const pl = await parsePlan(text, Date.now(), po); pl.source = p === '/api/inbound' ? 'email' : 'paste'; savePlan(pl); return json(res, 200, { ok: true, plan: pl }); }
      catch (e) { return json(res, p === '/api/inbound' ? 200 : 422, { ok: false, error: e.message }); }
    }
    let f = p === '/' ? '/index.html' : p === '/plan' ? '/plan.html' : p;
    f = path.normalize(path.join(PUB, f)); if (!f.startsWith(PUB + path.sep)) return json(res, 403, {});
    fs.readFile(f, (e, d) => { if (e) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { ...SEC, 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': /\.(jpg|webp|png|geojson)$/.test(f) ? 'public, max-age=86400' : 'no-cache' }); res.end(d); });
  } catch (e) { if (!res.headersSent) json(res, 502, { error: e.message }); else res.end(); }
});
if (require.main === module) {
  setTimeout(() => dtppIndex().catch(() => {}), 2000); // warm FAA d-TPP index so the first spotlight is instant
  server.listen(PORT, HOST, () => console.log(`SkyDeck Orbit → http://${HOST}:${PORT}`));
  if (!KEY) console.warn('[auth] INBOUND_KEY is not set: flight-plan writes are refused.');
  if (!KEY && !DKEY) console.warn('[auth] no DISPLAY_KEY/INBOUND_KEY: GET /api/plan is locked, so the display will show no plan.');
}
module.exports = { parsePlan, parseTime, server, cachedMeta, feedHealth };
