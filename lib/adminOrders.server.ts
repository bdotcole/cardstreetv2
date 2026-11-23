import 'server-only'
import type { createAdminClient } from '@/lib/supabase/admin'
import { embedArray } from '@/lib/utils/embed'
import { loadChatUsers } from '@/lib/supportChat.server'
import { formatPickupAddress } from '@/lib/parcels'
import {
    OPEN_ORDER_STATUSES, UUID_RE, isAppleRelayEmail, orderFlags, shortIdRange, shortOrderId,
    type AdminContact, type AdminOrderItem, type AdminOrderListItem, type AdminParcel, type AdminPerson, type ParsedOrderQuery, type SellerActivity,
} from '@/lib/adminOrders'

// Server side of the admin order lookup: the orders query, the search legs
// and the row-to-list-item mapping shared by /api/admin/orders and
// /api/admin/orders/[id].

type Admin = ReturnType<typeof createAdminClient>

export const ORDER_SELECT = `
    *,
    listing:listings(id, card_id, card_data, condition, price, is_graded, grading_company, grade, image_front_url, status),
    shipping_labels(*)
`

export interface ListingRow {
    id: string
    card_id: string | null
    card_data: { name?: string; images?: { small?: string }; imageUrl?: string } | null
    condition: string | null
    price: number | null
    is_graded: boolean | null
    grading_company: string | null
    grade: string | null
    image_front_url: string | null
    status: string | null
}

export interface LabelRow {
    tracking_number: string | null
    carrier_name: string | null
    status: string | null
    pickup_status: string | null
    pickup_cancelled_at: string | null
    handed_off_at: string | null
    handoff_carrier: string | null
    handoff_tracking_number: string | null
    label_url: string | null
    courier_tracking_url: string | null
    created_at: string | null
    track17_status?: string | null
    track17_checked_at?: string | null
    track17_carrier?: number | null
}

/** `*` from orders plus the two embeds; the columns this code reads are typed. */
export interface OrderRow {
    id: string
    buyer_id: string | null
    seller_id: string | null
    status: string
    total_amount: number | string | null
    platform_fee: number | string | null
    shipping_fee?: number | string | null
    shipping_amount?: number | string | null
    discount_amount?: number | string | null
    payment_method: string | null
    stripe_payment_intent_id?: string | null
    payment_id?: string | null
    cancel_reason?: string | null
    stripe_region?: string | null
    transfer_group: string | null
    break_spot_id?: string | null
    listing_id: string | null
    created_at: string
    updated_at: string | null
    delivered_at?: string | null
    completed_at?: string | null
    seller_cleared_at?: string | null
    ship_reminder_count?: number | null
    ship_reminder_sent_at?: string | null
    dispute_reason?: string | null
    dispute_details?: string | null
    dispute_opened_at?: string | null
    dispute_resolved_at?: string | null
    dispute_outcome?: string | null
    dispute_ticket_id?: string | null
    status_before_dispute?: string | null
    listing: ListingRow | ListingRow[] | null
    shipping_labels: LabelRow | LabelRow[] | null
}

export const num = (v: number | string | null | undefined) => Number(v) || 0

export function listingOf(row: OrderRow): ListingRow | null {
    return embedArray(row.listing)[0] ?? null
}

export function parcelOf(row: OrderRow): AdminParcel | null {
    const l = embedArray(row.shipping_labels)[0]
    if (!l) return null
    const real = l.tracking_number && l.tracking_number !== 'MANUAL' && l.tracking_number !== 'PENDING' && l.tracking_number !== 'N/A'
    return {
        trackingNumber: l.tracking_number,
        carrier: l.handoff_carrier || l.carrier_name || (real ? 'Flash Express' : null),
        labelStatus: l.status,
        pickupStatus: l.pickup_status,
        pickupCancelledAt: l.pickup_cancelled_at ?? null,
        handedOffAt: l.handed_off_at ?? null,
        handoffCarrier: l.handoff_carrier ?? null,
        handoffTrackingNumber: l.handoff_tracking_number ?? null,
        labelUrl: l.label_url,
        trackingUrl: l.courier_tracking_url ?? null,
        labelCreatedAt: l.created_at,
        carrierStatus: l.handed_off_at ? l.track17_status ?? null : null,
        carrierCheckedAt: l.handed_off_at ? l.track17_checked_at ?? null : null,
    }
}

