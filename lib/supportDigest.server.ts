import 'server-only'
import type { createAdminClient } from '@/lib/supabase/admin'
import { getAppBaseUrl } from '@/lib/stripe'
import { isByHand } from '@/lib/carriers'
import { daysAgo, personName, shortOrderId, statusLabel, type AdminOrderListItem } from '@/lib/adminOrders'
import {
    attentionOrders, labelOf, loadCheckoutSizes, loadLastActive, loadPeople, ordersForTicket, toListItem, type OrderRow,
} from '@/lib/adminOrders.server'
import { adviseDigest } from '@/lib/supportAssist.server'

/**
 * The morning report: every case that needs a person today, in one email to
 * the support inbox (app/api/cron/support-digest). It is the report the
 * founder used to ask for by hand: paid orders that have not moved, parcels
 * the carrier cannot find, refunds waiting on a buyer, and open tickets,
 * each with the two facts that decide it (is the seller there, how long has
 * the buyer waited) and a link into the admin.
 *
 * When ANTHROPIC_API_KEY is set, Claude adds one suggested action per case
 * and a short headline (lib/supportAssist.server adviseDigest). Without it,
 * or if that call fails, the same report goes out with the facts alone.
 */

type Admin = ReturnType<typeof createAdminClient>

const IN_FLIGHT = ['shipped', 'in_transit', 'out_for_delivery']
const WAITING = ['paid', 'processing', 'label_generated']
const DAY = 864e5

