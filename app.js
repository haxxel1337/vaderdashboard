/* Väderdashboard – klientlogik, sammanvägning och rendering. */
'use strict';

const DEFAULT_TZ = 'Europe/Stockholm';
let tz = DEFAULT_TZ;
const STORE = { loc: 'vd.location', favs: 'vd.favs', theme: 'vd.theme' };

const SOURCE_META = {
  smhi: { label: 'SMHI', color: 'var(--series-smhi)' },
  yr: { label: 'Yr', color: 'var(--series-yr)' },
  ecmwf: { label: 'ECMWF IFS', color: 'var(--series-klart)' },
  gfs: { label: 'NOAA GFS', color: '#a367d6' },
  icon: { label: 'DWD ICON', color: '#b78c32' },
};

const SEVERITY = ['clear', 'fair', 'partlycloudy', 'cloudy', 'fog', 'drizzle',
  'sleet', 'snow', 'heavysnow', 'rain', 'heavyrain', 'thunder'];

const SYMBOL_TEXT = {
  clear: 'Klart', fair: 'Mest klart', partlycloudy: 'Växlande molnighet', cloudy: 'Mulet',
  fog: 'Dimma', drizzle: 'Lätt regn', rain: 'Regn', heavyrain: 'Kraftigt regn',
  sleet: 'Snöblandat regn', snow: 'Snö', heavysnow: 'Kraftigt snöfall', thunder: 'Åska',
};

const state = {
  loc: null, favs: [], data: null, grid: null, days: null, fetched: 0,
  range: window.matchMedia('(max-width: 560px)').matches ? 24 : 48,
  cursor: 0,
};

/* ------------------------------------------------------------------ *
 * Lagring
 * ------------------------------------------------------------------ */

function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* privat läge */ }
}

/* ------------------------------------------------------------------ *
 * Sol – avgör dag/natt för symboler och nattskuggning
 * ------------------------------------------------------------------ */

function sunElevation(date, lat, lon) {
  const rad = Math.PI / 180;
  const n = date.getTime() / 86400000 + 2440587.5 - 2451545.0;
  const L = ((280.460 + 0.9856474 * n) % 360 + 360) % 360;
  const g = (((357.528 + 0.9856003 * n) % 360 + 360) % 360) * rad;
  const lambda = (L + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * rad;
  const eps = 23.439 * rad;
  const dec = Math.asin(Math.sin(eps) * Math.sin(lambda));
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lambda), Math.cos(lambda));
  const gmst = ((18.697374558 + 24.06570982441908 * n) % 24 + 24) % 24;
  const ha = (gmst * 15 + lon) * rad - ra;
  return Math.asin(Math.sin(lat * rad) * Math.sin(dec) +
    Math.cos(lat * rad) * Math.cos(dec) * Math.cos(ha)) / rad;
}
const isDay = (date) => !state.loc || sunElevation(date, state.loc.lat, state.loc.lon) > -1;

/* ------------------------------------------------------------------ *
 * Sol och måne – räknas lokalt som reserv och för dygnslistan; MET:s
 * sunrise-API ger de exakta tiderna och månens upp- och nedgång.
 * ------------------------------------------------------------------ */

// Platsens tidsavvikelse från UTC vid en viss tidpunkt.
function tzOffsetMin(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('sv-SE', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, p.month - 1, +p.day, +p.hour % 24, +p.minute);
  return asUtc / 60000 - Math.floor(date.getTime() / 60000);
}
const tzOffsetStr = (date) => {
  const m = tzOffsetMin(date);
  return `${m < 0 ? '-' : '+'}${String(Math.floor(Math.abs(m) / 60)).padStart(2, '0')}:${String(Math.abs(m) % 60).padStart(2, '0')}`;
};
// Leta upp början av platsens lokala kalenderdag, även vid tidsomställningar.
function localMidnight(dayKey) {
  const guess = Date.parse(`${dayKey}T00:00:00Z`) / 60000;
  let lo = guess - 24 * 60, hi = guess + 24 * 60;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (dayKeyFmt.format(new Date(mid * 60000)) < dayKey) lo = mid + 1;
    else hi = mid;
  }
  return new Date(lo * 60000);
}

function shiftCalendarDay(key, days) {
  return new Date(Date.parse(`${key}T00:00:00Z`) + days * 864e5).toISOString().slice(0, 10);
}

// Solens upp- och nedgång ett dygn: minut för minut letas övergångarna
// förbi −0,833° (horisonten sedd med ljusbrytning). Dagslängden räknas som
// antalet minuter ovanför – det blir rätt även när nedgången kommer före
// uppgången, som nära midnattssolen.
const SUN_H = -0.833;
const sunCache = new Map();
function sunTimes(dayKey, lat, lon) {
  const ck = `${tz}|${dayKey}|${lat},${lon}`;
  if (sunCache.has(ck)) return sunCache.get(ck);
  const start = localMidnight(dayKey).getTime();
  const duration = (localMidnight(shiftCalendarDay(dayKey, 1)).getTime() - start) / 60000;
  let rise = null, set = null, up = 0;
  let prev = sunElevation(new Date(start), lat, lon);
  for (let m = 1; m <= duration; m++) {
    const d = new Date(start + m * 60000);
    const e = sunElevation(d, lat, lon);
    if (prev <= SUN_H && e > SUN_H && !rise) rise = d;
    if (prev > SUN_H && e <= SUN_H) set = d;
    if (e > SUN_H) up++;
    prev = e;
  }
  const out = { rise, set, minutes: up, midnightSun: !rise && !set && up > 0, polarNight: !rise && !set && up === 0 };
  sunCache.set(ck, out);
  return out;
}

// Månfas 0–1 från en känd nymåne (6 jan 2000 18:14 UTC) och synodisk månad.
const SYNODIC = 29.530588853;
const moonPhaseAt = (date) => (((date.getTime() / 864e5 - 10962.76) / SYNODIC) % 1 + 1) % 1;

const PHASE_NAMES = ['Nymåne', 'Tilltagande skära', 'Första kvarteret', 'Tilltagande måne',
  'Fullmåne', 'Avtagande måne', 'Sista kvarteret', 'Avtagande skära'];
const phaseName = (p) => PHASE_NAMES[Math.round(p * 8) % 8];

function phaseNext(p) {
  const toFull = ((0.5 - p) % 1 + 1) % 1 * SYNODIC;
  const toNew = ((1 - p) % 1) * SYNODIC;
  const [what, days] = toFull <= toNew ? ['Fullmåne', toFull] : ['Nymåne', toNew];
  const n = Math.round(days);
  return n === 0 ? `${what} idag` : `${what} om ${n} ${n === 1 ? 'dag' : 'dagar'}`;
}

// Månskivan: den belysta delen ligger mellan kanten på den ljusa sidan och
// skuggkanten, som är en ellips vars bredd följer fasen.
function moonGlyph(p) {
  const r = 10, c = 12;
  const k = Math.cos(2 * Math.PI * p);            // 1 nymåne, −1 fullmåne
  // Skäran ritas aldrig tunnare än ett par pixlar – annars syns den inte i
  // 28 px – och de sista graderna före nymåne visas som helt mörk skiva.
  const lit = (1 - k) / 2;
  if (lit < 0.03) {
    return `<svg viewBox="0 0 24 24" class="sm-ic moon" aria-hidden="true"><circle cx="${c}" cy="${c}" r="${r}" class="moon-dark"/>` +
      `<circle cx="${c}" cy="${c}" r="${r}" fill="none" class="moon-rim"/></svg>`;
  }
  const rx = Math.min(Math.abs(k) * r, r - 2.6).toFixed(2);
  const waxing = p < 0.5;
  const limbSweep = waxing ? 1 : 0;                // höger sida belyst när månen växer
  const termSweep = waxing ? (k > 0 ? 0 : 1) : (k > 0 ? 1 : 0);
  const d = `M${c} ${c - r}A${r} ${r} 0 0 ${limbSweep} ${c} ${c + r}A${rx} ${r} 0 0 ${termSweep} ${c} ${c - r}Z`;
  return `<svg viewBox="0 0 24 24" class="sm-ic moon" aria-hidden="true">` +
    `<circle cx="${c}" cy="${c}" r="${r}" class="moon-dark"/><path d="${d}" class="moon-lit"/>` +
    `<circle cx="${c}" cy="${c}" r="${r}" fill="none" class="moon-rim"/></svg>`;
}

const sunIcon = '<svg viewBox="0 0 24 24" class="sm-ic sun" aria-hidden="true"><circle cx="12" cy="12" r="4.2" fill="#f2a516"/>' +
  '<g stroke="#f2a516" stroke-width="2" stroke-linecap="round"><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/></g></svg>';

