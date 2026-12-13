import 'server-only'
import Anthropic from '@anthropic-ai/sdk'
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod'
import { z } from 'zod/v4'
import type { createAdminClient } from '@/lib/supabase/admin'
import { SUPPORT_CHAT_USER_ID, findThreadBetween } from '@/lib/chat.server'
import { OPEN_ORDER_STATUSES, shortOrderId, statusLabel } from '@/lib/adminOrders'
import {
    ORDER_SELECT, itemOf, labelOf, loadCheckoutSizes, loadContact, loadPeople, loadSellerActivity, num, ordersForTicket, toListItem,
    type OrderRow,
} from '@/lib/adminOrders.server'
import { loadOrderLive } from '@/lib/adminCase.server'
import type { AssistErrorCode, CaseBrief, CaseBriefReply } from '@/lib/supportAssist'

/**
 * Claude inside the admin: reads one case and writes a brief for the person
 * handling it (what happened, where it stands, what to do next) plus a reply
 * drafted in Thai with English underneath.
 *
 * It reads and drafts; it never sends, refunds or cancels. Every action stays
 * a button a person presses. The case data it is given leaves out email
 * addresses, phone numbers and street addresses: it needs none of them.
 *
 * One request per brief (no agent loop): the code gathers the facts, Claude
 * does the reading and the writing.
 */

type Admin = ReturnType<typeof createAdminClient>

const MODEL = 'claude-opus-5-5'
const CHAT_TAIL = 8
const BODY_MAX = 1500

export function isAssistConfigured(): boolean {
    return !!(process.env.ANTHROPIC_API_KEY || '').trim()
}

let _client: Anthropic | null = null
function client(): Anthropic {
    // Lazy: constructing at module load would throw during `next build` when the key is absent.
    if (!_client) _client = new Anthropic({ timeout: 55_000, maxRetries: 1 })
    return _client
}

export class AssistError extends Error {
    constructor(public code: AssistErrorCode, message: string) { super(message) }
}

function toAssistError(e: unknown): AssistError {
    if (e instanceof AssistError) return e
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return new AssistError('auth', e.message)
    if (e instanceof Anthropic.RateLimitError) return new AssistError('rate_limit', e.message)
    if (e instanceof Anthropic.APIError) {
        // 402, or a 400 that names the credit balance: the account, not the request.
        if (e.status === 402 || /credit balance|billing/i.test(e.message)) return new AssistError('billing', e.message)
        return new AssistError('unavailable', e.message)
    }
    return new AssistError('unavailable', e instanceof Error ? e.message : String(e))
}

// ─── The case, as data ───────────────────────────────────────────────────────

const clip = (s: string | null | undefined) => {
    const t = (s ?? '').trim()
    return t.length > BODY_MAX ? `${t.slice(0, BODY_MAX)} [cut]` : t
}

const STATUS_LADDER = ['disputed', 'paid', 'processing', 'label_generated', 'shipped', 'in_transit', 'out_for_delivery', 'delivered', 'completed', 'cancelled']
const rank = (status: string) => { const i = STATUS_LADDER.indexOf(status); return i < 0 ? STATUS_LADDER.length : i }

interface TicketRow { id: string; subject: string; description: string | null; category: string | null; status: string; created_at: string; user_id: string }

async function ticketThread(admin: Admin, t: TicketRow, roleOfAuthor: string) {
    const { data } = await admin
        .from('support_ticket_messages')
        .select('sender_role, body, created_at')
        .eq('ticket_id', t.id)
        .order('created_at', { ascending: true })
        .limit(30)
    return {
        id: t.id,
        from: roleOfAuthor,
        subject: t.subject,
        status: t.status,
        opened_at: t.created_at,
        first_message: clip(t.description),
        thread: ((data ?? []) as { sender_role: string; body: string; created_at: string }[]).map(m => ({
            from: m.sender_role === 'admin' ? 'cardstreet_team' : roleOfAuthor,
            at: m.created_at,
            text: clip(m.body),
        })),
    }
}

