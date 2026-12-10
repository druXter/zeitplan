// app/admin/events/actions.ts
'use server'

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { Prisma, type EventStatus, type GuestAccess } from '@prisma/client'
import { prisma } from '../../lib/prisma'
import { requireUser, type CurrentUser } from '../../lib/auth'
import { formString, formText, normalizeEmail } from '../../lib/form'
import { canCreateEvents, canManageEvent } from '../../lib/permissions'
import { loadEventForUser } from '../../lib/events/store'
import { allowedStatusChanges, DEFAULT_EVENT_OPTIONS, parseEventForm, parseEventOptions, parseGuestAlertOptions, type EventFields, type EventOptions } from '../../lib/events/settings'
import { buildExport, IMPORT_MAX_BYTES, materializePlan, parseExport, type MaterializedPlan } from '../../lib/planning/exchange'
import { WEDDING_TEMPLATE } from '../../lib/planning/template'
import { createEventFromPlan, EMPTY_PLAN } from '../../lib/planning/create'
import { bumpLiveVersion, loadPlan } from '../../lib/planning/store'
import { SLUG_TAKEN, SlugTakenError, slugTaken } from '../../lib/planning/slug-store'
import { daysBetween, shiftDays, utcToZonedDate } from '../../lib/timezone'
import { accessCodeConfigured, accessCodeHmac, displayLinkConfigured, validateAccessCode } from '../../lib/guest/tokens'
import { linkedRsvpEventId, REMOTE_ID, rsvpConfigured } from '../../lib/rsvp/token'
import { linkedShiftsEventId, parseShiftsLink, shiftsConfigured } from '../../lib/shifts/token'
import { linkedTickerIds, MAX_TICKERS, parseTickerLinks, tickerConfig } from '../../lib/ticker/config'

// Die Berechtigung prüft JEDE Aktion selbst (über loadEventForUser -> eventLevel), nie nur die Seite.
// owner: Besitzer*in oder Admin - Einstellungen, Schalter, Status, Freigaben, Löschen (canManageEvent).
// moderator: per Freigabe - sieht das Event; planen nur mit Schalter (app/admin/events/plan-actions.ts).

export type FormState = { errors: string[]; message?: string } | null

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
}

/** Legt ein Event aus einem geprüften Plan an und leitet zur Übersicht - oder meldet eine vergebene Adresse. */
async function createAndOpen(user: CurrentUser, fields: EventFields, options: EventOptions, plan: MaterializedPlan, notice: string): Promise<FormState> {
  let eventId: string
  try {
    eventId = await createEventFromPlan(user.id, fields, options, plan)
  } catch (error) {
    if (error instanceof SlugTakenError || isUniqueViolation(error)) return { errors: [SLUG_TAKEN] }
    throw error
  }
  redirect(`/admin/events/${eventId}?${notice}=1`)
}

/**
 * Neues Event (Titel, Adresse, Tag, Beschreibung) - leer mit einer Spur "Ablauf" oder mit der Vorlage
 * "Hochzeit" auf dem gewählten Tag. Neue Events sind immer Entwurf.
 */
export async function createEvent(_previous: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser('/admin/events/new')
  if (!canCreateEvents(user)) redirect('/admin/events')

  const parsed = parseEventForm(formData)
  if (!parsed.ok) return { errors: parsed.errors }

  if (formData.get('template') === 'wedding') {
    const template = parseExport(WEDDING_TEMPLATE)
    if (!template.ok) throw new Error('Vorlage "Hochzeit" ist ungültig')
    return createAndOpen(user, parsed.fields, template.plan.settings, materializePlan(template.plan, parsed.fields.date), 'created')
  }
  return createAndOpen(user, parsed.fields, DEFAULT_EVENT_OPTIONS, EMPTY_PLAN, 'created')
}

/**
 * Import einer Ablauf-Datei als NEUES Event (nie überschreibend). Titel und Tag aus dem Formular, sonst aus
 * der Datei; die Punkte rutschen auf den gewählten Tag. Dieselben Rechte wie "Neues Event".
 */