/* ------------------------------------------------------------------ *
 * Symbolgrafik
 * ------------------------------------------------------------------ */

function glyph(symbol, day = true) {
  const sun = day
    ? '<circle cx="25" cy="24" r="11" fill="#f2a516"/>'
    : '<path d="M32 14a12 12 0 1 0 8 20 14 14 0 0 1-8-20Z" fill="#c9c8be"/>';
  // Fristående sol respektive måne, centrerad – används när himlen är klar.
  const rays = [0, 45, 90, 135, 180, 225, 270, 315].map((a) =>
    `<line x1="32" y1="32" x2="${(32 + Math.cos(a * Math.PI / 180) * 25).toFixed(1)}" y2="${(32 + Math.sin(a * Math.PI / 180) * 25).toFixed(1)}" stroke="#f2a516" stroke-width="3.5" stroke-linecap="round" opacity=".9"/>`).join('');
  const soloSun = day
    ? `<g>${rays}<circle cx="32" cy="32" r="19" fill="var(--surface-1)"/><circle cx="32" cy="32" r="13" fill="#f2a516"/></g>`
    : '<path d="M36 12a17 17 0 1 0 15 26 19 19 0 0 1-15-26Z" fill="#c9c8be"/>';
  const cloud = (o = '') =>
    `<path ${o} d="M20 46a10 10 0 0 1 .6-19.9A14 14 0 0 1 47 30a8 8 0 0 1-1 16Z" fill="var(--text-secondary)" opacity=".85"/>`;
  const drops = (c, at = [0, 1, 2]) => at.map((i) =>
    `<path d="M${24 + i * 9} ${52 + (i % 2) * 3}l-2.4 5.4a2.7 2.7 0 1 0 4.8 0Z" fill="${c}"/>`).join('');
  const flakes = (c, at = [0, 1, 2]) => at.map((i) =>
    `<g stroke="${c}" stroke-width="2" stroke-linecap="round"><path d="M${25 + i * 9} ${53 + (i % 2) * 3}v6M${22 + i * 9} ${55 + (i % 2) * 3}l6 3M${28 + i * 9} ${55 + (i % 2) * 3}l-6 3"/></g>`).join('');

  switch (symbol) {
    case 'clear': return soloSun;
    case 'fair': return sun + cloud('transform="translate(6 8) scale(.72)"');
    case 'partlycloudy': return sun + cloud();
    case 'cloudy': return cloud();
    case 'fog': return cloud() + '<g stroke="var(--text-muted)" stroke-width="2.5" stroke-linecap="round"><path d="M16 53h32M20 59h26"/></g>';
    case 'drizzle': return cloud() + drops('#5598e7');
    case 'rain': return cloud() + drops('#2a78d6');
    case 'heavyrain': return cloud() + drops('#184f95');
    // Snöblandat: droppar och flingor växelvis, inte ovanpå varandra
    case 'sleet': return cloud() + drops('#2a78d6', [0, 2]) + flakes('#9ec5f4', [1]);
    case 'snow': return cloud() + flakes('#9ec5f4');
    case 'heavysnow': return cloud() + flakes('#cde2fb');
    case 'thunder': return cloud() + '<path d="M32 50l-8 12h6l-3 9 12-14h-7l4-7Z" fill="#eda100"/>';
    default: return cloud();
  }
}

/* ------------------------------------------------------------------ *
 * Sammanvägning
 * ------------------------------------------------------------------ */

// Linjär interpolation av en källa till en godtycklig tidpunkt.
function sampleAt(source, t) {
  const h = source.hours;
  if (!h.length) return null;
  const first = h[0].t;
  const last = h[h.length - 1].t;
  if (t < first - 36e5 || t > last) return null;

  let lo = 0, hi = h.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (h[mid].t <= t) lo = mid; else hi = mid;
  }
  const a = h[hi].t <= t ? h[hi] : h[lo];
  const b = h[hi];
  const ta = a.t, tb = b.t;
  const f = tb > ta ? Math.min(Math.max((t - ta) / (tb - ta), 0), 1) : 0;
  const mix = (x, y) => (x === null || x === undefined || y === null || y === undefined ? (x ?? y ?? null) : x + (y - x) * f);

  return {
    temp: mix(a.temp, b.temp),
    wind: mix(a.wind, b.wind),
    gust: mix(a.gust, b.gust),
    dir: a.dir,
    // Nederbörd är intensitet i mm/h och gäller framåt från punkten.
    rate: t >= ta && t - ta < a.span * 36e5 ? a.rate ?? null : null,
    pop: t >= ta && t - ta < a.span * 36e5 ? a.pop ?? null : null,
    humidity: mix(a.humidity, b.humidity),
    cloud: mix(a.cloud, b.cloud),
    symbol: a.symbol,
  };
}

const modelIds = ['ecmwf', 'gfs', 'icon'];
function consensusValues(per) {
  const models = modelIds.map((id) => per[id]).filter(Boolean);
  return models.length ? models : Object.values(per).filter(Boolean);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (!sorted.length) return null;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

function circularMean(degs) {
  if (!degs.length) return null;
  let x = 0, y = 0;
  for (const d of degs) { x += Math.cos(d * Math.PI / 180); y += Math.sin(d * Math.PI / 180); }
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

// Lika vikt för alla källor: medelvärde för tal, majoritet för symbol,
// median på allvarlighetsskalan när ingen symbol får majoritet.
function combine(samples) {
  const vals = samples.filter(Boolean);
  if (vals.length === 0) return null;

  const temps = vals.map((v) => v.temp).filter((v) => typeof v === 'number');
  const rates = vals.map((v) => v.rate).filter((v) => typeof v === 'number');
  const winds = vals.map((v) => v.wind).filter((v) => typeof v === 'number');
  const gusts = vals.map((v) => v.gust).filter((v) => typeof v === 'number');
  const dirs = vals.map((v) => v.dir).filter((v) => typeof v === 'number');
  const pops = vals.map((v) => v.pop).filter((v) => typeof v === 'number');
  const syms = vals.map((v) => v.symbol).filter(Boolean);

  let symbol = null, symbolAgree = 0;
  if (syms.length) {
    const count = {};
    for (const s of syms) count[s] = (count[s] || 0) + 1;
    const best = Object.entries(count).sort((a, b) => b[1] - a[1]);
    if (best[0][1] > 1 || syms.length === 1) {
      symbol = best[0][0];
      symbolAgree = best[0][1] / syms.length;
    } else {
      const ordered = syms.slice().sort((a, b) => SEVERITY.indexOf(a) - SEVERITY.indexOf(b));
      symbol = ordered[Math.floor(ordered.length / 2)];
      symbolAgree = 1 / syms.length;
    }
  }

  const spread = temps.length > 1 ? Math.max(...temps) - Math.min(...temps) : 0;
  const wet = rates.filter((r) => r >= 0.1).length;
  const precipAgree = rates.length ? Math.max(wet, rates.length - wet) / rates.length : 1;
  const tempAgree = Math.max(0, 1 - spread / 6);
  const agreement = vals.length > 1 ? 0.40 * symbolAgree + 0.35 * tempAgree + 0.25 * precipAgree : null;

  return {
    n: vals.length,
    temp: median(temps),
    tempMin: temps.length ? Math.min(...temps) : null,
    tempMax: temps.length ? Math.max(...temps) : null,
    spread,
    rate: mean(rates),
    wetShare: rates.length ? wet / rates.length : 0,
    pop: mean(pops),
    popSources: pops.length,
    wind: mean(winds),
    gust: gusts.length ? Math.max(...gusts) : null,
    dir: circularMean(dirs),
    humidity: mean(vals.map((v) => v.humidity).filter((v) => typeof v === 'number')),
    cloud: mean(vals.map((v) => v.cloud).filter((v) => typeof v === 'number')),
    symbol,
    symbolAgree,
    agreement,
  };
}

// Bygger ett gemensamt timrutnät och sammanväger varje timme.
function buildGrid(data, hours = 240) {
  const start = new Date();
  start.setUTCMinutes(0, 0, 0);
  const rows = [];
  const stale = new Set(data.sources.filter((s) => s.stale).map((s) => s.id));
  for (let i = 0; i < hours; i++) {
    const t = start.getTime() + i * 36e5;
    const per = {};
    for (const s of data.sources) per[s.id] = sampleAt(s, t);
    const fresh = Object.fromEntries(Object.entries(per).filter(([id, value]) => value && !stale.has(id)));
    const consensus = combine(consensusValues(Object.keys(fresh).length ? fresh : per));
    if (!consensus) continue;
    rows.push({ t, date: new Date(t), per, c: consensus });
  }
  return rows;
}

// Dygnsvis aggregering per källa och sammanvägt.
function buildDays(grid, data) {
  const byDay = new Map();
  for (const row of grid) {
    const key = dayKeyFmt.format(row.date);
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(row);
  }

  const days = [];
  for (const [key, rows] of byDay) {
    if (rows.length < 6) continue;
    const per = {};
    for (const s of data.sources) {
      const temps = rows.map((r) => r.per[s.id]?.temp).filter((v) => typeof v === 'number');
      const rates = rows.map((r) => r.per[s.id]?.rate).filter((v) => typeof v === 'number');
      const winds = rows.map((r) => r.per[s.id]?.wind).filter((v) => typeof v === 'number');
      if (!temps.length) continue;
      per[s.id] = {
        min: Math.min(...temps),
        max: Math.max(...temps),
        precip: rates.length === rows.length ? rates.reduce((a, b) => a + b, 0) : null,
        wind: winds.length ? Math.max(...winds) : null,
        symbol: dominantSymbol(rows.map((r) => r.per[s.id]?.symbol), rows),
      };
    }
    const fresh = Object.fromEntries(data.sources.filter((s) => !s.stale && per[s.id]).map((s) => [s.id, per[s.id]]));
    const active = consensusValues(Object.keys(fresh).length ? fresh : per);
    const mins = active.map((p) => p.min);
    const maxs = active.map((p) => p.max);
    const precips = active.map((p) => p.precip).filter((v) => typeof v === 'number');
    days.push({
      key,
      date: rows[Math.floor(rows.length / 2)].date,
      rows,
      per,
      min: median(mins),
      max: median(maxs),
      minSpread: mins.length > 1 ? Math.max(...mins) - Math.min(...mins) : 0,
      maxSpread: maxs.length > 1 ? Math.max(...maxs) - Math.min(...maxs) : 0,
      precip: mean(precips),
      precipMin: precips.length ? Math.min(...precips) : 0,
      precipMax: precips.length ? Math.max(...precips) : 0,
      wind: mean(active.map((p) => p.wind).filter((v) => typeof v === 'number')),
      symbol: dominantSymbol(rows.map((r) => r.c.symbol), rows),
      agreement: mean(rows.map((r) => r.c.agreement).filter((v) => v !== null)),
    });
  }
  return days.slice(0, 10);
}

// Dygnets symbol: nederbörd väger tyngst, annars dagtimmarnas vanligaste.
function dominantSymbol(symbols, rows) {
  const count = {};
  symbols.forEach((s, i) => {
    if (!s) return;
    const hour = hourInTz(rows[i].date);
    const daytime = hour >= 7 && hour <= 19;
    const wet = SEVERITY.indexOf(s) >= SEVERITY.indexOf('drizzle');
    count[s] = (count[s] || 0) + (daytime ? 1 : 0.4) * (wet ? 1.8 : 1);
  });
  const best = Object.entries(count).sort((a, b) => b[1] - a[1])[0];
  return best ? best[0] : null;
}

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */

const $ = (id) => document.getElementById(id);
const fmtTemp = (v) => (typeof v === 'number' ? `${Math.round(v)}°` : '–');
const fmtNum = (v, d = 1) => (typeof v === 'number' ? v.toFixed(d).replace('.', ',') : '–');
let timeFmt, dayFmt, dateFmt, dayLongFmt, dayKeyFmt, hourTzFmt;
function useTimezone(value) {
  try { tz = new Intl.DateTimeFormat('sv-SE', { timeZone: value || 'UTC' }).resolvedOptions().timeZone; }
  catch { tz = 'UTC'; }
  timeFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
  dayFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: tz, weekday: 'short' });
  dateFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: tz, day: 'numeric', month: 'short' });
  dayLongFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: tz, weekday: 'long' });
  dayKeyFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  // h23 ger samma timnumrering i alla webbläsare, även vid midnatt.
  hourTzFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' });
}
useTimezone(DEFAULT_TZ);
const hourInTz = (date) => Number(hourTzFmt.format(date)) % 24;
const esc = (t) => String(t).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
const compass = (d) => ['N', 'NO', 'O', 'SO', 'S', 'SV', 'V', 'NV'][Math.round(((d % 360) + 360) % 360 / 45) % 8];

