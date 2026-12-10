import { createServer, type Server } from 'node:http'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { verifyTickerEvent, type TickerEvent } from 'suite-kit'

// Test-Doppel des Live-Tickers (ticker.spec.ts): nimmt POST /api/sources/event an, antwortet 200 und hängt den Rohinhalt
// als Zeile an eine Datei - wie tests/e2e/push-server.ts. Die Tests prüfen Signatur und Inhalt selbst.

export const TICKER_PORT = 2653
export const TICKER_ORIGIN = `http://127.0.0.1:${TICKER_PORT}`
export const TEST_TICKER_SECRET = 'e2e-zeitplan-ticker-secret-0123456789abcdef'
const TICKER_FILE = join('.e2e', 'ticker.jsonl')

export function startTickerServer(): Promise<Server> {
  mkdirSync('.e2e', { recursive: true })
  rmSync(TICKER_FILE, { force: true })
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      appendFileSync(TICKER_FILE, `${JSON.stringify({ path: request.url, at: Date.now(), body: Buffer.concat(chunks).toString('utf8') })}\n`)
      response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"created"}')
    })
  })
  return new Promise(resolve => server.listen(TICKER_PORT, '127.0.0.1', () => resolve(server)))
}

/** Alle gültig signierten Meldungen an einen Ticker, in der Reihenfolge des Eingangs. Ungültige: Fehler im Test. */
export function eventsFor(tickerId: string): TickerEvent[] {
  if (!existsSync(TICKER_FILE)) return []
  return readFileSync(TICKER_FILE, 'utf8').trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { path: string; at: number; body: string })
    .map(({ path, at, body }) => {
      if (path !== '/api/sources/event') throw new Error(`Meldung an falschen Pfad: ${path}`)
      // Geprüft zur Zeit des Eingangs - wie der Ticker es täte (Meldungen gelten nur zwei Minuten).
      const result = verifyTickerEvent(body, { audience: TICKER_ORIGIN, secret: TEST_TICKER_SECRET, now: new Date(at) })
      if (!result.ok) throw new Error(`Ungültige Meldung: ${result.reason}`)
      return result.event
    })
    .filter(event => event.tickerId === tickerId)
}