export async function importEvent(_previous: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser('/admin/events/new')
  if (!canCreateEvents(user)) redirect('/admin/events')

  const file = formData.get('file')
  if (!(file instanceof File) || file.size === 0) return { errors: ['Datei: Bitte wähle eine Datei aus.'] }
  if (file.size > IMPORT_MAX_BYTES) return { errors: ['Datei: Die Datei ist zu groß (höchstens 900 KB).'] }
  let json: unknown
  try {
    json = JSON.parse(await file.text())
  } catch {
    return { errors: ['Datei: Die Datei enthält kein gültiges JSON.'] }
  }
  const imported = parseExport(json)
  if (!imported.ok) return { errors: imported.errors.map(error => `Datei: ${error}`) }

  const form = new FormData()
  form.set('title', formString(formData, 'title', 200) || imported.plan.title || '')
  form.set('slug', formString(formData, 'slug', 100))
  form.set('description', imported.plan.description)
  form.set('date', formString(formData, 'date', 20) || utcToZonedDate(imported.plan.date))
  const parsed = parseEventForm(form)
  if (!parsed.ok) return { errors: parsed.errors }

  return createAndOpen(user, parsed.fields, imported.plan.settings, materializePlan(imported.plan, parsed.fields.date), 'imported')
}

/**
 * Kopie eines Events auf einen neuen Tag - über denselben Weg wie Export und Import, damit die SECRET-Regel
 * gilt: Kopiert wird nur, was das Konto sieht; geheime Punkte ohne Eintrag werden zum Platzhalter mit Zeit und
 * Dauer. Kein Live-Stand, keine Freigaben, Schalter aus. Wer Events anlegen darf und das Event sieht.
 */
export async function duplicateEvent(_previous: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser('/admin/events')
  const event = await loadEventForUser(formString(formData, 'eventId', 50), user)
  if (!event || !canCreateEvents(user)) redirect('/admin/events')

  const parsed = parseEventForm(formData)
  if (!parsed.ok) return { errors: parsed.errors }

  const [{ tracks, items }, places] = await Promise.all([
    loadPlan(event.id, user.id),
    prisma.place.findMany({ where: { eventId: event.id }, select: { name: true, address: true, mapUrl: true } })
  ])
  const copy = parseExport(buildExport(event, tracks, items, places))
  if (!copy.ok) return { errors: copy.errors.map(error => `Ablauf: ${error}`) }
  return createAndOpen(user, parsed.fields, copy.plan.settings, materializePlan(copy.plan, parsed.fields.date), 'duplicated')
}

/**
 * Titel, Adresse, Tag, Beschreibung, Reihe. Nur owner. Ein neuer Tag verschiebt alle Punkte um dieselbe Zahl
 * an Kalendertagen (Uhrzeiten bleiben) - nicht, solange das Event live ist.
 */
export async function updateEventSettings(_previous: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser('/admin/events')
  const event = await loadEventForUser(formString(formData, 'eventId', 50), user)
  if (!event || !canManageEvent(event.level)) redirect('/admin/events')

  const parsed = parseEventForm(formData)
  if (!parsed.ok) return { errors: parsed.errors }

  const seriesInput = formString(formData, 'seriesId', 50)
  let seriesId: string | null = seriesInput || null
  if (seriesId && seriesId !== event.seriesId) {
    const series = await prisma.series.findUnique({ where: { id: seriesId }, select: { ownerId: true } })
    if (!series || (user.role !== 'ADMIN' && series.ownerId !== user.id)) seriesId = event.seriesId
  }

  const days = daysBetween(event.date, parsed.fields.date, event.timezone)
  if (days !== 0 && event.status === 'LIVE') return { errors: ['Datum: Während das Event live ist, lässt sich der Tag nicht ändern.'] }

  let shifted = 0
  try {
    shifted = await prisma.$transaction(async tx => {
      if (await slugTaken(parsed.fields.slug, { eventId: event.id }, tx)) throw new SlugTakenError()
      await tx.event.update({ where: { id: event.id }, data: { ...parsed.fields, seriesId, liveVersion: { increment: 1 } } })
      if (days !== 0) {
        const items = await tx.item.findMany({ where: { eventId: event.id }, select: { id: true, plannedStart: true, originalStart: true } })
        for (const item of items) {
          await tx.item.update({
            where: { id: item.id },
            data: {
              plannedStart: shiftDays(item.plannedStart, days, event.timezone),
              ...(item.originalStart ? { originalStart: shiftDays(item.originalStart, days, event.timezone) } : {}),
              version: { increment: 1 }
            }
          })
        }
        return items.length
      }
      return 0
    })
  } catch (error) {
    if (error instanceof SlugTakenError || isUniqueViolation(error)) return { errors: [SLUG_TAKEN] }
    throw error
  }
  revalidatePath(`/admin/events/${event.id}`, 'layout')
  return { errors: [], message: shifted > 0 ? 'Einstellungen gespeichert, alle Punkte auf den neuen Tag verschoben.' : 'Einstellungen gespeichert.' }
}