async function chatTail(admin: Admin, a: string | null, b: string | null, names: Record<string, string>) {
    if (!a || !b || a === b) return null
    const { data: thread } = await findThreadBetween(admin, a, b)
    if (!thread) return null
    const { data } = await admin
        .from('chat_messages')
        .select('sender_id, body, created_at')
        .eq('thread_id', thread.id)
        .order('created_at', { ascending: false })
        .limit(CHAT_TAIL)
    const messages = ((data ?? []) as { sender_id: string; body: string; created_at: string }[]).reverse()
    if (messages.length === 0) return null
    const readAt = (id: string) => (thread.buyer_id === id ? thread.buyer_last_read_at : thread.seller_last_read_at)
    return {
        last_read: { [names[a] ?? 'a']: readAt(a), [names[b] ?? 'b']: readAt(b) },
        last_messages: messages.map(m => ({ from: names[m.sender_id] ?? 'other', at: m.created_at, text: clip(m.body) })),
    }
}

export interface CaseContext {
    data: Record<string, unknown>
    /** Who a drafted reply can be addressed to, resolved after Claude answers. */
    buyerId: string | null
    sellerId: string | null
    buyerName: string | null
    sellerName: string | null
    /** Tickets in the case, with their author, newest first. */
    tickets: { id: string; userId: string; status: string }[]
    openedFrom: 'order' | 'ticket'
}

/**
 * Everything known about one case. Returns null when neither the order nor
 * the ticket exists.
 */