function activeSources() {
  return state.data ? state.data.sources : [];
}
function sourceColor(id) {
  return (SOURCE_META[id] || {}).color || 'var(--text-secondary)';
}
function sourceLabel(s) {
  return (SOURCE_META[s.id] || {}).label || s.name;
}

function renderNow() {
  const row = state.grid[0];
  const c = row.c;
  $('nowGlyph').innerHTML = glyph(c.symbol, isDay(row.date));
  $('nowTemp').textContent = fmtTemp(c.temp);
  $('pbTemp').textContent = fmtTemp(c.temp);
  $('nowDesc').innerHTML = `${SYMBOL_TEXT[c.symbol] || 'Prognos'}<small>${c.n} prognoser i sammanvägningen · spridning ${fmtNum(c.spread)}\u00a0°C</small>`;

  const m = [
    ['Nederbörd', `${fmtNum(c.rate, 1)} mm/h`],
    ['Regnrisk', c.pop === null ? '–' : `${Math.round(c.pop)} %`],
    ['Vind', `${fmtNum(c.wind, 1)} m/s ${c.dir === null ? '' : compass(c.dir)}`],
    ['Byar', c.gust === null ? '–' : `${fmtNum(c.gust, 1)} m/s`],
    ['Luftfuktighet', c.humidity === null ? '–' : `${Math.round(c.humidity)} %`],
    ['Molnighet', c.cloud === null ? '–' : `${Math.round(c.cloud)} %`],
  ];
  $('nowMetrics').innerHTML = m.map(([k, v]) => `<div class="metric"><b>${v}</b><span>${k}</span></div>`).join('');

  const pct = c.agreement === null ? null : Math.round(c.agreement * 100);
  $('agreeBar').style.width = `${pct ?? 0}%`;
  $('agreeBar').style.background = pct >= 75 ? 'var(--good)' : pct >= 50 ? 'var(--warning)' : 'var(--serious)';
  $('agreePct').textContent = pct === null ? '–' : `${pct} %`;
  $('agreeText').textContent = pct === null ? 'En prognos tillgänglig' : pct >= 75 ? 'Källorna är eniga' : pct >= 50 ? 'Källorna är delvis oeniga' : 'Källorna säger olika saker';
}

/* ---------- Sol och måne i hjältekortet ---------- */

const fmtLen = (min) => `${Math.floor(min / 60)} h ${String(Math.round(min % 60)).padStart(2, '0')} min`;
const fmtDelta = (min) => (Math.abs(min) < 0.5 ? 'Lika lång som igår'
  : `${Math.round(Math.abs(min))} min ${min > 0 ? 'längre' : 'kortare'} än igår`);

// Reserven (lokal beräkning) ritas direkt så att raden aldrig står tom,
// sedan skrivs den över med MET:s tider när svaret kommer.
function paintSunMoon(local, info) {
  const sun = info && (info.sunrise || info.midnightSun || info.polarNight)
    ? { rise: info.sunrise && new Date(info.sunrise), set: info.sunset && new Date(info.sunset), midnightSun: info.midnightSun, polarNight: info.polarNight }
    : local.sun;
  const upDown = (a, b) => `Upp ${a ? timeFmt.format(a) : '–'} · Ner ${b ? timeFmt.format(b) : '–'}`;
  let sunTop, sunSub;
  if (sun.midnightSun) { sunTop = 'Midnattssol'; sunSub = ['Solen går inte ner idag']; }
  else if (sun.polarNight) { sunTop = 'Polarnatt'; sunSub = ['Solen går inte upp idag']; }
  else {
    sunTop = upDown(sun.rise, sun.set);
    sunSub = [`Dagslängd ${fmtLen(local.sun.minutes)}`, fmtDelta(local.delta)];
  }

  const p = info && typeof info.phase === 'number' ? info.phase : local.phase;
  const moonSub = [phaseNext(p)];
  if (info && (info.moonrise || info.moonset)) {
    moonSub.push(upDown(info.moonrise && new Date(info.moonrise), info.moonset && new Date(info.moonset)));
  }

  const lines = (xs) => xs.map((x) => `<span>${x}</span>`).join('');
  $('sunMoon').innerHTML = `
    <div class="sm" aria-label="Solen">${sunIcon}<div><b>${sunTop}</b>${lines(sunSub)}</div></div>
    <div class="sm" aria-label="Månen">${moonGlyph(p)}<div><b>${phaseName(p)}</b>${lines(moonSub)}</div></div>`;
}