/** Prognose, Anzeige für Gäste und die Schalter für Moderator*innen (Abschnitt 2 und 7). Nur owner. */
export async function updateEventOptions(_previous: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser('/admin/events')
  const event = await loadEventForUser(formString(formData, 'eventId', 50), user)
  if (!event || !canManageEvent(event.level)) redirect('/admin/events')

  const parsed = parseEventOptions(formData)
  if (!parsed.ok) return { errors: parsed.errors }
  await prisma.$transaction(async tx => {
    await tx.event.update({ where: { id: event.id }, data: { ...parsed.options, modsMayEditPlan: parsed.modsMayEditPlan, modsMayInsert: parsed.modsMayInsert } })
    await bumpLiveVersion(event.id, tx)
  })
  return { errors: [], message: 'Einstellungen gespeichert.' }
}

/**
 * Erinnerungen für Gäste (Idee L12): wofür, wie lange vorher, ab welcher Verschiebung. Nur owner. Ausschalten löscht
 * die Gäste-Abos des Events - wer später wieder Erinnerungen will, schaltet sie auf dem Gerät neu ein.
 */
export async function updateGuestAlerts(_previous: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser('/admin/events')
  const event = await loadEventForUser(formString(formData, 'eventId', 50), user)
  if (!event || !canManageEvent(event.level)) redirect('/admin/events')

  const parsed = parseGuestAlertOptions(formData)
  if (!parsed.ok) return { errors: parsed.errors }
  await prisma.$transaction(async tx => {
    await tx.event.update({ where: { id: event.id }, data: parsed.options })
    if (parsed.options.guestAlerts === 'OFF') await tx.guestPushSubscription.deleteMany({ where: { eventId: event.id } })
    await bumpLiveVersion(event.id, tx)
  })
  revalidatePath(`/admin/events/${event.id}`, 'layout')
  return { errors: [], message: parsed.options.guestAlerts === 'OFF' && event.guestAlerts !== 'OFF' ? 'Gespeichert. Erinnerungen sind aus, die Abos der Gäste gelöscht.' : 'Einstellungen gespeichert.' }
}

const SELECTABLE_ACCESS: GuestAccess[] = ['PUBLIC', 'CODE', 'ACCOUNT', 'RSVP']

/**
 * Zugang der Gäste (docs/KONZEPT.md Abschnitt 6). Nur owner. Der Zugangscode wird nur als HMAC gespeichert und
 * danach nie wieder angezeigt; ein leeres Feld behält den bisherigen. RSVP braucht die id des Termins in rsvp-app
 * (Event.rsvpLink) - dort trägt die Besitzer*in umgekehrt den Zeitplan-Link ein. Bei anderen Zugängen ist die id
 * optional (Protokoll im Rückblick, Idee L7); leer löst die Verknüpfung. Ändern sich Zugang, Code oder
 * verknüpfter Termin, enden alle Gast-Sitzungen des Events - wer den alten Zugang hatte, braucht den neuen. Mit ihnen
 * enden die Erinnerungen der Gäste (Idee L12): Abos an Gast-Sitzungen per Cascade, alle übrigen werden gelöscht.
 */