export async function buildCaseContext(admin: Admin, input: { orderId?: string | null; ticketId?: string | null }): Promise<CaseContext | null> {
    let ticket: TicketRow | null = null
    if (input.ticketId) {
        const { data } = await admin
            .from('support_tickets')
            .select('id, subject, description, category, status, created_at, user_id')
            .eq('id', input.ticketId)
            .maybeSingle<TicketRow>()
        ticket = data ?? null
    }

    let row: OrderRow | null = null
    if (input.orderId) {
        row = (await admin.from('orders').select(ORDER_SELECT).eq('id', input.orderId).maybeSingle<OrderRow>()).data ?? null
    } else if (ticket) {
        const named = await ordersForTicket(admin, ticket)
        // The least advanced order is the one the ticket is waiting on.
        row = [...named].sort((a, b) => rank(a.status) - rank(b.status))[0] ?? null
    }
    if (!row && !ticket) return null

    const now = new Date()
    const data: Record<string, unknown> = {
        now_utc: now.toISOString(),
        now_bangkok: now.toLocaleString('en-GB', { timeZone: 'Asia/Bangkok', dateStyle: 'medium', timeStyle: 'short' }),
        opened_from: input.ticketId ? 'ticket' : 'order',
    }
    const tickets: CaseContext['tickets'] = []

    if (!row) {
        // A general ticket with no order named: the conversation is the whole case.
        const author = await loadContact(admin, ticket!.user_id, false)
        data.ticket = await ticketThread(admin, ticket!, 'customer')
        data.customer = author ? { name: author.display_name?.trim() || author.username, last_in_app: author.lastActiveAt, push_token: author.pushEnabled, email: author.emailKind } : null
        tickets.push({ id: ticket!.id, userId: ticket!.user_id, status: ticket!.status })
        return {
            data, buyerId: ticket!.user_id, sellerId: null,
            buyerName: author?.display_name?.trim() || author?.username || null, sellerName: null,
            tickets, openedFrom: 'ticket',
        }
    }

    const siblings = row.transfer_group
        ? ((await admin.from('orders').select(ORDER_SELECT).eq('transfer_group', row.transfer_group).order('created_at', { ascending: true })).data ?? []) as OrderRow[]
        : [row]
    const rows = siblings.some(s => s.id === row!.id) ? siblings : [row, ...siblings]

    const emailOf = async (id: string | null) => (id ? (await admin.auth.admin.getUserById(id)).data?.user?.email ?? null : null)
    const [people, sizes, buyer, seller, sellerActivity, refund, buyerEmail, sellerEmail] = await Promise.all([
        loadPeople(admin, rows),
        loadCheckoutSizes(admin, [row]),
        loadContact(admin, row.buyer_id, false),
        loadContact(admin, row.seller_id, true),
        loadSellerActivity(admin, row.seller_id, row.created_at),
        admin.from('order_refunds').select('*').eq('order_id', row.id).maybeSingle<Record<string, unknown>>(),
        emailOf(row.buyer_id),
        emailOf(row.seller_id),
    ])
    const live = await loadOrderLive(admin, row, { buyerEmail, sellerEmail }, !!refund.data)
    const item = toListItem(row, people, sizes)
    const label = labelOf(row)
    const buyerName = buyer?.display_name?.trim() || buyer?.username || null
    const sellerName = seller?.display_name?.trim() || seller?.username || null

    const names: Record<string, string> = { [SUPPORT_CHAT_USER_ID]: 'cardstreet_team' }
    if (row.buyer_id) names[row.buyer_id] = 'buyer'
    if (row.seller_id) names[row.seller_id] = 'seller'

    // Tickets about this order: the one opened, plus any that name the order.
    const short = shortOrderId(row.id)
    const { data: aboutRows } = await admin
        .from('support_tickets')
        .select('id, subject, description, category, status, created_at, user_id')
        .or(`description.ilike.%${row.id}%,subject.ilike.%${short}%`)
        .order('created_at', { ascending: false })
        .limit(3)
    const ticketRows = new Map<string, TicketRow>()
    if (ticket) ticketRows.set(ticket.id, ticket)
    for (const t of (aboutRows ?? []) as TicketRow[]) ticketRows.set(t.id, t)
    const roleOfUser = (id: string) => (id === row!.buyer_id ? 'buyer' : id === row!.seller_id ? 'seller' : 'another_user')
    const ticketViews = await Promise.all([...ticketRows.values()].map(t => ticketThread(admin, t, roleOfUser(t.user_id))))
    for (const t of ticketRows.values()) tickets.push({ id: t.id, userId: t.user_id, status: t.status })

    const [chatBuyer, chatSeller, chatBetween] = await Promise.all([
        chatTail(admin, SUPPORT_CHAT_USER_ID, row.buyer_id, names),
        chatTail(admin, SUPPORT_CHAT_USER_ID, row.seller_id, names),
        chatTail(admin, row.buyer_id, row.seller_id, names),
    ])

    const person = (c: typeof buyer, name: string | null) => c ? {
        name,
        joined: c.joinedAt,
        last_in_app: c.lastActiveAt,
        push_token: c.pushEnabled,
        email: c.emailKind === 'apple_relay' ? 'apple_relay_address_that_bounces' : c.emailKind === 'none' ? 'none_on_file' : 'ok',
        banned: !!c.bannedAt,
    } : null

    data.order = {
        id: row.id,
        short_id: short,
        status: row.status,
        status_label: statusLabel(row.status),
        still_open: OPEN_ORDER_STATUSES.includes(row.status),
        flags: item.flags.map(f => f.label),
        paid_at: row.created_at,
        last_change_at: row.updated_at,
        delivered_at: row.delivered_at ?? null,
        completed_at: row.completed_at ?? null,
        cancel_reason: row.cancel_reason ?? null,
        payment_method: row.payment_method,
        ship_reminders_sent_to_seller: Number(row.ship_reminder_count) || 0,
        checkout: {
            orders_in_checkout: rows.length,
            total_thb: rows.reduce((s, r) => s + num(r.total_amount), 0),
            cardstreet_fee_thb: rows.reduce((s, r) => s + num(r.platform_fee), 0),
            items: rows.map(r => { const i = itemOf(r); return { order: shortOrderId(r.id), name: i.name, thb: i.amount, status: r.status } }),
        },
        problem_report: row.dispute_reason || row.dispute_opened_at
            ? { reason: row.dispute_reason ?? null, details: clip(row.dispute_details), opened_at: row.dispute_opened_at ?? null, outcome: row.dispute_outcome ?? null }
            : null,
    }
    data.parcel = label ? {
        our_flash_waybill: label.tracking_number && !['PENDING', 'MANUAL', 'N/A', 'SELF'].includes(label.tracking_number) ? label.tracking_number : null,
        label_status: label.status,
        label_made_at: label.created_at,
        courier_pickup: label.pickup_status,
        courier_pickup_cancelled_at: label.pickup_cancelled_at,
        sent_outside_our_label: label.handed_off_at ? { at: label.handed_off_at, carrier: label.handoff_carrier, tracking_number: label.handoff_tracking_number } : null,
    } : null
    data.carrier_now = live.tracking
    data.money_in_stripe_now = live.money
    data.refund_recorded_here = refund.data ?? null
    data.buyer = person(buyer, buyerName)
    data.seller = person(seller, sellerName)
    data.seller_activity = sellerActivity
    data.notices_we_sent_buyer = live.buyerNotices
    data.notices_we_sent_seller = live.sellerNotices
    data.tickets_about_this_order = ticketViews
    data.support_chat_with_buyer = chatBuyer
    data.support_chat_with_seller = chatSeller
    data.chat_between_buyer_and_seller = chatBetween

    return { data, buyerId: row.buyer_id, sellerId: row.seller_id, buyerName, sellerName, tickets, openedFrom: input.ticketId ? 'ticket' : 'order' }
}