async function renderSunMoon() {
  const loc = state.loc;
  if (!loc) return;
  const now = new Date();
  const today = dayKeyFmt.format(now);
  const yesterday = shiftCalendarDay(today, -1);
  const sun = sunTimes(today, loc.lat, loc.lon);
  const local = { sun, delta: sun.minutes - sunTimes(yesterday, loc.lat, loc.lon).minutes, phase: moonPhaseAt(now) };
  paintSunMoon(local, null);
  try {
    const info = await Sources.sunMoon(loc.lat, loc.lon, today, tzOffsetStr(now));
    if (state.loc === loc) paintSunMoon(local, info);
  } catch { /* reserven står kvar */ }
}

function renderSources() {
  const row = state.grid[0];
  const html = activeSources().map((s) => {
    const v = row.per[s.id];
    const dev = v && typeof v.temp === 'number' && typeof row.c.temp === 'number' ? v.temp - row.c.temp : null;
    return `<div class="srow">
      <span class="swatch" style="background:${sourceColor(s.id)}"></span>
      <span class="nm">${sourceLabel(s)}<small>${s.model || ''}${s.stale ? ' · äldre prognos' : ''}</small></span>
      <span class="val">${v ? fmtTemp(v.temp) : '–'}</span>
      <span class="dev">${dev === null ? '' : `${dev >= 0 ? '+' : '−'}${Math.abs(dev).toFixed(1).replace('.', ',')} °C`}</span>
    </div>`;
  }).join('');

  const errs = Object.entries(state.data.errors || {});
  $('sourceRows').innerHTML = html;
  $('srcErrors').textContent = errs.length ? errs.map(([k, v]) => `${(SOURCE_META[k] || { label: k }).label}: ${v}`).join(' · ') : '';


  $('legend').innerHTML =
    '<b><i class="thick" style="background:var(--text-primary)"></i>Troligaste prognos</b>' +
    activeSources().map((s) => `<b><i style="background:${sourceColor(s.id)}"></i>${sourceLabel(s)}</b>`).join('') +
    '<b><i class="band" style="background:var(--text-primary)"></i>Spridning</b>';
}
/* ---------- Diagram över kommande dygn ---------- */

/* Diagrammet ritas i riktiga skärmpixlar och fyller kortets bredd, så att
 * inget behöver skrollas i sidled. Värden läses av genom att dra fingret
 * längs ytan; svaret hamnar i rutan ovanför i stället för under fingret. */

const CHART = { padL: 34, padR: 12, top: 20, precipH: 34, axisH: 22, gap: 14 };

let chartCache = null;

function chartGeometry() {
  const wrap = document.querySelector('.chart-wrap');
  const w = Math.max(wrap ? wrap.clientWidth : 320, 260);
  const h = w < 520 ? 250 : 300;
  const { padL, padR, top, precipH, axisH, gap } = CHART;
  const axisY = h - axisH;
  const precipBottom = axisY - 6;
  const precipTop = precipBottom - precipH;
  const tempBottom = precipTop - gap;
  return { w, h, padL, padR, top, tempBottom, precipTop, precipBottom, axisY, plotW: w - padL - padR };
}

function renderChart() {
  const hours = state.range;
  const rows = state.grid.slice(0, hours + 1);
  const svg = $('chart48');
  const g = chartGeometry();
  const x = (i) => g.padL + (g.plotW * i) / Math.max(rows.length - 1, 1);

  const temps = rows.flatMap((row) => [row.c.tempMin, row.c.tempMax,
    ...Object.values(row.per).map((v) => v && v.temp)]).filter((v) => typeof v === 'number');
  let lo = Math.min(...temps), hi = Math.max(...temps);
  if (hi - lo < 4) { const mid = (hi + lo) / 2; lo = mid - 2; hi = mid + 2; }
  const pad = (hi - lo) * 0.14;
  lo -= pad; hi += pad;
  const y = (v) => g.tempBottom - ((v - lo) / (hi - lo)) * (g.tempBottom - g.top);

  const maxRate = Math.max(0.5, ...rows.map((row) => row.c.rate || 0));
  const yp = (v) => g.precipBottom - (Math.min(v, maxRate) / maxRate) * (g.precipBottom - g.precipTop);

  const parts = [`<defs>
    <linearGradient id="fadeTop" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="var(--text-primary)" stop-opacity=".13"/>
      <stop offset="1" stop-color="var(--text-primary)" stop-opacity=".02"/>
    </linearGradient>
  </defs>`];

  // Natt som ett svagt fält bakom allt annat
  let runStart = null;
  rows.forEach((row, i) => {
    const night = !isDay(row.date);
    if (night && runStart === null) runStart = i;
    if ((!night || i === rows.length - 1) && runStart !== null) {
      parts.push(`<rect class="night" x="${x(runStart).toFixed(1)}" y="${g.top - 8}" width="${Math.max(x(i) - x(runStart), 1).toFixed(1)}" height="${(g.precipBottom - g.top + 8).toFixed(1)}"/>`);
      runStart = null;
    }
  });

  // Vågräta stödlinjer med gradtal
  for (const t of niceTicks(lo, hi, g.h < 280 ? 3 : 4)) {
    const yy = y(t).toFixed(1);
    parts.push(`<line class="grid" x1="${g.padL}" x2="${g.w - g.padR}" y1="${yy}" y2="${yy}"/>`);
    parts.push(`<text class="ylab" x="${g.padL - 7}" y="${(y(t) + 4).toFixed(1)}" text-anchor="end">${Math.round(t)}°</text>`);
  }

  // Dygnsgränser med veckodag
  rows.forEach((row, i) => {
    if (i === 0 || dayKeyFmt.format(row.date) === dayKeyFmt.format(rows[i - 1].date)) return;
    parts.push(`<line class="daysep" x1="${x(i).toFixed(1)}" x2="${x(i).toFixed(1)}" y1="${g.top - 8}" y2="${g.precipBottom}"/>`);
    parts.push(`<text class="dlab" x="${(x(i) + 5).toFixed(1)}" y="${g.top - 1}">${dayFmt.format(row.date)}</text>`);
  });

  // Spridningen mellan högsta och lägsta källa
  const band = rows.map((row, i) => `${x(i).toFixed(1)},${y(row.c.tempMax).toFixed(1)}`)
    .concat(rows.slice().reverse().map((row, i) => `${x(rows.length - 1 - i).toFixed(1)},${y(row.c.tempMin).toFixed(1)}`));
  parts.push(`<polygon class="band" points="${band.join(' ')}"/>`);

  // Ytan under den sammanvägda linjen ger kurvan tyngd
  const cpts = rows.map((row, i) => `${x(i).toFixed(1)},${y(row.c.temp).toFixed(1)}`);
  parts.push(`<polygon class="area" points="${x(0).toFixed(1)},${g.tempBottom} ${cpts.join(' ')} ${x(rows.length - 1).toFixed(1)},${g.tempBottom}"/>`);

  for (const s of activeSources()) {
    const pts = rows.map((row, i) => {
      const v = row.per[s.id];
      return v && typeof v.temp === 'number' ? `${x(i).toFixed(1)},${y(v.temp).toFixed(1)}` : null;
    }).filter(Boolean);
    if (pts.length) parts.push(`<polyline class="line src" points="${pts.join(' ')}" stroke="${sourceColor(s.id)}"/>`);
  }
  parts.push(`<polyline class="line consensus" points="${cpts.join(' ')}"/>`);

  // Nederbörd i egen bana
  parts.push(`<line class="axis" x1="${g.padL}" x2="${g.w - g.padR}" y1="${g.precipBottom}" y2="${g.precipBottom}"/>`);
  parts.push(`<text class="ylab" x="${g.padL - 7}" y="${(g.precipTop + 9).toFixed(1)}" text-anchor="end">${fmtNum(maxRate, 1)}</text>`);
  const bw = Math.max(2.5, g.plotW / rows.length - 2.5);
  rows.forEach((row, i) => {
    const v = row.c.rate || 0;
    if (v <= 0.02) return;
    const barH = Math.max(2, g.precipBottom - yp(v));
    const risk = row.c.pop === null ? row.c.wetShare : row.c.pop / 100;
    parts.push(`<rect class="bar" x="${(x(i) - bw / 2).toFixed(1)}" y="${(g.precipBottom - barH).toFixed(1)}" width="${bw.toFixed(1)}" height="${barH.toFixed(1)}" rx="${Math.min(2, bw / 2).toFixed(1)}" opacity="${(0.4 + 0.6 * risk).toFixed(2)}"/>`);
  });
  parts.push(`<text class="unit" x="${g.padL - 7}" y="${(g.precipBottom + 4).toFixed(1)}" text-anchor="end">mm/h</text>`);

  // Tidsaxel – tätare etiketter bara när det finns plats
  const step = g.plotW / rows.length > 9 ? 6 : 12;
  rows.forEach((row, i) => {
    const hour = hourInTz(row.date);
    if (hour % step !== 0) return;
    parts.push(`<text class="xlab" x="${x(i).toFixed(1)}" y="${(g.axisY + 15).toFixed(1)}" text-anchor="middle">${String(hour).padStart(2, '0')}</text>`);
  });

  // Markör för nuläget
  parts.push(`<line class="nowline" x1="${x(0).toFixed(1)}" x2="${x(0).toFixed(1)}" y1="${g.top - 8}" y2="${g.precipBottom}"/>`);

  parts.push(`<g class="cursor" style="display:none">
    <line y1="${g.top - 8}" y2="${g.precipBottom}"/>
    <circle class="halo" r="9"/><circle class="dot" r="4"/>
  </g>`);

  svg.setAttribute('viewBox', `0 0 ${g.w} ${g.h}`);
  svg.setAttribute('height', g.h);
  svg.innerHTML = parts.join('');

  chartCache = { rows, x, y, g };
  renderHours(rows);
  attachScrub(svg);
  setCursor(state.cursor ?? 0);
  renderHourTable(state.grid.slice(0, hours + 1));
}

