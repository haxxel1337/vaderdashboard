const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FRESH_FOR = 6 * HOUR;
const MAX_STALE = 24 * HOUR;
const RETRY_AFTER_ERROR = 300;
const MAX_PUBLIC_CALLS_PER_DAY = 450;
const MAX_SCHEDULED_CALLS_PER_DAY = 200;
const MAX_SCHEDULED_PLACES = 8;
const MAX_BODY_LENGTH = 750_000;
const DEFAULT_ORIGIN = 'https://haxxel1337.github.io';
const MET_USER_AGENT = 'GlobalWeatherDashboard/1.0 https://github.com/haxxel1337/vaderdashboard';
const MODELS = {
  ecmwf: 'ecmwf_ifs025',
  gfs: 'ncep_gfs_global',
  icon: 'icon_global',
};
const SOURCES = [...Object.keys(MODELS), 'yr', 'smhi'];
const HOURLY_FIELDS = [
  'temperature_2m', 'relative_humidity_2m', 'precipitation', 'precipitation_probability',
  'weather_code', 'cloud_cover', 'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m',
].join(',');

function coordinates(lat, lon) {
  const decimal = /^-?\d{1,3}(?:\.\d{1,12})?$/;
  if (!decimal.test(lat) || !decimal.test(lon)) return null;
  const latitude = Number(lat);
  const longitude = Number(lon);
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;

  const rounded = (value) => (Math.round(value * 100) / 100).toFixed(2);
  const roundedLon = rounded(longitude);
  return { lat: rounded(latitude), lon: roundedLon === '180.00' ? '-180.00' : roundedLon };
}

function readPoint(url) {
  const { searchParams: params } = url;
  if (params.size !== 3) return null;
  const source = params.get('source');
  const place = coordinates(params.get('lat'), params.get('lon'));
  return SOURCES.includes(source) && place ? { ...place, source } : null;
}

function isInSmhiRegion({ lat, lon }) {
  return Number(lat) >= 49 && Number(lat) <= 74 && Number(lon) >= -19 && Number(lon) <= 55;
}

function providerUrl({ source, lat, lon }) {
  if (source === 'smhi') {
    return `https://opendata-download-metfcst.smhi.se/api/category/snow1g/version/1/geotype/point/lon/${lon}/lat/${lat}/data.json`;
  }
  if (source === 'yr') {
    return `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${lat}&lon=${lon}`;
  }
  const query = new URLSearchParams({
    latitude: lat,
    longitude: lon,
    hourly: HOURLY_FIELDS,
    models: MODELS[source],
    forecast_days: '10',
    wind_speed_unit: 'ms',
    timezone: 'UTC',
  });
  return `https://api.open-meteo.com/v1/forecast?${query}`;
}

function errorResponse(message, status, retryAfter) {
  const headers = { 'Cache-Control': 'no-store' };
  if (retryAfter) headers['Retry-After'] = String(retryAfter);
  return Response.json({ error: message }, { status, headers });
}

function forecastResponse(record, now) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Weather-Fetched-At': new Date(record.fetched).toISOString(),
  };
  if (record.fresh_until <= now) headers['X-Weather-Stale'] = '1';
  return new Response(record.payload, { headers });
}

function withCors(response, origin) {
  const headers = new Headers(response.headers);
  headers.set('Vary', 'Origin');
  headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  headers.set('Access-Control-Expose-Headers', 'X-Weather-Fetched-At, X-Weather-Stale, Retry-After');
  return new Response(response.body, { status: response.status, headers });
}

