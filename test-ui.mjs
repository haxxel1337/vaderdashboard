/** Renderar dashboarden i headless Chromium mot stubbade API-svar i källornas
 *  riktiga format, och rapporterar renderingsfel. */
import { chromium } from 'playwright';

const base = process.env.BASE || 'http://localhost:8788';
const H = 240;
const t0 = new Date(); t0.setUTCMinutes(0, 0, 0);
const iso = (i, step = 1) => new Date(t0.getTime() + i * step * 36e5).toISOString().slice(0, 19) + 'Z';
const wave = (i, off) => 9 + Math.sin((i - 4) / 24 * 2 * Math.PI) * 5 + Math.sin(i / 40) * 3 + off;

// SMHI SNOW1g v1: timvis första dygnet, därefter tretimmars, med
// intervallparametrar som gäller bakåt.
function smhiBody() {
  const timeSeries = [];
  let i = 0, hour = 0;
  while (hour < H) {
    const span = hour < 24 ? 1 : 3;
    timeSeries.push({
      time: iso(hour),
      intervalParametersStartTime: iso(hour - span),
      data: {
        air_temperature: +wave(hour, 0).toFixed(1),
        wind_from_direction: 180, wind_speed: 3.2, wind_speed_of_gust: 6.4,
        relative_humidity: 70, cloud_area_fraction: (i % 9),
        symbol_code: [1, 2, 3, 4, 6, 8, 18, 19][i % 8],
        precipitation_amount_mean: i % 5 === 0 ? 0.6 : 0,
        probability_of_precipitation: (i * 7) % 100,
      },
    });
    hour += span; i++;
  }
  return { createdTime: iso(0), referenceTime: iso(0), geometry: { type: 'Point', coordinates: [18.07, 59.33] }, timeSeries };
}

// MET locationforecast 2.0 compact.
function yrBody() {
  const timeseries = [];
  let hour = 0, i = 0;
  while (hour < H) {
    const span = hour < 48 ? 1 : 6;
    const block = {
      summary: { symbol_code: ['clearsky_day', 'partlycloudy_day', 'cloudy', 'lightrain', 'rain'][i % 5] },
      details: { precipitation_amount: i % 4 === 0 ? 0.4 : 0, probability_of_precipitation: (i * 11) % 100 },
    };
    timeseries.push({
      time: iso(hour),
      data: {
        instant: { details: { air_temperature: +wave(hour, 1.2).toFixed(1), wind_speed: 4.1, wind_speed_of_gust: 7.5, wind_from_direction: 200, relative_humidity: 66, cloud_area_fraction: 40 } },
        [span === 1 ? 'next_1_hours' : 'next_6_hours']: block,
      },
    });
    hour += span; i++;
  }
  return { type: 'Feature', properties: { meta: { updated_at: iso(0) }, timeseries } };
}

// MET sunrise 3.0 – registreras efter den allmänna met.no-regeln så att den
// vinner (Playwright provar senast registrerade först).
const day = new Date().toISOString().slice(0, 10);
function sunriseRoute(r) {
  const url = r.request().url();
  const body = url.includes('/moon')
    ? { properties: { body: 'Moon', moonrise: { time: `${day}T03:08+02:00` }, moonset: { time: `${day}T18:59+02:00` }, moonphase: 331.48 } }
    : { properties: { body: 'Sun', sunrise: { time: `${day}T05:56+02:00` }, sunset: { time: `${day}T19:21+02:00` }, solarnoon: { visible: true }, solarmidnight: { visible: false } } };
  return r.fulfill(json(body));
}

