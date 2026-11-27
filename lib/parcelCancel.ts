/**
 * A waybill nobody will use is cancelled at Flash.
 *
 * lib/orderRefunds cancels paid orders that have not shipped. Some of them
 * already carry a Flash waybill (the seller pressed Book a Flash courier, or
 * the label predates 2026-11-16), and until 2026-11-27 nothing told Flash. On
 * 2026-11-26 a seller booked a courier for five cards and cancelled all five
 * 55 seconds later: the buyer was refunded, and the courier stayed booked for
 * a parcel that no longer existed (waybill TH47139DHQBN4I). Eight waybills of
 * cancelled orders were still open at Flash by then.
 *
 * Rule: a waybill is dead when Flash has not scanned it, the seller has not
 * handed it off, and EVERY order on it is cancelled. A parcel can hold
 * several checkouts, and a seller can cancel one card of a checkout and send
 * the rest, so a waybill with any order still to ship is left exactly as it
 * is; lib/parcels attachToParcel and bookPickup read such a parcel as the
 * orders still on their way. A dead waybill is cancelled at Flash. Its
 * courier booking is cancelled too, unless the seller has another parcel
 * waiting for a courier: Flash may answer two bookings from one address with
 * one ticket, and that courier still has something to collect. The label rows
 * then read status 'cancelled' and pickup_status 'cancelled', which is also
 * what makes a second call a no-op.
 *
 * refundAndCancelOrders calls this last, after the money, the orders and the
 * notices. Nothing here may fail or hold up a refund: every Flash call is
 * bounded by FLASH_CANCEL_TIMEOUT_MS (the client itself has no timeout) and
 * every failure is a Sentry warning with the waybill in it, never a throw.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import * as Sentry from '@sentry/nextjs';
import { cancelOrder, cancelPickup } from '@/lib/flashExpress';
import { isRealWaybill } from '@/lib/orderGroups';

export const FLASH_CANCEL_TIMEOUT_MS = 6000;

/** The two Flash calls, injectable so the rule can be checked without Flash. */
export interface FlashCancelClient {
    cancelOrder: (pno: string) => Promise<void>;
    cancelPickup: (ticketPickupId: string) => Promise<void>;
}

export interface DeadWaybillResult {
    trackingNumber: string;
    orderIds: string[];
    /** Flash accepted the waybill cancellation. */
    waybillCancelled: boolean;
    /**
     * cancelled: the courier booking was cancelled at Flash.
     * kept: a courier was booked, and the seller has another parcel waiting for one.
     * none: no courier was booked for this parcel.
     * failed: Flash refused, or we could not tell whether another parcel is waiting.
     */
    pickup: 'cancelled' | 'kept' | 'none' | 'failed';
}

interface WaybillOrder { id: string; status: string; seller_id: string }
interface WaybillRow {
    order_id: string;
    status: string | null;
    pickup_status: string | null;
    pickup_id: string | null;
    handed_off_at?: string | null;
    orders: WaybillOrder | WaybillOrder[] | null;
}

function one<T>(v: T | T[] | null | undefined): T | null {
    return Array.isArray(v) ? v[0] ?? null : v ?? null;
}

function isMissingColumn(err: { code?: string } | null | undefined): boolean {
    return err?.code === 'PGRST204' || err?.code === '42703';
}

