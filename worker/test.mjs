import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import worker, { ForecastCache } from './index.mjs';

const origin = 'https://haxxel1337.github.io';
const endpoint = 'https://dashboard.workers.dev/forecast';
const hour = 3_600_000;

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sql = {
    exec(query, ...params) {
      const statement = db.prepare(query);
      const rows = statement.columns().length ? statement.all(...params) : [];
      if (!statement.columns().length) statement.run(...params);
      return { toArray: () => rows, one: () => rows[0] };
    },
  };
  const env = {};
  const cache = new ForecastCache({ storage: { sql } }, env);
  env.FORECAST_CACHE = {
    idFromName: (name) => name,
    get: () => ({ fetch: (url) => cache.fetch(new Request(url)) }),
  };
  return { env, sql };
}

function request(env, query = 'lat=58.071&lon=11.8181&source=yr', caller = origin) {
  return worker.fetch(new Request(`${endpoint}?${query}`, { headers: { Origin: caller } }), env);
}

test('validerar koordinater och tillåter bara listade källor och den egna webbplatsen', async (t) => {
  const { env } = setup(t);
  const upstream = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  assert.equal((await request(env, 'lat=91&lon=1&source=yr')).status, 400);
  assert.equal((await request(env, 'lat=0&lon=1&source=https%3A%2F%2Fexample.com')).status, 400);
  assert.equal((await request(env, 'lat=0&lon=1&source=smhi')).status, 404);
  assert.equal((await request(env, undefined, 'https://example.com')).status, 403);
  assert.equal(upstream.mock.callCount(), 0);
});

test('ger rätt CORS-svar för båda webbplatserna och matchar hela origin', async (t) => {
  const { env } = setup(t);
  const customOrigin = 'https://weather.haxxel.dev';
  env.SITE_ORIGINS = `${origin}, ${customOrigin}`;
  const upstream = t.mock.method(globalThis, 'fetch', async () => Response.json({ forecast: 1 }));

  for (const caller of [origin, customOrigin]) {
    const response = await request(env, undefined, caller);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), caller);
    assert.equal(response.headers.get('Vary'), 'Origin');
  }

  for (const caller of [`${customOrigin}.example.com`, `${customOrigin}/`, 'http://weather.haxxel.dev', 'null']) {
    const response = await request(env, undefined, caller);
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
  }
  assert.equal(upstream.mock.callCount(), 1);

  delete env.SITE_ORIGINS;
  env.SITE_ORIGIN = customOrigin;
  assert.equal((await request(env, undefined, customOrigin)).status, 200);
  assert.equal((await request(env)).status, 403);
});

test('delar pågående och cachade prognoser per källa och plats', async (t) => {
  const { env } = setup(t);
  let resolveUpstream;
  const upstream = t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => {
    resolveUpstream = resolve;
  }));
  const first = request(env);
  const second = request(env, 'lat=58.07046&lon=11.8181&source=yr');
  resolveUpstream(Response.json({ properties: { timeseries: [1] } }));
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(b.headers.get('Access-Control-Allow-Origin'), origin);
  assert.equal(a.headers.get('X-Weather-Fetched-At'), b.headers.get('X-Weather-Fetched-At'));
  assert.deepEqual(await b.json(), { properties: { timeseries: [1] } });
  assert.equal((await request(env)).status, 200);
  assert.equal(upstream.mock.callCount(), 1);
  assert.match(upstream.mock.calls[0].arguments[1].headers.get('User-Agent'), /github\.com\/haxxel1337/);
});

test('respekterar MET:s cachehuvuden och serverar märkta reservdata vid fel', async (t) => {
  const { env } = setup(t);
  const now = new Date('2026-11-29T00:15:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: now.getTime() });
  const modified = now.toUTCString();
  let called = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    called++;
    if (called === 1) return Response.json({ forecast: 1 }, {
      headers: { 'Last-Modified': modified, Expires: new Date(Date.now() + 7 * hour).toUTCString() },
    });
    assert.equal(options.headers.get('If-Modified-Since'), modified);
    return called === 2 ? new Response(null, { status: 304 }) : new Response(null, { status: 503 });
  });
  await request(env);
  t.mock.timers.tick(6 * hour);
  assert.equal((await request(env)).headers.get('X-Weather-Fetched-At'), now.toISOString());
  assert.equal(called, 1);
  t.mock.timers.tick(hour);
  const revalidated = await request(env);
  assert.deepEqual(await revalidated.json(), { forecast: 1 });
  assert.equal(revalidated.headers.get('X-Weather-Fetched-At'), '2026-11-29T07:15:00.000Z');
  t.mock.timers.tick(6 * hour);
  const stale = await request(env);
  assert.equal(stale.headers.get('X-Weather-Stale'), '1');
  assert.deepEqual(await stale.json(), { forecast: 1 });
  assert.equal(called, 3);
});

test('schemat värmer bara Stenungsund och Stockholm hämtas på begäran', async (t) => {
  const { env } = setup(t);
  const upstream = t.mock.method(globalThis, 'fetch', async () => Response.json({ forecast: 1 }));
  await worker.scheduled({ scheduledTime: Date.now() }, env);
  assert.equal(upstream.mock.callCount(), 5);
  assert.equal((await request(env)).status, 200);
  assert.equal(upstream.mock.callCount(), 5);
  assert.equal((await request(env, 'lat=59.3293&lon=18.0686&source=gfs')).status, 200);
  assert.equal(upstream.mock.callCount(), 6);
});