function cacheStub(env) {
  return env.FORECAST_CACHE.get(env.FORECAST_CACHE.idFromName('weather-v1'));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origins = (env.SITE_ORIGINS || env.SITE_ORIGIN || DEFAULT_ORIGIN)
      .split(',').map((origin) => origin.trim()).filter(Boolean);
    const requestedOrigin = request.headers.get('Origin');
    if (requestedOrigin !== null && !origins.includes(requestedOrigin)) {
      return errorResponse('Origin not allowed', 403);
    }
    const origin = requestedOrigin ?? origins[0] ?? DEFAULT_ORIGIN;
    if (url.pathname !== '/forecast') return withCors(errorResponse('Not found', 404), origin);
    if (request.method === 'OPTIONS') return withCors(new Response(null, { status: 204 }), origin);
    if (request.method !== 'GET') return withCors(errorResponse('Method not allowed', 405), origin);
    const point = readPoint(url);
    if (!point) return withCors(errorResponse('Expected source, lat and lon', 400), origin);
    if (point.source === 'smhi' && !isInSmhiRegion(point)) {
      return withCors(errorResponse('Source is outside this area', 404), origin);
    }

    try {
      const internalUrl = new URL('https://cache.internal/forecast');
      internalUrl.search = new URLSearchParams(point).toString();
      return withCors(await cacheStub(env).fetch(internalUrl.href), origin);
    } catch {
      return withCors(errorResponse('Forecast cache temporarily unavailable', 503, 60), origin);
    }
  },

  async scheduled(controller, env) {
    const url = new URL('https://cache.internal/warm');
    url.searchParams.set('time', String(controller.scheduledTime));
    const response = await cacheStub(env).fetch(url.href);
    if (!response.ok) throw new Error(`Scheduled forecast refresh failed: ${response.status}`);
  },
};