function bounded<T>(work: Promise<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} got no answer in ${FLASH_CANCEL_TIMEOUT_MS} ms`)), FLASH_CANCEL_TIMEOUT_MS);
    });
    return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

function warn(message: string, extra: Record<string, unknown>): void {
    console.error(`[ParcelCancel] ${message}`, extra);
    Sentry.captureMessage(message, { level: 'warning', tags: { handler: 'parcelCancel' }, extra });
}

/**
 * Cancel at Flash every waybill in `trackingNumbers` that is dead (see the
 * file header); the rest are left alone and not reported. `sellerId` is the
 * seller the cancelled orders belong to.
 */
export async function cancelDeadWaybills(
    admin: SupabaseClient,
    p: { trackingNumbers: string[]; sellerId: string },
    flash: FlashCancelClient = { cancelOrder, cancelPickup },
): Promise<DeadWaybillResult[]> {
    const results: DeadWaybillResult[] = [];
    const pnos = [...new Set(p.trackingNumbers.filter((pno) => isRealWaybill(pno)))];

    for (const pno of pnos) {
        const cols = (withHandoff: boolean) =>
            `order_id, status, pickup_status, pickup_id${withHandoff ? ', handed_off_at' : ''}, orders!inner(id, status, seller_id)`;
        let { data, error } = await admin.from('shipping_labels').select(cols(true)).eq('tracking_number', pno);
        if (error && isMissingColumn(error)) {
            ({ data, error } = await admin.from('shipping_labels').select(cols(false)).eq('tracking_number', pno));
        }
        if (error) {
            warn('Could not read a waybill after its order was cancelled', { pno, error: error.message });
            continue;
        }
        const rows = (data ?? []) as unknown as WaybillRow[];
        if (rows.length === 0) continue;

        // Flash has it, the seller sent it another way, or it was cancelled before.
        if (rows.some((r) => r.handed_off_at || (r.status && r.status !== 'created'))) continue;
        // Something on this waybill still ships.
        if (rows.some((r) => one(r.orders)?.status !== 'cancelled')) continue;
        // Not this seller's parcel: the caller passed a number it should not have.
        if (rows.some((r) => one(r.orders)?.seller_id !== p.sellerId)) continue;

        const orderIds = rows.map((r) => r.order_id);
        const result: DeadWaybillResult = { trackingNumber: pno, orderIds, waybillCancelled: false, pickup: 'none' };

        try {
            await bounded(flash.cancelOrder(pno), `Flash waybill cancel for ${pno}`);
            result.waybillCancelled = true;
        } catch (err) {
            warn('A cancelled order left its waybill open at Flash', { pno, orderIds, error: err instanceof Error ? err.message : String(err) });
        }

        // The ticket of the live booking only: a card cancelled out of the
        // parcel earlier keeps the id of a booking Flash has since replaced.
        const bookedRows = rows.filter((r) => r.pickup_status === 'scheduled');
        if (bookedRows.length > 0) {
            const ticketId = bookedRows.find((r) => r.pickup_id)?.pickup_id ?? null;
            result.pickup = await releaseCourier(admin, flash, { pno, ticketId, sellerId: p.sellerId, orderIds });
        }

        const fields: Record<string, unknown> = { updated_at: new Date().toISOString() };
        if (result.waybillCancelled) fields.status = 'cancelled';
        // 'kept' still clears the row: this parcel is not what the courier comes for.
        const pickupCleared = result.pickup === 'cancelled' || result.pickup === 'kept';
        if (pickupCleared) fields.pickup_status = 'cancelled';
        if (result.waybillCancelled || pickupCleared) {
            let { error: markErr } = await admin
                .from('shipping_labels')
                .update(pickupCleared ? { ...fields, pickup_cancelled_at: fields.updated_at } : fields)
                .eq('tracking_number', pno);
            if (markErr && isMissingColumn(markErr)) {
                ({ error: markErr } = await admin.from('shipping_labels').update(fields).eq('tracking_number', pno));
            }
            if (markErr) warn('Waybill cancelled at Flash but the label rows were not marked', { pno, error: markErr.message });
        }

        console.log(`[ParcelCancel] Waybill ${pno} (${orderIds.length} cancelled order(s)): waybill ${result.waybillCancelled ? 'cancelled' : 'NOT cancelled'}, courier ${result.pickup}`);
        results.push(result);
    }
    return results;
}

/**
 * The courier booked for a dead parcel. Left booked when the seller has
 * another unscanned parcel waiting for a courier; when we cannot tell, it is
 * also left (an unneeded courier is cheaper than a needed one cancelled).
 */
async function releaseCourier(
    admin: SupabaseClient,
    flash: FlashCancelClient,
    p: { pno: string; ticketId: string | null; sellerId: string; orderIds: string[] },
): Promise<DeadWaybillResult['pickup']> {
    const { data: waiting, error } = await admin
        .from('shipping_labels')
        .select('tracking_number, orders!inner(seller_id, status)')
        .eq('pickup_status', 'scheduled')
        .eq('orders.seller_id', p.sellerId)
        .eq('orders.status', 'label_generated')
        .neq('tracking_number', p.pno)
        .limit(1);
    if (error) {
        warn('Could not tell whether the seller has another parcel waiting for a courier', { pno: p.pno, error: error.message });
        return 'failed';
    }
    if ((waiting ?? []).length > 0) return 'kept';
    if (!p.ticketId) {
        warn('A cancelled parcel has a courier booked but no ticket id to cancel', { pno: p.pno, orderIds: p.orderIds });
        return 'failed';
    }
    try {
        await bounded(flash.cancelPickup(p.ticketId), `Flash pickup cancel for ticket ${p.ticketId}`);
        return 'cancelled';
    } catch (err) {
        warn('A cancelled order left its courier booked at Flash', {
            pno: p.pno, ticketId: p.ticketId, orderIds: p.orderIds, error: err instanceof Error ? err.message : String(err),
        });
        return 'failed';
    }
}