// Väljer det steg som ger ungefär önskat antal linjer, men aldrig färre än tre
// – annars blir gradskalan obegriplig när dygnet är jämnt.
function niceTicks(lo, hi, count) {
  const span = hi - lo;
  const mag = 10 ** Math.floor(Math.log10(Math.max(span / count, 1e-6)));
  const steps = [1, 2, 2.5, 5, 10].map((m) => m * mag);
  const ticksFor = (step) => {
    const out = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(v);
    return out;
  };
  let best = null;
  for (const step of steps) {
    const t = ticksFor(step);
    if (t.length < 3) continue;
    if (!best || Math.abs(t.length - count) < Math.abs(best.length - count)) best = t;
  }
  return best || ticksFor(steps[0]);
}

/* ---------- Timraden ---------- */

// Diagrammet visar hur källorna skiljer sig åt; den här raden svarar på den
// enklare frågan "hur blir det klockan tre?". Vindpilen pekar dit vinden
// blåser, som på sjökort och i andra väderappar.
function windArrow(dir) {
  if (dir === null || dir === undefined) return '';
  return `<svg class="arr" viewBox="0 0 24 24" aria-hidden="true" style="transform:rotate(${Math.round(dir)}deg)">` +
    '<path d="M12 3v15m0 0l-5-5m5 5l5-5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

function renderHours(rows) {
  $('hours').innerHTML = rows.map((row, i) => {
    const c = row.c;
    const day = isDay(row.date);
    const dayChanged = i > 0 && dayKeyFmt.format(row.date) !== dayKeyFmt.format(rows[i - 1].date);
    const wet = (c.rate || 0) > 0.02;
    return `<button type="button" class="hcell${day ? '' : ' night'}" data-i="${i}" aria-label="${dayFmt.format(row.date)} ${timeFmt.format(row.date)}">
      <span class="ht">${dayChanged ? dayFmt.format(row.date) : timeFmt.format(row.date).replace(/:00$/, '')}</span>
      <svg class="hg" viewBox="0 0 64 64" aria-hidden="true">${glyph(c.symbol, day)}</svg>
      <span class="hv">${fmtTemp(c.temp)}</span>
      <span class="hp${wet ? ' wet' : ''}">${wet ? fmtNum(c.rate, 1) : '·'}</span>
      <span class="hw">${windArrow(c.dir)}<b>${c.wind === null ? '–' : Math.round(c.wind)}</b></span>
    </button>`;
  }).join('');
}

function highlightHour(i, scroll = true) {
  const strip = $('hours');
  const cells = strip.children;
  for (let k = 0; k < cells.length; k++) cells[k].classList.toggle('on', k === i);
  const cell = cells[i];
  if (!cell || !scroll) return;
  // Håll den markerade timmen i bild utan att röra sidans egen rullning
  const wrap = $('hoursWrap');
  const left = Math.max(cell.offsetLeft - wrap.clientWidth / 2 + cell.offsetWidth / 2, 0);
  if (Math.abs(wrap.scrollLeft - left) > wrap.clientWidth / 3) wrap.scrollLeft = left;
}

/* ---------- Avläsning ---------- */

function setCursor(idx, { scroll = true } = {}) {
  if (!chartCache) return;
  const { rows, x, y } = chartCache;
  const i = Math.min(Math.max(Math.round(idx), 0), rows.length - 1);
  state.cursor = i;
  const row = rows[i];

  const cursor = $('chart48').querySelector('.cursor');
  cursor.style.display = '';
  cursor.querySelectorAll('line, circle').forEach((el) => {
    if (el.tagName === 'line') { el.setAttribute('x1', x(i)); el.setAttribute('x2', x(i)); }
    else { el.setAttribute('cx', x(i)); el.setAttribute('cy', y(row.c.temp)); }
  });

  const c = row.c;
  const srcs = activeSources().map((s) => {
    const v = row.per[s.id];
    return `<span class="ro-src"><i style="background:${sourceColor(s.id)}"></i>${sourceLabel(s)} <b>${v ? fmtTemp(v.temp) : '–'}</b></span>`;
  }).join('');

  $('readout').innerHTML = `
    <div class="ro-head">
      <span class="ro-time">${dayFmt.format(row.date)} ${timeFmt.format(row.date)}</span>
      ${i === 0 ? '<span class="ro-badge">nu</span>' : '<button type="button" class="ro-now">Till nu</button>'}
    </div>
    <div class="ro-body">
      <svg viewBox="0 0 64 64" class="ro-glyph" aria-hidden="true">${glyph(c.symbol, isDay(row.date))}</svg>
      <span class="ro-temp">${fmtTemp(c.temp)}</span>
      <span class="ro-desc">${SYMBOL_TEXT[c.symbol] || ''}<small>${fmtNum(c.rate, 1)} mm/h · ${c.pop === null ? 'Regnrisk saknas' : Math.round(c.pop) + ' % regnrisk'} · ${fmtNum(c.wind, 1)} m/s${c.dir === null ? '' : ' ' + compass(c.dir)}</small></span>
      <span class="ro-agree" title="Hur eniga källorna är">${c.agreement === null ? '–' : Math.round(c.agreement * 100) + ' %'}<small>enighet</small></span>
    </div>
    <div class="ro-srcs">${srcs}</div>`;

  highlightHour(i, scroll);

  const back = $('readout').querySelector('.ro-now');
  if (back) back.addEventListener('click', () => setCursor(0));
}

function attachScrub(svg) {
  if (svg.dataset.scrub) return;
  svg.dataset.scrub = '1';

  const at = (ev) => {
    if (!chartCache) return;
    const { rows, g } = chartCache;
    const box = svg.getBoundingClientRect();
    const px = ((ev.clientX - box.left) / box.width) * g.w;
    setCursor(((px - g.padL) / g.plotW) * (rows.length - 1));
  };

  let dragging = false;
  svg.addEventListener('pointerdown', (ev) => {
    dragging = true;
    try { svg.setPointerCapture(ev.pointerId); } catch { /* vissa webbläsare vägrar för touch */ }
    svg.classList.add('scrubbing');
    at(ev);
  });
  svg.addEventListener('pointermove', (ev) => {
    if (dragging || ev.pointerType === 'mouse') at(ev);
  });
  const stop = (ev) => {
    dragging = false;
    svg.classList.remove('scrubbing');
    if (svg.hasPointerCapture?.(ev.pointerId)) svg.releasePointerCapture(ev.pointerId);
  };
  svg.addEventListener('pointerup', stop);
  svg.addEventListener('pointercancel', stop);
  svg.addEventListener('pointerleave', (ev) => { if (ev.pointerType === 'mouse' && !dragging) setCursor(0); });

  // Piltangenter för den som hellre använder tangentbord
  svg.tabIndex = 0;
  svg.addEventListener('keydown', (ev) => {
    const steps = { ArrowLeft: -1, ArrowRight: 1, PageDown: -6, PageUp: 6, Home: -999, End: 999 };
    if (!(ev.key in steps) || !chartCache) return;
    ev.preventDefault();
    setCursor(ev.key === 'Home' ? 0 : ev.key === 'End' ? chartCache.rows.length - 1 : state.cursor + steps[ev.key]);
  });
}

/* ---------- Timtabell ---------- */

function renderHourTable(rows) {
  const srcs = activeSources();
  const head = `<thead><tr>
      <th class="col-time">Tid</th>
      <th class="col-main">Troligaste</th>
      ${srcs.map((s) => `<th class="col-src"><span class="th-dot" style="background:${sourceColor(s.id)}"></span>${sourceLabel(s)}</th>`).join('')}
      <th>mm/h</th><th><span class="lg">Regnrisk</span><span class="sm">Risk</span></th><th><span class="lg">Vind m/s</span><span class="sm">Vind</span></th><th class="col-agree">Enighet</th>
    </tr></thead>`;

  let day = null;
  const body = rows.map((row) => {
    const key = dateFmt.format(row.date);
    const sep = key === day ? '' :
      `<tr class="daysep"><td colspan="${srcs.length + 6}"><span class="wd">${dayLongFmt.format(row.date)}</span> ${key}</td></tr>`;
    day = key;
    const pct = row.c.agreement === null ? null : Math.round(row.c.agreement * 100);
    return `${sep}<tr>
      <td class="col-time">${timeFmt.format(row.date)}</td>
      <td class="col-main">${fmtTemp(row.c.temp)}</td>
      ${srcs.map((s) => `<td class="col-src">${row.per[s.id] ? fmtTemp(row.per[s.id].temp) : '–'}</td>`).join('')}
      <td>${fmtNum(row.c.rate, 1)}</td>
      <td>${row.c.pop === null ? '–' : Math.round(row.c.pop) + ' %'}</td>
      <td>${fmtNum(row.c.wind, 1)}${row.c.dir === null ? '' : ` <span class="dir">${compass(row.c.dir)}</span>`}</td>
      <td class="col-agree"><span class="mini"><i style="width:${pct ?? 0}%;background:${pct >= 75 ? 'var(--good)' : pct >= 50 ? 'var(--warning)' : 'var(--serious)'}"></i></span>${pct === null ? '–' : pct + ' %'}</td>
    </tr>`;
  }).join('');

  $('hourTable').innerHTML = head + `<tbody>${body}</tbody>`;
}

/* ---------- 10 dygn ---------- */

// Varje dygn finns redan timme för timme i rutnätet, så den utfällda raden
// visar dygnets egen kurva. Den ritas i riktiga pixlar (bredden mäts från
// listan) så att gradtal, klockslag och etiketter inte sträcks ut.
function daySpark(day, lo, hi, maxRate, W) {
  const H = 92, top = 18, bottom = 58, barBottom = 74, padX = 6;
  const rows = day.rows;
  const x = (i) => padX + ((W - padX * 2) * i) / Math.max(rows.length - 1, 1);
  const y = (v) => bottom - ((v - lo) / (hi - lo)) * (bottom - top);
  const parts = [];

  // Natten som skuggade fält, med egen etikett när de är breda nog
  let runStart = null;
  rows.forEach((row, i) => {
    const night = !isDay(row.date);
    if (night && runStart === null) runStart = i;
    if ((!night || i === rows.length - 1) && runStart !== null) {
      const x0 = x(runStart), x1 = x(i);
      parts.push(`<rect class="sp-night" x="${x0.toFixed(1)}" y="6" width="${Math.max(x1 - x0, 1).toFixed(1)}" height="${barBottom - 6}"/>`);
      if (x1 - x0 > 44) parts.push(`<text class="sp-night-lab" x="${((x0 + x1) / 2).toFixed(1)}" y="16" text-anchor="middle">natt</text>`);
      runStart = null;
    }
  });

  // Klockslag längs botten så att kurvan har en tidsaxel
  rows.forEach((row, i) => {
    const h = hourInTz(row.date);
    if (![0, 6, 12, 18].includes(h)) return;
    parts.push(`<line class="sp-tick" x1="${x(i).toFixed(1)}" x2="${x(i).toFixed(1)}" y1="6" y2="${barBottom}"/>`);
    parts.push(`<text class="sp-time" x="${x(i).toFixed(1)}" y="${H - 4}" text-anchor="middle">${String(h).padStart(2, '0')}</text>`);
  });

  let wet = false;
  rows.forEach((row, i) => {
    const v = row.c.rate || 0;
    if (v <= 0.02) return;
    wet = true;
    const bh = Math.max(2, (Math.min(v, maxRate) / maxRate) * 10);
    parts.push(`<rect class="sp-bar" x="${(x(i) - 2).toFixed(1)}" y="${(barBottom - bh).toFixed(1)}" width="4" height="${bh.toFixed(1)}" rx="1.5"/>`);
  });

  parts.push(`<line class="sp-base" x1="${padX}" x2="${W - padX}" y1="${barBottom}" y2="${barBottom}"/>`);

  const pts = rows.map((row, i) => `${x(i).toFixed(1)},${y(row.c.temp).toFixed(1)}`);
  parts.push(`<polygon class="sp-area" points="${x(0).toFixed(1)},${bottom} ${pts.join(' ')} ${x(rows.length - 1).toFixed(1)},${bottom}"/>`);
  parts.push(`<polyline class="sp-line" points="${pts.join(' ')}"/>`);

  // Dygnets högsta och lägsta timme markeras med punkt OCH gradtal – utan
  // siffrorna säger kurvan ingenting.
  const temps = rows.map((r) => r.c.temp);
  const mark = (i, cls, above) => {
    const lx = Math.min(Math.max(x(i), 16), W - 16);
    const ly = y(temps[i]);
    return `<circle class="sp-dot ${cls}" cx="${x(i).toFixed(1)}" cy="${ly.toFixed(1)}" r="3.5"/>` +
      `<text class="sp-lab ${cls}" x="${lx.toFixed(1)}" y="${(above ? ly - 8 : ly + 16).toFixed(1)}" text-anchor="middle">${fmtTemp(temps[i])}</text>`;
  };
  parts.push(mark(temps.indexOf(Math.max(...temps)), 'warm', true));
  parts.push(mark(temps.indexOf(Math.min(...temps)), 'cold', false));

  return { svg: `<svg class="spark" viewBox="0 0 ${W} ${H}" aria-hidden="true">${parts.join('')}</svg>`, wet };
}

const dropletIcon =
  '<svg viewBox="0 0 24 24" class="drop" aria-hidden="true"><path d="M12 3.5c3.4 4 5.5 6.8 5.5 9.4a5.5 5.5 0 0 1-11 0c0-2.6 2.1-5.4 5.5-9.4Z"/></svg>';

function renderDays() {
  const days = state.days;
  if (!days.length) {
    $('days').innerHTML = '<p class="skeleton">Källorna räcker inte till en dygnsöversikt just nu.</p>';
    return;
  }
  const lo = Math.min(...days.map((d) => d.min));
  const hi = Math.max(...days.map((d) => d.max));
  const span = Math.max(hi - lo, 1);

  // Kurvorna delar skala så att dygnen går att jämföra med blotta ögat
  const allTemps = days.flatMap((d) => d.rows.map((r) => r.c.temp)).filter((v) => typeof v === 'number');
  const sLo = Math.min(...allTemps) - 0.5;
  const sHi = Math.max(...allTemps) + 0.5;
  const maxRate = Math.max(0.4, ...days.flatMap((d) => d.rows.map((r) => r.c.rate || 0)));

  // Sent på kvällen har dagens dygn för få timmar kvar och faller ur listan.
  // Då är första raden imorgon – etiketten måste följa datumet, inte platsen.
  const todayKey = dayKeyFmt.format(new Date());
  const tomorrowKey = shiftCalendarDay(todayKey, 1);
  const dagsnamn = (day) => day.key === todayKey ? 'Idag'
    : day.key === tomorrowKey ? 'Imorgon' : dayFmt.format(day.date);

  const openFirst = window.matchMedia('(min-width: 780px)').matches;
  // Utfällda dygn ska överleva en omritning (auto-uppdatering, rotation) –
  // även valet att ha alla ihopfällda, så listan finns kvar som facit.
  const existing = [...document.querySelectorAll('#days .day')];
  const wasOpen = existing.length ? new Set(existing.map((el, i) => (el.open ? i : -1)).filter((i) => i >= 0)) : null;
  const sparkW = Math.min(Math.max(($('days').clientWidth || 340) - 26, 240), 1200);

  $('days').innerHTML = days.map((d, i) => {
    const left = ((d.min - lo) / span) * 100;
    const width = Math.max(((d.max - d.min) / span) * 100, 4);
    const pct = d.agreement === null ? null : Math.round(d.agreement * 100);
    const wet = d.precip >= 0.05;

    const srcRow = (label, color, p, strong) => `
      <li${strong ? ' class="best"' : ''}>
        <i style="background:${color}"></i>
        <span class="nm">${label}</span>
        <span class="t">${fmtTemp(p.min)}–${fmtTemp(p.max)}</span>
        <span class="desc">${SYMBOL_TEXT[p.symbol] || '–'}</span>
        <span class="extra">${fmtNum(p.precip, 1)} mm · ${fmtNum(p.wind, 1)} m/s</span>
      </li>`;

    const spark = daySpark(d, sLo, sHi, maxRate, sparkW);
    const isOpen = wasOpen ? wasOpen.has(i) : (i === 0 && openFirst);
    const sun = sunTimes(d.key, state.loc.lat, state.loc.lon);
    const sunText = sun.midnightSun ? 'Midnattssol' : sun.polarNight ? 'Polarnatt'
      : `${sun.rise ? timeFmt.format(sun.rise) : '–'}–${sun.set ? timeFmt.format(sun.set) : '–'}`;
    return `<details class="day"${isOpen ? ' open' : ''}>
      <summary>
        <span class="dname">${dagsnamn(d)}<small>${dateFmt.format(d.date)}</small></span>
        <svg viewBox="0 0 64 64" class="dsym" aria-label="${SYMBOL_TEXT[d.symbol] || ''}">${glyph(d.symbol, true)}</svg>
        <span class="range">
          <b class="cold">${fmtTemp(d.min)}</b>
          <span class="track"><i style="left:${left}%;width:${width}%"></i></span>
          <b class="warm">${fmtTemp(d.max)}</b>
        </span>
        <span class="pr ${wet ? 'wet' : 'dry'}">${wet ? `${dropletIcon}${fmtNum(d.precip, 1)}` : '–'}</span>
        <svg viewBox="0 0 24 24" class="chev" aria-hidden="true"><path d="M8 10l4 4 4-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </summary>
      <div class="detail">
        <div class="d-head">
          <span>Dygnets temperatur${spark.wet ? ' · staplar = nederbörd' : ''}</span>
          <span class="d-sun" title="Soluppgång och solnedgång">${sunIcon}${sunText}</span>
          <span class="d-agree" title="Hur eniga källorna är om dygnet">
            <span class="mini"><i style="width:${pct ?? 0}%;background:${pct >= 75 ? 'var(--good)' : pct >= 50 ? 'var(--warning)' : 'var(--serious)'}"></i></span>${pct === null ? '–' : pct + ' % enighet'}
          </span>
        </div>
        ${spark.svg}
        <ul class="d-srcs">
          ${activeSources().map((s) => d.per[s.id]
            ? srcRow(sourceLabel(s), sourceColor(s.id), d.per[s.id], false)
            : `<li><i style="background:${sourceColor(s.id)}"></i><span class="nm">${sourceLabel(s)}</span><span class="t">saknar data</span></li>`).join('')}
          ${srcRow('Troligaste', 'var(--text-primary)', { min: d.min, max: d.max, precip: d.precip, wind: d.wind, symbol: d.symbol }, true)}
        </ul>
      </div>
    </details>`;
  }).join('');
}

/* ------------------------------------------------------------------ *
 * Plats, favoriter och datahämtning
 * ------------------------------------------------------------------ */

function renderFavs() {
  const cur = state.loc;
  const same = (f) => cur && f.lat === cur.lat && f.lon === cur.lon;
  $('favs').innerHTML = state.favs.map((f, i) => `
    <span class="chip">
      <button type="button" class="chip-go" data-i="${i}" aria-current="${same(f)}">${esc(f.name)}</button>
      <button type="button" class="chip-del" data-del="${i}" aria-label="Ta bort ${esc(f.name)}">×</button>
    </span>`).join('') +
    (cur && !state.favs.some(same)
      ? `<span class="chip add"><button type="button" class="chip-go" id="addFav">+ Spara ${esc(cur.name)}</button></span>`
      : '');
}

// Bara det som behövs sparas – träfflistans typ och folkmängd ska inte
// följa med in i favoriterna.
const slimLoc = (l) => ({ name: l.name, kommun: l.kommun || null, lan: l.lan || null, country: l.country || null, timezone: l.timezone || null, lat: l.lat, lon: l.lon });

async function setLocation(raw, { remember = true } = {}) {
  const loc = slimLoc(raw);
  state.loc = loc;
  ++refreshSeq;
  renderEmpty();
  if (!loc.timezone) {
    loc.resolvingTimezone = true;
    loc.timezone = await Sources.locationTimezone(loc.lat, loc.lon);
    delete loc.resolvingTimezone;
  }
  if (state.loc !== loc) return;
  useTimezone(loc.timezone);
  if (remember || loc.timezone !== raw.timezone) save(STORE.loc, loc);
  const sub = [loc.kommun, loc.lan, loc.country].filter(Boolean).join(' · ') || `${loc.lat.toFixed(3)}, ${loc.lon.toFixed(3)}`;
  $('place').innerHTML = `${esc(loc.name)}<small id="placeSub">${esc(sub)}</small>`;
  $('pbName').textContent = loc.name;
  renderFavs();
  await refresh();
}

// Sidan visar aldrig en annan orts siffror under fel namn: byter man ort
// medan hämtningen pågår kastas det gamla svaret, och går hämtningen fel
// för en ny ort töms korten i stället för att stå kvar med förra ortens data.
let refreshSeq = 0;
const sameSpot = (a, b) => a && b && a.lat === b.lat && a.lon === b.lon;

async function refresh({ force = false } = {}) {
  const loc = state.loc;
  if (!loc || loc.resolvingTimezone) return;
  const token = ++refreshSeq;
  const btn = $('refresh');
  btn.setAttribute('aria-busy', 'true');
  $('meta').textContent = force ? 'Hämtar färska prognoser…' : 'Hämtar prognoser…';
  renderSunMoon();   // oberoende av prognoserna – visas även om de fallerar
  try {
    const data = await Sources.loadAll(loc.lat, loc.lon, { force });
    if (token !== refreshSeq) return;
    const newSpot = !sameSpot(state.data, data);
    const grid = buildGrid(data);
    if (!grid.length) throw new Error('Källorna saknar prognos för de närmaste timmarna');
    state.data = data;
    state.fetched = Date.parse(data.generated);
    state.grid = grid;
    state.days = buildDays(grid, data);
    // Ny ort: markören till nu och dygnslistan i utgångsläge. Samma ort
    // (auto-uppdatering): behåll vad användaren tittar på.
    if (newSpot) { state.cursor = 0; $('days').innerHTML = ''; }
    else state.cursor = Math.min(state.cursor || 0, state.range);
    renderSources();
    renderNow();
    renderChart();
    renderDays();
    const downloaded = new Date(data.generated);
    const stale = data.sources.every((s) => s.stale);
    $('meta').textContent = `${navigator.onLine === false ? 'Offline · sparad prognos' : stale ? 'Äldre prognos' : 'Uppdaterad'} ${dateFmt.format(downloaded)} ${timeFmt.format(downloaded)} · ${data.sources.length} källor · tid i ${tz}`;
  } catch (err) {
    if (token !== refreshSeq) return;
    if (!sameSpot(state.data, loc)) renderEmpty();
    $('meta').innerHTML = `<span class="err">Kunde inte hämta prognos: ${esc(err.message)}</span>`;
  } finally {
    if (token === refreshSeq) btn.removeAttribute('aria-busy');
  }
}

function renderEmpty() {
  state.data = null; state.grid = null; state.days = null; chartCache = null;
  $('nowGlyph').innerHTML = '';
  $('nowTemp').textContent = '–';
  $('pbTemp').textContent = '';
  $('nowDesc').innerHTML = 'Ingen prognos<small>Prova att uppdatera om en stund.</small>';
  $('nowMetrics').innerHTML = '';
  $('sourceRows').innerHTML = '';
  $('agreeBar').style.width = '0%';
  $('agreePct').textContent = '–';
  $('agreeText').textContent = 'Enighet mellan källorna';
  $('srcErrors').textContent = '';
  $('readout').innerHTML = '<span class="note">Ingen prognos att visa.</span>';
  const svg = $('chart48');
  svg.innerHTML = ''; svg.removeAttribute('viewBox'); svg.setAttribute('height', 0);
  $('hours').innerHTML = '';
  $('legend').innerHTML = '';
  $('hourTable').innerHTML = '';
  $('days').innerHTML = '<p class="skeleton">Ingen prognos att visa.</p>';
}

function useGeolocation() {
  if (!navigator.geolocation) {
    $('meta').innerHTML = '<span class="err">Webbläsaren stödjer inte positionering.</span>';
    return;
  }
  $('meta').textContent = 'Hämtar din position…';
  navigator.geolocation.getCurrentPosition(async (pos) => {
    const { latitude: lat, longitude: lon } = pos.coords;
    let info = { name: 'Min position', kommun: null, lan: null };
    try { info = await Sources.reverseGeocode(lat, lon); } catch { /* behåll fallback */ }
    setLocation({ ...info, lat, lon });
  }, (err) => {
    $('meta').innerHTML = `<span class="err">Position nekad eller otillgänglig (${err.message}). Sök på kommun i stället.</span>`;
  }, { enableHighAccuracy: false, timeout: 10000, maximumAge: 600000 });
}

function initSearch() {
  const input = $('q');
  const box = $('results');
  let timer, seq = 0;

  const close = () => box.classList.remove('open');

  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    const mine = ++seq;
    if (q.length < 2) return close();
    timer = setTimeout(async () => {
      // På en långsam mobiluppkoppling kan svaret på "sto" komma efter
      // svaret på "stock" – bara den senaste sökningen får rita listan.
      try {
        const results = await Sources.searchPlaces(q);
        if (mine !== seq) return;
        if (!results.length) { box.innerHTML = '<button disabled>Ingen träff</button>'; box.classList.add('open'); return; }
        box.innerHTML = results.map((r, i) => {
          const rad2 = [r.kommun, r.lan, r.country, r.folk > 200 ? `${r.folk.toLocaleString('sv-SE')}\u00a0inv.` : null]
            .filter(Boolean).join(' · ');
          return `<button data-i="${i}">
            <span class="r-top"><span class="r-name">${esc(r.name)}</span>${r.typ ? `<span class="r-typ">${esc(r.typ)}</span>` : ''}</span>
            <small>${esc(rad2)}</small>
          </button>`;
        }).join('');
        box.classList.add('open');
        box.querySelectorAll('button[data-i]').forEach((b) => b.addEventListener('click', () => {
          const r = results[Number(b.dataset.i)];
          input.value = '';
          close();
          closePanel();
          setLocation(r);
        }));
      } catch { if (mine === seq) close(); }
    }, 220);
  });

  // Ett klick i listan ska inte först blåsa ut fokus ur sökfältet och
  // därmed stänga listan innan klicket hunnit landa.
  box.addEventListener('mousedown', (e) => e.preventDefault());

  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' && box.classList.contains('open')) {
      e.preventDefault();
      box.querySelector('button[data-i]')?.focus();
    }
  });
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const btns = [...box.querySelectorAll('button[data-i]')];
    const i = btns.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') (btns[i + 1] || btns[0])?.focus();
    else if (i <= 0) input.focus();
    else btns[i - 1].focus();
  });

  // Stäng först när fokus lämnar hela sökfältet, inte bara inmatningsrutan
  document.querySelector('.search').addEventListener('focusout', (e) => {
    if (!e.currentTarget.contains(e.relatedTarget)) setTimeout(close, 120);
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
}

const THEME_COLORS = { light: '#f4f3f0', dark: '#121211' };

// Mobilens statusfält färgas via theme-color-taggarna. De är mediastyrda för
// systemtemat; ett manuellt val skriver över båda så att fältet följer sidan.
function syncThemeColor() {
  const chosen = document.documentElement.dataset.theme;
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => {
    m.content = chosen
      ? THEME_COLORS[chosen]
      : (m.media && m.media.includes('dark') ? THEME_COLORS.dark : THEME_COLORS.light);
  });
}

