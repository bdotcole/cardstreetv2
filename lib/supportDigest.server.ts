import 'server-only'
import type { createAdminClient } from '@/lib/supabase/admin'
import { getAppBaseUrl, getStripeForRegion, isRegionConfigured, type StripeRegion } from '@/lib/stripe'
import { isByHand } from '@/lib/carriers'
import { daysAgo, personName, shortOrderId, statusLabel, worstTone, type AdminOrderListItem } from '@/lib/adminOrders'
import {
    attentionOrders, labelOf, loadCheckoutSizes, loadLastActive, loadPeople, ordersForTicket, toListItem, type OrderRow,
} from '@/lib/adminOrders.server'
import { adviseDigest } from '@/lib/supportAssist.server'
import { refundStanding, type RefundSnapshot } from '@/lib/refundFollowUp'
import { renderSupportDigestHtml, type DigestEmailCase } from '@/lib/supportDigestEmail'

/**
 * The morning report: every case that needs a person today, in one email to
 * the support inbox (app/api/cron/support-digest). It is the report the
 * founder used to ask for by hand: paid orders that have not moved, parcels
 * the carrier cannot find, refunds that never reached the buyer, and open
 * tickets, each with the two facts that decide it (is the seller there, how
 * long has the buyer waited) and a link into the admin.
 *
 * When ANTHROPIC_API_KEY is set, Claude adds one suggested action per case
 * and a short headline (lib/supportAssist.server adviseDigest). Without it,
 * or if that call fails, the same report goes out with the facts alone.
 *
 * The email body is laid out by lib/supportDigestEmail.
 */

type Admin = ReturnType<typeof createAdminClient>

const IN_FLIGHT = ['shipped', 'in_transit', 'out_for_delivery']
const WAITING = ['paid', 'processing', 'label_generated']
const DAY = 864e5