// Open-Meteo, timvis hela vägen.
function ecmwfBody() {
  const time = [], temperature_2m = [], precipitation = [], precipitation_probability = [],
    weather_code = [], cloud_cover = [], wind_speed_10m = [], wind_direction_10m = [], wind_gusts_10m = [], relative_humidity_2m = [];
  for (let i = 0; i < H; i++) {
    time.push(iso(i).slice(0, 16));
    temperature_2m.push(+wave(i, -0.8).toFixed(1));
    precipitation.push(i % 6 === 0 ? 0.5 : 0);
    precipitation_probability.push((i * 5) % 100);
    weather_code.push([0, 1, 2, 3, 61, 80][i % 6]);
    cloud_cover.push(55); wind_speed_10m.push(3.6); wind_direction_10m.push(210);
    wind_gusts_10m.push(6.9); relative_humidity_2m.push(72);
  }
  return { hourly: { time, temperature_2m, precipitation, precipitation_probability, weather_code, cloud_cover, wind_speed_10m, wind_direction_10m, wind_gusts_10m, relative_humidity_2m } };
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const ctx = await browser.newContext({ viewport: { width: 1180, height: 1400 } });

const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
await ctx.route('**opendata-download-metfcst.smhi.se/**', (r) => r.fulfill(json(smhiBody())));
await ctx.route('**api.met.no/**', (r) => r.fulfill(json(yrBody())));
await ctx.route('**api.open-meteo.com/**', (r) => r.fulfill(json(ecmwfBody())));
await ctx.route('**api.met.no/weatherapi/sunrise/**', sunriseRoute);
const geoSvar = {
  results: [
    { name: 'Sundsvall', feature_code: 'PPLA', admin1: 'Västernorrlands län', admin2: 'Sundsvalls kommun', latitude: 62.39, longitude: 17.31, population: 58807 },
    // Samma punkt, stavad utan svenska tecken – ska sorteras bort
    { name: 'Sundsvall', feature_code: 'PPLA', admin1: 'Västernorrlands län', admin2: 'Sundsvalls kommun', latitude: 62.3905, longitude: 17.3105, population: 58807 },
    // Flygplats tre mil bort – helt annan plats, ska vara kvar och märkas
    { name: 'Sundsvall', feature_code: 'AIRP', admin1: 'Västernorrlands län', admin2: 'Timrå kommun', latitude: 62.53, longitude: 17.44 },
    { name: 'Sundsvalls kommun', feature_code: 'ADM2', admin1: 'Västernorrlands län', latitude: 62.5, longitude: 16.9 },
  ],
};
await ctx.route('**geocoding-api.open-meteo.com/**', (r) => r.fulfill(json(geoSvar)));

const page = await ctx.newPage();
const problems = [];
page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));

await page.goto(base, { waitUntil: 'networkidle' });
await page.waitForTimeout(900);

console.log(JSON.stringify(await page.evaluate(() => ({
  temp: document.getElementById('nowTemp').textContent,
  desc: document.getElementById('nowDesc').textContent,
  metrics: [...document.getElementById('nowMetrics').children].map((e) => e.textContent),
  sources: [...document.getElementById('sourceRows').children].map((e) => e.textContent.replace(/\s+/g, ' ').trim()),
  agree: document.getElementById('agreePct').textContent,
  errors: document.getElementById('srcErrors').textContent,
  chartNodes: document.getElementById('chart48').childElementCount,
  days: document.getElementById('days').children.length,
  tableRows: document.querySelectorAll('#hourTable tbody tr').length,
  meta: document.getElementById('meta').textContent,
  overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
})), null, 1));

// Sol och måne: MET:s tider ska ha ersatt reserven, månfasen namnges,
// och den lokala beräkningen ska klara midnattssol och polarnatt
console.log('sol/mane:', JSON.stringify(await page.evaluate(() => ({
  rad: [...document.querySelectorAll('#sunMoon .sm')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()),
  manskiva: !!document.querySelector('#sunMoon .moon-lit'),
  kiruna: { juni: sunTimes('2026-06-21', 67.85, 20.22).midnightSun, dec: sunTimes('2026-12-21', 67.85, 20.22).polarNight },
  sthlmJuni: sunTimes('2026-06-21', 59.33, 18.07).minutes,
  dygnSol: document.querySelector('#days .d-sun')?.textContent.trim(),
}))));

// Sökningen ska byta plats och spara den
await page.fill('#q', 'Sundsvall');
await page.waitForTimeout(600);
await page.click('#results button');
await page.waitForTimeout(900);
console.log('efter sökning:', await page.evaluate(() => document.getElementById('place').textContent));

// Träfflistan ska skilja tätort, flygplats och kommun åt, och tappa dubbletten
await page.fill('#q', 'Sundsvall');
await page.waitForTimeout(700);
console.log('traffar:', JSON.stringify(await page.evaluate(() =>
  [...document.querySelectorAll('#results button')].map((b) => ({
    namn: b.querySelector('.r-name')?.textContent,
    typ: b.querySelector('.r-typ')?.textContent || null,
    rad2: b.querySelector('small')?.textContent,
  })))));
await page.press('#q', 'Escape');

