/**
 * POST /api/admin/assist/brief: admin only. Claude reads one case and returns
 * a brief (lib/supportAssist): what happened, where it stands, the next step,
 * and a reply drafted in Thai with English underneath. Nothing is sent or
 * changed here; the person reading it decides and presses the buttons.
 *
 * Body: { orderId?: string, ticketId?: string }  (one of them)
 * → { brief } | { error, code }
 */

import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/adminAuth'
import { createAdminClient } from '@/lib/supabase/admin'
import { UUID_RE } from '@/lib/adminOrders'
import { ASSIST_ERROR_TEXT, type AssistErrorCode } from '@/lib/supportAssist'
import { AssistError, briefCase } from '@/lib/supportAssist.server'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 90

const STATUS: Record<AssistErrorCode, number> = {
    no_key: 503, auth: 502, billing: 502, rate_limit: 429, refused: 422, not_found: 404, unavailable: 502,
}

export async function POST(req: NextRequest) {
    const gate = await requireAdmin()
    if (gate) return gate

    const body = await req.json().catch(() => ({}))
    const orderId = typeof body?.orderId === 'string' && UUID_RE.test(body.orderId) ? body.orderId : null
    const ticketId = typeof body?.ticketId === 'string' && UUID_RE.test(body.ticketId) ? body.ticketId : null
    if (!orderId && !ticketId) return NextResponse.json({ error: 'Name an order or a ticket' }, { status: 400 })

    try {
        const brief = await briefCase(createAdminClient(), { orderId, ticketId })
        return NextResponse.json({ brief }, { headers: { 'Cache-Control': 'no-store' } })
    } catch (e) {
        const code: AssistErrorCode = e instanceof AssistError ? e.code : 'unavailable'
        return NextResponse.json({ error: ASSIST_ERROR_TEXT[code], code }, { status: STATUS[code] })
    }
}
