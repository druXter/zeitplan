// app/lib/ticker/notify.ts
import { after } from 'next/server'
import { sendTickerEvent } from 'suite-kit'
import { linkedTickerIds, tickerConfig } from './config'
import type { TickerEventInput } from './events'

/**
 * Ereignisse an alle verknüpften Ticker melden - NACH der Antwort (`after`), höchstens 5 Sekunden je Meldung, ohne
 * Wiederholung (Vertrag `ticker-event` aus suite-kit). Ein langsamer oder fehlender Ticker hält die Live-Steuerung nie
 * auf; was nicht ankommt, trägt das Team im Ticker nach (dort steht „zuletzt gemeldet“). Je Ticker in Reihenfolge,
 * damit „beendet“ nicht vor „beginnt“ ankommt.
 */
export function notifyTickers(event: { id: string; tickerLinks: unknown }, events: TickerEventInput[]): void {
  const config = tickerConfig()
  const tickerIds = linkedTickerIds(event.tickerLinks)
  if (!config || tickerIds.length === 0 || events.length === 0) return
  after(async () => {
    await Promise.all(tickerIds.map(async tickerId => {
      for (const item of events) {
        const status = await sendTickerEvent({ tickerId, source: { type: 'timeline', id: event.id }, ...item }, { baseUrl: config.origin, secret: config.secret })
        if (status !== 200) console.warn(`[ticker] Meldung an Ticker ${tickerId} nicht angenommen (${status ?? 'nicht erreichbar'})`)
      }
    }))
  })
}
