// Plain-node checks for the plan parser (no framework):  node test/parse.test.js
// AWC lookups are stubbed, so this runs offline.
const assert = require('assert');
const DB = {
  airport: { KPAH: [37.06, -88.77], KBNA: [36.12, -86.68], KJVY: [38.37, -85.74], KMEM: [35.04, -89.98], KAPA: [39.57, -104.85] },
  navaid: { CGI: [37.23, -89.57], BNA: [36.14, -86.68] },
  fix: { WYNDE: [37.5, -87.5] },
};
global.fetch = async url => {
  const m = String(url).match(/api\/data\/(\w+)\?ids=([A-Z0-9]+)/);
  if (m && m[2] === 'BOOM1') return new Response('down', { status: 503 });
  const hit = m && DB[m[1]] && DB[m[1]][m[2]];
  return new Response(hit ? JSON.stringify([{ name: m[2], lat: hit[0], lon: hit[1] }]) : '[]', { status: 200 });
};
const { parsePlan, parseTime } = require('../server.js');
const U = (...a) => Date.UTC(...a), H = 36e5;
const show = v => (typeof v === 'number' && v > 1e11 ? new Date(v).toISOString() : JSON.stringify(v));
let n = 0; const eq = (got, want, msg) => { n++; assert.strictEqual(got, want, `${msg}: got ${show(got)}, want ${show(want)}`); };
const WINTER = U(2026, 0, 15, 12), SUMMER = U(2026, 6, 15, 12);