export async function updateGuestAccess(_previous: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser('/admin/events')
  const event = await loadEventForUser(formString(formData, 'eventId', 50), user)
  if (!event || !canManageEvent(event.level)) redirect('/admin/events')

  const access = formString(formData, 'access', 20) as GuestAccess
  if (!SELECTABLE_ACCESS.includes(access)) return { errors: ['Zugang: Bitte wähle einen Zugang aus.'] }

  const code = formString(formData, 'code', 200)
  let codeHmac = event.accessCodeHmac
  if (access === 'CODE') {
    if (!accessCodeConfigured()) return { errors: ['Zugangscode: Auf dem Server fehlt ACCESS_CODE_SECRET (siehe .env.example).'] }
    if (code) {
      const error = validateAccessCode(code)
      if (error) return { errors: [`Zugangscode: ${error}`] }
      codeHmac = accessCodeHmac(event.id, code)
    } else if (!codeHmac) {
      return { errors: ['Zugangscode: Bitte lege einen Code fest.'] }
    }
  } else if (code) {
    return { errors: ['Zugangscode: Einen Code gibt es nur beim Zugang „mit Zugangscode“.'] }
  }

  const previousRsvpEventId = linkedRsvpEventId(event.rsvpLink)
  let rsvpEventId = previousRsvpEventId
  if (access === 'RSVP') {
    if (!rsvpConfigured()) return { errors: ['rsvp-app: Auf dem Server fehlt RSVP_TIMELINE_SECRET (siehe .env.example).'] }
    rsvpEventId = formString(formData, 'rsvpEventId', 60)
    if (!REMOTE_ID.test(rsvpEventId)) return { errors: ['Termin in rsvp-app: Bitte gib die id des Termins ein (steht dort in den Einstellungen des Termins).'] }
  } else if (formData.has('rsvpEventId')) {
    // Ohne Zugang "nur mit Zusage" optional - für Anwesenheit und Beschlüsse im Rückblick (app/lib/rsvp/protocol.ts)
    const value = formString(formData, 'rsvpEventId', 60)
    if (value && !REMOTE_ID.test(value)) return { errors: ['Termin in rsvp-app: Die id hat nicht das erwartete Format (steht dort in den Einstellungen des Termins).'] }
    rsvpEventId = value || null
  }

  const changed = access !== event.access || codeHmac !== event.accessCodeHmac || rsvpEventId !== previousRsvpEventId
  await prisma.$transaction(async tx => {
    await tx.event.update({
      where: { id: event.id },
      data: { access, accessCodeHmac: codeHmac, ...(rsvpEventId !== previousRsvpEventId ? { rsvpLink: rsvpEventId ? { rsvpEventId } : Prisma.DbNull } : {}) }
    })
    if (changed) {
      await tx.guestSession.deleteMany({ where: { eventId: event.id } })
      await tx.guestPushSubscription.deleteMany({ where: { eventId: event.id } })
    }
  })
  revalidatePath(`/admin/events/${event.id}`, 'layout')
  if (access === 'CODE' && code) {
    return { errors: [], message: `Gespeichert. Der Zugangscode lautet „${code}“ – notiere ihn jetzt, er wird nicht noch einmal angezeigt.` }
  }
  return { errors: [], message: changed ? 'Zugang gespeichert.' : 'Keine Änderung.' }
}

/**
 * Verknüpfte Live-Ticker (ticker/docs/KONZEPT.md Abschnitt 6.1): Links aus der Verwaltung der Ticker, einer je Zeile.
 * Gemeldet wird erst, wenn auch der Ticker dieses Event als Quelle eingetragen hat (sonst lehnt er ab). Leer = lösen.
 * Nur owner, wie Schichten.
 */
