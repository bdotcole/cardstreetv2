/**
 * Parcels: the Flash waybill is minted when the SELLER is ready, not at
 * payment.
 *
 * Fulfilment used to create one waybill per seller per checkout the moment
 * the buyer paid. A buyer who bought twice from one seller (usually topping a
 * cart up to the shop minimum) then produced two labels, two pickup tickets
 * and two Flash fees for cards that fit one envelope, and folding them back
 * together meant cancelling waybills at Flash. Minting late dissolves all of
 * that: orders rest at 'paid' with no label until the seller presses Create
 * label, and at that moment the seller chooses what travels together.
 *
 *   - mintParcel: one waybill for a set of this seller's unlabelled orders
 *     from ONE buyer (one checkout, or several combined). Shipment, label
 *     PDF, a courier pickup only if the seller chose one, label rows, status
 *     flip, label email.
 *   - attachToParcel: add unlabelled orders to a waybill of the same buyer
 *     that Flash has not scanned yet. No new waybill, nothing cancelled; the
 *     seller just puts more cards in the envelope.
 *   - bookPickup: book a Flash courier for a parcel that already has its
 *     label (the seller chose drop-off and changed their mind, or the courier
 *     never came).
 *
 * Both claim the orders first by inserting a PENDING shipping_labels row per
 * order (plain insert, so the UNIQUE order_id makes a concurrent second click
 * fail instead of minting a second waybill: Flash does not dedupe on
 * outTradeNo, and order 26126d8d once shipped under a waybill the DB never
 * stored). A claim older than CLAIM_STALE_MS is a crashed attempt and is
 * taken over. Flash re-weighs at the depot, so the declared weight only
 * needs to be a fair estimate for the whole parcel.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import * as Sentry from '@sentry/nextjs';
import {
    createShipmentWithCityFallback,
    generateLabel,
    requestPickup,
    isRegionError,
    estimateParcelWeightGramsForItems,
    estimateParcelDimsCmForItems,
    type ParcelItemInfo,
} from '@/lib/flashExpress';
import { sendLabelGeneratedNotification, sendShippedNotification } from '@/lib/courier';
import { isRealWaybill, pickupBookedAt, PICKUP_REBOOK_AFTER_MS, type ShipMethod } from '@/lib/orderGroups';
import { isByHand, normalizeTrackingNumber } from '@/lib/carriers';
import { registerParcelTracking } from '@/lib/externalTracking';

export const SHIPPING_PROFILE_COLS =
    'id, display_name, phone_number, province, state, district, sub_district, postcode, address';
export const PENDING_WAYBILL = 'PENDING';
// shipping_labels.tracking_number for a parcel the seller shipped themselves
// (shipSelf): no Flash waybill exists, the carrier and number the seller gave
// sit in the handoff columns, and lib/orderGroups isRealWaybill excludes it so
// nothing polls Flash for it or offers to print it.
export const SELF_WAYBILL = 'SELF';
const CLAIM_STALE_MS = 2 * 60 * 1000;
// pickup_status while bookPickup is talking to Flash; arbitrates double taps.
const PICKUP_REQUESTING = 'requesting';
// Statuses an order can be labelled from. 'processing' is a legacy resting
// state some old rows still carry.
const LABEL_READY_STATUSES = ['paid', 'processing'];
// handOffParcel: only a labelled order (label_generated) can leave another
// way, and only while Flash has not touched the waybill. The label statuses
// that mean "no scan yet": a fresh waybill, or the MANUAL placeholder a region
// error leaves behind; every later status is written by a Flash scan (the
// webhook, reconcile-shipments, the track route).
const HANDOFF_FROM_STATUSES = ['label_generated'];
const UNSCANNED_LABEL_STATUSES = ['created', 'awaiting_manual'];
export const HANDOFF_CARRIER_MAX = 60;
export const HANDOFF_TRACKING_MAX = 60;

export interface WaybillFields {
    tracking_number: string;
    label_url: string | null;
    flash_order_id: string | null;
    flash_sort_code: string | null;
    pickup_id: string | null;
    pickup_status: string | null;
    courier_tracking_url: string | null;
}

/** A shipping_labels row that puts `orderId` on an existing waybill. */
export function waybillRowFor(orderId: string, waybill: WaybillFields) {
    return {
        order_id: orderId,
        tracking_number: waybill.tracking_number,
        carrier_name: 'Flash Express',
        status: 'created',
        label_url: waybill.label_url || 'N/A',
        flash_order_id: waybill.flash_order_id,
        flash_sort_code: waybill.flash_sort_code,
        pickup_id: waybill.pickup_id,
        pickup_status: waybill.pickup_status,
        courier_tracking_url: waybill.courier_tracking_url,
    };
}

export type ParcelResult =
    | { ok: true; trackingNumber: string; orderIds: string[]; manual: boolean; pickupBooked?: boolean }
    | { ok: false; status: number; code: string; error: string };

type Fail = Extract<ParcelResult, { ok: false }>;
const fail = (status: number, code: string, error: string): Fail => ({ ok: false, status, code, error });

interface OrderRow {
    id: string;
    seller_id: string;
    buyer_id: string;
    status: string;
    break_spot_id: string | null;
    created_at: string;
    listing: { card_data: any } | { card_data: any }[] | null;
    shipping_labels: LabelStub | LabelStub[] | null;
}

interface LabelStub {
    tracking_number: string | null;
    status: string | null;
    created_at: string | null;
}