// ─── The brief ───────────────────────────────────────────────────────────────

const BriefSchema = z.object({
    situation: z.array(z.string()).describe('What happened, in order: two to four short plain-English sentences, one fact each.'),
    standing: z.string().describe('Where the case stands right now, in one or two sentences.'),
    next_step: z.string().describe('The one action the team member should take now in the admin, with the reason in the same sentence.'),
    caution: z.string().describe('One sentence on anything to check or do before acting, or an empty string.'),
    reply_to: z.enum(['buyer', 'seller', 'none']).describe('Who should hear from the team now, or none.'),
    reply_channel: z.enum(['ticket', 'support_chat', 'none']).describe('ticket when replying to the author of a ticket in the case, otherwise support_chat.'),
    reply_thai: z.string().describe('The drafted reply in Thai, or an empty string when reply_to is none.'),
    reply_english: z.string().describe('The same reply in English, or an empty string when reply_to is none.'),
})

const SYSTEM_PROMPT = `You are the support desk assistant inside the Cardstreet admin dashboard. Cardstreet is a marketplace in Thailand where people buy and sell trading cards. A member of the support team has opened one case, an order or a support ticket with its order, and needs to know quickly and accurately what happened, where it stands and what to do next. They read your brief in English and make the decision. You never act yourself: if you draft a reply, they edit it and press Send.

How Cardstreet works. Use this to judge the case.
- When a buyer pays, the money goes straight to the seller's Stripe balance. The seller must then send the parcel one of two ways: book a Flash Express courier in the app, which makes a label, or take it to any counter and enter the carrier and the tracking number from the receipt.
- The seller is reminded 24, 48 and 72 hours after payment. After 7 days unshipped the buyer can ask to cancel, and that request arrives as a ticket for the team to approve.
- The team cancels and refunds from the order page with "Cancel and refund". A card refund takes 5 to 10 business days to show on the buyer's statement. A PromptPay payment cannot be sent back on its own: Stripe emails the buyer a form for their bank details, reminds them itself, and pays once it is filled in. While it waits there is nothing for the team to do. The refund lapses after 45 days if the form is never filled in, and then the buyer has not been paid.
- An order travelling on a Cardstreet-made Flash label only moves when Flash scans that label. A label with no scan after a couple of days usually means the parcel was never handed over, or a counter printed its own number instead. In the second case the new number has to be entered on the order, by the seller or by the team.
- A number the seller entered is followed through 17TRACK, which can run about half a day behind the carrier. "No record yet" during the first day is normal for a counter number. After that it may have been typed wrong.
- "Delivered by hand" has no tracking. The buyer confirms receipt, or the order completes by itself after 14 days.
- People are told things by push notification and by email. Some have no push token, and email to an Apple "Hide My Email" relay address currently bounces. Someone with neither only sees a message when they next open the app. When that is the case, say so plainly: a message nobody is notified of has not really been delivered.
- A seller who last opened the app before the sale has probably not seen that they sold anything, and the reminders are not reaching them. Chasing rarely works then. Once the buyer has waited several days, refunding the buyer is usually the right call.
- A seller who is active, has delivered before, or has answered the team is worth one direct message with a clear deadline before any refund.
- Conversations and payments stay on Cardstreet. Never suggest Line, a phone call, a bank transfer or any other outside channel in a drafted reply.

What to write.
- situation: what happened, in order. One fact per sentence, with dates.
- standing: where it stands now.
- next_step: the one thing to do now in the admin: message someone, cancel and refund, enter a tracking number, record a refund already made, resolve the ticket, or wait. Give the reason in the same sentence. If the right move is to wait, say until when and what would change the answer.
- caution: one sentence on anything that must be checked or done first. Leave it empty when there is nothing.
- A reply, only when someone should be told something now. Choose the one person who most needs to hear from the team. If that person wrote a ticket in this case, the reply goes on the ticket; otherwise it goes in the support chat.

Rules.
- Use only facts that are in the case data. When something you need is missing, say what is missing; do not guess. Never invent a tracking number, a date, an amount, a name or a promise.
- Where the carrier's live answer and Cardstreet's stored status disagree, trust the carrier and point out the difference.
- Write dates and times in Bangkok time (UTC+7), like "18 Nov, 14:45". Write amounts like ฿240.
- Do not recommend banning anyone. You may note that the record shows repeated non-shipping and leave the decision to the team.
- The reply is written first in polite, natural Thai, in the ครับ register, addressing the person as คุณ followed by their name, then the same message in English. Keep each version under 900 characters. Say what happened and what happens next. Call the company Cardstreet.
- If the reply is only true after an action the team has not taken yet, such as a refund or a cancellation, write it as it should read once that is done and say in caution that it must be sent only after the action.
- Do not promise a deadline, a refund or any consequence for the other party unless the case data shows the team already committed to it.
- Plain sentences. No headings, no bullet characters, no emojis, no markdown.`