await page.click('#openTable');
await page.waitForTimeout(400);
console.log('tabell:', JSON.stringify(await page.evaluate(() => {
  const th = document.querySelector('#hourTable th');
  const td = document.querySelector('#hourTable td.col-time');
  const box = document.querySelector('.sheet-body');
  box.scrollTop = 240; box.scrollLeft = 120;
  return {
    thPosition: getComputedStyle(th).position,
    tdPosition: getComputedStyle(td).position,
    rader: document.querySelectorAll('#hourTable tbody tr').length,
    dagsrader: document.querySelectorAll('#hourTable tr.daysep').length,
    // rubriken ska ligga kvar högst upp i rutan trots att innehållet rullats
    rubrikKvar: Math.round(th.getBoundingClientRect().top - box.getBoundingClientRect().top),
    oppen: document.getElementById('tableSheet').open,
    kallkolumner: document.querySelectorAll('#hourTable th.col-src').length,
  };
})));
await page.keyboard.press('Escape');
await page.waitForTimeout(300);
console.log('tabell stangd med Escape:', await page.evaluate(() => !document.getElementById('tableSheet').open));
await page.waitForTimeout(300);
await page.screenshot({ path: 'shot-light.png', fullPage: true });
await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
await page.waitForTimeout(250);
await page.screenshot({ path: 'shot-dark.png', fullPage: true });

// Dygnsetiketterna ska följa datumet, inte platsen i listan
console.log('dygnsetiketter:', JSON.stringify(await page.evaluate(() => {
  const f = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm', day: 'numeric', month: 'short' });
  const idag = f.format(new Date());
  const imorgon = f.format(new Date(Date.now() + 864e5));
  const rader = [...document.querySelectorAll('#days .day')].map((r) => ({
    namn: r.querySelector('.dname').childNodes[0].textContent.trim(),
    datum: r.querySelector('.dname small').textContent,
  }));
  return {
    forsta: rader.slice(0, 3),
    felaktiga: rader.filter((r) => (r.namn === 'Idag' && r.datum !== idag) || (r.namn === 'Imorgon' && r.datum !== imorgon)),
  };
})));

// Timraden ska finnas, ha vindpilar och följa markören i diagrammet
console.log('timrad:', JSON.stringify(await page.evaluate(() => {
  const cells = document.querySelectorAll('#hours .hcell');
  cells[6].click();
  return {
    celler: cells.length,
    vindpilar: document.querySelectorAll('#hours .arr').length,
    forsta: cells[0].textContent.replace(/\s+/g, ' ').trim(),
    markerad: [...document.querySelectorAll('#hours .hcell')].findIndex((c) => c.classList.contains('on')),
    avlasning: document.querySelector('.ro-time').textContent,
  };
})));

// Cachen: prognoser ska bara hämtas en gång per plats och kvart, och en
// upprepad sökning ska inte gå ut på nätet alls
console.log('cache:', JSON.stringify(await page.evaluate(() => {
  const nycklar = Object.keys(localStorage).filter((k) => k.startsWith('vd.'));
  return {
    prognoser: nycklar.filter((k) => k.startsWith('vd.cache.')).length,
    sokningar: nycklar.filter((k) => k.startsWith('vd.geo2.')).length,
  };
})));

// Feedbackknappen ska bygga ihop adressen först vid klick
console.log('feedback:', JSON.stringify(await page.evaluate(() => {
  const html = document.documentElement.outerHTML;
  return { knapp: !!document.getElementById('feedback'), adressISidan: html.includes('@gmail.com') };
})));

// Tangentbord: pil ned i sökfältet ska flytta fokus till första träffen
await page.fill('#q', 'Sund');
await page.waitForTimeout(600);
await page.press('#q', 'ArrowDown');
console.log('fokus i resultat:', await page.evaluate(() => document.activeElement.tagName + ':' + document.activeElement.textContent.slice(0, 9)));
await page.press('#q', 'Escape');

// Temaknappen ska även färga statusfältet (theme-color)
await page.click('#theme');
await page.waitForTimeout(200);
console.log('theme-color efter toggle:', await page.evaluate(() =>
  [...document.querySelectorAll('meta[name=theme-color]')].map((m) => m.content).join(',')));
await page.click('#theme'); await page.click('#theme'); // tillbaka till system
await page.waitForTimeout(200);

// Uppdateringsknappen ska hämta om och sätta ny tidsstämpel
await page.click('#refresh');
await page.waitForTimeout(1200);
console.log('efter uppdatering:', await page.evaluate(() => document.getElementById('meta').textContent));