interface ProfileRow {
    id: string;
    display_name: string | null;
    phone_number: string | null;
    province: string | null;
    state: string | null;
    district: string | null;
    sub_district: string | null;
    postcode: string | null;
    address: string | null;
}

function one<T>(v: T | T[] | null | undefined): T | null {
    return Array.isArray(v) ? v[0] ?? null : v ?? null;
}

function parcelItemsOf(orders: OrderRow[]): ParcelItemInfo[] {
    const items = orders.map((o) => {
        const cardData = one(o.listing)?.card_data;
        return {
            isSealed: cardData?.isSealed === true,
            productType: cardData?.productType ?? null,
        };
    });
    return items.length > 0 ? items : [{}];
}

function senderOf(p: ProfileRow) {
    return {
        srcName: p.display_name || 'Cardstreet Seller',
        srcPhone: p.phone_number || '0000000000',
        srcProvinceName: p.province || 'กรุงเทพมหานคร',
        srcCityName: p.state || p.district || 'เขตบางรัก',
        srcDistrictName: p.sub_district || p.district || 'บางรัก',
        srcPostalCode: p.postcode || '10500',
        srcDetailAddress: p.address || 'Cardstreet Platform',
    };
}

/**
 * The address a Flash courier collects from, as one line the seller can
 * check before booking. senderOf fills blanks with placeholders Flash
 * accepts; this shows only what the profile really holds.
 */
export function formatPickupAddress(p: Partial<ProfileRow> | null | undefined): string | null {
    if (!p) return null;
    const parts: string[] = [];
    for (const part of [p.address, p.sub_district || p.district, p.state, p.province, p.postcode]) {
        const v = (part || '').trim();
        if (v && !parts.includes(v)) parts.push(v);
    }
    return parts.length > 0 ? parts.join(', ') : null;
}

function recipientOf(p: ProfileRow) {
    return {
        dstName: p.display_name || 'Cardstreet Buyer',
        dstPhone: p.phone_number || '0000000000',
        dstProvinceName: p.province || 'กรุงเทพมหานคร',
        dstCityName: p.state || p.district || 'เขตบางรัก',
        dstDistrictName: p.sub_district || p.district || 'บางรัก',
        dstPostalCode: p.postcode || '10500',
        dstDetailAddress: p.address || 'Cardstreet Platform',
    };
}

/**
 * Load `orderIds` and refuse unless every one is this seller's, the same
 * buyer's, labellable and unlabelled. Clears stale PENDING claims on the way.
 */
async function loadUnlabelledOrders(
    admin: SupabaseClient,
    sellerId: string,
    orderIds: string[],
): Promise<{ ok: true; orders: OrderRow[]; buyerId: string } | Fail> {
    const ids = [...new Set(orderIds.filter((id) => typeof id === 'string' && id.length > 0))];
    if (ids.length === 0) return fail(400, 'NO_ORDERS', 'No orders given');

    const { data, error } = await admin
        .from('orders')
        .select('id, seller_id, buyer_id, status, break_spot_id, created_at, listing:listings(card_data), shipping_labels(tracking_number, status, created_at)')
        .in('id', ids);
    if (error) return fail(500, 'LOOKUP_FAILED', error.message);
    const orders = (data ?? []) as unknown as OrderRow[];
    if (orders.length !== ids.length) return fail(404, 'NOT_FOUND', 'Order not found');

    const buyers = new Set<string>();
    const staleClaims: string[] = [];
    for (const o of orders) {
        if (o.seller_id !== sellerId) return fail(403, 'FORBIDDEN', 'Not your order');
        if (o.break_spot_id) {
            return fail(409, 'LIVE_BREAK', 'Live-break orders ship as one consolidated parcel after the show');
        }
        if (!LABEL_READY_STATUSES.includes(o.status)) {
            return fail(409, 'NOT_LABELLABLE', `Order is ${o.status.replace(/_/g, ' ')}, not awaiting a label`);
        }
        const label = one(o.shipping_labels);
        if (label?.tracking_number) {
            if (isRealWaybill(label.tracking_number) || label.tracking_number === 'MANUAL') {
                return fail(409, 'ALREADY_LABELLED', 'This order already has a shipping label');
            }
            if (label.tracking_number === PENDING_WAYBILL) {
                const age = Date.now() - (Date.parse(label.created_at || '') || 0);
                if (age < CLAIM_STALE_MS) {
                    return fail(409, 'IN_PROGRESS', 'A label is already being created for this order');
                }
                staleClaims.push(o.id);
            }
        }
        buyers.add(o.buyer_id);
    }
    if (buyers.size !== 1) return fail(409, 'DIFFERENT_BUYERS', 'Only orders for the same buyer can share a parcel');

    if (staleClaims.length > 0) {
        // Re-check staleness in the delete itself: a racer that read the same
        // stale claim may already have replaced it with a fresh one, and
        // deleting that would let both requests mint a waybill.
        await admin
            .from('shipping_labels')
            .delete()
            .in('order_id', staleClaims)
            .eq('tracking_number', PENDING_WAYBILL)
            .lt('created_at', new Date(Date.now() - CLAIM_STALE_MS).toISOString());
    }

    orders.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    return { ok: true, orders, buyerId: [...buyers][0] };
}

/** Plain insert of PENDING rows: the UNIQUE order_id arbitrates concurrent clicks. */
async function claimOrders(admin: SupabaseClient, orderIds: string[]): Promise<Fail | null> {
    const { error } = await admin.from('shipping_labels').insert(
        orderIds.map((id) => ({
            order_id: id,
            tracking_number: PENDING_WAYBILL,
            carrier_name: 'Flash Express',
            status: 'created',
            label_url: 'N/A',
            pickup_status: 'pending',
        })),
    );
    if (!error) return null;
    if (error.code === '23505') return fail(409, 'IN_PROGRESS', 'A label is already being created for this order');
    return fail(500, 'CLAIM_FAILED', error.message);
}

