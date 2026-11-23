import 'server-only'
import type { createAdminClient } from '@/lib/supabase/admin'
import { getStripeForRegion, isRegionConfigured, type StripeRegion } from '@/lib/stripe'
import { trackShipment } from '@/lib/flashExpress'
import { getTrackInfo, isTrack17Configured } from '@/lib/track17'
import { isByHand, publicTrackingUrl, track17CodeFor } from '@/lib/carriers'
import { isRealWaybill } from '@/lib/orderGroups'
import {
    flashTrackingUrl, statusLabel,
    type LiveMoney, type LiveNotice, type LiveNotices, type LiveRefund, type LiveTracking, type OrderLive,
} from '@/lib/adminOrders'
import { labelOf, type OrderRow } from '@/lib/adminOrders.server'

/**
 * What is true right now about an order, asked from the three places our rows
 * only summarise: the carrier (where the parcel is), Stripe (where the money
 * is) and Courier (whether our notices reached the two people).
 *
 * Why this exists: on 2026-11-18 an order read "in transit" here while Flash
 * showed it delivered and signed for; a ฿240 refund had gone out in Stripe
 * while the order still read "label created"; and a buyer had received none of
 * our emails for three weeks because their Apple relay address bounced. Each
 * took a separate lookup outside the admin to find.
 *
 * Everything here is read-only and fails soft: a source that cannot be
 * reached says so in its own slot and the rest still loads.
 */

type Admin = ReturnType<typeof createAdminClient>

const TIMEOUT_MS = 8000

function withTimeout<T>(work: Promise<T>, fallback: T): Promise<T> {
    return Promise.race([work, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), TIMEOUT_MS))])
}

// ─── The parcel ──────────────────────────────────────────────────────────────

const TRACK17_WORDS: Record<string, string> = {
    NotFound: 'No record yet',
    InfoReceived: 'Label made, not handed over',
    InTransit: 'In transit',
    OutForDelivery: 'Out for delivery',
    AvailableForPickup: 'Waiting for pickup',
    DeliveryFailure: 'Delivery failed',
    Delivered: 'Delivered',
    Exception: 'Problem reported by the carrier',
    Expired: 'Tracking expired',
}