/** The order's label row as stored (the embed is an array on some reads). */
export function labelOf(row: OrderRow): LabelRow | null {
    return embedArray(row.shipping_labels)[0] ?? null
}

export function itemOf(row: OrderRow): AdminOrderItem {
    const l = listingOf(row)
    const card = l?.card_data ?? null
    return {
        orderId: row.id,
        listingId: l?.id ?? row.listing_id,
        cardId: l?.card_id ?? null,
        name: card?.name ?? (row.break_spot_id ? 'Live break spot' : null),
        image: l?.image_front_url ?? card?.images?.small ?? card?.imageUrl ?? null,
        condition: l?.condition ?? null,
        graded: l?.is_graded ? [l.grading_company, l.grade].filter(Boolean).join(' ') || 'Graded' : null,
        amount: num(row.total_amount),
        status: row.status,
    }
}

export function toListItem(
    row: OrderRow,
    people: Map<string, AdminPerson>,
    checkoutSizes: Map<string, number>,
    now = Date.now(),
): AdminOrderListItem {
    const parcel = parcelOf(row)
    const item = itemOf(row)
    const isBreakOrder = !!row.break_spot_id
    return {
        id: row.id,
        shortId: shortOrderId(row.id),
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        totalAmount: num(row.total_amount),
        transferGroup: row.transfer_group,
        checkoutSize: (row.transfer_group && checkoutSizes.get(row.transfer_group)) || 1,
        itemName: item.name,
        itemImage: item.image,
        isBreakOrder,
        buyer: row.buyer_id ? people.get(row.buyer_id) ?? { id: row.buyer_id, username: null, display_name: null, avatar_url: null } : null,
        seller: row.seller_id ? people.get(row.seller_id) ?? { id: row.seller_id, username: null, display_name: null, avatar_url: null } : null,
        parcel,
        flags: orderFlags({ status: row.status, createdAt: row.created_at, updatedAt: row.updated_at, isBreakOrder }, parcel, now),
    }
}

export async function loadPeople(admin: Admin, rows: OrderRow[]): Promise<Map<string, AdminPerson>> {
    const ids = rows.flatMap(r => [r.buyer_id, r.seller_id]).filter((x): x is string => !!x)
    return loadChatUsers(admin, ids)
}

/** How many orders rows each checkout (transfer_group) holds, for the "1 of N" hint. */
export async function loadCheckoutSizes(admin: Admin, rows: OrderRow[]): Promise<Map<string, number>> {
    const sizes = new Map<string, number>()
    const groups = [...new Set(rows.map(r => r.transfer_group).filter((x): x is string => !!x))]
    for (let i = 0; i < groups.length; i += 100) {
        const { data } = await admin.from('orders').select('transfer_group').in('transfer_group', groups.slice(i, i + 100))
        for (const r of (data ?? []) as { transfer_group: string }[]) sizes.set(r.transfer_group, (sizes.get(r.transfer_group) ?? 0) + 1)
    }
    return sizes
}

const LIKE_STRIP = /[,()%\\]/g
const like = (s: string) => `%${s.replace(LIKE_STRIP, '')}%`

/** Users whose email contains `needle`. auth.users has no search API, so page through it (bounded). */
async function userIdsByEmail(admin: Admin, needle: string): Promise<string[]> {
    const ids: string[] = []
    for (let page = 1; page <= 5; page++) {
        const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 })
        if (error) { console.error('[admin/orders] listUsers failed:', error.message); break }
        for (const u of data.users) if (u.email?.toLowerCase().includes(needle)) ids.push(u.id)
        if (data.users.length < 1000) break
    }
    return ids
}