async function releaseClaim(admin: SupabaseClient, orderIds: string[]) {
    await admin
        .from('shipping_labels')
        .delete()
        .in('order_id', orderIds)
        .eq('tracking_number', PENDING_WAYBILL);
}

async function advanceToLabelGenerated(admin: SupabaseClient, orderIds: string[]): Promise<string | null> {
    const { error } = await admin
        .from('orders')
        .update({ status: 'label_generated', updated_at: new Date().toISOString() })
        .in('id', orderIds)
        .in('status', LABEL_READY_STATUSES);
    return error ? error.message : null;
}

async function notifyLabelReady(
    sellerId: string,
    primaryOrderId: string,
    pdfBase64: string | null,
    parcel: { trackingNumber: string; itemCount: number; shipMethod?: ShipMethod | null },
) {
    try {
        await sendLabelGeneratedNotification(
            sellerId,
            { id: primaryOrderId, trackingNumber: parcel.trackingNumber, itemCount: parcel.itemCount, shipMethod: parcel.shipMethod },
            pdfBase64,
        );
    } catch (e) {
        console.error('[Parcels] label notification failed (non-fatal):', (e as Error).message);
    }
}

/**
 * The rows of a waybill that still travel. A seller can cancel one card of a
 * labelled parcel and send the rest (lib/orderRefunds, per card): the
 * cancelled order keeps its label row, and the parcel is the orders still to
 * ship. Without this, one cancelled card made Book again and Add to parcel
 * answer "Flash has already collected this parcel" for the cards left in the
 * envelope. A waybill with no order left is dead; lib/parcelCancel cancels it
 * at Flash.
 */
function stillShipping<T extends { orders: { status: string } | { status: string }[] | null }>(rows: T[]): T[] {
    return rows.filter((row) => one(row.orders)?.status !== 'cancelled');
}

async function requestSellerPickup(seller: ProfileRow): Promise<string> {
    const pickup = await requestPickup({
        ...senderOf(seller),
        estimateParcelNumber: 1,
        remark: 'Cardstreet order pickup',
    });
    return String(pickup.ticketPickupId);
}

/**
 * Mint one Flash waybill for `orderIds` (this seller's unlabelled orders from
 * one buyer): shipment, label PDF, label rows, status flip, email, and a
 * courier pickup only when `shipMethod` is 'pickup'. A failed pickup booking
 * does not fail the label: the row says 'manual' and the seller can drop the
 * parcel off or book again. A Flash region error becomes a MANUAL placeholder
 * (support handles it), as fulfilment used to do; any other Flash error
 * releases the claim so the seller can simply try again.
 */