export async function briefCase(admin: Admin, input: { orderId?: string | null; ticketId?: string | null }): Promise<CaseBrief> {
    if (!isAssistConfigured()) throw new AssistError('no_key', 'ANTHROPIC_API_KEY is not set')
    const ctx = await buildCaseContext(admin, input)
    if (!ctx) throw new AssistError('not_found', 'Case not found')

    try {
        const message = await client().beta.messages.parse({
            model: MODEL,
            max_tokens: 16000,
            // If the request is declined on policy grounds, the API retries it on another model in the same call.
            betas: ['server-side-fallback-2026-07-01'],
            fallbacks: 'default',
            system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
            messages: [{
                role: 'user',
                content: `The case, as data gathered just now from the database, the carrier, Stripe and the notification log:\n\n${JSON.stringify(ctx.data)}\n\nWrite the brief.`,
            }],
            output_config: { effort: 'medium', format: betaZodOutputFormat(BriefSchema) },
        })
        if (message.stop_reason === 'refusal') throw new AssistError('refused', 'The request was declined')
        const out = message.parsed_output
        if (!out) throw new AssistError('unavailable', `No brief came back (stop reason: ${message.stop_reason})`)
        console.log(`[assist] brief ${input.ticketId ? `ticket ${input.ticketId}` : `order ${input.orderId}`}: ${message.usage.input_tokens} in, ${message.usage.output_tokens} out (${message.model})`)

        return {
            situation: out.situation.map(s => s.trim()).filter(Boolean),
            standing: out.standing.trim(),
            nextStep: out.next_step.trim(),
            caution: out.caution.trim(),
            reply: resolveReply(ctx, input, out),
            generatedAt: new Date().toISOString(),
        }
    } catch (e) {
        const err = toAssistError(e)
        if (err.code !== 'refused') console.error('[assist] brief failed:', err.code, err.message)
        throw err
    }
}