export async function loadLiveTracking(row: OrderRow): Promise<LiveTracking> {
    const label = labelOf(row)
    const nothing = (note: string, carrier: string | null = null): LiveTracking =>
        ({ number: null, carrier, source: 'none', status: null, lastEvent: null, url: null, note })
    if (!label) return nothing('No label yet: the seller has not booked a courier or entered a number.')

    // A number the seller got from a counter (or entered by the team): 17TRACK follows it.
    if (label.handed_off_at) {
        const number = label.handoff_tracking_number?.trim() || null
        const carrier = label.handoff_carrier || label.carrier_name || null
        if (!number) {
            return nothing(isByHand(carrier) ? 'Delivered by hand: there is no carrier to ask. The buyer confirms receipt.' : 'The seller gave no tracking number.', carrier)
        }
        const base = { number, carrier, url: publicTrackingUrl(carrier, number) }
        if (!isTrack17Configured()) {
            const stored = label.track17_status ? TRACK17_WORDS[label.track17_status] ?? label.track17_status : null
            return { ...base, source: 'none', status: stored, lastEvent: null, note: '17TRACK is not set up, so nothing follows this number.' }
        }
        try {
            const { accepted, rejected } = await getTrackInfo([{ number, carrier: label.track17_carrier ?? track17CodeFor(carrier) }])
            const info = accepted.find((a) => a.number === number) ?? accepted[0]
            if (!info) {
                const why = rejected[0]?.error?.message
                return { ...base, source: '17track', status: null, lastEvent: null, note: why ? `17TRACK could not look this number up: ${why}` : 'The carrier has no record of this number yet.' }
            }
            const status = info.track_info?.latest_status?.status ?? null
            const ev = info.track_info?.latest_event ?? null
            return {
                ...base,
                source: '17track',
                status: status ? TRACK17_WORDS[status] ?? status : null,
                lastEvent: ev ? { at: ev.time_iso || ev.time_utc || null, text: ev.description ?? null, location: ev.location ?? null } : null,
                note: status === 'NotFound'
                    ? 'The carrier has no record of this number yet. A counter number usually shows within a few hours; after a day, check that it was typed correctly.'
                    : null,
            }
        } catch (e) {
            console.error('[admin/case] 17TRACK lookup failed:', e instanceof Error ? e.message : e)
            return { ...base, source: '17track', status: label.track17_status ? TRACK17_WORDS[label.track17_status] ?? label.track17_status : null, lastEvent: null, note: 'Could not reach 17TRACK just now; this is the last status it gave us.' }
        }
    }

    const pno = label.tracking_number
    if (!isRealWaybill(pno)) {
        return nothing(pno === 'MANUAL' ? 'Flash could not make a label for this address; the seller sends it another way.' : 'The label is still being created.', label.carrier_name)
    }
    const base = { number: pno, carrier: label.carrier_name || 'Flash Express', url: label.courier_tracking_url || flashTrackingUrl(pno) }
    try {
        const t = await trackShipment(pno)
        const last = [...t.routes].sort((a, b) => Number(b.routedAt) - Number(a.routedAt))[0]
        const scanned = !!t.state && !Number.isNaN(t.state)
        return {
            ...base,
            source: 'flash',
            status: scanned ? t.stateText || statusLabel(label.status ?? '') : 'Not scanned',
            lastEvent: last ? { at: new Date(Number(last.routedAt) * 1000).toISOString(), text: last.message || last.routeAction || null, location: null } : null,
            note: scanned ? null : 'Flash has not scanned this waybill: the parcel has not been handed over under our label.',
        }
    } catch (e) {
        console.error('[admin/case] Flash lookup failed:', e instanceof Error ? e.message : e)
        return { ...base, source: 'flash', status: null, lastEvent: null, note: 'Flash has no record of this waybill yet (it reports nothing until the first scan), or could not be reached.' }
    }
}

// ─── The money ───────────────────────────────────────────────────────────────

const iso = (seconds: number | null | undefined) => (seconds ? new Date(seconds * 1000).toISOString() : null)