export async function mintParcel(
    admin: SupabaseClient,
    params: { sellerId: string; orderIds: string[]; shipMethod: ShipMethod; notify?: boolean },
): Promise<ParcelResult> {
    const loaded = await loadUnlabelledOrders(admin, params.sellerId, params.orderIds);
    if (!loaded.ok) return loaded;
    const { orders, buyerId } = loaded;
    const orderIds = orders.map((o) => o.id);
    const primary = orders[0];

    const claimErr = await claimOrders(admin, orderIds);
    if (claimErr) return claimErr;

    const { data: profiles } = await admin
        .from('profiles')
        .select(SHIPPING_PROFILE_COLS)
        .in('id', [params.sellerId, buyerId]);
    const seller = (profiles as ProfileRow[] | null)?.find((p) => p.id === params.sellerId);
    const buyer = (profiles as ProfileRow[] | null)?.find((p) => p.id === buyerId);
    if (!seller || !buyer) {
        await releaseClaim(admin, orderIds);
        return fail(409, 'PROFILE_MISSING', 'Seller or buyer profile is missing');
    }

    const items = parcelItemsOf(orders);
    let flashOrder: Awaited<ReturnType<typeof createShipmentWithCityFallback>>;
    try {
        console.log(`[Parcels] Minting waybill for seller ${params.sellerId}, ${orderIds.length} order(s), primary ${primary.id}`);
        flashOrder = await createShipmentWithCityFallback({
            outTradeNo: primary.id,
            ...senderOf(seller),
            ...recipientOf(buyer),
            weight: estimateParcelWeightGramsForItems(items),
            ...estimateParcelDimsCmForItems(items),
            expressCategory: 1,
            articleCategory: 3,
            remark: 'Cardstreet TCG - Handle with care',
        });
    } catch (err: any) {
        if (isRegionError(err)) {
            // Training sandbox / unmapped address: park the parcel on a MANUAL
            // placeholder so the order moves forward and support is paged.
            const { error: manualErr } = await admin.from('shipping_labels').upsert(
                orderIds.map((id) => ({
                    order_id: id,
                    tracking_number: 'MANUAL',
                    carrier_name: 'Flash Express',
                    status: 'awaiting_manual',
                    label_url: '',
                    flash_order_id: null,
                    flash_sort_code: null,
                    pickup_id: null,
                    pickup_status: 'manual',
                    courier_tracking_url: null,
                })),
                { onConflict: 'order_id' },
            );
            if (manualErr) {
                await releaseClaim(admin, orderIds);
                return fail(500, 'LABEL_WRITE_FAILED', manualErr.message);
            }
            await advanceToLabelGenerated(admin, orderIds);
            Sentry.captureMessage('Flash region mismatch — manual label inserted', {
                level: 'error',
                tags: { handler: 'parcels', kind: 'manual_label' },
                extra: { sellerId: params.sellerId, orderIds, flashError: err.message },
            });
            return { ok: true, trackingNumber: 'MANUAL', orderIds, manual: true };
        }
        await releaseClaim(admin, orderIds);
        console.error(`[Parcels] Flash shipment creation failed for seller ${params.sellerId}:`, err);
        return fail(502, 'FLASH_ERROR', err?.message || 'Flash shipment creation failed');
    }

    // Persist the pno IMMEDIATELY: Flash does not dedupe on outTradeNo, so a
    // lost pno would mean a second waybill diverging from this one.
    const courierTrackingUrl = `https://www.flashexpress.com/fle/tracking?se=${flashOrder.pno}`;
    const baseRow = (id: string) => ({
        order_id: id,
        tracking_number: flashOrder.pno,
        carrier_name: 'Flash Express',
        status: 'created',
        label_url: 'N/A',
        flash_order_id: flashOrder.outTradeNo,
        flash_sort_code: flashOrder.sortCode,
        courier_tracking_url: courierTrackingUrl,
    });
    const { error: earlyErr } = await admin
        .from('shipping_labels')
        .upsert(orderIds.map(baseRow), { onConflict: 'order_id' });
    if (earlyErr) {
        console.error('[Parcels] Early waybill persist failed:', earlyErr.message);
    }

    let labelUrl = '';
    let labelPdfBase64: string | null = null;
    try {
        const labelPdf = await generateLabel(flashOrder.pno);
        labelPdfBase64 = labelPdf.toString('base64');
        const fileName = `shipping-labels/${primary.id}_${flashOrder.pno}.pdf`;
        const { error: uploadError } = await admin.storage
            .from('public-assets')
            .upload(fileName, labelPdf, { contentType: 'application/pdf', upsert: true });
        if (uploadError) {
            // The in-app print flow regenerates from Flash on demand, and the
            // email carries the PDF as an attachment, so this is cosmetic.
            console.error('[Parcels] Label storage upload failed (non-fatal):', uploadError);
        } else {
            labelUrl = admin.storage.from('public-assets').getPublicUrl(fileName).data.publicUrl;
        }
    } catch (labelErr) {
        console.error('[Parcels] Label generation error (non-fatal):', labelErr);
    }

    let pickupId: string | null = null;
    let pickupStatus = 'dropoff';
    if (params.shipMethod === 'pickup') {
        try {
            pickupId = await requestSellerPickup(seller);
            pickupStatus = 'scheduled';
        } catch (pickupErr) {
            console.error('[Parcels] Pickup request error (non-fatal):', pickupErr);
            pickupStatus = 'manual';
        }
    }

    const { error: fullErr } = await admin.from('shipping_labels').upsert(
        orderIds.map((id) => ({
            ...baseRow(id),
            label_url: labelUrl || 'N/A',
            pickup_id: pickupId,
            pickup_status: pickupStatus,
            // The booking time: the parcel card and bookPickup read it to
            // decide when a courier who never came may be booked again.
            updated_at: new Date().toISOString(),
        })),
        { onConflict: 'order_id' },
    );
    if (fullErr) {
        console.error('[Parcels] Label row upsert failed:', fullErr.message);
    }

    const flipErr = await advanceToLabelGenerated(admin, orderIds);
    if (flipErr) {
        // The waybill exists and is stored; the status is what lags. Loud, so
        // the pipeline cannot rot quietly.
        Sentry.captureMessage('Parcel minted but orders not advanced to label_generated', {
            level: 'error',
            tags: { handler: 'parcels' },
            extra: { orderIds, pno: flashOrder.pno, error: flipErr },
        });
        return fail(500, 'STATUS_FLIP_FAILED', flipErr);
    }

    if (params.notify !== false) {
        await notifyLabelReady(params.sellerId, primary.id, labelPdfBase64, {
            trackingNumber: flashOrder.pno,
            itemCount: orderIds.length,
            shipMethod: pickupStatus === 'scheduled' ? 'pickup' : 'dropoff',
        });
    }
    console.log(`[Parcels] Waybill ${flashOrder.pno} covers ${orderIds.length} order(s) for seller ${params.sellerId}`);
    return { ok: true, trackingNumber: flashOrder.pno, orderIds, manual: false, pickupBooked: pickupStatus === 'scheduled' };
}

/**
 * Put `orderIds` (unlabelled, same buyer) on `trackingNumber`, a waybill of
 * this seller's that Flash has not scanned yet. The seller adds the cards to
 * the envelope they have not handed over; nothing is minted or cancelled.
 */