export async function updateTickerLinks(_previous: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser('/admin/events')
  const event = await loadEventForUser(formString(formData, 'eventId', 50), user)
  if (!event || !canManageEvent(event.level)) redirect('/admin/events')
  const config = tickerConfig()
  if (!config) return { errors: ['Live-Ticker: Auf dem Server fehlen TICKER_SECRET bzw. TICKER_BASE_URL (siehe .env.example).'] }
  const parsed = parseTickerLinks(formText(formData, 'tickerUrls', 3000), config.origin)
  if ('invalid' in parsed) return { errors: [`Live-Ticker: „${parsed.invalid}“ ist kein Link aus der Verwaltung eines Tickers (…/admin/ticker/<id>).`] }
  if (parsed.ids.length > MAX_TICKERS) return { errors: [`Live-Ticker: höchstens ${MAX_TICKERS}.`] }
  const current = linkedTickerIds(event.tickerLinks)
  if (current.length === parsed.ids.length && current.every((id, i) => id === parsed.ids[i])) return { errors: [], message: 'Keine Änderung.' }
  await prisma.event.update({ where: { id: event.id }, data: { tickerLinks: parsed.ids.length > 0 ? { tickerIds: parsed.ids } : Prisma.DbNull } })
  revalidatePath(`/admin/events/${event.id}`, 'layout')
  return {
    errors: [],
    message: parsed.ids.length > 0 ? 'Gespeichert. Der Ticker nimmt Meldungen an, sobald dort unter „Quellen“ dieses Event eingetragen ist.' : 'Verknüpfung gelöst.'
  }
}

/**
 * Verknüpfung mit einem Event in Schichten (dort docs/KONZEPT.md Abschnitt 9): Schichten-Link eintragen, dort
 * umgekehrt die id dieses Events. Danach ruft Schichten die Prognose ab. Leer = lösen. Nur owner.
 */
export async function updateShiftsLink(_previous: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser('/admin/events')
  const event = await loadEventForUser(formString(formData, 'eventId', 50), user)
  if (!event || !canManageEvent(event.level)) redirect('/admin/events')
  if (!shiftsConfigured()) return { errors: ['Schichten: Auf dem Server fehlen SHIFTS_SECRET bzw. SHIFTS_BASE_URL (siehe .env.example).'] }
  const input = formString(formData, 'shiftsUrl', 300)
  const shiftsEventId = input ? parseShiftsLink(input) : null
  if (input && !shiftsEventId) return { errors: ['Schichten-Link: Erwartet wird der Link aus den Einstellungen des Events in Schichten (…/zeitplan/<id>).'] }
  if (shiftsEventId === linkedShiftsEventId(event.shiftsLink)) return { errors: [], message: 'Keine Änderung.' }
  await prisma.event.update({ where: { id: event.id }, data: { shiftsLink: shiftsEventId ? { shiftsEventId } : Prisma.DbNull } })
  revalidatePath(`/admin/events/${event.id}`, 'layout')
  return { errors: [], message: shiftsEventId ? 'Verknüpft. Schichten ruft die Prognose ab, sobald dort die id dieses Events eingetragen ist.' : 'Verknüpfung gelöst.' }
}

/**
 * Neuer Tafel-Link: displayTokenVersion + 1 macht alle bisherigen Links ungültig (z. B. wenn ein Foto des
 * Fernsehers mit der Adresse herumgeht). Nur owner.
 */
export async function regenerateDisplayLink(formData: FormData) {
  const user = await requireUser('/admin/events')
  const event = await loadEventForUser(formString(formData, 'eventId', 50), user)
  if (!event || !canManageEvent(event.level) || !displayLinkConfigured()) redirect('/admin/events')

  await prisma.event.update({ where: { id: event.id }, data: { displayTokenVersion: { increment: 1 } } })
  redirect(`/admin/events/${event.id}?display=1`)
}

/**
 * Team-Link für Dienstleister (Idee L18): einschalten, neu erzeugen oder ausschalten. Neu erzeugen und Ausschalten
 * zählen crewLinkVersion hoch - ein alter Link funktioniert danach nie wieder, auch nicht nach erneutem Einschalten.
 * Nur owner.
 */
