import { NextRequest, NextResponse } from 'next/server'
import * as Sentry from '@sentry/nextjs'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendSupportDigestEmail } from '@/lib/courier'
import { buildSupportDigest } from '@/lib/supportDigest.server'
import { expectedCronAuth } from '@/lib/cronAuth'

/**
 * The morning support report (daily 01:00 UTC = 08:00 Bangkok, see vercel.json).
 *
 * One email to the support inbox listing every case that needs a person
 * today: paid orders that have not moved, tracking numbers the carrier cannot
 * find, refunds Stripe closed without paying the buyer, and open tickets
 * (lib/supportDigest.server). A refund that is only waiting on the buyer's
 * bank details is not listed: Stripe chases the buyer itself. With
 * ANTHROPIC_API_KEY set, Claude adds a suggested action per case; without it
 * the facts go out alone.
 *
 * Nothing is sent on a morning with nothing to report. `?dry=1` returns the
 * report as JSON (the email body under `html`) and sends no email (same
 * CRON_SECRET), for checking the content without mailing the inbox. A dry run
 * still brings each waiting refund's stored status into step with Stripe.
 */

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 120

export async function GET(request: NextRequest) {
    if (request.headers.get('authorization') !== expectedCronAuth()) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const dry = request.nextUrl.searchParams.get('dry') === '1'
    try {
        const digest = await buildSupportDigest(createAdminClient())
        if (dry) return NextResponse.json({ ok: true, dry: true, ...digest })
        if (digest.cases.length === 0) return NextResponse.json({ ok: true, sent: false, cases: 0 })
        const sent = await sendSupportDigestEmail({ title: digest.title, html: digest.html })
        return NextResponse.json({ ok: true, sent, cases: digest.cases.length, advised: digest.advised })
    } catch (e) {
        Sentry.captureException(e, { tags: { cron: 'support-digest' } })
        console.error('[support-digest] failed:', e)
        return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : 'failed' }, { status: 500 })
    }
}
