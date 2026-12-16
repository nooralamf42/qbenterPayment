'use client'

import { useEffect, useState } from 'react'
import { useSearchParams } from 'next/navigation'

/** Same shape as makeLinkRef() produces; anything else is not ours and is not sent. */
const LINK_REF = /^[0-9a-z]{12}$/

/** How long the page must stay open before the visit counts. Mail-security scanners that
 *  pre-open links tend to grab the page and leave; a person is still looking a second later. */
const VIEW_DELAY_MS = 1500

/** Reports that the payment page was opened from an email, when the link carries `?r=<ref>`.
 *  Runs in the browser after render, never on the server, so a link that is merely fetched by
 *  a scanner is not counted. Fires once per ref per tab: moving between the login steps
 *  re-renders the page but is not a new visit. Failures are ignored — tracking must never get
 *  in the way of a customer paying. */
export function useLinkViewBeacon() {
  const searchParams = useSearchParams()
  // Latched from the first render. useParamPaymentDetails immediately re-pushes the page as
  // `/login?token=…`, which drops `r` — reading it live made the effect clean up and cancel
  // the pending report before it ever fired.
  const [ref] = useState(() => searchParams.get('r'))

  useEffect(() => {
    if (!ref || !LINK_REF.test(ref)) return
    const seenKey = `link-view:${ref}`
    try {
      if (sessionStorage.getItem(seenKey)) return
    } catch {
      // Storage blocked (private mode on some browsers): still report, at worst twice.
    }

    const timer = setTimeout(() => {
      if (document.visibilityState !== 'visible') return
      try {
        sessionStorage.setItem(seenKey, '1')
      } catch {}
      fetch('/api/track/link-view', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ r: ref }),
        keepalive: true,
      }).catch(() => {})
    }, VIEW_DELAY_MS)

    return () => clearTimeout(timer)
  }, [ref])
}