const devices = [
  ['iphone-15', 390, 844, 3],
  ['iphone-se', 375, 667, 2],
  ['galaxy-s24', 384, 832, 3],
  ['galaxy-fold-yttre', 344, 882, 3],
];
for (const [name, w, h, dpr] of devices) {
  const d = await browser.newContext({
    viewport: { width: w, height: h }, deviceScaleFactor: dpr,
    isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  });
  await d.route('**opendata-download-metfcst.smhi.se/**', (r) => r.fulfill(json(smhiBody())));
  await d.route('**api.met.no/**', (r) => r.fulfill(json(yrBody())));
  await d.route('**api.open-meteo.com/**', (r) => r.fulfill(json(ecmwfBody())));
  await d.route('**api.met.no/weatherapi/sunrise/**', sunriseRoute);
  const mp = await d.newPage();
  mp.on('pageerror', (e) => problems.push(`${name} pageerror: ${e.message}`));
  await mp.goto(base, { waitUntil: 'networkidle' });
  await mp.waitForTimeout(900);
  // Telefon: topplisten ska vara en rad, och panelen fällas ut från platsknappen
  const bar = await mp.evaluate(() => {
    const t = document.querySelector('.topbar');
    return { hojd: Math.round(t.getBoundingClientRect().height), panelSyns: getComputedStyle(document.getElementById('placePanel')).display };
  });
  await mp.click('#placeBtn');
  await mp.waitForTimeout(300);
  const panel = await mp.evaluate(() => ({
    display: getComputedStyle(document.getElementById('placePanel')).display,
    favoriter: document.querySelectorAll('#favs .chip').length,
    sokfalt: !!document.getElementById('q').offsetParent,
  }));
  await mp.click('#placeBtn');
  await mp.waitForTimeout(200);
  console.log(`${name} topplist:`, JSON.stringify({ ...bar, ...panel }));

  const info = await mp.evaluate(() => {
    const small = [...document.querySelectorAll('button, summary, .chip')]
      .filter((e) => e.offsetParent !== null && e.getBoundingClientRect().height < 38)
      .map((e) => `${e.id || e.className || e.tagName}:${Math.round(e.getBoundingClientRect().height)}`);
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      fontSizeSearch: getComputedStyle(document.getElementById('q')).fontSize,
      smallTargets: [...new Set(small)].slice(0, 6),
      hero: document.getElementById('nowTemp').textContent,
    };
  });
  console.log(name, JSON.stringify(info));
  if (name === 'iphone-15') {
    // Dra fingret längs diagrammet och se att avläsningen följer med
    await mp.locator('#chart48').scrollIntoViewIfNeeded();
    await mp.waitForTimeout(200);
    const box = await mp.locator('#chart48').boundingBox();
    await mp.touchscreen.tap(box.x + box.width * 0.7, box.y + box.height * 0.4);
    await mp.waitForTimeout(300);
    console.log('efter tryck pa 70%:', await mp.evaluate(() => document.querySelector('.ro-time').textContent));
    await mp.evaluate(() => window.scrollTo(0, 0));
    // Fäll ut ett dygn så att kurvan kommer med i bilden
    // Efter fingertryck ska exakt en timcell vara markerad, och varken raden
    // eller diagrammet lämna kvar en fokusring
    await mp.locator('#hours .hcell').nth(3).tap();
    await mp.waitForTimeout(300);
    await mp.locator('#hours .hcell').nth(5).tap();
    await mp.waitForTimeout(300);
    console.log('markering:', await mp.evaluate(() => {
      const cells = [...document.querySelectorAll('#hours .hcell')];
      const chart = document.getElementById('chart48');
      return JSON.stringify({
        markerade: cells.filter((c) => c.classList.contains('on')).length,
        index: cells.findIndex((c) => c.classList.contains('on')),
        cellRingar: cells.filter((c) => getComputedStyle(c).outlineStyle !== 'none').length,
        diagramRing: getComputedStyle(chart).outlineStyle,
      });
    }));

    // Helskärmstabellen ska fylla skärmen och dölja källkolumner på smal skärm
    await mp.click('#openTable');
    await mp.waitForTimeout(400);
    console.log('helskarmstabell:', await mp.evaluate(() => {
      const d = document.getElementById('tableSheet');
      const b = document.querySelector('.sheet-body');
      return JSON.stringify({
        oppen: d.open,
        doljerKallor: d.classList.contains('hide-src'),
        vagratSpill: b.scrollWidth - b.clientWidth,
        hojd: Math.round(d.getBoundingClientRect().height),
      });
    }));
    await mp.click('#sheetClose');
    await mp.waitForTimeout(300);
    await mp.click('.day:nth-child(2) > summary');
    await mp.waitForTimeout(400);
    console.log('dygnskurva:', await mp.evaluate(() => {
      const el = document.querySelector('.day[open]');
      return JSON.stringify({
        kurvor: el.querySelectorAll('svg.spark').length,
        klockslag: el.querySelectorAll('.sp-time').length,
        gradtal: [...el.querySelectorAll('.sp-lab')].map((t) => t.textContent),
        kallrader: el.querySelectorAll('.d-srcs li').length,
        rubrik: el.querySelector('.d-head span').textContent,
      });
    }));
  }
  await mp.screenshot({ path: `shot-${name}.png`, fullPage: true });
  await d.close();
}

console.log(problems.length ? `FEL:\n${problems.join('\n')}` : 'Inga konsolfel.');
await browser.close();
