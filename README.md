# Global väderdashboard

Jämför globala timprognoser från ECMWF IFS, NOAA GFS och DWD ICON via Open-Meteo. Yr/MET Norway visas som egen prognos. SMHI visas för platser inom SNOW-området. Dashboarden räknar den sammanvägda temperaturen som medianen av de globala modellernas värden för att undvika att samma ECMWF-underlag viktas flera gånger.

Sök på en stad eller ange koordinater som `27.7172, 85.324`. Stadsträffar visar land och region. Timdiagram och dygnsvy följer den valda platsens lokala tid. Favoriter och tema sparas i webbläsaren.

## Kör och testa

```sh
npm run dev
npm test
```

Öppna http://localhost:8788. För de befintliga Chromium-testerna, installera testberoendena med `npm install` och `npx playwright install chromium`. Kör sedan `npm run test:ui` medan servern kör. Miljövariabeln `CHROMIUM_PATH` kan peka på en befintlig Chromium-installation.

## Drift

GitHub Pages serverar HTML, CSS och JavaScript. I grundversionen hämtas en ort när den öppnas och prognossvaren cachas lokalt i sex timmar. Uppdateringsknappen gör en manuell hämtning. Open-Meteos öppna API är avsett för icke-kommersiellt bruk. Se [publiceringsguiden](PUBLICERA.md). För en delad cache och fyra hämtningar per dygn för utvalda orter, se [Cloudflare Workern](worker/README.md).

- [Open-Meteos geokodning och prognoser](https://open-meteo.com/en/docs)
- [MET Norway Locationforecast](https://api.met.no/doc/locationforecast/)
- [SMHI SNOW](https://opendata.smhi.se/metfcst/snow1gv1/)

Projektet bygger på [Väderdashboard av Dennis Wessman](https://github.com/denniswessman-hub/vaderdashboard) och behåller originalets [MIT-licens](LICENSE).

## Installera som app

Öppna dashboarden i Safari på iPhone och välj **Dela → Lägg till på hemskärmen**. Aktivera **Öppna som webbapp** om alternativet visas. Android och datorer kan använda webbläsarens installationsmeny. Efter ett första besök kan appen öppna offline och visa en tidigare hämtad prognos om det finns en sparad för orten. Offlinevyn markerar när prognosen hämtades.

En installation och dess favoriter tillhör adressens webbursprung. Om du först installerade från `github.io`, öppna den egna domänen i Safari och lägg till appen därifrån.