function initTheme() {
  const saved = load(STORE.theme, null);
  if (saved) document.documentElement.dataset.theme = saved;
  syncThemeColor();
  $('theme').addEventListener('click', () => {
    const cur = document.documentElement.dataset.theme;
    const next = cur === 'dark' ? 'light' : cur === 'light' ? '' : 'dark';
    if (next) document.documentElement.dataset.theme = next;
    else delete document.documentElement.dataset.theme;
    save(STORE.theme, next);
    syncThemeColor();
    // Allt ritat använder CSS-variabler, så inget behöver ritas om.
  });
}

function initFavs() {
  $('favs').addEventListener('click', (e) => {
    const del = e.target.closest('.chip-del');
    if (del) {
      state.favs.splice(Number(del.dataset.del), 1);
      save(STORE.favs, state.favs);
      renderFavs();
      return;
    }
    if (e.target.closest('#addFav')) {
      state.favs.push({ ...state.loc });
      save(STORE.favs, state.favs);
      renderFavs();
      return;
    }
    const go = e.target.closest('.chip-go[data-i]');
    if (go) {
      closePanel();
      setLocation(state.favs[Number(go.dataset.i)]);
    }
  });
}

/* ---------- Platspanelen ---------- */

// På telefon fälls sök, position och favoriter ut från platsknappen. På bred
// skärm löses panelen upp i topplisten och den här logiken vilar.
function setPanel(open) {
  const bar = document.querySelector('.topbar');
  bar.classList.toggle('panel-open', open);
  $('placeBtn').setAttribute('aria-expanded', String(open));
}
const closePanel = () => setPanel(false);