export async function attachToParcel(
    admin: SupabaseClient,
    params: { sellerId: string; orderIds: string[]; trackingNumber: string; notify?: boolean },
): Promise<ParcelResult> {
    if (!isRealWaybill(params.trackingNumber)) return fail(400, 'BAD_WAYBILL', 'Not a waybill');

    const { data: targetRows, error: targetErr } = await admin
        .from('shipping_labels')
        .select('tracking_number, label_url, flash_order_id, flash_sort_code, pickup_id, pickup_status, courier_tracking_url, status, orders!inner(id, seller_id, buyer_id, status, break_spot_id)')
        .eq('tracking_number', params.trackingNumber);
    if (targetErr) return fail(500, 'LOOKUP_FAILED', targetErr.message);
    const onWaybill = (targetRows ?? []) as unknown as (WaybillFields & {
        status: string | null;
        orders: { id: string; seller_id: string; buyer_id: string; status: string; break_spot_id: string | null } | { id: string; seller_id: string; buyer_id: string; status: string; break_spot_id: string | null }[] | null;
    })[];
    if (onWaybill.length === 0) return fail(404, 'PARCEL_NOT_FOUND', 'That parcel was not found');
    const target = stillShipping(onWaybill);
    if (target.length === 0) return fail(409, 'PARCEL_CLOSED', 'Every order in that parcel was cancelled');

    let targetBuyer: string | null = null;
    for (const row of target) {
        const o = one(row.orders);
        if (!o || o.seller_id !== params.sellerId) return fail(403, 'FORBIDDEN', 'Not your parcel');
        if (o.break_spot_id) return fail(409, 'LIVE_BREAK', 'Live-break parcels cannot take other orders');
        if (o.status !== 'label_generated' || (row.status && row.status !== 'created')) {
            return fail(409, 'PARCEL_CLOSED', 'That parcel has already been collected by Flash');
        }
        targetBuyer = o.buyer_id;
    }

    const loaded = await loadUnlabelledOrders(admin, params.sellerId, params.orderIds);
    if (!loaded.ok) return loaded;
    if (loaded.buyerId !== targetBuyer) {
        return fail(409, 'DIFFERENT_BUYERS', 'Only orders for the same buyer can share a parcel');
    }
    const orderIds = loaded.orders.map((o) => o.id);

    const claimErr = await claimOrders(admin, orderIds);
    if (claimErr) return claimErr;

    const waybill = target[0];
    const { error: rowErr } = await admin
        .from('shipping_labels')
        .upsert(orderIds.map((id) => waybillRowFor(id, waybill)), { onConflict: 'order_id' });
    if (rowErr) {
        await releaseClaim(admin, orderIds);
        return fail(500, 'LABEL_WRITE_FAILED', rowErr.message);
    }

    const flipErr = await advanceToLabelGenerated(admin, orderIds);
    if (flipErr) return fail(500, 'STATUS_FLIP_FAILED', flipErr);

    if (params.notify !== false) {
        let pdf: string | null = null;
        try {
            pdf = (await generateLabel(waybill.tracking_number)).toString('base64');
        } catch (e) {
            console.error('[Parcels] Label regeneration failed (non-fatal):', (e as Error).message);
        }
        await notifyLabelReady(params.sellerId, orderIds[0], pdf, { trackingNumber: waybill.tracking_number, itemCount: target.length + orderIds.length });
    }
    console.log(`[Parcels] ${orderIds.length} order(s) added to waybill ${waybill.tracking_number} for seller ${params.sellerId}`);
    return { ok: true, trackingNumber: waybill.tracking_number, orderIds, manual: false };
}

export type PickupResult = { ok: true; trackingNumber: string; pickupId: string } | Fail;

type PickupOrder = { id: string; seller_id: string; status: string; break_spot_id: string | null };

interface PickupRow {
    order_id: string;
    status: string | null;
    pickup_status: string | null;
    updated_at: string | null;
    orders: PickupOrder | PickupOrder[] | null;
}

/**
 * Book a Flash courier pickup for `trackingNumber`, a labelled parcel of this
 * seller's that Flash has not scanned. Flash never reports a cancelled pickup
 * to us, so a parcel whose last booking is older than PICKUP_REBOOK_AFTER_MS
 * may book again; a fresher booking is refused so two couriers are not sent
 * for one envelope. The rows are claimed with PICKUP_REQUESTING first so a
 * double tap books once.
 */