const bkkDay = (iso: string | null | undefined) =>
    iso ? new Date(iso).toLocaleDateString('en-GB', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short' }) : null
const baht = (n: number) => `฿${Math.round(n).toLocaleString('en-US')}`
const days = (n: number) => (n === 0 ? 'today' : `${n} day${n === 1 ? '' : 's'} ago`)

export interface DigestCase {
    id: string
    section: 'orders' | 'tracking' | 'refunds' | 'tickets'
    /** What Claude is given to judge the case. No contact details. */
    facts: Record<string, unknown>
    /** The lines the email prints for it. */
    lines: string[]
    link: string
}

export interface SupportDigest {
    title: string
    /** Plain paragraphs, in order, as the email shows them. */
    paragraphs: { text: string; muted?: boolean }[]
    cases: DigestCase[]
    advised: boolean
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
        const flags = [...new Set(group.flatMap(i => i.flags.map(f => f.label)))]
        const p = first.parcel
        const number = p?.handoffTrackingNumber || (p?.trackingNumber && !['PENDING', 'MANUAL', 'N/A', 'SELF'].includes(p.trackingNumber) ? p.trackingNumber : null)
        const reminders = Number(row.ship_reminder_count) || 0
        const byHand = !!p?.handedOffAt && isByHand(p.handoffCarrier)
        const sellerLine = waiting
            ? `seller ${seen ? `last in the app ${bkkDay(seen)}${goneSinceSale ? ' (not since the sale)' : ''}` : 'never seen in the app'}, ${reminders} reminder${reminders === 1 ? '' : 's'} sent`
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
            lines: [
                `#${first.shortId} · ${baht(total)}${group.length > 1 ? ` · ${group.length} cards` : ''} · ${statusLabel(first.status)} · paid ${bkkDay(first.createdAt)} (${days(daysAgo(first.createdAt, now))})`,
                `${personName(first.seller)} to ${personName(first.buyer)} · ${flags.join(', ')}${sellerLine ? ` · ${sellerLine}` : ''}`,
                // No carrier will ever report on these: without this line "no movement" reads as lost.
                ...(byHand ? ['Marked delivered by hand: it completes by itself 14 days after that unless the buyer confirms first.'] : []),
            ],
            link: `${base}/admin/orders?q=${first.id}`,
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
        cases.push({
            id: `tracking:${row.id}`,
            section: 'tracking',
            facts: {
                kind: 'tracking_number_not_found',
                carrier: label.handoff_carrier,
                tracking_number: label.handoff_tracking_number,
                entered_bangkok: bkkDay(label.handed_off_at),
                days_since_entered: daysAgo(label.handed_off_at, now),
                total_thb: item.totalAmount,
                buyer: personName(item.buyer),
                seller: personName(item.seller),
            },
            lines: [
                `#${shortOrderId(row.id)} · ${label.handoff_carrier ?? 'Carrier'} ${label.handoff_tracking_number} · entered ${bkkDay(label.handed_off_at)}, the carrier still has no record of it`,
                `${personName(item.seller)} to ${personName(item.buyer)} · ${baht(item.totalAmount)}`,
            ],
            link: `${base}/admin/orders?q=${row.id}`,
        })
    }

    // 3. Refunds Stripe cannot finish until the buyer gives a bank account (PromptPay).
    const pending = await admin
        .from('order_refunds')
        .select('order_id, amount_satang, created_at, status')
        .eq('status', 'requires_action')
        .order('created_at', { ascending: true })
        .limit(50)
    if (pending.error) console.error('[supportDigest] pending refunds read failed:', pending.error.message)
    const pendingRows = (pending.data ?? []) as { order_id: string; amount_satang: number | null; created_at: string }[]
    if (pendingRows.length > 0) {
        const { data: refOrders } = await admin.from('orders').select('id, buyer_id').in('id', pendingRows.map(r => r.order_id))
        const buyerOf = new Map(((refOrders ?? []) as { id: string; buyer_id: string }[]).map(o => [o.id, o.buyer_id]))
        const buyerIds = [...new Set([...buyerOf.values()])]
        const { data: buyers } = buyerIds.length
            ? await admin.from('profiles').select('id, username, display_name').in('id', buyerIds)
            : { data: [] }
        const nameOf = new Map(((buyers ?? []) as { id: string; username: string | null; display_name: string | null }[]).map(b => [b.id, b.display_name?.trim() || b.username || 'the buyer']))
        for (const r of pendingRows) {
            const buyer = nameOf.get(buyerOf.get(r.order_id) ?? '') ?? 'the buyer'
            const amount = (Number(r.amount_satang) || 0) / 100
            cases.push({
                id: `refund:${r.order_id}`,
                section: 'refunds',
                facts: { kind: 'refund_waiting_on_buyer_bank_details', amount_thb: amount, refund_started_bangkok: bkkDay(r.created_at), days_waiting: daysAgo(r.created_at, now), buyer },
                lines: [`#${shortOrderId(r.order_id)} · ${baht(amount)} to ${buyer} · started ${bkkDay(r.created_at)}, Stripe is waiting for their bank details (PromptPay)`],
                link: `${base}/admin/orders?q=${r.order_id}`,
            })
        }
    }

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
            const waitingOn = !last || last.sender_role !== 'admin' ? 'us' : 'the customer'
            const orderStates = [...new Set(named.map(o => statusLabel(o.status)))]
            cases.push({
                id: `ticket:${t.id}`,
                section: 'tickets',
                facts: {
                    kind: 'ticket',
                    subject: t.subject,
                    from: authorOf.get(t.user_id) ?? 'a user',
                    status: t.status,
                    opened_bangkok: bkkDay(t.created_at),
                    days_open: daysAgo(t.created_at, now),
                    last_message_from: !last ? 'customer (no reply yet)' : last.sender_role === 'admin' ? 'cardstreet team' : 'customer',
                    order_states: orderStates,
                },
                lines: [
                    `${t.subject} · from ${authorOf.get(t.user_id) ?? 'a user'} · opened ${bkkDay(t.created_at)} (${days(daysAgo(t.created_at, now))}) · waiting on ${waitingOn}`,
                    ...(orderStates.length ? [`Its order now: ${orderStates.join(', ')}`] : []),
                ],
                link: `${base}/admin/inbox?open=ticket:${t.id}`,
            })
        }
    }

    const advice = await adviseDigest(cases.map(c => ({ id: c.id, facts: c.facts })))

    const count = (s: DigestCase['section']) => cases.filter(c => c.section === s).length
    const parts = [
        count('orders') ? `${count('orders')} order${count('orders') === 1 ? '' : 's'} need${count('orders') === 1 ? 's' : ''} someone` : null,
        count('tickets') ? `${count('tickets')} open ticket${count('tickets') === 1 ? '' : 's'}` : null,
        count('refunds') ? `${count('refunds')} refund${count('refunds') === 1 ? '' : 's'} waiting on a buyer` : null,
        count('tracking') ? `${count('tracking')} tracking number${count('tracking') === 1 ? '' : 's'} not found` : null,
    ].filter(Boolean)
    const title = cases.length === 0 ? 'Support report: nothing needs attention' : `Support report: ${parts.join(', ')}`

    const paragraphs: SupportDigest['paragraphs'] = []
    if (advice?.headline) paragraphs.push({ text: advice.headline })
    const SECTION_TITLES: Record<DigestCase['section'], string> = {
        orders: 'ORDERS THAT NEED SOMEONE',
        tracking: 'TRACKING NUMBERS THE CARRIER CANNOT FIND',
        refunds: 'REFUNDS WAITING ON THE BUYER',
        tickets: 'OPEN TICKETS',
    }
    for (const section of ['orders', 'tickets', 'refunds', 'tracking'] as const) {
        const list = cases.filter(c => c.section === section)
        if (list.length === 0) continue
        paragraphs.push({ text: `${SECTION_TITLES[section]} (${list.length})` })
        for (const c of list) {
            const action = advice?.actions.get(c.id)
            // One paragraph per line: Courier's text elements do not keep single newlines.
            for (const line of c.lines) paragraphs.push({ text: line })
            if (action) paragraphs.push({ text: `Suggested: ${action}` })
            paragraphs.push({ text: c.link, muted: true })
        }
    }
    if (advice) paragraphs.push({ text: 'The suggestions are written by Claude from the facts above. Nothing has been sent or changed; every action is yours to take in the admin.', muted: true })

    return { title, paragraphs, cases, advised: !!advice }
}