function initPlacePanel() {
  const bar = document.querySelector('.topbar');
  $('placeBtn').addEventListener('click', () => setPanel(!bar.classList.contains('panel-open')));

  document.addEventListener('click', (e) => {
    if (bar.classList.contains('panel-open') && !bar.contains(e.target)) closePanel();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !bar.classList.contains('panel-open')) return;
    closePanel();
    $('placeBtn').focus();
  });
}

/* ---------- Timtabellen i helskärm ---------- */

function initHourStrip() {
  $('hours').addEventListener('click', (e) => {
    const cell = e.target.closest('.hcell');
    if (!cell) return;
    // Ingen auto-rullning här: cellen syns ju redan, och att flytta den
    // under fingret gör nästa tryck opålitligt.
    setCursor(Number(cell.dataset.i), { scroll: false });
  });
}

function initTableSheet() {
  const dlg = $('tableSheet');
  const toggle = $('toggleSources');

  // Källkolumnerna är på från början på bredare skärmar, av på smala där de
  // annars tvingar fram vågrät rullning. Valet sparas.
  const stored = load('vd.tablesrc', null);
  let srcOn = stored === null ? !window.matchMedia('(max-width: 560px)').matches : stored;

  const apply = () => {
    dlg.classList.toggle('hide-src', !srcOn);
    toggle.setAttribute('aria-pressed', String(srcOn));
  };

  $('openTable').addEventListener('click', () => {
    apply();
    $('sheetSub').textContent =
      `${state.range} timmar${state.loc ? ` · ${state.loc.name}` : ''}`;
    dlg.showModal();
    dlg.querySelector('.sheet-body').scrollTop = 0;
    document.body.style.overflow = 'hidden';
  });

  $('sheetClose').addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => { document.body.style.overflow = ''; });
  // Klick vid sidan om vyn på bred skärm stänger den
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });

  toggle.addEventListener('click', () => {
    srcOn = !srcOn;
    save('vd.tablesrc', srcOn);
    apply();
  });
}

