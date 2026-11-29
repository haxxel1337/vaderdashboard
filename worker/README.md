# Prognosproxy och schemalagd uppdatering

GitHub Pages visar dashboarden. En Cloudflare Worker på gratisnivån kan ge mobilen och datorn samma prognoscache och hämta utvalda orter även när sidan är stängd. Worker-konfigurationen skapar en SQLite-baserad Durable Object vid driftsättning. Den är tillgänglig på Cloudflare Workers Free. Open-Meteos fria endpoint är avsedd för icke-kommersiell användning.

## Sätt upp Worker

1. Använd ett Cloudflare-konto på Workers Free.
2. Driftsätt från mappen `worker` med `npx wrangler deploy`. Wrangler är Cloudflares kommandoverktyg. Vid behov loggar kontoinnehavaren in med `npx wrangler login`. Efter en första driftsättning kan GitHub-repot även anslutas till Cloudflare Workers Builds med rotkatalogen `worker`.
3. Sätt `content` i `<meta name="weather-worker">` i `index.html` till den tilldelade `https://…workers.dev`-adressen. `SITE_ORIGINS` i `wrangler.toml` listar webbplatsens tillåtna origin, åtskilda med kommatecken och utan sökvägar. Både GitHub Pages-adressen och `https://weather.haxxel.dev` är förberedda.
4. Verifiera med `/forecast?source=yr&lat=58.07046&lon=11.8181`. Ett lyckat svar innehåller MET Norways prognos och ett `X-Weather-Fetched-At`-huvud. Kontrollera sedan Cloudflares logg för den första schemalagda körningen.

## Schema och cache

Stenungsund och Stockholm uppdateras kl. 00.15, 06.15, 12.15 och 18.15 UTC. Ändra `WARM_LOCATIONS` för att välja upp till åtta orter. Formatet är `lat,lon;lat,lon`. Andra orter hämtas när de öppnas. Koordinater avrundas till två decimaler i cache och anrop. Ungefär sex timmars cache per källa minskar API-anropen. Vid ett tillfälligt avbrott märks reservdata med `X-Weather-Stale: 1` och har kvar sin ursprungliga tidsstämpel.

Proxyn accepterar bara `GET /forecast` med koordinater och ett av källnamnen `ecmwf`, `gfs`, `icon`, `yr` och `smhi`. Den vidarebefordrar inga egna URL:er. Dygnsbudgeten begränsar antalet anrop från publika sökningar och reserverar separat utrymme för schemat. `node --test worker/test.mjs` från repots rot kör testerna med Node.js 22 eller nyare och stubbade väder-API:er.

[Cloudflare Workers Free och SQLite](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) · [MET:s villkor](https://docs.api.met.no/doc/TermsOfService) · [Open-Meteos villkor](https://open-meteo.com/en/pricing)