(async () => {
  // --- missing zone = America/Chicago with the right offset for that date (was: always CDT) ---
  eq(parseTime('1/15/2026 14:30', WINTER), U(2026, 0, 15, 20, 30), 'winter, no zone -> CST');
  eq(parseTime('7/15/2026 14:30', SUMMER), U(2026, 6, 15, 19, 30), 'summer, no zone -> CDT');
  eq(parseTime('2026-01-15 14:30', WINTER), U(2026, 0, 15, 20, 30), 'ISO winter, no zone');
  eq(parseTime('2026-07-15T14:30', SUMMER), U(2026, 6, 15, 19, 30), 'ISO summer, no zone');
  eq(parseTime('14:30', WINTER), U(2026, 0, 15, 20, 30), 'time only, winter');
  eq(parseTime('1430', SUMMER), U(2026, 6, 15, 19, 30), 'time only, summer');
  eq(parseTime('2:30 PM', WINTER), U(2026, 0, 15, 20, 30), '12-hour clock');
  eq(parseTime('1/15/2026 14:30 LOCAL', WINTER), U(2026, 0, 15, 20, 30), 'LOCAL');
  eq(parseTime('1/15/2026 14:30 CT', WINTER), U(2026, 0, 15, 20, 30), 'CT winter');
  eq(parseTime('7/15/2026 14:30 ET', SUMMER), U(2026, 6, 15, 18, 30), 'ET summer');
  // --- DST changeover days (2026: starts Mar 8, ends Nov 1) ---
  eq(parseTime('3/7/2026 12:00', WINTER), U(2026, 2, 7, 18), 'day before spring forward');
  eq(parseTime('3/8/2026 12:00', WINTER), U(2026, 2, 8, 17), 'spring-forward day');
  eq(parseTime('10/31/2026 12:00', SUMMER), U(2026, 9, 31, 17), 'day before fall back');
  eq(parseTime('11/1/2026 12:00', SUMMER), U(2026, 10, 1, 18), 'fall-back day');
  // --- explicit zones keep working and are honoured as written ---
  eq(parseTime('1/15/2026 14:30 CDT', WINTER), U(2026, 0, 15, 19, 30), 'explicit CDT in winter is honoured');
  eq(parseTime('1/15/2026 14:30 CST', WINTER), U(2026, 0, 15, 20, 30), 'CST');
  eq(parseTime('1/15/2026 14:30 EST', WINTER), U(2026, 0, 15, 19, 30), 'EST');
  eq(parseTime('1/15/2026 14:30 PST', WINTER), U(2026, 0, 15, 22, 30), 'PST');
  eq(parseTime('1/15/2026 2030Z', WINTER), U(2026, 0, 15, 20, 30), 'Z');
  eq(parseTime('1/15/2026 20:30 UTC', WINTER), U(2026, 0, 15, 20, 30), 'UTC');
  eq(parseTime('1/15/2026 20:30 GMT', WINTER), U(2026, 0, 15, 20, 30), 'GMT');
  eq(parseTime('2026-01-15T20:30Z', WINTER), U(2026, 0, 15, 20, 30), 'ISO Z');
  eq(parseTime('2026-01-15T14:30-06:00', WINTER), U(2026, 0, 15, 20, 30), 'ISO -06:00');
  eq(parseTime('2026-01-15 14:30 -0500', WINTER), U(2026, 0, 15, 19, 30), 'numeric -0500');
  eq(parseTime('2026-01-15 21:00 +0530', WINTER), U(2026, 0, 15, 15, 30), 'numeric +0530');
  // --- no year: nearest occurrence ---
  eq(parseTime('1/2 09:00', U(2026, 11, 30, 12)), U(2027, 0, 2, 15), 'Jan 2 filed on Dec 30 is next year');
  eq(parseTime('12/30 09:00', U(2027, 0, 1, 12)), U(2026, 11, 30, 15), 'Dec 30 seen on Jan 1 is last year');
  eq(parseTime('nonsense', WINTER), null, 'no time');
  eq(parseTime('25:99', WINTER), null, 'bad time');

  // --- parsePlan ---
  let p = await parsePlan('Route: KPAH DCT CGI DCT KJVY\nETD: 1/15/2026 14:30\nETE: 1:10', WINTER);
  eq(p.etd, U(2026, 0, 15, 20, 30), 'plan ETD winter'); eq(p.eta, p.etd + 70 * 6e4, 'ETA from ETE');
  eq(p.etaSource, 'ete', 'eta source'); eq(p.etaEstimated, true, 'ETE-based ETA is an estimate'); eq(p.tzAssumed, true, 'zone assumed flag');
  eq(p.routeText, 'KPAH CGI KJVY', 'plotted route'); eq(p.filedRoute, 'KPAH DCT CGI DCT KJVY', 'filed route kept verbatim'); eq(p.simplified, false, 'clean route');

  p = await parsePlan('Route: KPAH KBNA\nETD: 7/15/2026 14:30 CDT\nETA: 7/15/2026 15:05 CDT', SUMMER);
  eq(p.eta, U(2026, 6, 15, 20, 5), 'filed ETA'); eq(p.etaEstimated, false, 'filed ETA is not an estimate'); eq(p.tzAssumed, false, 'zone given');

  p = await parsePlan('Route: KPAH KAPA\nETD: 1/15/2026 1430Z', WINTER);
  eq(p.tas, 400, 'default TAS is CJ3-class, not 120'); eq(p.tasSource, 'default', 'tas source'); eq(p.etaSource, 'default-tas', 'eta source');
  eq(p.etaEstimated, true, 'TAS-based ETA is an estimate'); eq(Math.round((p.eta - p.etd) / 6e4), Math.round(p.distNm / 400 * 60), 'ETA = dist / 400 kt');
  assert(p.warnings.some(w => /estimate/.test(w)), 'estimate warning'); n++;

  p = await parsePlan('Route: KPAH KAPA\nETD: 1/15/2026 1430Z\nTAS: 270', WINTER);
  eq(p.tas, 270, 'filed TAS used'); eq(p.etaSource, 'tas', 'filed-TAS estimate'); eq(p.etaEstimated, true, 'still an estimate');
  p = await parsePlan('Route: KPAH KAPA\nETD: 1/15/2026 1430Z', WINTER, { tas: 300 });
  eq(p.tas, 300, 'per-request default TAS');

  p = await parsePlan('Route: KPAH CGI J45 ZZZZZ WYNDE BNA5 KBNA\nETD: 1/15/2026 1430Z\nETA: 1/15/2026 1510Z', WINTER);
  eq(p.routeText, 'KPAH CGI WYNDE KBNA', 'plotted fixes'); eq(p.unresolved.join(' '), 'ZZZZZ BNA5', 'unresolved flagged, not dropped');
  eq(p.airways.join(' '), 'J45', 'airway reported'); eq(p.simplified, true, 'simplified'); eq(p.distApprox, true, 'distance marked approximate');
  eq(p.filedRoute, 'KPAH CGI J45 ZZZZZ WYNDE BNA5 KBNA', 'filed text untouched');

  p = await parsePlan('Route: KPAH BOOM1 KBNA\nETD: 1/15/2026 1430Z', WINTER);
  eq(p.unresolved.join(' '), 'BOOM1', 'lookup failure is flagged as unresolved');
  p = await parsePlan('Subject: KPAH to KMEM\nDepart 14:30', WINTER);
  eq(p.dep.id + p.dest.id, 'KPAHKMEM', 'subject-line plan'); eq(p.filedRoute, null, 'no filed route string');
  p = await parsePlan('Route: KPAH KBNA', WINTER);
  eq(p.etdAssumed, true, 'missing ETD flagged'); eq(p.etd, WINTER, 'ETD assumed = received');
  await assert.rejects(parsePlan('hello', WINTER)); n++;
  console.log(`ok: ${n} checks passed`);
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
