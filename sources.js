/* Väderkällor – hämtar och normaliserar SMHI, Yr och ECMWF direkt i webbläsaren.
 *
 * Alla tre API:erna tillåter anrop från webbläsare, så sidan behöver ingen
 * serverdel. Svaren cachas i 15 minuter per plats för att inte belasta
 * källorna i onödan – särskilt MET Norway, vars villkor ber om måttlig trafik.
 *
 * Normaliserad form per timme:
 *   { time, temp, wind, gust, dir, rate, pop, humidity, cloud, symbol }
 *   rate = nederbörd i mm/h som gäller framåt från tidpunkten
 *   pop  = sannolikhet för nederbörd i procent, null om källan saknar den
 */

const Sources = (() => {
  'use strict';

  const CACHE_TTL = 6 * 3600 * 1000;
  const workerBase = (typeof document === 'undefined' ? '' :
    document.querySelector('meta[name="weather-worker"]')?.content || '').replace(/\/$/, '');
  const FORECAST_TTL = workerBase ? 10 * 60 * 1000 : CACHE_TTL;
  const MAX_LOCAL_FORECAST_AGE = 24 * 3600 * 1000;
  const GEO_TTL = 30 * 24 * 3600 * 1000;   // koordinater för en ort ändras inte
  const hourKey = (iso) => new Date(iso).toISOString().slice(0, 13) + ':00:00Z';

  /* ---------- cache ---------- */

  function cacheGet(key, ttl = CACHE_TTL) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const { t, v } = JSON.parse(raw);
      return Date.now() - t < ttl ? v : null;
    } catch { return null; }
  }
  function cacheSet(key, value) {
    try { localStorage.setItem(key, JSON.stringify({ t: Date.now(), v: value })); } catch { /* fullt eller privat läge */ }
  }
  // Gamla cacheposter rensas vid start – annars växer localStorage sakta
  // med varje sökt ort och plats tills webbläsaren sätter stopp.
  try {
    const now = Date.now();
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k || (!k.startsWith('vd.cache.') && !k.startsWith('vd.geo'))) continue;
      try {
        const { t } = JSON.parse(localStorage.getItem(k));
        const gransen = k.startsWith('vd.geo') ? GEO_TTL : 24 * 3600e3;
        if (now - t > gransen) localStorage.removeItem(k);
      } catch { localStorage.removeItem(k); }
    }
  } catch { /* privat läge */ }

  async function cached(key, producer, ttl) {
    const hit = cacheGet(key, ttl);
    if (hit) return hit;
    const value = await producer();
    cacheSet(key, value);
    return value;
  }

  async function getJson(url, timeout = 12000, includeForecastMetadata = false) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} från ${new URL(url).host}`), { status: res.status });
      const raw = await res.json();
      if (!includeForecastMetadata) return raw;
      const remoteTime = res.headers?.get('X-Weather-Fetched-At');
      return {
        raw,
        fetchedAt: Number.isFinite(Date.parse(remoteTime)) ? remoteTime : new Date().toISOString(),
        stale: res.headers?.get('X-Weather-Stale') === '1',
      };
    } finally { clearTimeout(timer); }
  }

  function getForecast(url, source, lat, lon) {
    if (!workerBase) return getJson(url, 12000, true);
    const query = new URLSearchParams({ source, lat: lat.toFixed(4), lon: lon.toFixed(4) });
    return getJson(`${workerBase}/forecast?${query}`, 14000, true);
  }

  /* ---------- symboler ---------- */

  // SMHI:s symbol_code följer Wsymb2-skalan 1–27.
  const SMHI_SYMBOL = {
    1: 'clear', 2: 'fair', 3: 'partlycloudy', 4: 'partlycloudy', 5: 'cloudy', 6: 'cloudy',
    7: 'fog', 8: 'drizzle', 9: 'rain', 10: 'heavyrain', 11: 'thunder',
    12: 'sleet', 13: 'sleet', 14: 'sleet', 15: 'snow', 16: 'snow', 17: 'heavysnow',
    18: 'drizzle', 19: 'rain', 20: 'heavyrain', 21: 'thunder',
    22: 'sleet', 23: 'sleet', 24: 'sleet', 25: 'snow', 26: 'snow', 27: 'heavysnow',
  };

  function metSymbol(code) {
    if (!code) return null;
    const c = String(code).replace(/_(day|night|polartwilight)$/, '');
    if (c === 'clearsky') return 'clear';
    if (c === 'fair') return 'fair';
    if (c === 'partlycloudy') return 'partlycloudy';
    if (c === 'cloudy') return 'cloudy';
    if (c === 'fog') return 'fog';
    if (c.includes('thunder')) return 'thunder';
    if (c.includes('sleet')) return 'sleet';
    if (c.includes('snow')) return c.startsWith('heavy') ? 'heavysnow' : 'snow';
    if (c.startsWith('heavyrain')) return 'heavyrain';
    if (c.startsWith('lightrain')) return 'drizzle';
    if (c.includes('rain')) return 'rain';
    return 'cloudy';
  }

  function wmoSymbol(code) {
    const c = Number(code);
    if (c === 0) return 'clear';
    if (c === 1) return 'fair';
    if (c === 2) return 'partlycloudy';
    if (c === 3) return 'cloudy';
    if (c === 45 || c === 48) return 'fog';
    if (c >= 51 && c <= 57) return 'drizzle';
    if (c === 61 || c === 63 || c === 80 || c === 81) return 'rain';
    if (c === 65 || c === 82) return 'heavyrain';
    if (c === 66 || c === 67) return 'sleet';
    if (c === 71 || c === 73 || c === 85) return 'snow';
    if (c === 75 || c === 77 || c === 86) return 'heavysnow';
    if (c >= 95) return 'thunder';
    return 'cloudy';
  }

  /* ---------- SMHI ---------- */

  // SNOW1g v1. Intervallparametrar (nederbörd, sannolikhet) gäller tiden FRAM
  // till entryts tidpunkt, medan sidan räknar framåt – därför flyttas de ett
  // steg bakåt så att varje timme bär nederbörden som komma skall.
  async function smhi(lat, lon) {
    const url = 'https://opendata-download-metfcst.smhi.se/api/category/snow1g/version/1' +
      `/geotype/point/lon/${Number(lon).toFixed(6)}/lat/${Number(lat).toFixed(6)}/data.json`;
    const { raw, fetchedAt, stale } = await getForecast(url, 'smhi', lat, lon);
    const series = raw.timeSeries || [];
    if (!series.length) throw new Error('SMHI: tom tidsserie');

    const rows = series.map((e) => {
      const d = e.data || {};
      const start = e.intervalParametersStartTime ? Date.parse(e.intervalParametersStartTime) : null;
      const span = start ? Math.max((Date.parse(e.time) - start) / 36e5, 1) : 1;
      return {
        time: hourKey(e.time),
        temp: d.air_temperature ?? null,
        wind: d.wind_speed ?? null,
        gust: d.wind_speed_of_gust ?? null,
        dir: d.wind_from_direction ?? null,
        humidity: d.relative_humidity ?? null,
        cloud: d.cloud_area_fraction === undefined ? null : d.cloud_area_fraction * 12.5, // oktas
        symbol: SMHI_SYMBOL[Math.round(d.symbol_code)] || null,
        _amount: d.precipitation_amount_mean ?? null,
        _span: span,
        _pop: d.probability_of_precipitation ?? null,
      };
    });

    rows.forEach((row, i) => {
      const next = rows[i + 1];
      row.rate = next && next._amount !== null ? next._amount / next._span : null;
      row.pop = next ? next._pop : null;
    });

    return { id: 'smhi', name: 'SMHI', model: 'SNOW1g v1', updated: raw.referenceTime || raw.createdTime || null, fetchedAt, stale, hours: rows };
  }

  /* ---------- Yr / MET Norway ---------- */

  async function yr(lat, lon) {
    const url = 'https://api.met.no/weatherapi/locationforecast/2.0/compact' +
      `?lat=${Number(lat).toFixed(4)}&lon=${Number(lon).toFixed(4)}`;
    const { raw, fetchedAt, stale } = await getForecast(url, 'yr', lat, lon);
    const series = raw?.properties?.timeseries || [];
    if (!series.length) throw new Error('Yr: tom tidsserie');

    const rows = series.map((e) => {
      const d = e.data || {};
      const inst = d.instant?.details || {};
      const block = d.next_1_hours || d.next_6_hours || d.next_12_hours;
      const span = d.next_1_hours ? 1 : d.next_6_hours ? 6 : 12;
      const amount = block?.details?.precipitation_amount;
      return {
        time: hourKey(e.time),
        temp: inst.air_temperature ?? null,
        wind: inst.wind_speed ?? null,
        gust: inst.wind_speed_of_gust ?? null,
        dir: inst.wind_from_direction ?? null,
        humidity: inst.relative_humidity ?? null,
        cloud: inst.cloud_area_fraction ?? null,
        symbol: metSymbol(block?.summary?.symbol_code),
        rate: typeof amount === 'number' ? amount / span : null,
        pop: block?.details?.probability_of_precipitation ?? null,
      };
    });

    return { id: 'yr', name: 'Yr', model: 'MET Norway', updated: raw?.properties?.meta?.updated_at || null, fetchedAt, stale, hours: rows };
  }

  /* ---------- ECMWF via Open-Meteo ---------- */

  // Open-Meteo anger nederbörd som summan för timmen FÖRE tidsstämpeln,
  // så samma bakåtflytt görs här som för SMHI.
  async function openMeteo(lat, lon, { id, name, model }) {
    const url = 'https://api.open-meteo.com/v1/forecast' +
      `?latitude=${Number(lat).toFixed(4)}&longitude=${Number(lon).toFixed(4)}` +
      '&hourly=temperature_2m,relative_humidity_2m,precipitation,precipitation_probability,' +
      'weather_code,cloud_cover,wind_speed_10m,wind_direction_10m,wind_gusts_10m' +
      `&models=${model}&wind_speed_unit=ms&forecast_days=10&timezone=UTC`;
    const { raw, fetchedAt, stale } = await getForecast(url, id, lat, lon);
    const h = raw.hourly;
    if (!h || !h.time) throw new Error(`${name}: tomt svar`);

    const rows = h.time.map((t, i) => ({
      time: hourKey(t.endsWith('Z') ? t : `${t}Z`),
      temp: h.temperature_2m?.[i] ?? null,
      wind: h.wind_speed_10m?.[i] ?? null,
      gust: h.wind_gusts_10m?.[i] ?? null,
      dir: h.wind_direction_10m?.[i] ?? null,
      humidity: h.relative_humidity_2m?.[i] ?? null,
      cloud: h.cloud_cover?.[i] ?? null,
      symbol: h.weather_code?.[i] === undefined || h.weather_code[i] === null ? null : wmoSymbol(h.weather_code[i]),
      _amount: h.precipitation?.[i] ?? null,
      _pop: h.precipitation_probability?.[i] ?? null,
    }));

    rows.forEach((row, i) => {
      const next = rows[i + 1];
      row.rate = next && next._amount !== null ? next._amount : null;
      row.pop = next ? next._pop : null;
    });

    return { id, name, model: `${name} via Open-Meteo`, updated: null, fetchedAt, stale, hours: rows };
  }

  /* ---------- publikt ---------- */

  const KEY = (id, lat, lon) => `vd.cache.global.${workerBase || 'direct'}.${id}.${lat.toFixed(4)},${lon.toFixed(4)}`;
  const globalModels = [
    { id: 'ecmwf', name: 'ECMWF IFS', model: 'ecmwf_ifs025' },
    { id: 'gfs', name: 'NOAA GFS', model: 'ncep_gfs_global' },
    { id: 'icon', name: 'DWD ICON', model: 'icon_global' },
  ];

  async function loadAll(lat, lon, { force = false } = {}) {
    async function loadSource(id, fetchSource) {
      const key = KEY(id, lat, lon);
      const offline = globalThis.navigator?.onLine === false;
      const fresh = !offline && !force && cacheGet(key, FORECAST_TTL);
      if (fresh) return fresh;

      const previous = cacheGet(key, MAX_LOCAL_FORECAST_AGE);
      const canUsePrevious = previous && Date.now() - Date.parse(previous.fetchedAt) < MAX_LOCAL_FORECAST_AGE;
      if (offline) {
        if (canUsePrevious) return { ...previous, stale: true };
        throw Object.assign(new Error('Ingen sparad prognos'), { status: id === 'smhi' ? 404 : undefined });
      }
      try {
        const value = await fetchSource();
        cacheSet(key, value);
        return value;
      } catch (err) {
        if (canUsePrevious && err.status !== 404) return { ...previous, stale: true };
        throw err;
      }
    }
    const jobs = globalModels.map((model) => [model.id, () => openMeteo(lat, lon, model)]);
    jobs.push(['yr', () => yr(lat, lon)]);
    // Grov gräns kring SNOW-området. SMHI avgör täckningen nära kanterna.
    if (lat >= 49 && lat <= 74 && lon >= -19 && lon <= 55) jobs.unshift(['smhi', () => smhi(lat, lon)]);
    const settled = await Promise.allSettled(
      jobs.map(([id, fn]) => loadSource(id, fn))
    );

    const sources = [];
    const errors = {};
    settled.forEach((res, i) => {
      const id = jobs[i][0];
      if (res.status === 'fulfilled') sources.push(withSpans(res.value));
      else if (id !== 'smhi' || res.reason?.status !== 404) errors[id] = String(res.reason && res.reason.message ? res.reason.message : res.reason);
    });

    if (!sources.length) throw new Error(globalThis.navigator?.onLine === false
      ? 'Ingen sparad prognos för platsen. Anslut till internet för att hämta vädret.'
      : Object.values(errors).join(' · ') || 'Ingen källa svarade');
    return { lat, lon, generated: sources.map((s) => s.fetchedAt).sort().at(-1), sources, errors };
  }

  // Prognoserna glesnar med tiden; varje punkt får bära hur många timmar den
  // täcker så att dygnssummor blir rätt.
  function withSpans(source) {
    const hours = source.hours
      .filter((h) => h && h.time && typeof h.temp === 'number')
      .sort((a, b) => a.time.localeCompare(b.time));
    // Tidsstämpeln tolkas en gång här i stället för vid varje uppslag –
    // sammanvägningen slår upp 240 timmar i tre källor med binärsökning.
    for (const h of hours) h.t = Date.parse(h.time);
    for (let i = 0; i < hours.length; i++) {
      const next = hours[i + 1];
      const span = next ? (next.t - hours[i].t) / 36e5 : 1;
      hours[i].span = Math.min(Math.max(span, 1), 12);
    }
    return { ...source, hours };
  }

  // Geokodningen svarar med GeoNames-koder som skiljer en tätort från ett
  // flygfält eller en sjö. Utan dem ser två helt olika platser likadana ut i
  // träfflistan – "Sollefteå" tätort och "Solleftea" flygfält ligger nästan
  // tre mil isär men såg identiska ut.
  const PLACE_TYPE = {
    PPLC: 'Huvudstad',
    PPLA: 'Tätort', PPLA2: 'Tätort', PPLA3: 'Tätort', PPLA4: 'Tätort',
    PPL: 'Ort', PPLF: 'By', PPLL: 'Småort', PPLX: 'Stadsdel', PPLS: 'Ort',
    ADM1: 'Län', ADM2: 'Kommun', ADM3: 'Kommundel', ADM4: 'Område', ADMD: 'Område',
    AIRP: 'Flygplats', AIRF: 'Flygfält', AIRB: 'Flygbas',
    ISL: 'Ö', ISLS: 'Öar', MT: 'Berg', PK: 'Topp', HLL: 'Kulle', VAL: 'Dal',
    LK: 'Sjö', LKS: 'Sjöar', STM: 'Vattendrag', BAY: 'Vik', CAPE: 'Udde',
    RSTN: 'Järnvägsstation', HTL: 'Hotell', SKI: 'Skidanläggning',
    FRM: 'Gård', FRST: 'Skog', PRK: 'Park', RESN: 'Naturreservat',
  };
  const placeType = (code) => PLACE_TYPE[code] ||
    (code && code.startsWith('PPL') ? 'Ort' : code && code.startsWith('ADM') ? 'Område' : null);

  const bare = (t) => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

  async function locationTimezone(lat, lon) {
    const key = `vd.geo.timezone.${lat.toFixed(4)},${lon.toFixed(4)}`;
    try {
      return await cached(key, async () => {
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m&forecast_days=1&timezone=auto`;
        return (await getJson(url, 5000)).timezone;
      }, GEO_TTL);
    } catch { return null; }
  }

  async function searchPlaces(q) {
    const coordinates = q.match(/^([+-]?\d+(?:\.\d+)?)\s*[,;]\s*([+-]?\d+(?:\.\d+)?)$/);
    if (coordinates) {
      const lat = Number(coordinates[1]), lon = Number(coordinates[2]);
      if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return [];
      return [{ name: `${lat}, ${lon}`, lat, lon, typ: 'Koordinater' }];
    }
    const url = 'https://geocoding-api.open-meteo.com/v1/search' +
      `?name=${encodeURIComponent(q)}&count=12&language=sv&format=json`;
    const raw = await cached(`vd.geo.global.${q.toLowerCase()}`, () => getJson(url, 8000), GEO_TTL);

    const alla = (raw.results || []).map((r) => ({
      name: r.name,
      country: r.country || r.country_code,
      timezone: r.timezone,
      kommun: r.admin2 || r.admin3 || null,
      lan: r.admin1 || null,
      lat: r.latitude,
      lon: r.longitude,
      typ: placeType(r.feature_code),
      folk: r.population || 0,
      ort: !r.feature_code || r.feature_code.startsWith('PPL'),
    }));

    // Samma namn på i stort sett samma punkt är en dubblett, oftast en
    // stavning utan svenska tecken. Ligger de isär är det två platser.
    const unika = alla.filter((r, i) => !alla.slice(0, i).some((f) =>
      bare(f.name) === bare(r.name) &&
      Math.abs(f.lat - r.lat) < 0.02 &&
      Math.abs(f.lon - r.lon) * Math.cos(r.lat * Math.PI / 180) < 0.02));

    // Orter först – man söker sällan efter ett berg. Inbördes ordning behålls.
    return [...unika.filter((r) => r.ort), ...unika.filter((r) => !r.ort)];
  }

  async function reverseGeocode(lat, lon) {
    try {
      const url = 'https://api.bigdatacloud.net/data/reverse-geocode-client' +
        `?latitude=${lat}&longitude=${lon}&localityLanguage=sv`;
      const raw = await getJson(url, 8000);
      return {
        name: raw.city || raw.locality || raw.principalSubdivision || 'Min position',
        kommun: raw.localityInfo?.administrative?.find((a) => a.adminLevel === 7)?.name || raw.city || null,
        lan: raw.principalSubdivision || null,
        country: raw.countryName || raw.countryCode,
      };
    } catch {
      return { name: 'Min position', kommun: null, lan: null };
    }
  }

  /* ---------- Sol och måne ---------- */

  // MET Norways sunrise-API ger sol- och måntider samt månfas för ett dygn.
  // Ett svar per ort och dygn räcker, så det cachas ett helt dygn. Vid
  // midnattssol eller polarnatt är upp- och nedgång null; då säger
  // solarmidnight/solarnoon.visible vilket av de två som råder.
  // Månfasen är grader 0–360: 0 nymåne, 90 första kvarteret, 180 fullmåne.
  async function sunMoon(lat, lon, date, offset) {
    if (globalThis.navigator?.onLine === false) return null;
    const key = `vd.cache.sun.${date}.${lat.toFixed(3)},${lon.toFixed(3)}`;
    return cached(key, async () => {
      const q = `?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}&date=${date}&offset=${encodeURIComponent(offset)}`;
      const base = 'https://api.met.no/weatherapi/sunrise/3.0/';
      const [sun, moon] = await Promise.all([getJson(base + 'sun' + q, 8000), getJson(base + 'moon' + q, 8000)]);
      const s = sun.properties || {}, m = moon.properties || {};
      const t = (o) => (o && o.time ? o.time : null);
      return {
        sunrise: t(s.sunrise), sunset: t(s.sunset),
        midnightSun: !t(s.sunrise) && !!s.solarmidnight?.visible,
        polarNight: !t(s.sunrise) && s.solarnoon && s.solarnoon.visible === false,
        moonrise: t(m.moonrise), moonset: t(m.moonset),
        phase: typeof m.moonphase === 'number' ? m.moonphase / 360 : null,
      };
    }, 24 * 3600e3);
  }

  return { loadAll, locationTimezone, searchPlaces, reverseGeocode, sunMoon };
})();