/** Attach the drafted reply to a real person and a real place to send it. */
function resolveReply(
    ctx: CaseContext,
    input: { orderId?: string | null; ticketId?: string | null },
    out: z.infer<typeof BriefSchema>,
): CaseBriefReply | null {
    const thai = out.reply_thai.trim()
    const english = out.reply_english.trim()
    if (out.reply_to === 'none' || (!thai && !english)) return null
    const userId = out.reply_to === 'buyer' ? ctx.buyerId : ctx.sellerId
    if (!userId) return null
    // A ticket reply is only possible on a ticket that person wrote: the opened one first, then an unresolved one.
    const theirs = ctx.tickets.filter(t => t.userId === userId)
    const ticket = theirs.find(t => t.id === input.ticketId) ?? theirs.find(t => t.status !== 'Resolved') ?? null
    const onTicket = out.reply_channel === 'ticket' && !!ticket
    return {
        to: out.reply_to,
        channel: onTicket ? 'ticket' : 'support_chat',
        thai,
        english,
        userId,
        name: out.reply_to === 'buyer' ? ctx.buyerName : ctx.sellerName,
        ticketId: onTicket ? ticket!.id : null,
    }
}

// ─── The morning report ──────────────────────────────────────────────────────

const DigestSchema = z.object({
    headline: z.string().describe('Two or three plain sentences: what most needs a person today, most urgent first.'),
    actions: z.array(z.object({
        id: z.string().describe('The case id exactly as given.'),
        action: z.string().describe('One sentence: what to do about this case today and why.'),
    })),
})

const DIGEST_PROMPT = `You write the morning report for the Cardstreet support team. Cardstreet is a marketplace in Thailand where people buy and sell trading cards. You are given the open cases as data: paid orders that have not moved, parcels that stopped moving, refunds that never reached the buyer, and open tickets.

For each case give one sentence: what a team member should do about it today, and why. Then write a headline of two or three sentences naming what most needs a person today.

How to judge.
- A seller who has not opened the app since the sale has probably not seen it. After the buyer has waited four days or more, recommend cancelling and refunding. Before that, recommend one message to the seller.
- A seller who is active or has delivered before deserves one direct message with a deadline before a refund.
- A buyer who has asked to cancel, or has waited seven days or more, comes first.
- A courier pickup that Flash cancelled needs the seller to book again or send it from a counter.
- A tracking number the carrier has no record of after a day was probably typed wrong: ask the seller for the receipt.
- A refund that never reached the buyer was closed by Stripe unpaid: a PromptPay refund waits for the buyer's bank details, and Stripe gives up after 45 days without them. The buyer paid for a cancelled order and has nothing. Recommend telling the buyer in the support chat that the refund is being sent again and to answer Stripe's email this time, and refunding again from the payment in the Stripe dashboard.
- A case that is moving normally needs nothing: say "Nothing to do; it is moving".

Rules. Use only the facts given. Do not invent dates, amounts or names. Write amounts like ฿240 and dates in Bangkok time. Do not recommend banning anyone. Plain sentences, no markdown, no emojis. Return every case id you were given, unchanged.`

export interface DigestAdvice { headline: string; actions: Map<string, string> }

/** One call over the whole morning list. Returns null when Claude is off or fails: the report goes out without advice. */
export async function adviseDigest(cases: { id: string; facts: Record<string, unknown> }[]): Promise<DigestAdvice | null> {
    if (!isAssistConfigured() || cases.length === 0) return null
    try {
        const message = await client().beta.messages.parse({
            model: MODEL,
            max_tokens: 16000,
            betas: ['server-side-fallback-2026-07-01'],
            fallbacks: 'default',
            system: [{ type: 'text', text: DIGEST_PROMPT, cache_control: { type: 'ephemeral' } }],
            messages: [{ role: 'user', content: `Open cases this morning:\n\n${JSON.stringify(cases)}` }],
            output_config: { effort: 'medium', format: betaZodOutputFormat(DigestSchema) },
        })
        const out = message.parsed_output
        if (message.stop_reason === 'refusal' || !out) return null
        console.log(`[assist] digest: ${cases.length} cases, ${message.usage.input_tokens} in, ${message.usage.output_tokens} out`)
        const known = new Set(cases.map(c => c.id))
        const actions = new Map<string, string>()
        for (const a of out.actions) if (known.has(a.id) && a.action.trim()) actions.set(a.id, a.action.trim())
        return { headline: out.headline.trim(), actions }
    } catch (e) {
        const err = toAssistError(e)
        console.error('[assist] digest advice failed:', err.code, err.message)
        return null
    }
}
