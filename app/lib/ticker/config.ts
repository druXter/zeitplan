// app/lib/ticker/config.ts
//
// Anbindung an den Live-Ticker (ticker/docs/KONZEPT.md Abschnitt 6): Der Zeitplan meldet Ereignisse an verknüpfte
// Ticker. Eigenes Secret TICKER_SECRET (= TIMELINE_TICKER_SECRET im Ticker, mindestens 32 Zeichen) und TICKER_BASE_URL.
// Fehlt eines davon, ist die Anbindung aus - der Zeitplan läuft unverändert.
import { parseTickerAdminUrl } from 'suite-kit'

const MIN_SECRET_LENGTH = 32
const TICKER_ID = /^[a-z0-9]{10,40}$/
/** Ein Event kann mehrere Ticker beliefern (z.B. deutsch/englisch, intern/öffentlich). */
export const MAX_TICKERS = 5

export type TickerConfig = { secret: string; origin: string }

export function tickerConfig(): TickerConfig | null {
  const secret = process.env.TICKER_SECRET
  let origin: string | null = null
  try {
    const url = process.env.TICKER_BASE_URL ? new URL(process.env.TICKER_BASE_URL) : null
    origin = url && (url.protocol === 'https:' || url.protocol === 'http:') ? url.origin : null
  } catch {
    origin = null
  }
  return secret && secret.length >= MIN_SECRET_LENGTH && origin ? { secret, origin } : null
}

/** Event.tickerLinks (JSON { tickerIds: [...] }) → Liste der verknüpften Ticker. */
export function linkedTickerIds(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  const ids = (value as Record<string, unknown>).tickerIds
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && TICKER_ID.test(id)).slice(0, MAX_TICKERS) : []
}

/** Links aus dem Formular (einer je Zeile, aus der Verwaltung des Tickers) → ids, oder die erste ungültige Zeile. */
export function parseTickerLinks(input: string, origin: string): { ids: string[] } | { invalid: string } {
  const ids: string[] = []
  for (const line of input.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
    const id = parseTickerAdminUrl(line, origin)
    if (!id) return { invalid: line.slice(0, 100) }
    if (!ids.includes(id)) ids.push(id)
  }
  return { ids }
}

export function tickerAdminUrl(origin: string, tickerId: string): string {
  return `${origin}/admin/ticker/${tickerId}`
}