async function userIdsByProfile(admin: Admin, q: ParsedOrderQuery): Promise<string[]> {
    const legs: PromiseLike<{ data: { id: string }[] | null }>[] = []
    if (q.name) {
        legs.push(admin.from('profiles').select('id').ilike('username', like(q.name)).limit(25))
        legs.push(admin.from('profiles').select('id').ilike('display_name', like(q.name)).limit(25))
    }
    if (q.phone) {
        legs.push(admin.from('profiles').select('id').ilike('phone_number', like(q.phone)).limit(25))
        // Stored with dashes or spaces: try the text as typed too.
        if (q.text.replace(/\s+/g, '') !== q.phone) legs.push(admin.from('profiles').select('id').ilike('phone_number', like(q.text)).limit(25))
    }
    const results = await Promise.all(legs)
    return [...new Set(results.flatMap(r => (r.data ?? []).map(x => x.id)))]
}

/**
 * Every order the query could mean, newest first, capped. Direct legs (id,
 * short id, payment intent, waybill) and people legs (email, phone, username,
 * display name, then that person's orders as buyer or seller) are unioned.
 */
export async function searchOrders(admin: Admin, q: ParsedOrderQuery, limit = 100): Promise<OrderRow[]> {
    const byId = new Map<string, OrderRow>()
    const take = (rows: OrderRow[] | null | undefined) => { for (const r of rows ?? []) byId.set(r.id, r) }

    const direct: PromiseLike<{ data: OrderRow[] | null; error: { message: string } | null }>[] = []
    if (q.orderId) direct.push(admin.from('orders').select(ORDER_SELECT).eq('id', q.orderId))
    if (q.shortId) {
        const { low, high } = shortIdRange(q.shortId)
        direct.push(admin.from('orders').select(ORDER_SELECT).gte('id', low).lte('id', high).order('created_at', { ascending: false }).limit(limit))
    }
    if (q.paymentIntentId) direct.push(admin.from('orders').select(ORDER_SELECT).eq('stripe_payment_intent_id', q.paymentIntentId).limit(limit))
    if (q.text && !q.orderId && !q.paymentIntentId) {
        direct.push(admin.from('orders').select(ORDER_SELECT).eq('transfer_group', q.text).limit(limit))
    }
    if (q.tracking) {
        const labels = await admin
            .from('shipping_labels')
            .select('order_id')
            .or(`tracking_number.ilike.${like(q.tracking)},handoff_tracking_number.ilike.${like(q.tracking)}`)
            .limit(limit)
        const orderIds = (labels.data ?? []).map((l: { order_id: string }) => l.order_id)
        if (orderIds.length) direct.push(admin.from('orders').select(ORDER_SELECT).in('id', orderIds))
    }
    for (const res of await Promise.all(direct)) {
        if (res.error) console.error('[admin/orders] search leg failed:', res.error.message)
        take(res.data)
    }

    const userIds = [
        ...(q.email ? await userIdsByEmail(admin, q.email) : []),
        ...(q.name || q.phone ? await userIdsByProfile(admin, q) : []),
    ].filter(id => UUID_RE.test(id))
    if (userIds.length) {
        const list = [...new Set(userIds)].slice(0, 50).join(',')
        const { data, error } = await admin
            .from('orders')
            .select(ORDER_SELECT)
            .or(`buyer_id.in.(${list}),seller_id.in.(${list})`)
            .order('created_at', { ascending: false })
            .limit(limit)
        if (error) console.error('[admin/orders] people leg failed:', error.message)
        take(data as OrderRow[] | null)
    }

    return [...byId.values()]
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
        .slice(0, limit)
}

/** Open orders from the last 90 days that carry at least one flag, worst and oldest first. */
export async function attentionOrders(admin: Admin, now = Date.now()): Promise<OrderRow[]> {
    const since = new Date(now - 90 * 864e5).toISOString()
    const { data, error } = await admin
        .from('orders')
        .select(ORDER_SELECT)
        .in('status', OPEN_ORDER_STATUSES)
        .gte('created_at', since)
        .order('created_at', { ascending: true })
        .limit(500)
    if (error) throw new Error(error.message)
    return (data ?? []) as OrderRow[]
}

