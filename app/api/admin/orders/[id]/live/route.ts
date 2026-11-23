/**
 * GET /api/admin/orders/[id]/live: admin only. What is true about this order
 * right now, asked from the carrier, Stripe and Courier (lib/adminCase.server):
 * the parcel's latest scan, the state of any refund, and whether our last
 * notices reached the buyer and the seller. Separate from the order read so
 * the page opens at once and these fill in a moment later. Read-only.
 */

import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/adminAuth'
import { createAdminClient } from '@/lib/supabase/admin'
import { UUID_RE } from '@/lib/adminOrders'
import { ORDER_SELECT, type OrderRow } from '@/lib/adminOrders.server'
import { loadOrderLive } from '@/lib/adminCase.server'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 30

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
    const gate = await requireAdmin()
    if (gate) return gate

    const { id } = await params
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    const admin = createAdminClient()
    const { data: row, error } = await admin.from('orders').select(ORDER_SELECT).eq('id', id).maybeSingle<OrderRow>()
    if (error) {
        console.error('[admin/orders/live] order read failed:', error.message)
        return NextResponse.json({ error: 'Could not load the order' }, { status: 500 })
    }
    if (!row) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    const emailOf = async (userId: string | null) =>
        userId ? (await admin.auth.admin.getUserById(userId)).data?.user?.email ?? null : null
    const [buyerEmail, sellerEmail, refund] = await Promise.all([
        emailOf(row.buyer_id),
        emailOf(row.seller_id),
        admin.from('order_refunds').select('order_id').eq('order_id', id).maybeSingle(),
    ])

    const live = await loadOrderLive(admin, row, { buyerEmail, sellerEmail }, !!refund.data)
    return NextResponse.json({ live }, { headers: { 'Cache-Control': 'no-store' } })
}
