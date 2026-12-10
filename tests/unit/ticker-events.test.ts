import { describe, expect, it } from 'vitest'
import { agendaEvents, announcementEvent, type AgendaInfo, type AgendaSnapshot } from '../../app/lib/ticker/events'
import { linkedTickerIds, parseTickerLinks } from '../../app/lib/ticker/config'

const NOW = new Date('2026-12-10T18:00:00Z')
const snap = (status: string, extra: Partial<NonNullable<AgendaSnapshot>> = {}): AgendaSnapshot =>
  ({ status, actualStart: null, actualEnd: null, cancelReason: null, ...extra })
const info: Record<string, AgendaInfo> = {
  a: { title: 'TOP 1', public: true, plannedDurationMin: 20 },
  b: { title: 'TOP 2', public: true, plannedDurationMin: 30 },
  t: { title: 'Technik', public: false, plannedDurationMin: 10 }
}

describe('Ereignisse für den Live-Ticker (ticker/docs/KONZEPT.md Abschnitt 6.3)', () => {
  it('Weiter: Ende des einen, Beginn des nächsten, mit Zeiten der Aktion', () => {
    const events = agendaEvents({
      undo: false, info, now: NOW,
      before: { a: snap('RUNNING', { actualStart: '2026-12-10T17:25:00Z' }), b: snap('PLANNED') },
      after: { a: snap('DONE', { actualStart: '2026-12-10T17:25:00Z', actualEnd: '2026-12-10T18:00:00Z' }), b: snap('RUNNING', { actualStart: '2026-12-10T18:00:00Z' }) }
    })
    expect(events).toEqual([
      { ref: 'item:a:ended', at: new Date('2026-12-10T18:00:00Z'), kind: 'agenda-ended', data: { title: 'TOP 1', plannedMin: 20, actualMin: 35 } },
      { ref: 'item:b:started', at: new Date('2026-12-10T18:00:00Z'), kind: 'agenda-started', data: { title: 'TOP 2' } }
    ])
  })

  it('nur öffentliche Punkte', () => {
    expect(agendaEvents({ undo: false, info, now: NOW, before: { t: snap('PLANNED'), x: snap('PLANNED') }, after: { t: snap('RUNNING'), x: snap('RUNNING') } })).toEqual([])
  })

  it('Ausfall mit Grund, Zurückstellen, Einschub; Verspätung meldet nichts', () => {
    expect(agendaEvents({ undo: false, info, now: NOW, before: { b: snap('PLANNED') }, after: { b: snap('CANCELLED', { cancelReason: ' Regen ' }) } }))
      .toEqual([{ ref: 'item:b:cancelled', at: NOW, kind: 'agenda-changed', data: { title: 'TOP 2', change: 'cancelled', reason: 'Regen' } }])
    expect(agendaEvents({ undo: false, info, now: NOW, before: { b: snap('PLANNED') }, after: { b: snap('DEFERRED') } }))
      .toEqual([{ ref: 'item:b:deferred', at: NOW, kind: 'agenda-changed', data: { title: 'TOP 2', change: 'deferred', reason: null } }])
    expect(agendaEvents({ undo: false, info, now: NOW, before: { b: null }, after: { b: snap('PLANNED') } }))
      .toEqual([{ ref: 'item:b:inserted', at: NOW, kind: 'agenda-changed', data: { title: 'TOP 2', change: 'inserted', reason: null } }])
    expect(agendaEvents({ undo: false, info, now: NOW, before: { b: snap('PLANNED') }, after: { b: snap('PLANNED') } })).toEqual([])
  })

  it('Rückgängig und „doch nicht ausgefallen“ nehmen zurück', () => {
    const retract = (ref: string) => ({ ref, at: NOW, kind: 'retract', data: {} })
    expect(agendaEvents({ undo: true, info, now: NOW, before: { a: snap('RUNNING') }, after: { a: snap('PLANNED') } })).toEqual([retract('item:a:started')])
    expect(agendaEvents({ undo: true, info, now: NOW, before: { a: snap('DONE') }, after: { a: snap('RUNNING', { actualStart: '2026-12-10T17:25:00Z' }) } }))
      .toEqual([retract('item:a:ended'), { ref: 'item:a:started', at: new Date('2026-12-10T17:25:00Z'), kind: 'agenda-started', data: { title: 'TOP 1' } }])
    expect(agendaEvents({ undo: false, info, now: NOW, before: { b: snap('CANCELLED') }, after: { b: snap('PLANNED') } })).toEqual([retract('item:b:cancelled')])
    expect(agendaEvents({ undo: true, info, now: NOW, before: { b: snap('DEFERRED') }, after: { b: snap('PLANNED') } })).toEqual([retract('item:b:deferred')])
    // Zurückgestellter Punkt kommt regulär wieder in den Ablauf: Die Meldung „verschoben“ bleibt richtig.
    expect(agendaEvents({ undo: false, info, now: NOW, before: { b: snap('DEFERRED') }, after: { b: snap('PLANNED') } })).toEqual([])
    expect(agendaEvents({ undo: false, info, now: NOW, before: { b: snap('PLANNED') }, after: { b: null } })).toEqual([retract('item:b:inserted')])
  })

  it('Titel höchstens 200 Zeichen, Durchsage mit eigener ref', () => {
    const long = { b: { title: 'x'.repeat(300), public: true, plannedDurationMin: 5 } }
    expect(agendaEvents({ undo: false, info: long, now: NOW, before: { b: snap('PLANNED') }, after: { b: snap('RUNNING') } })[0].data).toEqual({ title: 'x'.repeat(200) })
    expect(announcementEvent('Pause bis 19:30', NOW)).toEqual({ ref: `announcement:${NOW.getTime()}`, at: NOW, kind: 'announcement', data: { text: 'Pause bis 19:30' } })
  })
})

describe('Verknüpfte Ticker', () => {
  const ORIGIN = 'https://ticker.example.test'
  it('Links aus der Verwaltung des Tickers, einer je Zeile, doppelte nur einmal', () => {
    expect(parseTickerLinks(`${ORIGIN}/admin/ticker/cmticker00001\n\n ${ORIGIN}/admin/ticker/cmticker00002/quellen \n${ORIGIN}/admin/ticker/cmticker00001`, ORIGIN))
      .toEqual({ ids: ['cmticker00001', 'cmticker00002'] })
    expect(parseTickerLinks('', ORIGIN)).toEqual({ ids: [] })
    expect(parseTickerLinks(`https://boese.example/admin/ticker/cmticker00001`, ORIGIN)).toEqual({ invalid: 'https://boese.example/admin/ticker/cmticker00001' })
    expect(parseTickerLinks(`${ORIGIN}/mein-ticker`, ORIGIN)).toEqual({ invalid: `${ORIGIN}/mein-ticker` })
  })

  it('gespeicherte Liste nur mit gültigen ids, höchstens fünf', () => {
    expect(linkedTickerIds({ tickerIds: ['cmticker00001', '../x', 42] })).toEqual(['cmticker00001'])
    expect(linkedTickerIds(null)).toEqual([])
    expect(linkedTickerIds({ tickerIds: Array.from({ length: 8 }, (_, i) => `cmticker0000${i}`) })).toHaveLength(5)
  })
})
