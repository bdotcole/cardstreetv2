/**
 * POST /api/admin/orders/[id]/tracking
 *
 * The support team records, for the seller, how a parcel left: the carrier
 * and the number from the counter receipt. Sellers send these by Line, by
 * chat or in a photo (order 311ec35e, 2026-11-18) and until now only the
 * seller's own app could enter them, so the order sat frozen until they did.
 *
 * It runs the very code the seller's "Send it myself" button runs
 * (lib/parcels), for the parcel this order belongs to:
 *   - paid, no label         -> shipSelf: orders move to shipped, buyer notified
 *   - label made, unscanned  -> handOffParcel: same, the unused label is retired
 *   - already sent           -> the carrier and number are corrected in place
 *                               (a typo, the wrong carrier); the buyer is not
 *                               notified again, and 17TRACK follows the new number
 *
 * Body: { carrier: string, trackingNumber?: string }
 */

import { NextRequest, NextResponse } from 'next/server'
import { requireAdminUser } from '@/lib/adminAuth'
import { createAdminClient } from '@/lib/supabase/admin'
import { UUID_RE } from '@/lib/adminOrders'
import { isRealWaybill } from '@/lib/orderGroups'
import { isByHand, normalizeTrackingNumber } from '@/lib/carriers'
import { HANDOFF_CARRIER_MAX, HANDOFF_TRACKING_MAX, handOffParcel, shipSelf } from '@/lib/parcels'
import { registerParcelTracking } from '@/lib/externalTracking'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 30

interface LabelStub {
    order_id?: string
    tracking_number: string | null
    status: string | null
    handed_off_at: string | null
    handoff_tracking_number: string | null
}
interface OrderStub {
    id: string
    seller_id: string
    buyer_id: string
    status: string
    transfer_group: string | null
    break_spot_id: string | null
    shipping_labels: LabelStub | LabelStub[] | null
}

const ORDER_COLS = 'id, seller_id, buyer_id, status, transfer_group, break_spot_id, shipping_labels(tracking_number, status, handed_off_at, handoff_tracking_number)'
const UNLABELLED = ['paid', 'processing']
const IN_FLIGHT = ['shipped', 'in_transit', 'out_for_delivery']