export async function setCrewLink(formData: FormData) {
  const user = await requireUser('/admin/events')
  const event = await loadEventForUser(formString(formData, 'eventId', 50), user)
  if (!event || !canManageEvent(event.level) || !displayLinkConfigured()) redirect('/admin/events')
  const mode = formString(formData, 'mode', 10)
  if (mode === 'on' && !event.crewLinkEnabled) {
    await prisma.event.update({ where: { id: event.id }, data: { crewLinkEnabled: true } })
  } else if (mode === 'new' && event.crewLinkEnabled) {
    await prisma.event.update({ where: { id: event.id }, data: { crewLinkVersion: { increment: 1 } } })
  } else if (mode === 'off' && event.crewLinkEnabled) {
    await prisma.event.update({ where: { id: event.id }, data: { crewLinkEnabled: false, crewLinkVersion: { increment: 1 } } })
  }
  redirect(`/admin/events/${event.id}?crew=${mode === 'off' ? 'off' : mode === 'new' ? 'new' : 'on'}#team-link`)
}

/** Entwurf, veröffentlicht, archiviert (allowedStatusChanges). LIVE/ENDED setzt die Live-Steuerung. Nur owner. */
export async function changeEventStatus(formData: FormData) {
  const user = await requireUser('/admin/events')
  const event = await loadEventForUser(formString(formData, 'eventId', 50), user)
  if (!event || !canManageEvent(event.level)) redirect('/admin/events')

  const target = formString(formData, 'status', 20) as EventStatus
  if (!allowedStatusChanges(event.status).includes(target)) redirect(`/admin/events/${event.id}`)
  await prisma.$transaction(async tx => {
    // Nur wenn sich der Status seit dem Laden nicht geändert hat (zwei Klicks, zwei Konten).
    const updated = await tx.event.updateMany({ where: { id: event.id, status: event.status }, data: { status: target } })
    if (updated.count > 0) await bumpLiveVersion(event.id, tx)
  })
  redirect(`/admin/events/${event.id}?status=1`)
}

/**
 * Gibt das Event einem weiteren BESTEHENDEN Konto frei (wie in Seating). Nur owner. Legt nie ein
 * Konto an - wer noch keins hat, wird erst unter /admin/users eingeladen. "Nicht gefunden" verrät
 * eingeloggten Besitzer*innen, ob eine Adresse ein Konto hat - das ist beabsichtigt, sonst wäre
 * Freigeben kaum bedienbar.
 */
export async function shareEvent(formData: FormData) {
  const user = await requireUser('/admin/events')
  const event = await loadEventForUser(formString(formData, 'eventId', 50), user)
  if (!event || !canManageEvent(event.level)) redirect('/admin/events')

  const email = normalizeEmail(formString(formData, 'email', 254))
  const target = email ? await prisma.user.findUnique({ where: { email }, select: { id: true } }) : null
  if (!target) redirect(`/admin/events/${event.id}/einstellungen?abschnitt=freigaben&shareError=notfound#freigaben`)
  if (target.id === event.ownerId) redirect(`/admin/events/${event.id}/einstellungen?abschnitt=freigaben&shareError=owner#freigaben`)

  await prisma.eventAccess.upsert({
    where: { eventId_userId: { eventId: event.id, userId: target.id } },
    update: {},
    create: { eventId: event.id, userId: target.id }
  })
  redirect(`/admin/events/${event.id}/einstellungen?abschnitt=freigaben&shared=1#freigaben`)
}

/** Nimmt eine Freigabe zurück. Nur owner des betroffenen Events. */
export async function unshareEvent(formData: FormData) {
  const user = await requireUser('/admin/events')
  const access = await prisma.eventAccess.findUnique({ where: { id: formString(formData, 'accessId', 50) }, select: { id: true, eventId: true } })
  if (!access) redirect('/admin/events')
  const event = await loadEventForUser(access.eventId, user)
  if (!event || !canManageEvent(event.level)) redirect('/admin/events')

  await prisma.eventAccess.delete({ where: { id: access.id } })
  redirect(`/admin/events/${event.id}/einstellungen?abschnitt=freigaben&unshared=1#freigaben`)
}

/** Löscht das Event samt Freigaben, Spuren, Punkten, Verlauf und Gast-Sitzungen (Cascade). Nur owner. */
export async function deleteEvent(formData: FormData) {
  const user = await requireUser('/admin/events')
  const event = await loadEventForUser(formString(formData, 'eventId', 50), user)
  if (!event || !canManageEvent(event.level)) redirect('/admin/events')

  await prisma.event.delete({ where: { id: event.id } })
  redirect('/admin/events?deleted=1')
}