export async function recentOrders(admin: Admin, limit = 60): Promise<OrderRow[]> {
    const { data, error } = await admin
        .from('orders')
        .select(ORDER_SELECT)
        .order('created_at', { ascending: false })
        .limit(limit)
    if (error) throw new Error(error.message)
    return (data ?? []) as OrderRow[]
}

// ─── Contact details ─────────────────────────────────────────────────────────

const CONTACT_COLUMNS =
    'id, username, display_name, avatar_url, role, phone_number, address, sub_district, district, state, province, postcode, created_at, banned_at, chat_banned_until, stripe_account_id, stripe_charges_enabled, stripe_payouts_enabled, stripe_details_submitted, last_active_at'

interface ContactRow {
    id: string
    username: string | null
    display_name: string | null
    avatar_url: string | null
    role?: string | null
    phone_number?: string | null
    address?: string | null
    sub_district?: string | null
    district?: string | null
    state?: string | null
    province?: string | null
    postcode?: string | null
    created_at?: string | null
    banned_at?: string | null
    chat_banned_until?: string | null
    stripe_account_id?: string | null
    stripe_charges_enabled?: boolean | null
    stripe_payouts_enabled?: boolean | null
    stripe_details_submitted?: boolean | null
    last_active_at?: string | null
}

/**
 * Who a person is and how to reach them: profile (service role, so phone and
 * address are visible) plus the sign-in email from auth. `seller` adds the
 * Stripe state. Never throws; a profile that cannot be read still returns the id.
 */
export async function loadContact(admin: Admin, id: string | null, seller: boolean): Promise<AdminContact | null> {
    if (!id) return null
    const first = await admin.from('profiles').select(CONTACT_COLUMNS).eq('id', id).maybeSingle<ContactRow>()
    let data = first.data
    if (first.error) {
        // A column from a later migration is missing: show who they are at least.
        console.error('[admin/orders] contact read failed:', first.error.message)
        data = (await admin.from('profiles').select('id, username, display_name, avatar_url').eq('id', id).maybeSingle<ContactRow>()).data
    }
    const [auth, prefs] = await Promise.all([
        admin.auth.admin.getUserById(id),
        // The push token lives on the preferences row (lib/courier reads it the
        // same way). No row means the app never registered a device.
        admin.from('notification_preferences').select('fcm_token').eq('user_id', id).maybeSingle<{ fcm_token: string | null }>(),
    ])
    const p: ContactRow = data ?? { id, username: null, display_name: null, avatar_url: null }
    const email = auth.data?.user?.email ?? null
    return {
        id,
        username: p.username,
        display_name: p.display_name,
        avatar_url: p.avatar_url,
        lastActiveAt: p.last_active_at ?? null,
        pushEnabled: prefs.error ? null : !!prefs.data?.fcm_token,
        emailKind: !email ? 'none' : isAppleRelayEmail(email) ? 'apple_relay' : 'ok',
        email,
        phone: p.phone_number ?? null,
        address: formatPickupAddress(p),
        joinedAt: p.created_at ?? auth.data?.user?.created_at ?? null,
        bannedAt: p.banned_at ?? null,
        chatBannedUntil: p.chat_banned_until ?? null,
        role: p.role ?? null,
        stripe: seller
            ? {
                hasAccount: !!p.stripe_account_id,
                chargesEnabled: !!p.stripe_charges_enabled,
                payoutsEnabled: !!p.stripe_payouts_enabled,
                detailsSubmitted: !!p.stripe_details_submitted,
            }
            : null,
    }
}

// ─── Is the seller there? ────────────────────────────────────────────────────

