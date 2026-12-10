import { expect, test, type Locator, type Page } from '@playwright/test'
import { createAccount, createEventRecord, createItemRecord, createTrackRecord, login, prisma } from './helpers'
import { eventsFor, TICKER_ORIGIN } from './ticker-server'
import { BASE_URL } from '../../playwright.config'
import { zonedDateToUtc } from '../../app/lib/timezone'

// Live-Ticker als Empfänger (ticker/docs/KONZEPT.md Abschnitt 6, Vertrag ticker-event aus suite-kit): Was Gäste sehen,
// geht nach der Antwort an verknüpfte Ticker - Beginn, Ende, Ausfall, Einschub, Durchsagen. Team-Punkte, Team-Spuren
// und geheime Punkte nie. Rückgängig nimmt zurück.

const MINUTE = 60_000
let counter = 0

function tickerId(): string {
  return `cmticker${Date.now().toString(36)}${(counter++).toString(36)}`
}

function today(): Date {
  return zonedDateToUtc(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date()))!
}

async function press(page: Page, target: Locator) {
  const before = page.url()
  await target.click()
  await page.waitForURL(url => url.href !== before)
}

/** Kurz und kinds der Meldungen an einen Ticker, sobald es `count` sind. */
async function received(id: string, count: number) {
  await expect.poll(() => eventsFor(id).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(count)
  return eventsFor(id)
}

test('Verknüpfen in den Einstellungen: Links der Ticker, eigener Link zum Eintragen dort', async ({ page }) => {
  const owner = await createAccount('CREATOR')
  const event = await createEventRecord(owner.id, { status: 'PUBLISHED', date: today() })
  await login(page, owner.email)
  await page.goto(`/admin/events/${event.id}/einstellungen?open=ticker`)
  await page.getByText('Live-Ticker', { exact: true }).click()
  await expect(page.getByText(`${BASE_URL}/admin/events/${event.id}`)).toBeVisible()

  await page.getByLabel('Links der Ticker').fill('https://boese.example/admin/ticker/cmticker000001')
  await page.getByRole('button', { name: 'Ticker speichern' }).click()
  await expect(page.getByText('ist kein Link aus der Verwaltung eines Tickers')).toBeVisible()

  const a = tickerId()
  const b = tickerId()
  await page.getByLabel('Links der Ticker').fill(`${TICKER_ORIGIN}/admin/ticker/${a}/quellen\n\n${TICKER_ORIGIN}/admin/ticker/${b}\n${TICKER_ORIGIN}/admin/ticker/${a}`)
  await page.getByRole('button', { name: 'Ticker speichern' }).click()
  await expect(page.getByText('Gespeichert. Der Ticker nimmt Meldungen an')).toBeVisible()
  expect((await prisma.event.findUniqueOrThrow({ where: { id: event.id } })).tickerLinks).toEqual({ tickerIds: [a, b] })

  await page.getByLabel('Links der Ticker').fill('')
  await page.getByRole('button', { name: 'Ticker speichern' }).click()
  await expect(page.getByText('Verknüpfung gelöst.')).toBeVisible()
  expect((await prisma.event.findUniqueOrThrow({ where: { id: event.id } })).tickerLinks).toBeNull()
})

test('Live-Steuerung meldet öffentliche Punkte, nie Team- oder geheime; Rückgängig nimmt zurück', async ({ page }) => {
  const owner = await createAccount('CREATOR')
  const event = await createEventRecord(owner.id, { status: 'LIVE', date: today(), title: 'StuPa' })
  const id = tickerId()
  await prisma.event.update({ where: { id: event.id }, data: { tickerLinks: { tickerIds: [id] } } })
  const track = await createTrackRecord(event.id)
  const teamTrack = await createTrackRecord(event.id, { name: 'Technik', visibility: 'TEAM', sortOrder: 2 })
  const base = Math.floor(Date.now() / MINUTE) * MINUTE
  const top1 = await createItemRecord(event, track.id, { title: 'TOP 1: Begrüßung', start: new Date(base - 10 * MINUTE), durationMin: 10, sortOrder: 1, actualStart: new Date(base - 12 * MINUTE), status: 'RUNNING' })
  const top2 = await createItemRecord(event, track.id, { title: 'TOP 2: Haushalt', start: new Date(base + 5 * MINUTE), durationMin: 30, sortOrder: 2 })
  const secret = await createItemRecord(event, track.id, { title: 'GEHEIM-PUNKT-XYZ', start: new Date(base + 40 * MINUTE), durationMin: 10, sortOrder: 3, visibility: 'SECRET' })
  await createItemRecord(event, teamTrack.id, { title: 'TECHNIK-AUFBAU', start: new Date(base - 5 * MINUTE), durationMin: 30, sortOrder: 1 })

  await login(page, owner.email)
  await page.goto(`/admin/events/${event.id}/live`)
  const now = () => page.getByRole('region', { name: 'Jetzt' })

  // Weiter: Ende TOP 1, Beginn TOP 2
  await press(page, now().getByRole('button', { name: 'Weiter: TOP 2: Haushalt' }))
  let events = await received(id, 2)
  expect(events.map(e => [e.kind, e.ref])).toEqual([['agenda-ended', `item:${top1.id}:ended`], ['agenda-started', `item:${top2.id}:started`]])
  expect(events[0]).toMatchObject({ source: { type: 'timeline', id: event.id }, data: { title: 'TOP 1: Begrüßung', plannedMin: 10 } })
  // Begonnen vor 12 Minuten (auf die Minute gerundet), beendet jetzt mit Serverzeit: 12 oder 13 Minuten.
  expect([12, 13]).toContain((events[0].data as { actualMin: number }).actualMin)
  expect(events[1].data).toEqual({ title: 'TOP 2: Haushalt' })

  // Rückgängig: beides zurückgenommen (TOP 1 läuft wieder - derselbe Beginn wie gehabt)
  await press(page, page.getByRole('button', { name: 'Rückgängig', exact: true }).last())
  events = await received(id, 5)
  expect(events.slice(2).map(e => `${e.kind} ${e.ref}`).sort()).toEqual([
    `agenda-started item:${top1.id}:started`, `retract item:${top1.id}:ended`, `retract item:${top2.id}:started`
  ])
  expect(JSON.stringify(events)).not.toContain(secret.id)

  // Durchsage
  const count = eventsFor(id).length
  await page.getByText('Durchsage an Gäste').click()
  await page.getByLabel('Text').fill('Pause bis 19:30')
  await page.getByRole('button', { name: 'Durchsage veröffentlichen' }).click()
  await expect(page.getByText('Durchsage veröffentlicht')).toBeVisible()
  events = await received(id, count + 1)
  expect(events.at(-1)).toMatchObject({ kind: 'announcement', data: { text: 'Pause bis 19:30' } })

  // Nie: Team-Spur, geheime Punkte
  expect(JSON.stringify(eventsFor(id))).not.toMatch(/TECHNIK-AUFBAU|GEHEIM-PUNKT-XYZ/)
})

test('Ausfall mit Grund, Einschub; ohne Verknüpfung nichts', async ({ page }) => {
  const owner = await createAccount('CREATOR')
  const event = await createEventRecord(owner.id, { status: 'LIVE', date: today() })
  const id = tickerId()
  await prisma.event.update({ where: { id: event.id }, data: { tickerLinks: { tickerIds: [id] } } })
  const track = await createTrackRecord(event.id)
  const base = Math.floor(Date.now() / MINUTE) * MINUTE
  await createItemRecord(event, track.id, { title: 'Trauung', start: new Date(base - 10 * MINUTE), durationMin: 45, sortOrder: 1, actualStart: new Date(base - 10 * MINUTE), status: 'RUNNING' })
  const sekt = await createItemRecord(event, track.id, { title: 'Sektempfang', start: new Date(base + 35 * MINUTE), durationMin: 30, sortOrder: 2 })
  await createItemRecord(event, track.id, { title: 'Gruppenfoto', start: new Date(base + 65 * MINUTE), durationMin: 20, sortOrder: 3 })

  await login(page, owner.email)
  await page.goto(`/admin/events/${event.id}/live`)
  const next = () => page.getByRole('region', { name: 'Als Nächstes' })
  await next().getByLabel('Grund für den Ausfall (optional)').fill('Regen')
  await press(page, next().getByRole('button', { name: 'Ausfall' }))
  let events = await received(id, 1)
  expect(events[0]).toMatchObject({ kind: 'agenda-changed', ref: `item:${sekt.id}:cancelled`, data: { title: 'Sektempfang', change: 'cancelled', reason: 'Regen' } })

  await page.getByText('Einschub', { exact: true }).click()
  await page.getByLabel('Titel').fill('Rede von Onkel Horst')
  await page.getByLabel('Dauer (Min)').fill('15')
  await press(page, page.getByRole('button', { name: 'Einschieben' }))
  events = await received(id, 2)
  expect(events[1]).toMatchObject({ kind: 'agenda-changed', data: { title: 'Rede von Onkel Horst', change: 'inserted', reason: null } })

  // Ohne Verknüpfung geht nichts raus: Ein zweites Event ohne Ticker meldet nichts an diesen Ticker.
  const lone = await createEventRecord(owner.id, { status: 'LIVE', date: today() })
  const loneTrack = await createTrackRecord(lone.id)
  await createItemRecord(lone, loneTrack.id, { title: 'Allein', start: new Date(base - 5 * MINUTE), durationMin: 30, sortOrder: 1, actualStart: new Date(base - 5 * MINUTE), status: 'RUNNING' })
  await createItemRecord(lone, loneTrack.id, { title: 'Danach', start: new Date(base + 25 * MINUTE), durationMin: 30, sortOrder: 2 })
  await page.goto(`/admin/events/${lone.id}/live`)
  await press(page, page.getByRole('region', { name: 'Jetzt' }).getByRole('button', { name: /^Weiter:/ }))
  await page.waitForTimeout(500)
  expect(JSON.stringify(eventsFor(id))).not.toContain(lone.id)
})