export async function loadLiveMoney(admin: Admin, row: OrderRow, hasRefundRecord: boolean): Promise<LiveMoney> {
    const base: LiveMoney = { checked: false, chargedThb: null, refundedThb: null, refunds: [], feeRefunded: null, mismatch: null, error: null }
    const piId = row.stripe_payment_intent_id || (row.payment_id?.startsWith('pi_') ? row.payment_id : null)
    if (!piId) return base
    const region: StripeRegion = row.stripe_region === 'us' ? 'us' : 'th'
    if (!isRegionConfigured(region)) return { ...base, error: 'Stripe is not configured on this deployment.' }

    try {
        // TH is a direct charge: the payment lives on the seller's connected account.
        let stripeAccount: string | undefined
        if (region === 'th') {
            const { data: seller } = await admin.from('profiles').select('stripe_account_id').eq('id', row.seller_id ?? '').maybeSingle<{ stripe_account_id: string | null }>()
            if (!seller?.stripe_account_id) return { ...base, error: 'The seller has no Stripe account on file to ask.' }
            stripeAccount = seller.stripe_account_id
        }
        const stripe = getStripeForRegion(region)
        const opts = stripeAccount ? { stripeAccount } : undefined
        const pi = await stripe.paymentIntents.retrieve(piId, { expand: ['latest_charge'] }, opts)
        const charge = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null
        const charged = charge?.amount ?? pi.amount_received ?? 0
        const refundedSatang = charge?.amount_refunded ?? 0

        let refunds: LiveRefund[] = []
        if (refundedSatang > 0 || hasRefundRecord || row.status === 'cancelled') {
            const list = await stripe.refunds.list({ payment_intent: piId, limit: 10 }, opts)
            refunds = list.data.map((r) => {
                const details = r.next_action?.display_details
                return {
                    id: r.id,
                    amountThb: r.amount / 100,
                    status: r.status ?? 'unknown',
                    createdAt: iso(r.created) ?? new Date().toISOString(),
                    reference: r.destination_details?.card?.reference ?? null,
                    waitingOnBuyer: r.status === 'requires_action',
                    expiresAt: iso(details?.expires_at),
                    emailSentAt: iso(details?.email_sent?.email_sent_at),
                }
            })
        }

        let feeRefunded: boolean | null = null
        const feeId = typeof charge?.application_fee === 'string' ? charge.application_fee : charge?.application_fee?.id
        if (feeId && refundedSatang > 0) {
            try {
                const fee = await stripe.applicationFees.retrieve(feeId)
                feeRefunded = fee.amount_refunded > 0
            } catch {
                feeRefunded = null
            }
        }

        // One payment covers the whole checkout, so only the unambiguous cases are called out.
        let mismatch: string | null = null
        const open = !['cancelled', 'completed', 'delivered'].includes(row.status)
        if (charge?.refunded && row.status !== 'cancelled') {
            mismatch = `Stripe shows this payment fully refunded, but the order still reads "${statusLabel(row.status)}" here. Record it with Cancel and refund, ticking "Already refunded".`
        } else if (row.status === 'cancelled' && !!row.payment_id && refundedSatang === 0 && refunds.length === 0) {
            mismatch = 'This paid order is cancelled here, but Stripe shows no refund on the payment.'
        } else if (refunds.some((r) => r.status === 'failed')) {
            mismatch = 'A refund failed in Stripe. Open the payment in the Stripe dashboard.'
        } else if (open && refundedSatang > 0 && refundedSatang < charged && !hasRefundRecord) {
            mismatch = 'Part of this payment was refunded in Stripe. Check whether this order is the one it was for.'
        }

        return { checked: true, chargedThb: charged / 100, refundedThb: refundedSatang / 100, refunds, feeRefunded, mismatch, error: null }
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        console.error('[admin/case] Stripe lookup failed:', message)
        return { ...base, error: `Could not ask Stripe: ${message.slice(0, 160)}` }
    }
}

// ─── Did our notices arrive? ─────────────────────────────────────────────────

const COURIER_API = 'https://api.courier.com'
const NOTICES_SHOWN = 6
const FAILED_STATUSES = new Set(['UNDELIVERABLE', 'UNROUTABLE', 'FAILED', 'UNMAPPED'])

interface CourierListItem { id: string; status?: string; enqueued?: number; event?: string }
interface CourierProvider {
    provider?: string
    status?: string
    channel?: { key?: string; name?: string }
    providerResponse?: { data?: { Subject?: string } }
}