export async function bookPickup(
    admin: SupabaseClient,
    params: { sellerId: string; trackingNumber: string },
): Promise<PickupResult> {
    if (!isRealWaybill(params.trackingNumber)) return fail(400, 'BAD_WAYBILL', 'Not a waybill');

    const { data, error } = await admin
        .from('shipping_labels')
        .select('order_id, status, pickup_status, updated_at, orders!inner(id, seller_id, status, break_spot_id)')
        .eq('tracking_number', params.trackingNumber);
    if (error) return fail(500, 'LOOKUP_FAILED', error.message);
    const onWaybill = (data ?? []) as unknown as PickupRow[];
    if (onWaybill.length === 0) return fail(404, 'PARCEL_NOT_FOUND', 'That parcel was not found');
    const rows = stillShipping(onWaybill);
    if (rows.length === 0) return fail(409, 'PARCEL_CLOSED', 'Every order in that parcel was cancelled');
    // Every write below is scoped to these rows: a cancelled order's row
    // stays as the refund left it.
    const liveOrderIds = rows.map((r) => r.order_id);

    for (const row of rows) {
        const o = one(row.orders);
        if (!o || o.seller_id !== params.sellerId) return fail(403, 'FORBIDDEN', 'Not your parcel');
        if (o.break_spot_id) return fail(409, 'LIVE_BREAK', 'Live-break parcels are collected after the show');
        if (o.status !== 'label_generated' || (row.status && row.status !== 'created')) {
            return fail(409, 'PARCEL_CLOSED', 'Flash has already collected this parcel');
        }
    }

    const bookedAt = pickupBookedAt(rows);
    if (bookedAt !== null && Date.now() - bookedAt < PICKUP_REBOOK_AFTER_MS) {
        return fail(409, 'PICKUP_RECENT', 'A courier pickup was booked recently');
    }

    // Claim: a concurrent second request re-evaluates this WHERE after the
    // first commits, finds every row already 'requesting', and updates none.
    // A 'requesting' row older than CLAIM_STALE_MS is a crashed attempt.
    const staleClaim = new Date(Date.now() - CLAIM_STALE_MS).toISOString();
    const { data: claimed, error: claimErr } = await admin
        .from('shipping_labels')
        .update({ pickup_status: PICKUP_REQUESTING, updated_at: new Date().toISOString() })
        .eq('tracking_number', params.trackingNumber)
        .in('order_id', liveOrderIds)
        .or(`pickup_status.is.null,pickup_status.neq.${PICKUP_REQUESTING},updated_at.lt."${staleClaim}"`)
        .select('order_id');
    if (claimErr) return fail(500, 'CLAIM_FAILED', claimErr.message);
    if (!claimed || claimed.length === 0) return fail(409, 'IN_PROGRESS', 'A pickup is already being booked');

    // Put each row back as it was, booking time included, so a failed
    // attempt neither blocks nor fakes the rebook window.
    const restore = async () => {
        for (const row of rows) {
            await admin
                .from('shipping_labels')
                .update({ pickup_status: row.pickup_status, updated_at: row.updated_at })
                .eq('order_id', row.order_id)
                .eq('pickup_status', PICKUP_REQUESTING);
        }
    };

    const { data: seller } = await admin
        .from('profiles')
        .select(SHIPPING_PROFILE_COLS)
        .eq('id', params.sellerId)
        .maybeSingle();
    if (!seller) {
        await restore();
        return fail(409, 'PROFILE_MISSING', 'Seller profile is missing');
    }

    let pickupId: string;
    try {
        pickupId = await requestSellerPickup(seller as ProfileRow);
    } catch (err: any) {
        await restore();
        console.error(`[Parcels] Pickup booking failed for ${params.trackingNumber}:`, err);
        return fail(502, 'FLASH_ERROR', err?.message || 'Flash pickup booking failed');
    }

    const { error: saveErr } = await admin
        .from('shipping_labels')
        .update({ pickup_id: pickupId, pickup_status: 'scheduled', updated_at: new Date().toISOString() })
        .eq('tracking_number', params.trackingNumber)
        .in('order_id', liveOrderIds);
    if (saveErr) {
        // The courier is booked either way; only our record lags.
        Sentry.captureMessage('Flash pickup booked but not recorded', {
            level: 'warning',
            tags: { handler: 'parcels' },
            extra: { pno: params.trackingNumber, pickupId, error: saveErr.message },
        });
    }
    console.log(`[Parcels] Pickup ${pickupId} booked for waybill ${params.trackingNumber} (seller ${params.sellerId})`);
    return { ok: true, trackingNumber: params.trackingNumber, pickupId };
}

export type HandoffResult =
    | { ok: true; orderIds: string[]; carrier: string; trackingNumber: string | null; recorded: boolean }
    | Fail;

interface HandoffOrderRow {
    id: string;
    seller_id: string;
    buyer_id: string;
    status: string;
    break_spot_id: string | null;
    created_at: string;
    shipping_labels: HandoffLabelStub | HandoffLabelStub[] | null;
}

interface HandoffLabelStub {
    tracking_number: string | null;
    status: string | null;
    handed_off_at?: string | null;
}

/** PostgREST's two ways of saying a column in the request does not exist. */
function isMissingColumn(err: { code?: string } | null | undefined): boolean {
    return err?.code === 'PGRST204' || err?.code === '42703';
}

function isUnscannedLabel(status: string | null | undefined): boolean {
    return !status || UNSCANNED_LABEL_STATUSES.includes(status);
}

/**
 * The seller says the parcel left outside our Flash waybill: handed to Flash
 * staff who keyed it in as a walk-in (a printer-less seller; the counter
 * prints a new number and our label is never scanned), sent with another
 * courier, or delivered by hand. Flash will never scan the waybill, so
 * without this the order sits at label_generated forever while the ship
 * reminders nag the seller and the buyer cannot confirm receipt (order
 * fe7a1567, 2026-10-16; three parcels weeks old on 2026-11-01).
 *
 * `orderIds` is one parcel: this seller's label_generated orders for one
 * buyer whose label rows (a real waybill or the MANUAL placeholder) Flash has
 * not scanned and nobody has handed off. The rows already exist, so the claim
 * that arbitrates a double tap is a CAS on them rather than mintParcel's
 * insert: the update touches only rows still unscanned and not handed off,
 * and a second click (or a Flash scan landing in between) matches zero rows
 * and gets 409. The claimed rows take the seller's carrier and number and
 * `handed_off_at` (reconcile-shipments and reconcile-pickups skip them, and
 * the Flash webhook sends no second "shipped" push), the orders move to
 * 'shipped' (CAS), and the buyer gets the shipped notification naming that
 * carrier. On TH, money already sits with the seller (direct charge), so this
 * changes status and notifications only. Without migration
 * 20261016_shipping_label_handoff.sql the carrier and number are dropped
 * (recorded: false) and the orders still move.
 */
