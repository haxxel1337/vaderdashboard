import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const scripts = Object.fromEntries(['sources.js', 'app.js'].map((name) =>
  [name, readFileSync(new URL(name, import.meta.url), 'utf8')]));

function loadForecastSources(workerBase = '') {
  const requests = [];
  const cache = new Map();
  const navigator = { onLine: true };
  const context = vm.createContext({
    navigator, URL, URLSearchParams, AbortController, setTimeout, clearTimeout,
    document: { querySelector: () => ({ content: workerBase }) },
    localStorage: {
      get length() { return cache.size; },
      key: (i) => [...cache.keys()][i],
      getItem: (k) => cache.get(k),
      setItem: (k, v) => cache.set(k, v),
      removeItem: (k) => cache.delete(k),
    },
    fetch: async (address) => {
      const url = new URL(address);
      requests.push(url);
      if (url.hostname.startsWith('geocoding-')) {
        return { ok: true, json: async () => ({ results: [{
          name: 'Chicago', admin1: 'Illinois', country: 'USA', timezone: 'America/Chicago',
          latitude: 41.85, longitude: -87.65, feature_code: 'PPLA2',
        }] }) };
      }
      const isWorker = url.origin === workerBase;
      const source = url.searchParams.get('source');
      if (isWorker && source === 'yr') return { ok: false, status: 503 };
      if (isWorker || (url.hostname === 'api.open-meteo.com' && url.searchParams.get('models'))) {
        return { ok: true, headers: new Headers(isWorker ? {
          'X-Weather-Fetched-At': '2026-11-29T06:15:00.000Z',
          'X-Weather-Stale': source === 'icon' ? '1' : '0',
        } : {}), json: async () => ({ hourly: {
          time: ['2026-11-29T09:00', '2026-11-29T10:00', '2026-11-29T11:00'],
          temperature_2m: [3, 4, null], precipitation: [1, 0, null],
        } }) };
      }
      return { ok: false, status: 503 };
    },
  });
  vm.runInContext(scripts['sources.js'], context);
  return { sources: vm.runInContext('Sources', context), requests, navigator };
}

test('söker globalt, skiljer orter med land och läser koordinater', async () => {
  const { sources, requests } = loadForecastSources();
  const [city] = await sources.searchPlaces('Chicago');
  assert.equal(city.country, 'USA');
  assert.equal(city.timezone, 'America/Chicago');
  assert.equal(requests[0].searchParams.has('countryCode'), false);
  const [point] = await sources.searchPlaces('27.7172, 85.324');
  assert.equal(point.lat, 27.7172);
  assert.equal(point.lon, 85.324);
  assert.equal((await sources.searchPlaces('91, 0')).length, 0);
});

test('hämtar globala modeller i Chicago, återanvänder cachen och klarar bortfall', async () => {
  const { sources, requests } = loadForecastSources();
  const forecast = await sources.loadAll(41.85, -87.65);
  assert.deepEqual(Array.from(forecast.sources, (x) => x.id), ['ecmwf', 'gfs', 'icon']);
  assert.equal(requests.some((url) => url.hostname.includes('smhi')), false);
  assert.match(forecast.errors.yr, /503/);
  assert.equal(forecast.sources[0].hours[0].rate, 0);
  assert.equal(forecast.sources[0].hours[1].rate, null);
  const cached = await sources.loadAll(41.85, -87.65);
  assert.equal(cached.generated, forecast.generated);
  assert.equal(requests.filter((url) => url.hostname === 'api.open-meteo.com').length, 3);
});

test('använder Workerns tidsstämpel och markerar äldre prognoser', async () => {
  const workerBase = 'https://weather.example';
  const { sources, requests } = loadForecastSources(workerBase);
  const forecast = await sources.loadAll(41.85, -87.65);
  assert.equal(forecast.generated, '2026-11-29T06:15:00.000Z');
  assert.equal(forecast.sources.find((source) => source.id === 'icon').stale, true);
  assert.equal(forecast.sources.find((source) => source.id === 'gfs').stale, false);
  assert.match(forecast.errors.yr, /503/);
  assert.equal(requests.length, 4);
  assert.ok(requests.every((url) => url.origin === workerBase));
});

test('räknar lokala dygn över sommartid och kvartstidszoner', () => {
  const context = vm.createContext({ window: { matchMedia: () => ({ matches: false }) } });
  vm.runInContext(scripts['app.js'].replace(/\bboot\(\);\s*$/, ''), context);
  const run = (code) => vm.runInContext(code, context);
  assert.equal(run("useTimezone('Europe/Stockholm'); (localMidnight('2026-03-30') - localMidnight('2026-03-29')) / 36e5"), 23);
  assert.equal(run("useTimezone('America/Chicago'); (localMidnight('2026-11-02') - localMidnight('2026-11-01')) / 36e5"), 25);
  assert.equal(run("useTimezone('Asia/Kathmandu'); timeFmt.format(new Date('2026-11-29T09:00Z'))"), '14:45');
  assert.equal(run("tzOffsetStr(new Date('2026-11-29T09:00:31Z'))"), '+05:45');
  assert.equal(run("combine([{ temp: 4 }]).agreement"), null);
  assert.equal(run("median(consensusValues({ ecmwf: 1, gfs: 4, icon: 5, yr: 20 }))"), 4);
});

test('visar tidigare hämtad prognos offline och gör inga nätanrop', async () => {
  const { sources, requests, navigator } = loadForecastSources();
  const online = await sources.loadAll(41.85, -87.65);
  const requestCount = requests.length;
  navigator.onLine = false;
  const offline = await sources.loadAll(41.85, -87.65, { force: true });
  assert.equal(offline.generated, online.generated);
  assert.ok(offline.sources.every((source) => source.stale));
  await assert.rejects(sources.loadAll(35.68, 139.76), /Ingen sparad prognos/);
  assert.equal(requests.length, requestCount);
});

for (const scope of ['https://weather.haxxel.dev/', 'https://haxxel1337.github.io/vaderdashboard/']) {
  test(`service workern öppnar den cachade appen offline på ${scope}`, async () => {
    const script = readFileSync(new URL('service-worker.js', import.meta.url), 'utf8');
    const handlers = new Map();
    const entries = new Map();
    const index = new URL('index.html', scope).href;
    const cache = {
      addAll: async (requests) => {
        for (const request of requests) entries.set(request.url, new Response(request.url));
      },
      match: async (key) => entries.get(key),
    };
    vm.runInNewContext(script, {
      URL, Request, Response,
      self: { registration: { scope }, addEventListener: (name, handler) => handlers.set(name, handler) },
      caches: { open: async () => cache },
      fetch: async () => { throw new Error('offline'); },
    });

    let installed;
    handlers.get('install')({ waitUntil: (promise) => { installed = promise; } });
    await installed;
    assert.ok(entries.has(index));
    assert.ok(entries.has(new URL('manifest.json', scope).href));

    let result;
    const send = (url, mode) => {
      handlers.get('fetch')({
        request: { url, method: 'GET', mode },
        respondWith: (promise) => { result = promise; },
      });
    };
    send('https://api.open-meteo.com/v1/forecast', 'cors');
    assert.equal(result, undefined);
    send(scope, 'navigate');
    assert.equal(await (await result).text(), index);
  });
}