/** profiles.last_active_at for a set of people (the order list's "seller last in app"). */
export async function loadLastActive(admin: Admin, ids: (string | null | undefined)[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>()
    const unique = [...new Set(ids.filter((x): x is string => !!x))]
    for (let i = 0; i < unique.length; i += 100) {
        const { data, error } = await admin.from('profiles').select('id, last_active_at').in('id', unique.slice(i, i + 100))
        if (error) { console.error('[admin/orders] last-active read failed:', error.message); break }
        for (const r of (data ?? []) as { id: string; last_active_at: string | null }[]) out.set(r.id, r.last_active_at ?? null)
    }
    return out
}

const DONE_STATUSES = ['delivered', 'completed']
const MOVING_STATUSES = ['shipped', 'in_transit', 'out_for_delivery']
const WAITING_STATUSES = ['paid', 'processing', 'label_generated']

/**
 * What the seller has done since the sale and with their earlier sales. Never
 * throws: a read that fails leaves that part empty rather than hiding the order.
 */
export async function loadSellerActivity(admin: Admin, sellerId: string | null, paidAt: string): Promise<SellerActivity | null> {
    if (!sellerId) return null
    const [first, orders] = await Promise.all([
        admin.from('profiles').select('last_active_at, unshipped_cancel_count').eq('id', sellerId)
            .maybeSingle<{ last_active_at: string | null; unshipped_cancel_count?: number | null }>(),
        admin.from('orders').select('status, payment_id, break_spot_id').eq('seller_id', sellerId).limit(1000),
    ])
    let profile = first.data
    if (first.error) {
        // unshipped_cancel_count arrives with migration 20261108; last_active_at is older.
        profile = (await admin.from('profiles').select('last_active_at').eq('id', sellerId).maybeSingle<{ last_active_at: string | null }>()).data
    }
    if (orders.error) console.error('[admin/orders] seller record read failed:', orders.error.message)

    const record = { completed: 0, inTransit: 0, waiting: 0, cancelled: 0 }
    for (const o of (orders.data ?? []) as { status: string; payment_id: string | null; break_spot_id: string | null }[]) {
        if (o.break_spot_id) continue
        if (DONE_STATUSES.includes(o.status)) record.completed++
        else if (MOVING_STATUSES.includes(o.status)) record.inTransit++
        else if (WAITING_STATUSES.includes(o.status)) record.waiting++
        // A checkout that timed out was never a sale; only paid orders count.
        else if (o.status === 'cancelled' && o.payment_id) record.cancelled++
    }
    const lastActiveAt = profile?.last_active_at ?? null
    return {
        lastActiveAt,
        activeSinceSale: lastActiveAt ? Date.parse(lastActiveAt) >= Date.parse(paidAt) : null,
        record,
        unshippedCancels: Number(profile?.unshipped_cancel_count) || 0,
    }
}

// ─── The orders a ticket is about ────────────────────────────────────────────

const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const SHORT_ID_IN_TEXT = /#([0-9a-f]{8})\b/gi

/**
 * A cancellation request or problem report writes "Order: <id>" lines into
 * its description, a person writing by hand quotes the #SHORT id, and a
 * problem report is linked from the order row. All three are tried so the
 * ticket can show its order's live state without a second lookup.
 */
export async function ordersForTicket(
    admin: Admin,
    ticket: { id: string; subject: string | null; description: string | null },
    limit = 12,
): Promise<OrderRow[]> {
    const text = `${ticket.subject ?? ''}\n${ticket.description ?? ''}`
    const ids = [...new Set((text.match(UUID_IN_TEXT) ?? []).map(s => s.toLowerCase()))].slice(0, 30)
    const shorts = [...new Set([...text.matchAll(SHORT_ID_IN_TEXT)].map(m => m[1].toLowerCase()))].slice(0, 4)

    const legs: PromiseLike<{ data: OrderRow[] | null; error: { message: string } | null }>[] = [
        admin.from('orders').select(ORDER_SELECT).eq('dispute_ticket_id', ticket.id).limit(3),
    ]
    if (ids.length) legs.push(admin.from('orders').select(ORDER_SELECT).in('id', ids))
    for (const s of shorts) {
        const { low, high } = shortIdRange(s)
        legs.push(admin.from('orders').select(ORDER_SELECT).gte('id', low).lte('id', high).limit(3))
    }
    const byId = new Map<string, OrderRow>()
    // A leg that fails (a column from a later migration) only loses that leg.
    for (const res of await Promise.all(legs)) for (const r of res.data ?? []) byId.set(r.id, r)
    return [...byId.values()].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)).slice(0, limit)
}
