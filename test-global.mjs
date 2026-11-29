import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const scripts = Object.fromEntries(['sources.js', 'app.js'].map((name) =>
  [name, readFileSync(new URL(name, import.meta.url), 'utf8')]));

function loadForecastSources(workerBase = '') {
  const requests = [];
  const cache = new Map();
  const context = vm.createContext({
    URL, URLSearchParams, AbortController, setTimeout, clearTimeout,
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
  return { sources: vm.runInContext('Sources', context), requests };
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
