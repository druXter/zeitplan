import { createECDH, createHash } from 'node:crypto'
import { defineConfig, devices } from '@playwright/test'
import { SMTP_PORT } from './tests/e2e/mail-server'
import { SUITE_TOOLS, TEST_SUITE_IDPS, TEST_SUITE_TRUSTED_APPS, TEST_ZEITPLAN_SIGNING_KEY } from './tests/e2e/suite-server'
import { RSVP_ORIGIN, TEST_RSVP_TIMELINE_SECRET } from './tests/e2e/rsvp-server'
import { TEST_TICKER_SECRET, TICKER_ORIGIN } from './tests/e2e/ticker-server'

// Anbindung an Schichten (app/lib/shifts/token.ts): eigenes Secret; unter dem Origin läuft nichts - Schichten ruft
// Zeitplan ab, nicht umgekehrt (tests/e2e/shifts.spec.ts spielt die Anfragen selbst).

export const TEST_SHIFTS_SECRET = 'e2e-zeitplan-shifts-secret-0123456789abc'
export const TEST_SHIFTS_BASE_URL = 'http://127.0.0.1:3111'

// E2E-Tests gegen eine echte, frisch gebaute Instanz (next build + next start) mit eigener
// Datenbank (prisma/test.db) - nie gegen die Entwicklungs- oder Produktivdatenbank.
//
// 127.0.0.1 statt localhost: Cookies sind nicht an Ports gebunden, eine parallel laufende
// Entwicklungsinstanz (localhost:3800) oder ein anderes Tool der Suite auf localhost würde
// sonst dieselben Cookies sehen (siehe suite-kit README, Stolpersteine).
const PORT = 3801
export const BASE_URL = `http://127.0.0.1:${PORT}`
// Zweite Instanz mit demselben Build, derselben Datenbank und derselben BASE_URL, aber mit
// SUITE_LOGIN_REDIRECT (bevorzugter Anbieter Tool A): Ihre Login-Seite leitet direkt weiter, der
// Rücksprung landet über BASE_URL bei der ersten Instanz (tests/e2e/login-redirect.spec.ts).
export const REDIRECT_PORT = 3802
export const TEST_CRON_SECRET = 'e2e-cron-secret'
// Darf die Live-Steuerung einbetten (proxy.ts, Sitzungsleitung im Abstimmungstool): dieselbe Website wie dieses Tool
// (Ports zählen nicht), wie vote.ramonroeser.de neben zeitplan.ramonroeser.de. Die Tests liefern die Seite per
// page.route selbst aus.
export const LIVE_EMBED_ORIGIN = 'http://127.0.0.1:3897'
// Secrets für Zugangscode und Tafel-Link (app/lib/guest/tokens.ts) - auch im Testprozess gesetzt, damit
// die Tests Codes direkt in der Datenbank festlegen und Tafel-Links ableiten können.
const TEST_ACCESS_CODE_SECRET = 'e2e-access-code-secret-0123456789abcdef'
const TEST_DISPLAY_LINK_SECRET = 'e2e-display-link-secret-0123456789abcdef'

// Gilt für den Server UND für die Testprozesse (tests/e2e/helpers.ts greift direkt auf die
// Datenbank zu). Relative SQLite-Pfade löst Prisma relativ zu prisma/schema.prisma auf.
process.env.DATABASE_URL = 'file:./test.db'
process.env.BASE_URL = BASE_URL
process.env.ACCESS_CODE_SECRET = TEST_ACCESS_CODE_SECRET
process.env.DISPLAY_LINK_SECRET = TEST_DISPLAY_LINK_SECRET

// Feste VAPID-Schlüssel für Push (Vorwarnung fürs Team, app/lib/push.ts) - aus einem Namen abgeleitet, damit Server und
// Testprozesse (die diese Datei jeweils selbst laden) dieselben haben. Nur für Tests, wie im Abstimmungstool.
const vapid = createECDH('prime256v1')
vapid.setPrivateKey(createHash('sha256').update('e2e-zeitplan-vapid').digest())
export const TEST_VAPID_PUBLIC_KEY = vapid.getPublicKey().toString('base64url')
const TEST_VAPID_PRIVATE_KEY = vapid.getPrivateKey().toString('base64url')