export class ForecastCache {
  constructor(ctx, env) {
    this.sql = ctx.storage.sql;
    this.env = env;
    this.pending = new Map();
    this.recentStartTimes = [];
    this.sql.exec(`CREATE TABLE IF NOT EXISTS forecasts (
      key TEXT PRIMARY KEY,
      payload TEXT,
      fetched INTEGER,
      modified TEXT,
      fresh_until INTEGER NOT NULL DEFAULT 0,
      provider_expires INTEGER NOT NULL DEFAULT 0,
      retry_until INTEGER NOT NULL DEFAULT 0,
      failure_status INTEGER
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS budgets (
      key TEXT PRIMARY KEY,
      used INTEGER NOT NULL,
      expires INTEGER NOT NULL
    )`);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/warm') {
      await this.warm(Number(url.searchParams.get('time')) || Date.now());
      return new Response(null, { status: 204 });
    }
    const point = readPoint(url);
    if (url.pathname !== '/forecast' || !point) return errorResponse('Not found', 404);
    const record = await this.load(point);
    const now = Date.now();
    if (record.payload && record.fetched > now - MAX_STALE) {
      return forecastResponse(record, now);
    }
    const status = record.failure_status || 503;
    const retryAfter = Math.max(0, Math.ceil(((record.retry_until || 0) - now) / 1000));
    return errorResponse(
      status === 404 ? 'Source is outside this area' : 'Forecast temporarily unavailable',
      status,
      status === 404 ? undefined : retryAfter,
    );
  }

  async warm(scheduledTime) {
    const now = Date.now();
    this.sql.exec('DELETE FROM forecasts WHERE coalesce(fetched, retry_until) < ?', now - MAX_STALE);
    this.sql.exec('DELETE FROM budgets WHERE expires <= ?', now);

    const places = new Map();
    for (const loc of String(this.env.WARM_LOCATIONS || '58.07046,11.81810;59.3293,18.0686').split(';')) {
      if (places.size >= MAX_SCHEDULED_PLACES) break;
      const [lat, lon, extra] = loc.trim().split(',').map((value) => value.trim());
      const place = extra === undefined && coordinates(lat, lon);
      if (place) places.set(`${place.lat},${place.lon}`, place);
    }

    let successes = 0;
    for (const place of places.values()) {
      const available = SOURCES.filter((source) => source !== 'smhi' || isInSmhiRegion(place));
      for (const source of available) {
        const now = Date.now();
        if (this.recentStartTimes.filter((start) => now - start < 1000).length >= 12) {
          await new Promise((resolve) => setTimeout(resolve, 1050));
        }
        const record = await this.load({ ...place, source }, scheduledTime);
        if (record.payload && record.fetched >= scheduledTime - 30 * 60_000) successes++;
      }
    }
    if (successes === 0) throw new Error('No scheduled forecast was refreshed');
  }

  load(point, scheduledTime) {
    const { source, lat, lon } = point;
    const key = `${source}:${lat},${lon}`;
    const current = this.sql.exec('SELECT * FROM forecasts WHERE key = ?', key).toArray()[0] ?? {};
    const now = Date.now();
    const warmMustRefresh = scheduledTime && current.fetched < scheduledTime - 30 * 60_000;
    if ((current.fresh_until > now && !warmMustRefresh) || current.retry_until > now ||
        current.provider_expires > now) {
      return current;
    }
    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;

    if (this.pending.size >= SOURCES.length || !this.reserveCall(now, Boolean(scheduledTime))) {
      return { ...current, failure_status: 429, retry_until: now + 60_000 };
    }

    const fetching = this.refresh(key, point, current).finally(() => this.pending.delete(key));
    this.pending.set(key, fetching);
    return fetching;
  }

  reserveCall(now, scheduled) {
    this.recentStartTimes = this.recentStartTimes.filter((start) => now - start < 1000);
    if (this.recentStartTimes.length >= 12) return false;
    const day = Math.floor(now / DAY);
    const budgetKey = `${scheduled ? 'scheduled' : 'public'}-${day}`;
    const limit = scheduled ? MAX_SCHEDULED_CALLS_PER_DAY : MAX_PUBLIC_CALLS_PER_DAY;
    const taken = this.sql.exec(`INSERT INTO budgets (key, used, expires) VALUES (?, 1, ?)
      ON CONFLICT (key) DO UPDATE SET used = used + 1 WHERE used < ? RETURNING used`,
    budgetKey, (day + 1) * DAY, limit).toArray().length > 0;
    if (taken) this.recentStartTimes.push(now);
    return taken;
  }

  async refresh(key, point, previous) {
    try {
      const headers = new Headers({ Accept: 'application/json' });
      if (point.source === 'yr') headers.set('User-Agent', MET_USER_AGENT);
      if (previous.modified) headers.set('If-Modified-Since', previous.modified);
      const response = await fetch(providerUrl(point), {
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });
      if (response.status === 304 && previous.payload) {
        return this.saveForecast(key, previous.payload, response, previous.modified);
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404 && point.source === 'smhi') {
          return this.saveFailure(key, 404, FRESH_FOR / 1000);
        }
        const wait = response.headers.get('Retry-After');
        const seconds = /^\d+$/.test(wait) ? Number(wait) : (Date.parse(wait) - Date.now()) / 1000;
        return this.saveFailure(key, response.status === 429 ? 429 : 503,
          Math.max(RETRY_AFTER_ERROR, Number.isFinite(seconds) ? Math.ceil(seconds) : 0));
      }
      if (!response.headers.get('Content-Type')?.includes('json') ||
          Number(response.headers.get('Content-Length')) > MAX_BODY_LENGTH) {
        await response.body?.cancel();
        return this.saveFailure(key, 502, RETRY_AFTER_ERROR);
      }
      const body = await response.text();
      if (body.length > MAX_BODY_LENGTH || !body.trimStart().startsWith('{')) {
        return this.saveFailure(key, 502, RETRY_AFTER_ERROR);
      }
      return this.saveForecast(key, body, response, null);
    } catch {
      return this.saveFailure(key, 503, RETRY_AFTER_ERROR);
    }
  }

  saveForecast(key, payload, response, priorModified) {
    const now = Date.now();
    const modified = response.headers.get('Last-Modified') || priorModified;
    const providerExpires = Date.parse(response.headers.get('Expires')) || 0;
    const freshUntil = Math.max(providerExpires, now + FRESH_FOR);
    return this.sql.exec(`INSERT OR REPLACE INTO forecasts
      (key, payload, fetched, modified, fresh_until, provider_expires)
      VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
    key, payload, now, modified, freshUntil, providerExpires).one();
  }

  saveFailure(key, status, seconds) {
    const retryUntil = Date.now() + seconds * 1000;
    return this.sql.exec(`INSERT INTO forecasts (key, retry_until, failure_status) VALUES (?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET retry_until = excluded.retry_until,
      failure_status = excluded.failure_status RETURNING *`,
    key, retryUntil, status).one();
  }
}
