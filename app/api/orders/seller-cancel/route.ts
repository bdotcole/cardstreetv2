/**
 * POST /api/orders/seller-cancel
 *
 * The seller cannot send a paid order: the card sold somewhere else, cannot be
 * found, or is damaged. This cancels it and refunds the buyer in full, at
 * once, through lib/orderRefunds (the Stripe refund on the seller's connected
 * account with our fee returned, the listing taken down, the buyer's
 * collection row and the internal-pricing sale removed, both sides told).
 *
 * Before 2026-11-22 a seller had no way to do this. A paid order was cancelled
 * only when the buyer asked after 7 days, the 8-day cron ran, or an admin
 * pressed Cancel and refund, so a seller who knew within the hour that the
 * card was gone wrote to us on Facebook, or said nothing and the buyer waited
 * out the clock.
 *
 * Works per card: a seller missing one card of five cancels that one and ships
 * the other four. Orders from more than one checkout (a combined parcel) are
 * refunded one checkout at a time, since each checkout is its own Stripe
 * payment; a checkout that fails is reported next to the ones that went
 * through.
 *
 * Rule (lib/orderDisputes canSellerCancel, mirrored by the Can't send link on
 * both seller surfaces): the caller's own orders, nothing shipped yet (no
 * Flash scan, no handoff), no label being minted this second. Live-break
 * spots and auction wins are refused: those are settled by support.
 *
 * Body: { orderIds: string[], reason: SellerCancelReason }
 * Auth: cookie session; every order must belong to the caller as seller.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { embedArray } from '@/lib/utils/embed';
import { canSellerCancel, isAuctionOrder, isSellerCancelReason, isUnshippedOrder, type SellerCancelReason } from '@/lib/orderDisputes';
import { refundAndCancelOrders } from '@/lib/orderRefunds';
import { checkRateLimit } from '@/lib/rateLimit';

export const runtime = 'nodejs';
// One Stripe refund per checkout, in sequence.
export const maxDuration = 60;

const MAX_ORDERS = 50;

const REASON_NOTE: Record<SellerCancelReason, string> = {
    sold_elsewhere: 'Seller cancelled: the card sold somewhere else',
    cannot_find: 'Seller cancelled: cannot find the card',
    damaged: 'Seller cancelled: the card is damaged',
    other: 'Seller cancelled: another reason',
};

interface OrderRow {
    id: string;
    seller_id: string | null;
    status: string;
    transfer_group: string | null;
    break_spot_id: string | null;
    payment_method: string | null;
    shipping_labels: unknown;
}

export async function POST(req: NextRequest) {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const orderIds: string[] = Array.isArray(body?.orderIds)
        ? [...new Set<string>(body.orderIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0))]
        : [];
    if (orderIds.length === 0 || orderIds.length > MAX_ORDERS) {
        return NextResponse.json({ error: 'Pick at least one order', code: 'NO_ORDERS' }, { status: 400 });
    }
    if (!isSellerCancelReason(body?.reason)) {
        return NextResponse.json({ error: 'Pick a reason', code: 'BAD_REASON' }, { status: 400 });
    }
    const reason: SellerCancelReason = body.reason;

    const admin = createAdminClient();
    const { data, error } = await admin
        .from('orders')
        .select('id, seller_id, status, transfer_group, break_spot_id, payment_method, shipping_labels(tracking_number, status, handed_off_at)')
        .in('id', orderIds);
    if (error) return NextResponse.json({ error: error.message, code: 'LOOKUP_FAILED' }, { status: 500 });
    const orders = (data ?? []) as unknown as OrderRow[];
    if (orders.length !== orderIds.length) {
        return NextResponse.json({ error: 'Order not found', code: 'NOT_FOUND' }, { status: 404 });
    }
    if (orders.some((o) => o.seller_id !== user.id)) {
        return NextResponse.json({ error: 'Not your order', code: 'FORBIDDEN' }, { status: 403 });
    }
    if (orders.some((o) => o.break_spot_id)) {
        return NextResponse.json({ error: 'Live-break orders are refunded from the stream', code: 'LIVE_BREAK' }, { status: 409 });
    }
    // An auction win has a runner-up who may be offered the card
    // (lib/auctionSettlement); undoing one is a support decision.
    if (orders.some(isAuctionOrder)) {
        return NextResponse.json({ error: 'Contact support to cancel an auction sale', code: 'AUCTION_ORDER' }, { status: 409 });
    }

    const labelOf = (o: OrderRow) => embedArray(o.shipping_labels as any)[0] as any;
    if (!orders.every((o) => isUnshippedOrder(o, labelOf(o)))) {
        return NextResponse.json(
            { error: 'This parcel has already left, or the order is already closed', code: 'NOT_UNSHIPPED' },
            { status: 409 },
        );
    }
    if (!orders.every((o) => canSellerCancel(o, labelOf(o)))) {
        return NextResponse.json(
            { error: 'A label is being created for this order; try again in a minute', code: 'IN_PROGRESS' },
            { status: 409 },
        );
    }

    const rl = await checkRateLimit(`seller-cancel:${user.id}:1d`, { windowSeconds: 86400, max: 20 });
    if (!rl.allowed) {
        return NextResponse.json({ error: 'Too many cancellations today; contact support', code: 'RATE_LIMITED' }, { status: 429 });
    }

    // One refund per checkout (each is one Stripe payment), oldest first.
    const byCheckout = new Map<string, string[]>();
    for (const o of orders) {
        const key = o.transfer_group || `solo:${o.id}`;
        byCheckout.set(key, [...(byCheckout.get(key) || []), o.id]);
    }

    const cancelledOrderIds: string[] = [];
    let amountThb = 0;
    const failed: { orderIds: string[]; status: number; code: string; error: string }[] = [];
    for (const ids of byCheckout.values()) {
        try {
            const result = await refundAndCancelOrders(admin, {
                orderIds: ids,
                source: 'seller_cancel',
                actorId: user.id,
                note: REASON_NOTE[reason],
            });
            if (result.ok) {
                cancelledOrderIds.push(...result.orderIds);
                amountThb += result.amountThb;
            } else {
                failed.push({ orderIds: ids, status: result.status, code: result.code, error: result.error });
            }
        } catch (err: any) {
            console.error('[Orders/SellerCancel] Error:', err);
            failed.push({ orderIds: ids, status: 500, code: 'REFUND_FAILED', error: err?.message || 'Refund failed' });
        }
    }

    if (cancelledOrderIds.length === 0) {
        const first = failed[0];
        return NextResponse.json({ error: first.error, code: first.code }, { status: first.status });
    }
    return NextResponse.json({ ok: true, cancelledOrderIds, amountThb, failed });
}