const labelOf = (o: OrderStub) => (Array.isArray(o.shipping_labels) ? o.shipping_labels[0] ?? null : o.shipping_labels)

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const gate = await requireAdminUser()
    if (gate instanceof NextResponse) return gate
    const { id } = await params
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    const body = await req.json().catch(() => ({}))
    const carrier = typeof body?.carrier === 'string' ? body.carrier.replace(/\s+/g, ' ').trim() : ''
    const trackingNumber = typeof body?.trackingNumber === 'string' ? normalizeTrackingNumber(body.trackingNumber) : ''
    if (!carrier || carrier.length > HANDOFF_CARRIER_MAX) return NextResponse.json({ error: 'Choose the carrier the parcel left with' }, { status: 400 })
    if (trackingNumber.length > HANDOFF_TRACKING_MAX) return NextResponse.json({ error: 'That tracking number is too long' }, { status: 400 })
    if (!trackingNumber && !isByHand(carrier)) return NextResponse.json({ error: 'Enter the tracking number from the receipt' }, { status: 400 })

    const admin = createAdminClient()
    const { data: order, error } = await admin.from('orders').select(ORDER_COLS).eq('id', id).maybeSingle<OrderStub>()
    if (error) return NextResponse.json({ error: 'Could not load the order' }, { status: 500 })
    if (!order) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    if (order.break_spot_id) return NextResponse.json({ error: 'Live-break orders ship as one parcel after the show' }, { status: 409 })

    // The other orders in this checkout: a parcel is usually the whole checkout.
    const siblings: OrderStub[] = order.transfer_group
        ? ((await admin.from('orders').select(ORDER_COLS).eq('transfer_group', order.transfer_group)).data ?? []) as OrderStub[]
        : [order]
    const sameParties = (o: OrderStub) => o.seller_id === order.seller_id && o.buyer_id === order.buyer_id && !o.break_spot_id
    const label = labelOf(order)
    const who = `admin ${gate.user.id}`

    try {
        // 1. Paid and nothing made yet: the parcel is the checkout's unlabelled orders.
        if (UNLABELLED.includes(order.status) && !label?.tracking_number) {
            const orderIds = siblings.filter((o) => sameParties(o) && UNLABELLED.includes(o.status) && !labelOf(o)?.tracking_number).map((o) => o.id)
            const result = await shipSelf(admin, { sellerId: order.seller_id, orderIds: orderIds.length ? orderIds : [order.id], carrier, trackingNumber: trackingNumber || null })
            if (!result.ok) return NextResponse.json({ error: result.error, code: result.code }, { status: result.status })
            console.log(`[admin/orders/tracking] ${who} self-shipped ${result.orderIds.length} order(s) via ${carrier} for seller ${order.seller_id}`)
            return NextResponse.json({ ok: true, mode: 'shipped', orderIds: result.orderIds, tracked: result.tracked, notified: true })
        }

        // 2. A label exists and nobody has scanned it: the parcel is every order on that waybill.
        if (order.status === 'label_generated' && label && !label.handed_off_at) {
            let orderIds = [order.id]
            if (isRealWaybill(label.tracking_number)) {
                const { data: rows } = await admin.from('shipping_labels').select('order_id').eq('tracking_number', label.tracking_number)
                const onWaybill = new Set((rows ?? []).map((r: { order_id: string }) => r.order_id))
                const { data: same } = await admin.from('orders').select('id, seller_id, status').in('id', [...onWaybill])
                orderIds = ((same ?? []) as { id: string; seller_id: string; status: string }[])
                    .filter((o) => o.seller_id === order.seller_id && o.status === 'label_generated')
                    .map((o) => o.id)
            } else {
                orderIds = siblings.filter((o) => sameParties(o) && o.status === 'label_generated' && !labelOf(o)?.handed_off_at).map((o) => o.id)
            }
            const result = await handOffParcel(admin, { sellerId: order.seller_id, orderIds: orderIds.length ? orderIds : [order.id], carrier, trackingNumber: trackingNumber || null })
            if (!result.ok) return NextResponse.json({ error: result.error, code: result.code }, { status: result.status })
            console.log(`[admin/orders/tracking] ${who} handed off ${result.orderIds.length} order(s) via ${carrier} for seller ${order.seller_id}`)
            return NextResponse.json({ ok: true, mode: 'shipped', orderIds: result.orderIds, tracked: !!trackingNumber, notified: true })
        }

        // 3. Already sent under a number the seller gave: correct it in place.
        if (label?.handed_off_at && IN_FLIGHT.includes(order.status)) {
            const old = label.handoff_tracking_number
            const orderIds = siblings
                .filter((o) => sameParties(o) && IN_FLIGHT.includes(o.status) && !!labelOf(o)?.handed_off_at && (labelOf(o)?.handoff_tracking_number ?? null) === (old ?? null))
                .map((o) => o.id)
            const ids = orderIds.length ? orderIds : [order.id]
            const now = new Date().toISOString()
            const fields = { handoff_carrier: carrier, handoff_tracking_number: trackingNumber || null, status: 'picked_up', updated_at: now }
            // Forget what 17TRACK said about the old number, or the new one inherits its status.
            const reset = { track17_status: null, track17_checked_at: null, track17_registered_at: null, track17_carrier: null }
            let write = await admin.from('shipping_labels').update({ ...fields, ...reset }).in('order_id', ids).not('handed_off_at', 'is', null).select('order_id')
            if (write.error && (write.error.code === 'PGRST204' || write.error.code === '42703')) {
                write = await admin.from('shipping_labels').update(fields).in('order_id', ids).not('handed_off_at', 'is', null).select('order_id')
            }
            if (write.error) return NextResponse.json({ error: write.error.message }, { status: 500 })
            const changed = (write.data ?? []).map((r: { order_id: string }) => r.order_id)
            if (changed.length === 0) return NextResponse.json({ error: 'Nothing to correct on this order' }, { status: 409 })
            const tracked = await registerParcelTracking(admin, { trackingNumber: trackingNumber || null, carrier, orderIds: changed })
            console.log(`[admin/orders/tracking] ${who} corrected the number on ${changed.length} order(s): ${old ?? 'none'} -> ${trackingNumber || 'none'} (${carrier})`)
            return NextResponse.json({ ok: true, mode: 'corrected', orderIds: changed, tracked, notified: false })
        }
    } catch (e) {
        console.error('[admin/orders/tracking] failed:', e)
        return NextResponse.json({ error: e instanceof Error ? e.message : 'Could not record the tracking number' }, { status: 500 })
    }

    return NextResponse.json({
        error: label && !label.handed_off_at && order.status !== 'label_generated'
            ? 'Flash has already scanned this parcel under our label; its status updates on its own.'
            : `Nothing to record: the order is ${order.status.replace(/_/g, ' ')}.`,
    }, { status: 409 })
}