async function boot() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./service-worker.js').catch((error) => {
      console.warn('Väderdashboardens offlinecache gick inte att starta', error);
    });
  }
  state.favs = load(STORE.favs, []);
  initTheme();
  initSearch();
  initFavs();
  initPlacePanel();
  initTableSheet();
  initHourStrip();
  $('geo').addEventListener('click', () => { closePanel(); useGeolocation(); });
  $('refresh').addEventListener('click', () => { if (state.loc) refresh({ force: true }); });

  document.querySelector('.seg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-range]');
    if (!b) return;
    state.range = Number(b.dataset.range);
    state.cursor = 0;
    document.querySelectorAll('.seg button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    $('rangeLabel').textContent = state.range;
    if (state.grid) renderChart();
  });
  document.querySelectorAll('.seg button').forEach((b) =>
    b.setAttribute('aria-pressed', String(Number(b.dataset.range) === state.range)));
  $('rangeLabel').textContent = state.range;

  // Diagrammet ritas om när kortet byter bredd (rotation, delad skärm) – men
  // bara då. Mobilwebbläsare skickar resize varje gång adressfältet fälls in
  // vid rullning, och en omritning mitt i det rycker till i timraden.
  const chartWrap = document.querySelector('.chart-wrap');
  let resizeTimer, lastW = chartWrap.clientWidth;
  const redraw = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const w = chartWrap.clientWidth;
      if (w === lastW) return;
      lastW = w;
      if (state.grid) renderChart();
      if (state.days) renderDays();
    }, 120);
  };
  if (window.ResizeObserver) new ResizeObserver(redraw).observe(chartWrap);
  else window.addEventListener('resize', redraw);

  // Skugga under topplisten så fort sidan rullas
  const bar = document.querySelector('.topbar');
  const onScroll = () => bar.classList.toggle('scrolled', window.scrollY > 4);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  // Mobiler fryser sidan i bakgrunden. När den plockas fram igen hämtas
  // färska siffror om de i rutan hunnit bli gamla.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !state.loc) return;
    if (Date.now() - (state.fetched || 0) >= 6 * 3600 * 1000) refresh();
  });

  setInterval(() => { if (state.loc && document.visibilityState === 'visible') refresh(); }, 10 * 60 * 1000);

  const saved = load(STORE.loc, null);
  await setLocation(saved || { name: 'Stockholm', kommun: 'Stockholms kommun', lan: 'Stockholms län', country: 'Sverige', timezone: DEFAULT_TZ, lat: 59.3293, lon: 18.0686 }, { remember: !saved });
}

boot();