export async function handOffParcel(
    admin: SupabaseClient,
    params: { sellerId: string; orderIds: string[]; carrier: string; trackingNumber?: string | null; notify?: boolean },
): Promise<HandoffResult> {
    const carrier = params.carrier.replace(/\s+/g, ' ').trim();
    const trackingNumber = normalizeTrackingNumber(params.trackingNumber) || null;
    if (!carrier) return fail(400, 'BAD_CARRIER', 'Name the carrier the parcel left with');
    if (carrier.length > HANDOFF_CARRIER_MAX) return fail(400, 'BAD_CARRIER', 'Carrier name is too long');
    if (trackingNumber && trackingNumber.length > HANDOFF_TRACKING_MAX) {
        return fail(400, 'BAD_TRACKING', 'Tracking number is too long');
    }

    const ids = [...new Set(params.orderIds.filter((id) => typeof id === 'string' && id.length > 0))];
    if (ids.length === 0 || ids.length > 100) return fail(400, 'NO_ORDERS', 'No orders given');

    const selectOrders = (labelCols: string) => admin
        .from('orders')
        .select(`id, seller_id, buyer_id, status, break_spot_id, created_at, shipping_labels(${labelCols})`)
        .in('id', ids);
    let { data, error } = await selectOrders('tracking_number, status, handed_off_at');
    if (error && isMissingColumn(error)) ({ data, error } = await selectOrders('tracking_number, status'));
    if (error) return fail(500, 'LOOKUP_FAILED', error.message);
    const orders = (data ?? []) as unknown as HandoffOrderRow[];
    if (orders.length !== ids.length) return fail(404, 'NOT_FOUND', 'Order not found');

    const buyers = new Set<string>();
    for (const o of orders) {
        if (o.seller_id !== params.sellerId) return fail(403, 'FORBIDDEN', 'Not your order');
        if (o.break_spot_id) return fail(409, 'LIVE_BREAK', 'Live-break orders ship as one consolidated parcel after the show');
        if (!HANDOFF_FROM_STATUSES.includes(o.status)) {
            return fail(409, 'NOT_HANDOFFABLE', `Order is ${o.status.replace(/_/g, ' ')}, not waiting to ship`);
        }
        const label = one(o.shipping_labels);
        if (!label?.tracking_number) return fail(409, 'NO_LABEL', 'Create the label first');
        if (label.tracking_number === PENDING_WAYBILL) {
            return fail(409, 'IN_PROGRESS', 'A label is still being created for this order');
        }
        if (label.handed_off_at) return fail(409, 'ALREADY_HANDED_OFF', 'This parcel is already marked as shipped');
        if (!isUnscannedLabel(label.status)) {
            return fail(409, 'ALREADY_SCANNED', 'Flash has already scanned this parcel; its status updates on its own');
        }
        buyers.add(o.buyer_id);
    }
    if (buyers.size !== 1) return fail(409, 'DIFFERENT_BUYERS', 'One parcel goes to one buyer');
    const buyerId = [...buyers][0];
    orders.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    const orderIds = orders.map((o) => o.id);

    // The claim: label rows first, and only the rows still unscanned and not
    // handed off, so a double tap or a Flash scan that lands in between is
    // refused instead of overwritten. handed_off_at is what the crons read to
    // leave the parcel alone; the carrier is what the buyer's card shows.
    const now = new Date().toISOString();
    const stillUnscanned = `status.is.null,status.in.(${UNSCANNED_LABEL_STATUSES.join(',')})`;
    const baseFields = { status: 'picked_up', pickup_status: 'manual', updated_at: now };
    const handoffFields = { handoff_carrier: carrier, handoff_tracking_number: trackingNumber, handed_off_at: now };
    let recorded = true;
    let claim = await admin
        .from('shipping_labels')
        .update({ ...baseFields, ...handoffFields })
        .in('order_id', orderIds)
        .is('handed_off_at', null)
        .or(stillUnscanned)
        .select('order_id');
    if (claim.error && isMissingColumn(claim.error)) {
        recorded = false;
        claim = await admin
            .from('shipping_labels')
            .update(baseFields)
            .in('order_id', orderIds)
            .or(stillUnscanned)
            .select('order_id');
        Sentry.captureMessage('Parcel handed off but migration 20261016_shipping_label_handoff.sql is not applied', {
            level: 'warning',
            tags: { handler: 'parcels', kind: 'handoff_unrecorded' },
            extra: { orderIds, carrier, trackingNumber },
        });
    }
    if (claim.error) return fail(500, 'LABEL_WRITE_FAILED', claim.error.message);
    const claimedIds = new Set((claim.data ?? []).map((r: { order_id: string }) => r.order_id));
    if (claimedIds.size === 0) {
        return fail(409, 'IN_PROGRESS', 'This parcel was already marked as shipped, or Flash has just scanned it');
    }
    const claimed = orders.filter((o) => claimedIds.has(o.id));

    // CAS on label_generated: a Flash scan that lands in between moves the
    // order itself, and the webhook's own notification covers it.
    const { data: flipped, error: flipErr } = await admin
        .from('orders')
        .update({ status: 'shipped', updated_at: now })
        .in('id', claimed.map((o) => o.id))
        .in('status', HANDOFF_FROM_STATUSES)
        .select('id');
    if (flipErr) return fail(500, 'STATUS_FLIP_FAILED', flipErr.message);
    const flippedIds = new Set((flipped ?? []).map((r: { id: string }) => r.id));
    const moved = claimed.filter((o) => flippedIds.has(o.id));

    // One parcel, one push, deep-linked to the earliest order on it.
    if (params.notify !== false && moved.length > 0) {
        try {
            await sendShippedNotification(buyerId, { id: moved[0].id, total_amount: 0 }, trackingNumber || '', { carrier });
        } catch (e) {
            console.error('[Parcels] handoff shipped notification failed (non-fatal):', (e as Error).message);
        }
    }
    // Follow the number at the carrier so delivery is detected without the
    // buyer pressing anything (lib/externalTracking; no-op without 17TRACK).
    if (moved.length > 0) {
        await registerParcelTracking(admin, { trackingNumber, carrier, orderIds: moved.map((o) => o.id) });
    }
    console.log(`[Parcels] ${moved.length} order(s) handed off via ${carrier} by seller ${params.sellerId}`);
    return { ok: true, orderIds: moved.map((o) => o.id), carrier, trackingNumber, recorded };
}