const bkkDay = (iso: string | null | undefined) =>
    iso ? new Date(iso).toLocaleDateString('en-GB', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short' }) : null
const baht = (n: number) => `฿${Math.round(n).toLocaleString('en-US')}`
const days = (n: number) => (n === 0 ? 'today' : `${n} day${n === 1 ? '' : 's'} ago`)
/** The admin's flag chips are terse ("No movement for 8d"); the email has room for the words. */
const spellOut = (label: string) =>
    label.replace(/(\d+)([dh])\b/g, (_m, n: string, unit: string) => `${n} ${unit === 'd' ? 'day' : 'hour'}${n === '1' ? '' : 's'}`)

export interface DigestCase {
    id: string
    section: 'orders' | 'tracking' | 'refunds' | 'tickets'
    /** What Claude is given to judge the case. No contact details. */
    facts: Record<string, unknown>
    /** What the email shows for it. */
    show: Omit<DigestEmailCase, 'action'>
}

export interface SupportDigest {
    title: string
    /** The email body (lib/supportDigestEmail). */
    html: string
    cases: DigestCase[]
    advised: boolean
}

const SECTION_ORDER = ['orders', 'tickets', 'refunds', 'tracking'] as const
const SECTION_TITLES: Record<DigestCase['section'], string> = {
    orders: 'Orders that need someone',
    tickets: 'Open tickets',
    refunds: 'Refunds that never reached the buyer',
    tracking: 'Tracking numbers the carrier cannot find',
}

export async function buildSupportDigest(admin: Admin, now = Date.now()): Promise<SupportDigest> {
    const base = getAppBaseUrl()
    const rows = await attentionOrders(admin, now)
    const [people, sizes, lastActive] = await Promise.all([
        loadPeople(admin, rows),
        loadCheckoutSizes(admin, rows),
        loadLastActive(admin, rows.map(r => r.seller_id)),
    ])
    const rowById = new Map(rows.map(r => [r.id, r]))
    const items = rows.map(r => toListItem(r, people, sizes, now))
    const cases: DigestCase[] = []

    // 1. Orders that carry a flag, one case per checkout (a six-card purchase is one parcel).
    const groups = new Map<string, AdminOrderListItem[]>()
    for (const item of items) {
        if (item.flags.length === 0) continue
        const key = item.transferGroup || item.id
        groups.set(key, [...(groups.get(key) ?? []), item])
    }
    for (const group of groups.values()) {
        const first = group[0]
        const row = rowById.get(first.id) as OrderRow
        const total = group.reduce((s, i) => s + i.totalAmount, 0)
        const seen = row.seller_id ? lastActive.get(row.seller_id) ?? null : null
        const waiting = WAITING.includes(first.status)
        const goneSinceSale = waiting && !!seen && Date.parse(seen) < Date.parse(first.createdAt)
        const allFlags = group.flatMap(i => i.flags)
        const flags = [...new Set(allFlags.map(f => f.label))]
        const p = first.parcel
        const number = p?.handoffTrackingNumber || (p?.trackingNumber && !['PENDING', 'MANUAL', 'N/A', 'SELF'].includes(p.trackingNumber) ? p.trackingNumber : null)
        const reminders = Number(row.ship_reminder_count) || 0
        const byHand = !!p?.handedOffAt && isByHand(p.handoffCarrier)
        const sellerLine = waiting
            ? `Seller ${seen ? `last in the app ${bkkDay(seen)}${goneSinceSale ? ' (not since the sale)' : ''}` : 'never seen in the app'} · ${reminders} reminder${reminders === 1 ? '' : 's'} sent`
            : null
        cases.push({
            id: `order:${first.id}`,
            section: 'orders',
            facts: {
                kind: 'order',
                status: statusLabel(first.status),
                flags,
                cards: group.length,
                total_thb: total,
                paid_bangkok: bkkDay(first.createdAt),
                days_since_paid: daysAgo(first.createdAt, now),
                buyer: personName(first.buyer),
                seller: personName(first.seller),
                seller_last_in_app_bangkok: bkkDay(seen),
                seller_opened_app_since_sale: waiting && seen ? !goneSinceSale : null,
                ship_reminders_sent: reminders,
                tracking_number: number,
                carrier: p?.handoffCarrier ?? p?.carrier ?? null,
                carrier_status: p?.carrierStatus ?? null,
                courier_pickup: p?.pickupStatus ?? null,
            },
            show: {
                problem: flags.map(spellOut).join(', '),
                tone: worstTone(allFlags) ?? 'slate',
                ref: `#${first.shortId}`,
                summary: [`${personName(first.seller)} to ${personName(first.buyer)}`, baht(total), group.length > 1 ? `${group.length} cards` : null].filter(Boolean).join(' · '),
                details: [
                    `${statusLabel(first.status)} · paid ${bkkDay(first.createdAt)} (${days(daysAgo(first.createdAt, now))})`,
                    ...(sellerLine ? [sellerLine] : []),
                    // No carrier will ever report on these: without this line "no movement" reads as lost.
                    ...(byHand ? ['Marked delivered by hand: it completes by itself 14 days after that unless the buyer confirms first.'] : []),
                ],
                link: `${base}/admin/orders?q=${first.id}`,
                linkLabel: 'Open order',
            },
        })
    }

    // 2. Parcels sent under a seller's number that the carrier still has no record of after a day.
    const lostSeen = new Set<string>()
    for (const row of rows) {
        const label = labelOf(row)
        if (!IN_FLIGHT.includes(row.status) || !label?.handed_off_at || !label.handoff_tracking_number) continue
        if (label.track17_status !== 'NotFound' || now - Date.parse(label.handed_off_at) < DAY) continue
        if (lostSeen.has(label.handoff_tracking_number)) continue
        lostSeen.add(label.handoff_tracking_number)
        if (cases.some(c => c.id === `order:${row.id}`)) continue
        const item = items.find(i => i.id === row.id)!
        // One number is one parcel, which can hold a whole checkout: count and total every card in it.
        const inParcel = new Set(rows.filter(r => labelOf(r)?.handoff_tracking_number === label.handoff_tracking_number).map(r => r.id))
        const parcelItems = items.filter(i => inParcel.has(i.id))
        const parcelTotal = parcelItems.reduce((s, i) => s + i.totalAmount, 0)
        cases.push({
            id: `tracking:${row.id}`,
            section: 'tracking',
            facts: {
                kind: 'tracking_number_not_found',
                carrier: label.handoff_carrier,
                tracking_number: label.handoff_tracking_number,
                entered_bangkok: bkkDay(label.handed_off_at),
                days_since_entered: daysAgo(label.handed_off_at, now),
                cards: parcelItems.length,
                total_thb: parcelTotal,
                buyer: personName(item.buyer),
                seller: personName(item.seller),
            },
            show: {
                problem: 'The carrier has no record of this tracking number',
                tone: 'amber',
                ref: `#${shortOrderId(row.id)}`,
                summary: [`${personName(item.seller)} to ${personName(item.buyer)}`, baht(parcelTotal), parcelItems.length > 1 ? `${parcelItems.length} cards` : null].filter(Boolean).join(' · '),
                details: [`${label.handoff_carrier ?? 'Carrier'} ${label.handoff_tracking_number} · entered ${bkkDay(label.handed_off_at)} (${days(daysAgo(label.handed_off_at, now))})`],
                link: `${base}/admin/orders?q=${row.id}`,
                linkLabel: 'Open order',
            },
        })
    }

    // 3. Refunds Stripe gave up on.
    cases.push(...await unpaidRefundCases(admin, base, now))

    // 4. Open tickets, with the state of the order each one names.
    const { data: ticketRows, error: ticketErr } = await admin
        .from('support_tickets')
        .select('id, subject, description, status, created_at, updated_at, user_id')
        .neq('status', 'Resolved')
        .order('created_at', { ascending: true })
        .limit(40)
    if (ticketErr) console.error('[supportDigest] tickets read failed:', ticketErr.message)
    const tickets = (ticketRows ?? []) as { id: string; subject: string; description: string | null; status: string; created_at: string; updated_at: string | null; user_id: string }[]
    if (tickets.length > 0) {
        const { data: authors } = await admin.from('profiles').select('id, username, display_name').in('id', [...new Set(tickets.map(t => t.user_id))])
        const authorOf = new Map(((authors ?? []) as { id: string; username: string | null; display_name: string | null }[]).map(a => [a.id, a.display_name?.trim() || a.username || 'a user']))
        for (const t of tickets) {
            const [named, lastMsg] = await Promise.all([
                ordersForTicket(admin, t),
                admin.from('support_ticket_messages').select('sender_role, created_at').eq('ticket_id', t.id).order('created_at', { ascending: false }).limit(1),
            ])
            const last = ((lastMsg.data ?? []) as { sender_role: string; created_at: string }[])[0]
            const waitingOnUs = !last || last.sender_role !== 'admin'
            const orderStates = [...new Set(named.map(o => statusLabel(o.status)))]
            const author = authorOf.get(t.user_id) ?? 'a user'
            cases.push({
                id: `ticket:${t.id}`,
                section: 'tickets',
                facts: {
                    kind: 'ticket',
                    subject: t.subject,
                    from: author,
                    status: t.status,
                    opened_bangkok: bkkDay(t.created_at),
                    days_open: daysAgo(t.created_at, now),
                    last_message_from: !last ? 'customer (no reply yet)' : last.sender_role === 'admin' ? 'cardstreet team' : 'customer',
                    order_states: orderStates,
                },
                show: {
                    problem: t.subject,
                    tone: waitingOnUs ? 'amber' : 'slate',
                    ref: null,
                    summary: `Waiting on ${waitingOnUs ? 'us' : 'the customer'} · from ${author}`,
                    details: [
                        `Opened ${bkkDay(t.created_at)} (${days(daysAgo(t.created_at, now))})`,
                        ...(orderStates.length ? [`Its order now: ${orderStates.join(', ')}`] : []),
                    ],
                    link: `${base}/admin/inbox?open=ticket:${t.id}`,
                    linkLabel: 'Open ticket',
                },
            })
        }
    }

    const advice = await adviseDigest(cases.map(c => ({ id: c.id, facts: c.facts })))

    const count = (s: DigestCase['section']) => cases.filter(c => c.section === s).length
    const parts = [
        count('orders') ? `${count('orders')} order${count('orders') === 1 ? '' : 's'} need${count('orders') === 1 ? 's' : ''} someone` : null,
        count('tickets') ? `${count('tickets')} open ticket${count('tickets') === 1 ? '' : 's'}` : null,
        count('refunds') ? `${count('refunds')} refund${count('refunds') === 1 ? '' : 's'} never reached the buyer` : null,
        count('tracking') ? `${count('tracking')} tracking number${count('tracking') === 1 ? '' : 's'} not found` : null,
    ].filter(Boolean)
    const summary = cases.length === 0 ? 'Nothing needs attention' : parts.join(', ')
    const title = cases.length === 0 ? 'Support report: nothing needs attention' : `Support report: ${summary}`

    const html = renderSupportDigestHtml({
        dateLabel: new Date(now).toLocaleDateString('en-GB', { timeZone: 'Asia/Bangkok', weekday: 'long', day: 'numeric', month: 'long' }),
        summary: summary.charAt(0).toUpperCase() + summary.slice(1),
        headline: advice?.headline ?? null,
        sections: SECTION_ORDER.map(section => ({
            title: SECTION_TITLES[section],
            cases: cases.filter(c => c.section === section).map(c => ({ ...c.show, action: advice?.actions.get(c.id) ?? null })),
        })),
        ordersUrl: `${base}/admin/orders`,
        inboxUrl: `${base}/admin/inbox`,
        advised: !!advice,
    })

    return { title, html, cases, advised: !!advice }
}

// ─── Refunds Stripe gave up on ───────────────────────────────────────────────

interface RefundRow { order_id: string; created_at: string; status: string; stripe_refund_id: string }

const snapshot = (r: { id: string; status: string | null; amount: number; created: number }): RefundSnapshot =>
    ({ id: r.id, status: r.status, amount: r.amount, created: r.created })

/**
 * A PromptPay payment cannot be sent back on its own: Stripe emails the buyer
 * for a bank account, chases them itself, and closes the refund unpaid after
 * 45 days of silence. While it waits there is nothing for the team to do, so
 * a waiting refund is not a case. The report listed those until 2026-12-13,
 * and from order_refunds.status, which is written once when the refund is
 * made: a refund the buyer had since collected stayed on the list (฿390,
 * order CC7FABDD), and one Stripe had closed would have read "waiting" for
 * good.
 *
 * Each waiting refund is now read from Stripe, our stored status is brought
 * into step with it (so the order page and tomorrow's run read the truth;
 * `?dry=1` does this too), and the one outcome reported is a refund Stripe
 * closed with the buyer unpaid. It is reported every morning until a new
 * refund of the same amount exists on the payment (lib/refundFollowUp), which
 * is then the one we follow. A refund somebody cancelled by hand is a
 * decision to pay another way and is not reported. No answer from Stripe says
 * nothing about a refund: no case, and it is asked again the next morning.
 */
async function unpaidRefundCases(admin: Admin, base: string, now: number): Promise<DigestCase[]> {
    const { data, error } = await admin
        .from('order_refunds')
        .select('order_id, created_at, status, stripe_refund_id')
        .in('status', ['requires_action', 'failed'])
        .not('stripe_refund_id', 'is', null)
        .order('created_at', { ascending: true })
        .limit(50)
    if (error) {
        console.error('[supportDigest] refunds read failed:', error.message)
        return []
    }
    const rows = (data ?? []) as RefundRow[]
    if (rows.length === 0) return []

    const { data: orderRows } = await admin.from('orders').select('id, buyer_id, seller_id, stripe_region').in('id', rows.map(r => r.order_id))
    const orderOf = new Map(((orderRows ?? []) as { id: string; buyer_id: string | null; seller_id: string | null; stripe_region: string | null }[]).map(o => [o.id, o]))
    const personIds = [...new Set([...orderOf.values()].flatMap(o => [o.buyer_id, o.seller_id]).filter((v): v is string => !!v))]
    const { data: personRows } = personIds.length
        ? await admin.from('profiles').select('id, username, display_name, stripe_account_id').in('id', personIds)
        : { data: [] }
    const personOf = new Map(((personRows ?? []) as { id: string; username: string | null; display_name: string | null; stripe_account_id: string | null }[]).map(p => [p.id, p]))

    // One refund covers every card it was made for: ask Stripe once per refund, not once per order row.
    const byRefund = new Map<string, RefundRow[]>()
    for (const r of rows) byRefund.set(r.stripe_refund_id, [...(byRefund.get(r.stripe_refund_id) ?? []), r])

    const found: { at: string; item: DigestCase }[] = []
    await Promise.all([...byRefund].map(async ([refundId, group]) => {
        const first = group[0]
        const order = orderOf.get(first.order_id)
        if (!order) return
        const region: StripeRegion = order.stripe_region === 'us' ? 'us' : 'th'
        if (!isRegionConfigured(region)) return
        // TH is a direct charge: the refund lives on the seller's connected account.
        const stripeAccount = region === 'th' ? personOf.get(order.seller_id ?? '')?.stripe_account_id ?? null : null
        if (region === 'th' && !stripeAccount) return
        const opts = stripeAccount ? { stripeAccount } : undefined
        try {
            const stripe = getStripeForRegion(region)
            const live = await stripe.refunds.retrieve(refundId, {}, opts)
            const mine = snapshot(live)

            let onPayment: RefundSnapshot[] = []
            let claimed = new Set<string>()
            if (mine.status === 'failed' || mine.status === 'canceled') {
                const paymentIntent = typeof live.payment_intent === 'string' ? live.payment_intent : live.payment_intent?.id
                if (paymentIntent) {
                    onPayment = (await stripe.refunds.list({ payment_intent: paymentIntent, limit: 100 }, opts)).data.map(snapshot)
                    const others = onPayment.map(r => r.id).filter(id => id !== refundId)
                    if (others.length > 0) {
                        const { data: taken } = await admin.from('order_refunds').select('stripe_refund_id').in('stripe_refund_id', others)
                        claimed = new Set(((taken ?? []) as { stripe_refund_id: string }[]).map(t => t.stripe_refund_id))
                    }
                }
            }
            const verdict = refundStanding(mine, onPayment, claimed)

            const next = verdict.standing === 'replaced'
                ? { stripe_refund_id: verdict.by.id, status: verdict.by.status ?? 'pending' }
                : mine.status && mine.status !== first.status ? { status: mine.status } : null
            if (next) {
                const { error: upErr } = await admin.from('order_refunds').update(next).eq('stripe_refund_id', refundId)
                if (upErr) console.error('[supportDigest] refund status update failed:', upErr.message)
            }
            if (verdict.standing !== 'unpaid') return

            const buyerRow = personOf.get(order.buyer_id ?? '')
            const buyer = buyerRow?.display_name?.trim() || buyerRow?.username || 'the buyer'
            const amount = mine.amount / 100
            found.push({
                at: first.created_at,
                item: {
                    id: `refund:${first.order_id}`,
                    section: 'refunds',
                    facts: {
                        kind: 'refund_never_reached_buyer',
                        amount_thb: amount,
                        cards: group.length,
                        refund_started_bangkok: bkkDay(first.created_at),
                        days_since_started: daysAgo(first.created_at, now),
                        buyer,
                    },
                    show: {
                        problem: 'Refund never reached the buyer',
                        tone: 'red',
                        ref: `#${shortOrderId(first.order_id)}`,
                        summary: [`${baht(amount)} to ${buyer}`, group.length > 1 ? `${group.length} cards` : null].filter(Boolean).join(' · '),
                        details: [
                            `Refund started ${bkkDay(first.created_at)} (${days(daysAgo(first.created_at, now))})`,
                            'Stripe closed it unpaid: the buyer never gave a bank account, or their bank refused it.',
                        ],
                        link: `${base}/admin/orders?q=${first.order_id}`,
                        linkLabel: 'Open order',
                    },
                },
            })
        } catch (e) {
            console.error('[supportDigest] refund read failed:', refundId, e instanceof Error ? e.message : e)
        }
    }))
    return found.sort((a, b) => a.at.localeCompare(b.at)).map(f => f.item)
}
