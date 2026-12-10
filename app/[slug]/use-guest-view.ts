'use client'

import { useCallback, useEffect } from 'react'
import { usePolledView, type PollConnection } from 'suite-kit/ui'
import type { GuestPayload } from '../lib/guest/payload'
import { forgetView, rememberView } from '../lib/guest/offline'

/** Alle 20-30 s (zufällig verteilt, damit nicht alle Gäste im selben Moment fragen) und sofort beim Zurückkehren. */
const POLL_MIN_MS = 20_000
const POLL_JITTER_MS = 10_000

export type Connection = PollConnection

/**
 * Hält Gästeansicht und Tafel aktuell mit dem Polling-Hook aus suite-kit (`usePolledView`: ETag, nur bei sichtbarem
 * Tab, sofort beim Zurückkehren, letzter Stand ohne Netz) und merkt sich jeden Stand im Browser (remember - nicht bei
 * der Vorschau). displayKey: Tafel-Link eines geschützten Events (?k=...); Gästeansichten schicken stattdessen ihr
 * Cookie mit.
 */
export function useGuestView(slug: string, initial: GuestPayload, initialEtag: string, remember: boolean, displayKey?: string) {
  useEffect(() => {
    if (remember) rememberView(slug, initial)
  }, [slug, initial, remember])

  const onData = useCallback((next: GuestPayload) => {
    if (remember) rememberView(slug, next)
  }, [slug, remember])
  const onGone = useCallback(() => forgetView(slug), [slug])
  const url = `/api/view/${encodeURIComponent(slug)}${displayKey ? `?k=${encodeURIComponent(displayKey)}` : ''}`
  const { data: payload, connection } = usePolledView<GuestPayload>(url, initial, initialEtag, {
    intervalMs: POLL_MIN_MS, jitterMs: POLL_JITTER_MS, onData, onGone
  })
  return { payload, connection }
}