export type SelfShipResult =
    | { ok: true; orderIds: string[]; carrier: string; trackingNumber: string | null; tracked: boolean; recorded: boolean }
    | Fail;

/**
 * The seller ships the parcel themselves, straight from 'paid': they took the
 * cards to whatever counter is nearest (a Flash Home, Kerry, J&T, the post
 * office), paid there, and type in the number the counter gave them. No Flash
 * waybill is minted. Most Thai sellers already ship this way; forcing them
 * through our Flash label first produced labels that counters refused and
 * orders frozen at label_generated (support review 2026-11-08).
 *
 * `orderIds` is one parcel: this seller's unlabelled orders for one buyer
 * (lib loadUnlabelledOrders, the same rule as mintParcel). The claim is the
 * label rows themselves: a plain insert on the UNIQUE order_id, so a double
 * tap, or a Create label racing it, gets 409 instead of two labels. Rows
 * carry SELF_WAYBILL plus the handoff columns, the orders move to 'shipped'
 * (CAS), the buyer gets the shipped notification naming the carrier, and the
 * number is registered at 17TRACK so delivery arrives on its own. A tracking
 * number is required unless the cards were handed over in person.
 */
export async function shipSelf(
    admin: SupabaseClient,
    params: { sellerId: string; orderIds: string[]; carrier: string; trackingNumber?: string | null; notify?: boolean },
): Promise<SelfShipResult> {
    const carrier = params.carrier.replace(/\s+/g, ' ').trim();
    const trackingNumber = normalizeTrackingNumber(params.trackingNumber) || null;
    if (!carrier) return fail(400, 'BAD_CARRIER', 'Name the carrier the parcel left with');
    if (carrier.length > HANDOFF_CARRIER_MAX) return fail(400, 'BAD_CARRIER', 'Carrier name is too long');
    if (trackingNumber && trackingNumber.length > HANDOFF_TRACKING_MAX) {
        return fail(400, 'BAD_TRACKING', 'Tracking number is too long');
    }
    if (!trackingNumber && !isByHand(carrier)) {
        return fail(400, 'TRACKING_REQUIRED', 'Enter the tracking number the carrier gave you');
    }

    const loaded = await loadUnlabelledOrders(admin, params.sellerId, params.orderIds);
    if (!loaded.ok) return loaded;
    const { orders, buyerId } = loaded;
    const orderIds = orders.map((o) => o.id);
    const now = new Date().toISOString();

    const baseRows = orderIds.map((id) => ({
        order_id: id,
        tracking_number: SELF_WAYBILL,
        carrier_name: carrier,
        status: 'picked_up',
        label_url: 'N/A',
        pickup_status: 'manual',
        updated_at: now,
    }));
    const handoffFields = { handoff_carrier: carrier, handoff_tracking_number: trackingNumber, handed_off_at: now };
    let recorded = true;
    let { error: insErr } = await admin.from('shipping_labels').insert(baseRows.map((r) => ({ ...r, ...handoffFields })));
    if (insErr && isMissingColumn(insErr)) {
        recorded = false;
        ({ error: insErr } = await admin.from('shipping_labels').insert(baseRows));
        Sentry.captureMessage('Self-shipped parcel recorded without carrier: migration 20261016_shipping_label_handoff.sql is not applied', {
            level: 'warning',
            tags: { handler: 'parcels', kind: 'self_ship_unrecorded' },
            extra: { orderIds, carrier, trackingNumber },
        });
    }
    if (insErr) {
        if (insErr.code === '23505') return fail(409, 'IN_PROGRESS', 'This order already has a label or is being shipped');
        return fail(500, 'LABEL_WRITE_FAILED', insErr.message);
    }

    const { data: flipped, error: flipErr } = await admin
        .from('orders')
        .update({ status: 'shipped', updated_at: now })
        .in('id', orderIds)
        .in('status', LABEL_READY_STATUSES)
        .select('id');
    if (flipErr) return fail(500, 'STATUS_FLIP_FAILED', flipErr.message);
    const flippedIds = new Set((flipped ?? []).map((r: { id: string }) => r.id));
    const moved = orderIds.filter((id) => flippedIds.has(id));
    if (moved.length === 0) {
        // The orders changed under us (a refund, a concurrent label): the rows
        // we inserted describe nothing, so take them back.
        await admin.from('shipping_labels').delete().in('order_id', orderIds).eq('tracking_number', SELF_WAYBILL);
        return fail(409, 'IN_PROGRESS', 'The order changed while you were shipping it; refresh and try again');
    }

    if (params.notify !== false) {
        try {
            await sendShippedNotification(buyerId, { id: moved[0], total_amount: 0 }, trackingNumber || '', { carrier });
        } catch (e) {
            console.error('[Parcels] self-ship shipped notification failed (non-fatal):', (e as Error).message);
        }
    }
    const tracked = await registerParcelTracking(admin, { trackingNumber, carrier, orderIds: moved });
    console.log(`[Parcels] ${moved.length} order(s) self-shipped via ${carrier}${trackingNumber ? ` (${trackingNumber})` : ''} by seller ${params.sellerId}`);
    return { ok: true, orderIds: moved, carrier, trackingNumber, tracked, recorded };
}