const SERVER_ENV: Record<string, string> = {
  DATABASE_URL: 'file:./test.db',
  BASE_URL,
  // Ein Proxy: Die Tests spielen ihn selbst und setzen X-Forwarded-For, um verschiedene
  // Besucher-IPs zu simulieren.
  TRUST_PROXY_HOPS: '1',
  CRON_SECRET: TEST_CRON_SECRET,
  ACCESS_CODE_SECRET: TEST_ACCESS_CODE_SECRET,
  DISPLAY_LINK_SECRET: TEST_DISPLAY_LINK_SECRET,
  // Konto-Föderation (Phase 6): zwei andere Tools aus tests/e2e/suite-server.ts - Zeitplan nimmt
  // Anmeldungen von beiden an und stellt selbst welche für Tool A aus.
  SUITE_IDPS: TEST_SUITE_IDPS,
  SUITE_TRUSTED_APPS: TEST_SUITE_TRUSTED_APPS,
  SUITE_SIGNING_KEY: TEST_ZEITPLAN_SIGNING_KEY,
  SUITE_APP_NAME: 'Zeitplan Test',
  // Anbindung an rsvp-app (Phase 7b): Test-Doppel aus tests/e2e/rsvp-server.ts.
  RSVP_TIMELINE_SECRET: TEST_RSVP_TIMELINE_SECRET,
  RSVP_APP_BASE_URL: RSVP_ORIGIN,
  SHIFTS_SECRET: TEST_SHIFTS_SECRET,
  SHIFTS_BASE_URL: TEST_SHIFTS_BASE_URL,
  // Live-Ticker (app/lib/ticker): Test-Doppel aus tests/e2e/ticker-server.ts schreibt die Meldungen mit.
  TICKER_SECRET: TEST_TICKER_SECRET,
  TICKER_BASE_URL: TICKER_ORIGIN,
  // Push (Vorwarnung fürs Team): Die Tests legen Abos mit Endpunkten beim Test-Push-Dienst (tests/e2e/push-server.ts) an.
  VAPID_PUBLIC_KEY: TEST_VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY: TEST_VAPID_PRIVATE_KEY,
  VAPID_SUBJECT: 'mailto:test@example.test',
  // Test-SMTP aus tests/e2e/mail-server.ts (in global-setup gestartet). Empfänger @nomail.test
  // lehnt er ab - dann greift der angezeigte Einladungslink.
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: String(SMTP_PORT),
  SMTP_USER: '',
  SMTP_PASS: '',
  SMTP_FROM: 'Zeitplan Test <zeitplan@example.test>',
  // Ungültige Einträge (Platzhalter, fremdes Schema, angehängte Direktive) müssen wegfallen.
  LIVE_EMBED_ORIGINS: `${LIVE_EMBED_ORIGIN}, https://*.example.test javascript:alert(1) https://x.test;script-src *`,
  TZ: 'Europe/Berlin'
}

export default defineConfig({
  testDir: './tests/e2e',
  // Alle Tests teilen sich eine Datenbank und die Drossel-Zähler - nacheinander ausführen.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  globalSetup: './tests/e2e/global-setup.ts',
  use: {
    baseURL: BASE_URL,
    ...devices['Desktop Chrome'],
    locale: 'de-DE'
  },
  webServer: [{
    // Datenbank bei jedem Lauf frisch anlegen (nur die eigene Testdatei löschen - bewusst kein
    // `prisma db push --force-reset`, das bei falsch gesetzter DATABASE_URL eine fremde
    // Datenbank leeren würde), dann wie in Produktion bauen und starten.
    command: `rm -f prisma/test.db prisma/test.db-journal && npx prisma db push --skip-generate && npx next build && npx next start -H 127.0.0.1 -p ${PORT}`,
    url: `${BASE_URL}/impressum`,
    reuseExistingServer: false,
    timeout: 240_000,
    stdout: 'ignore',
    stderr: 'pipe',
    env: SERVER_ENV
  }, {
    // Startet nach der ersten Instanz (Playwright richtet die Server nacheinander ein) und nutzt deren Build.
    command: `npx next start -H 127.0.0.1 -p ${REDIRECT_PORT}`,
    url: `http://127.0.0.1:${REDIRECT_PORT}/impressum`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'ignore',
    stderr: 'pipe',
    env: { ...SERVER_ENV, SUITE_LOGIN_REDIRECT: SUITE_TOOLS.a.origin }
  }]
})