async function courierGet<T>(path: string): Promise<T | null> {
    const token = (process.env.COURIER_AUTH_TOKEN || '').trim()
    if (!token) return null
    const res = await fetch(`${COURIER_API}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(6000), cache: 'no-store' })
    if (!res.ok) throw new Error(`Courier ${res.status}`)
    return (await res.json()) as T
}

/**
 * Postmark hands a non-ASCII subject back as RFC 2047 encoded words
 * ("=?UTF-8?B?...?="). Thai subjects are the norm here, so decode them.
 */
function decodeSubject(raw: string): string {
    return raw
        .replace(/=\?utf-8\?b\?([^?]*)\?=/gi, (_m, b64: string) => Buffer.from(b64, 'base64').toString('utf8'))
        .replace(/=\?utf-8\?q\?([^?]*)\?=/gi, (_m, q: string) => {
            const bytes: number[] = []
            const text = q.replace(/_/g, ' ')
            for (let i = 0; i < text.length; i++) {
                if (text[i] === '=' && /^[0-9a-f]{2}$/i.test(text.slice(i + 1, i + 3))) { bytes.push(parseInt(text.slice(i + 1, i + 3), 16)); i += 2 }
                else bytes.push(...Buffer.from(text[i], 'utf8'))
            }
            return Buffer.from(bytes).toString('utf8')
        })
        // Adjacent encoded words are separated by whitespace that is not part of the text.
        .replace(/\s{2,}/g, ' ')
        .trim()
}

const channelWord = (p: CourierProvider) => {
    const key = (p.channel?.key || p.channel?.name || p.provider || '').toLowerCase()
    if (key.includes('postmark') || key.includes('email')) return 'email'
    if (key.includes('fcm') || key.includes('firebase') || key.includes('push') || key.includes('apn')) return 'push'
    return key || 'unknown'
}

/**
 * The last few things we sent one person and whether they got there. Courier
 * files a send under the email it went to (the app passes the user id on some
 * sends only), so both keys are asked and merged.
 */
export async function loadNotices(email: string | null, userId: string | null): Promise<LiveNotices> {
    const none: LiveNotices = { checked: false, recent: [], emailFailing: null, error: null }
    if (!userId) return none
    if (!(process.env.COURIER_AUTH_TOKEN || '').trim()) return { ...none, error: 'Courier is not configured on this deployment.' }
    try {
        const lists = await Promise.all([
            email ? courierGet<{ results?: CourierListItem[] }>(`/messages?recipient=${encodeURIComponent(email)}`) : null,
            courierGet<{ results?: CourierListItem[] }>(`/messages?recipient=${encodeURIComponent(userId)}`),
        ])
        const byId = new Map<string, CourierListItem>()
        for (const list of lists) for (const m of list?.results ?? []) byId.set(m.id, m)
        const newest = [...byId.values()].sort((a, b) => (b.enqueued ?? 0) - (a.enqueued ?? 0)).slice(0, NOTICES_SHOWN)

        const recent: LiveNotice[] = await Promise.all(newest.map(async (m) => {
            const status = m.status ?? 'UNKNOWN'
            let subject: string | null = null
            let channels = ''
            try {
                const detail = await courierGet<{ providers?: CourierProvider[] }>(`/messages/${m.id}`)
                const providers = detail?.providers ?? []
                const rawSubject = providers.map((p) => p.providerResponse?.data?.Subject).find((s): s is string => !!s) ?? null
                subject = rawSubject ? decodeSubject(rawSubject) : null
                channels = [...new Set(providers.map(channelWord))].join(' + ')
            } catch { /* the list row alone still says when and whether it arrived */ }
            return { at: new Date(m.enqueued ?? Date.now()).toISOString(), subject, channels: channels || 'unknown', status, failed: FAILED_STATUSES.has(status) }
        }))

        const emails = recent.filter((n) => n.channels.includes('email'))
        const emailFailing = emails.length === 0 ? null : emails.every((n) => n.failed)
        return { checked: true, recent, emailFailing, error: null }
    } catch (e) {
        console.error('[admin/case] Courier lookup failed:', e instanceof Error ? e.message : e)
        return { ...none, error: 'Could not ask Courier just now.' }
    }
}

// ─── All three ───────────────────────────────────────────────────────────────

export async function loadOrderLive(
    admin: Admin,
    row: OrderRow,
    people: { buyerEmail: string | null; sellerEmail: string | null },
    hasRefundRecord: boolean,
): Promise<OrderLive> {
    const slow = 'This took too long to answer; reload to ask again.'
    const [tracking, money, buyerNotices, sellerNotices] = await Promise.all([
        withTimeout(loadLiveTracking(row), { number: null, carrier: null, source: 'none', status: null, lastEvent: null, url: null, note: slow } as LiveTracking),
        withTimeout(loadLiveMoney(admin, row, hasRefundRecord), { checked: false, chargedThb: null, refundedThb: null, refunds: [], feeRefunded: null, mismatch: null, error: slow } as LiveMoney),
        withTimeout(loadNotices(people.buyerEmail, row.buyer_id), { checked: false, recent: [], emailFailing: null, error: slow } as LiveNotices),
        withTimeout(loadNotices(people.sellerEmail, row.seller_id), { checked: false, recent: [], emailFailing: null, error: slow } as LiveNotices),
    ])
    return { tracking, money, buyerNotices, sellerNotices, checkedAt: new Date().toISOString() }
}
