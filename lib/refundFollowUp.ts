/**
 * Where a refund stands at Stripe, for a refund we recorded as waiting on the
 * buyer (order_refunds.status = 'requires_action').
 *
 * A PromptPay payment cannot be sent back on its own: Stripe emails the buyer
 * a form for their bank account, reminds them itself, and closes the refund
 * as `failed` if nothing arrives within 45 days. While it waits there is
 * nothing for us to do, so the morning report (lib/supportDigest.server) no
 * longer lists those. It lists the one outcome that needs a person: Stripe
 * gave up and the buyer was never paid.
 *
 * Pure and import-free: npx tsx scripts/check-support-digest.ts
 */

export interface RefundSnapshot {
    id: string
    status: string | null
    /** Satang. */
    amount: number
    /** Unix seconds. */
    created: number
}

export type RefundStanding =
    /** Stripe is still collecting the bank details. Nothing to do. */
    | { standing: 'waiting' }
    /** Paid, or on its way to the bank. */
    | { standing: 'paid' }
    /** It was closed, and a later refund of the same amount on the same payment took its place. */
    | { standing: 'replaced'; by: RefundSnapshot }
    /** Somebody cancelled it by hand, to return the money another way. A decision, not a fault. */
    | { standing: 'withdrawn' }
    /** Stripe closed it and nothing replaced it: the buyer has not been paid. */
    | { standing: 'unpaid' }

const CLOSED = new Set(['failed', 'canceled'])

/**
 * @param mine       the refund we recorded, as Stripe has it now
 * @param onPayment  every refund on the same payment (only read when `mine` is closed)
 * @param claimed    refund ids recorded on OTHER orders: one payment covers a whole
 *                   checkout, so two cards at the same price can each carry a refund
 */
export function refundStanding(mine: RefundSnapshot, onPayment: RefundSnapshot[], claimed: ReadonlySet<string>): RefundStanding {
    const status = mine.status ?? ''
    if (status === 'requires_action') return { standing: 'waiting' }
    if (!CLOSED.has(status)) return { standing: 'paid' }

    const by = onPayment
        .filter(r => r.id !== mine.id && r.amount === mine.amount && r.created >= mine.created && !CLOSED.has(r.status ?? '') && !claimed.has(r.id))
        .sort((a, b) => b.created - a.created)[0]
    if (by) return { standing: 'replaced', by }
    return { standing: status === 'canceled' ? 'withdrawn' : 'unpaid' }
}
