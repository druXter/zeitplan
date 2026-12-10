// app/lib/ticker/events.ts
//
// Welche Ereignisse eine Live-Aktion für den Ticker erzeugt (ticker/docs/KONZEPT.md Abschnitt 6.3), als reine Funktion
// aus den Momentaufnahmen vor und nach der Aktion (app/lib/live/history.ts). Regeln:
//
// - Nur Punkte, die Gäste sehen (Punkt PUBLIC und Spur PUBLIC). Team-Punkte und geheime Punkte verlassen den Zeitplan
//   nie, auch nicht als Titel.
// - Beginn, Ende, Entfall, Zurückstellen und Einschub je Übergang; Verspätungen nicht (die Kopfleiste zeigt sie).
// - Die ref ist stabil je Punkt und Art (`item:<id>:started`): Wiederholungen aktualisieren im Ticker, statt doppelt.
// - Wird ein Übergang zurückgenommen (Rückgängig, „doch nicht ausgefallen“), geht `retract` mit derselben ref raus.
import type { TickerEventData, TickerEventKind } from 'suite-kit'
import { TICKER_REASON_MAX, TICKER_TITLE_MAX } from 'suite-kit'

export type TickerEventInput = {
  [K in TickerEventKind]: { ref: string; at: Date; kind: K; data: TickerEventData[K] }
}[TickerEventKind]

export type AgendaSnapshot = { status: string; actualStart: string | null; actualEnd: string | null; cancelReason: string | null } | null
export type AgendaInfo = { title: string; public: boolean; plannedDurationMin: number }

const title = (info: AgendaInfo) => info.title.slice(0, TICKER_TITLE_MAX)
const ref = (id: string, kind: string) => `item:${id}:${kind}`
const time = (iso: string | null, now: Date) => (iso ? new Date(iso) : now)

export function agendaEvents(input: {
  undo: boolean
  before: Record<string, AgendaSnapshot>
  after: Record<string, AgendaSnapshot>
  info: Record<string, AgendaInfo | undefined>
  now: Date
}): TickerEventInput[] {
  const { undo, before, after, info, now } = input
  const events: TickerEventInput[] = []
  const retract = (id: string, kind: string) => events.push({ ref: ref(id, kind), at: now, kind: 'retract', data: {} })
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const item = info[id]
    if (!item?.public) continue
    const b = before[id] ?? null
    const a = after[id] ?? null
    if (!b && a) {
      events.push({ ref: ref(id, 'inserted'), at: now, kind: 'agenda-changed', data: { title: title(item), change: 'inserted', reason: null } })
      continue
    }
    if (b && !a) {
      retract(id, 'inserted')
      continue
    }
    if (!a || !b || a.status === b.status) continue

    // Zurückgenommene Übergänge
    if (b.status === 'RUNNING' && a.status === 'PLANNED') retract(id, 'started')
    if (b.status === 'DONE') retract(id, 'ended')
    if (b.status === 'CANCELLED') retract(id, 'cancelled')
    if (b.status === 'DEFERRED' && undo) retract(id, 'deferred')

    // Neue Übergänge
    if (a.status === 'RUNNING') {
      events.push({ ref: ref(id, 'started'), at: time(a.actualStart, now), kind: 'agenda-started', data: { title: title(item) } })
    } else if (a.status === 'DONE') {
      const start = a.actualStart ? Date.parse(a.actualStart) : null
      const end = a.actualEnd ? Date.parse(a.actualEnd) : null
      const actualMin = start !== null && end !== null && end >= start ? Math.round((end - start) / 60_000) : null
      events.push({ ref: ref(id, 'ended'), at: time(a.actualEnd, now), kind: 'agenda-ended', data: { title: title(item), plannedMin: item.plannedDurationMin, actualMin } })
    } else if (a.status === 'CANCELLED') {
      const reason = a.cancelReason?.trim().slice(0, TICKER_REASON_MAX) || null
      events.push({ ref: ref(id, 'cancelled'), at: now, kind: 'agenda-changed', data: { title: title(item), change: 'cancelled', reason } })
    } else if (a.status === 'DEFERRED') {
      events.push({ ref: ref(id, 'deferred'), at: now, kind: 'agenda-changed', data: { title: title(item), change: 'deferred', reason: null } })
    }
  }
  return events
}

/** Durchsage (Idee L15): eine je Zeitpunkt, an dem sie gesetzt wurde. */
export function announcementEvent(text: string, at: Date): TickerEventInput {
  return { ref: `announcement:${at.getTime()}`, at, kind: 'announcement', data: { text } }
}
