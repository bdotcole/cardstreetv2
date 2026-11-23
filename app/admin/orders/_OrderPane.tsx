'use client'

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import {
    FLAG_TONE_CLASS, ORDER_STATUS_TONE, flashTrackingUrl, personName, statusLabel,
    type AdminContact, type AdminOrderDetail, type AdminOrderThread, type LiveMoney, type LiveNotices, type LiveTracking,
    type OrderLive, type SellerActivity,
} from '@/lib/adminOrders'
import { BY_HAND_CARRIER_ID, CARRIERS, publicTrackingUrl } from '@/lib/carriers'
import { Spinner, StatusChip, initials } from '../inbox/_parts'
import { SupportMessageBox } from '../_SupportMessageBox'
import { CaseBrief } from '../_CaseBrief'

// One order for the support team: what was bought, where the parcel is, who
// the buyer and seller are and how to reach them, and every ticket or chat
// already open with either of them. Each person card has a message box that
// writes to them from the support shop without leaving the order. The other
// write: Cancel and refund
// (/api/admin/orders/[id]/refund -> lib/orderRefunds), which used to be a
// Stripe dashboard refund plus hand-written SQL every time. Everything else
// stays where it was (problem reports close on their ticket in the inbox,
// bans on User Reports), each one a link away.

const fmt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : null)
const fmtDay = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) : null)
const baht = (n: number) => `฿${Math.round(n).toLocaleString()}`

/** "3 hours ago", "yesterday", "5 days ago": how stale a last-seen time is, at a glance. */
function ago(iso: string | null | undefined): string | null {
    if (!iso) return null
    const hours = Math.floor((Date.now() - Date.parse(iso)) / 3600e3)
    if (hours < 1) return 'within the hour'
    if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
    const days = Math.floor(hours / 24)
    return days === 1 ? 'yesterday' : `${days} days ago`
}

const UNSCANNED_LABELS = ['created', 'awaiting_manual', 'pending']
const IN_FLIGHT = ['shipped', 'in_transit', 'out_for_delivery']

// Statuses lib/orderRefunds accepts from an admin: paid through delivered,
// and a disputed order. Completed orders have released funds; pending ones
// have no money to return.
const REFUNDABLE = new Set(['paid', 'processing', 'label_generated', 'shipped', 'in_transit', 'out_for_delivery', 'delivered', 'disputed'])

export function OrderPane({ orderId, onOpenOrder, onShowAccount }: {
    orderId: string
    onOpenOrder: (id: string) => void
    /** Opens the account drawer (listings, sales, purchases) for the buyer or seller. */
    onShowAccount?: (userId: string) => void
}) {
    const [order, setOrder] = useState<AdminOrderDetail | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [refundOpen, setRefundOpen] = useState(false)
    const [refundNote, setRefundNote] = useState('')
    const [refundScope, setRefundScope] = useState<'order' | 'checkout'>('order')
    const [alreadyRefunded, setAlreadyRefunded] = useState(false)
    const [refundBusy, setRefundBusy] = useState(false)
    const [refundError, setRefundError] = useState<string | null>(null)
    // Asked from the carrier, Stripe and Courier after the order is on screen.
    const [live, setLive] = useState<OrderLive | null>(null)
    const [liveFailed, setLiveFailed] = useState(false)
    // A reply Claude drafted, handed to the buyer's or seller's message box.
    const [prefill, setPrefill] = useState<{ to: 'buyer' | 'seller'; text: string; nonce: number } | null>(null)

    const loadLive = useCallback(async (signal?: { cancelled: boolean }) => {
        try {
            const res = await fetch(`/api/admin/orders/${orderId}/live`, { cache: 'no-store' })
            if (signal?.cancelled) return
            if (!res.ok) { setLiveFailed(true); return }
            const data = await res.json()
            if (!signal?.cancelled) { setLive(data.live); setLiveFailed(false) }
        } catch {
            if (!signal?.cancelled) setLiveFailed(true)
        }
    }, [orderId])

    const load = useCallback(async (signal?: { cancelled: boolean }) => {
        try {
            const res = await fetch(`/api/admin/orders/${orderId}`, { cache: 'no-store' })
            if (signal?.cancelled) return
            if (!res.ok) {
                setError(res.status === 404 ? 'That order was not found.' : `Could not load the order (${res.status}).`)
                return
            }
            const data = await res.json()
            if (!signal?.cancelled) setOrder(data.order)
        } catch {
            if (!signal?.cancelled) setError('Could not load the order.')
        }
    }, [orderId])

    useEffect(() => {
        const signal = { cancelled: false }
        setOrder(null)
        setError(null)
        setRefundOpen(false)
        setRefundError(null)
        setLive(null)
        setLiveFailed(false)
        void load(signal)
        void loadLive(signal)
        return () => { signal.cancelled = true }
    }, [orderId, load, loadLive])

    const reloadAll = useCallback(async () => { await Promise.all([load(), loadLive()]) }, [load, loadLive])

    const submitRefund = async () => {
        if (!order || refundBusy) return
        const what = refundScope === 'checkout' && order.checkoutSize > 1
            ? `all ${order.checkoutSize} orders in this checkout`
            : `order #${order.shortId}`
        const money = alreadyRefunded
            ? 'No new Stripe refund is made; the order is recorded as refunded.'
            : "The buyer is refunded from the seller's Stripe balance."
        if (!window.confirm(`Cancel and refund ${what}? ${money} This cannot be undone.`)) return
        setRefundBusy(true)
        setRefundError(null)
        try {
            const res = await fetch(`/api/admin/orders/${orderId}/refund`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ note: refundNote, scope: refundScope, alreadyRefunded }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok) {
                setRefundError(data?.error || `Refund failed (${res.status})`)
                return
            }
            setRefundOpen(false)
            setRefundNote('')
            await reloadAll()
        } catch (e) {
            setRefundError(e instanceof Error ? e.message : 'Refund failed')
        } finally {
            setRefundBusy(false)
        }
    }

    if (error) return <p className="text-center text-rose-300 text-sm py-10">{error}</p>
    if (!order) return <Spinner size="h-8 w-8" />

    const parcel = order.parcel
    const waybill = parcel?.trackingNumber && !['PENDING', 'MANUAL', 'N/A'].includes(parcel.trackingNumber) ? parcel.trackingNumber : null
    const trackingNumber = parcel?.handoffTrackingNumber || waybill
    // A counter number has a public page too (the carrier's own, or 17TRACK's).
    const trackingUrl = parcel?.handoffTrackingNumber
        ? publicTrackingUrl(parcel.handoffCarrier, parcel.handoffTrackingNumber)
        : parcel?.trackingUrl ?? (waybill ? flashTrackingUrl(waybill) : null)

    // Mirrors POST /api/admin/orders/[id]/tracking: record how an unsent parcel
    // left, or correct the number on one already sent.
    const unscanned = !!parcel && !parcel.handedOffAt && (!parcel.labelStatus || UNSCANNED_LABELS.includes(parcel.labelStatus))
    const canRecordTracking = !order.isBreakOrder && (
        (['paid', 'processing'].includes(order.status) && !parcel?.trackingNumber)
        || (order.status === 'label_generated' && unscanned && parcel?.trackingNumber !== 'PENDING')
    )
    const canCorrectTracking = !order.isBreakOrder && !!parcel?.handedOffAt && IN_FLIGHT.includes(order.status)
    const threadWith = (id: string | null | undefined) => order.threads.find(t => t.personId === id) ?? null

    const neverPaid = !order.payment.paid
    const firstItem = order.items.find(i => i.orderId === order.id) ?? order.items[0]
    // Opens every message sent from this page, so the person knows which order
    // the support shop is writing about.
    const messagePrefix = `Order #${order.shortId}${firstItem?.name ? ` (${firstItem.name}${order.items.length > 1 ? ` +${order.items.length - 1}` : ''})` : ''}: `

    const summary = [
        `Order #${order.shortId} (${order.id})`,
        `Status: ${statusLabel(order.status)}${order.flags.length ? ` · ${order.flags.map(f => f.label).join(', ')}` : ''}`,
        `Items: ${order.items.map(i => `${i.name ?? 'Card'} ${baht(i.amount)}`).join('; ')}`,
        `Total: ${baht(order.amounts.total)}`,
        trackingNumber ? `Tracking: ${trackingNumber}${parcel?.carrier ? ` (${parcel.carrier})` : ''}` : 'Tracking: no label yet',
        `Buyer: ${contactLine(order.buyerContact)}`,
        `Seller: ${contactLine(order.sellerContact)}`,
        `Admin: ${typeof window !== 'undefined' ? window.location.origin : ''}/admin/orders?q=${order.id}`,
    ].join('\n')

    return (
        <div className="flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden space-y-3 pr-1">
            {/* Header */}
            <div className="glass rounded-2xl border border-white/10 p-4 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                            <h2 className="text-lg font-black text-white font-mono">#{order.shortId}</h2>
                            <span className={`text-[9px] font-black uppercase px-2 py-0.5 rounded-full border ${ORDER_STATUS_TONE[order.status] ?? 'bg-white/5 text-slate-400 border-white/10'}`}>
                                {statusLabel(order.status)}
                            </span>
                            {order.flags.map(f => (
                                <span key={f.code} className={`text-[9px] font-black uppercase px-1.5 py-0.5 rounded border ${FLAG_TONE_CLASS[f.tone]}`}>{f.label}</span>
                            ))}
                        </div>
                        <p className="text-[11px] text-slate-500">
                            Placed {fmt(order.createdAt)}
                            {order.checkoutSize > 1 ? ` · ${order.checkoutSize} orders in this checkout` : ''}
                            {order.isBreakOrder ? ' · live break spot' : ''}
                        </p>
                        <CopyLine label="Order id" value={order.id} mono />
                    </div>
                    <CopyButton text={summary} label="Copy summary" icon="fa-regular fa-clipboard" />
                </div>

                <div className="divide-y divide-white/5 rounded-xl border border-white/5 overflow-hidden">
                    {order.items.map(item => (
                        <div key={item.orderId} className={`flex items-center gap-3 px-3 py-2 ${item.orderId === order.id ? 'bg-white/[0.03]' : ''}`}>
                            <div className="w-9 h-12 rounded bg-white/5 overflow-hidden shrink-0 flex items-center justify-center">
                                {item.image ? (
                                    // eslint-disable-next-line @next/next/no-img-element
                                    <img src={item.image} alt="" className="w-full h-full object-cover" />
                                ) : <i className="fa-regular fa-image text-slate-600 text-xs" />}
                            </div>
                            <div className="min-w-0 flex-1">
                                <p className="text-sm text-slate-200 truncate">
                                    {item.cardId ? (
                                        <a href={`/card/${item.cardId}`} target="_blank" rel="noopener noreferrer" className="hover:text-brand-cyan transition">{item.name ?? 'Card'}</a>
                                    ) : (item.name ?? 'Card')}
                                </p>
                                <p className="text-[11px] text-slate-500">
                                    {[item.condition, item.graded].filter(Boolean).join(' · ') || 'Raw'}
                                    {item.orderId !== order.id && (
                                        <>
                                            {' · '}
                                            <button onClick={() => onOpenOrder(item.orderId)} className="text-brand-cyan hover:underline font-mono">#{item.orderId.slice(0, 8).toUpperCase()}</button>
                                        </>
                                    )}
                                </p>
                            </div>
                            <div className="text-right shrink-0">
                                <p className="text-sm font-bold text-slate-200">{baht(item.amount)}</p>
                                {item.status !== order.status && <p className="text-[10px] text-slate-500">{statusLabel(item.status)}</p>}
                            </div>
                        </div>
                    ))}
                </div>

                {neverPaid && order.status === 'cancelled' && (
                    <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-2.5 space-y-0.5">
                        <p className="text-xs font-bold text-amber-200"><i className="fa-solid fa-hourglass-end mr-1.5" />Never paid: the checkout timed out</p>
                        <p className="text-[11px] text-slate-400 leading-relaxed">
                            The buyer started {order.payment.method === 'promptpay' ? 'a PromptPay' : 'this'} checkout and the payment never arrived, so it was cancelled automatically{order.updatedAt ? ` on ${fmt(order.updatedAt)}` : ''} and the {order.items.length > 1 ? 'cards went' : 'card went'} back on sale. No money moved and nobody cancelled it by hand; there is nothing to refund.
                        </p>
                    </div>
                )}
                {!neverPaid && order.status === 'cancelled' && !order.refund && (
                    <p className="text-[11px] text-slate-400">
                        <i className="fa-solid fa-circle-info mr-1.5 text-slate-500" />Paid, then cancelled{order.updatedAt ? ` on ${fmt(order.updatedAt)}` : ''}{order.cancelReason ? `: ${order.cancelReason}` : ''}. No refund is recorded here; check the payment in Stripe.
                    </p>
                )}

                <div className="grid grid-cols-2 xl:grid-cols-4 gap-2 text-[11px]">
                    <Stat label={neverPaid ? 'Checkout total (unpaid)' : 'Buyer paid'} value={baht(order.amounts.total)} />
                    <Stat label="Shipping inside" value={baht(order.amounts.shipping)} />
                    <Stat label="Cardstreet fee" value={baht(order.amounts.platformFee)} />
                    <Stat label={neverPaid ? 'Seller would get' : 'Seller gets'} value={baht(order.amounts.total - order.amounts.platformFee - order.amounts.discount)} hint="before Stripe's fee" />
                </div>
                {(order.payment.intentId || order.payment.method) && (
                    <p className="text-[11px] text-slate-500 flex flex-wrap gap-x-3">
                        {order.payment.method && <span>{neverPaid ? `Chose ${order.payment.method}, did not pay` : `Paid by ${order.payment.method}`}</span>}
                        {order.payment.intentId && <CopyLine label="Stripe" value={order.payment.intentId} mono />}
                    </p>
                )}
            </div>

            <CaseBrief
                key={`brief:${order.id}`}
                orderId={order.id}
                onUseReply={(to, text) => { if (to === 'buyer' || to === 'seller') setPrefill({ to, text, nonce: Date.now() }) }}
            />

            <MoneyBlock money={live?.money ?? null} />

            {/* Problem report / refund / review */}
            {(order.dispute || order.refund || order.review) && (
                <div className="glass rounded-2xl border border-white/10 p-4 space-y-2">
                    {order.dispute && (
                        <div className={`rounded-xl border p-3 space-y-1 ${order.dispute.outcome ? 'border-white/10 bg-white/[0.02]' : 'border-brand-red/30 bg-brand-red/5'}`}>
                            <p className="text-[10px] font-bold uppercase text-rose-300">
                                Problem report{order.times.disputeOpened ? ` · ${fmt(order.times.disputeOpened)}` : ''}
                            </p>
                            <p className="text-sm text-slate-200">{order.dispute.reason?.replace(/_/g, ' ') ?? 'Reason not recorded'}</p>
                            {order.dispute.details && <p className="text-xs text-slate-400 whitespace-pre-wrap">{order.dispute.details}</p>}
                            {order.dispute.outcome
                                ? <p className="text-xs text-emerald-300">Closed: {order.dispute.outcome}{order.times.disputeResolved ? ` · ${fmt(order.times.disputeResolved)}` : ''}</p>
                                : <p className="text-[11px] text-slate-500">Open. Close it from its ticket in the inbox (below), which also answers the buyer.</p>}
                        </div>
                    )}
                    {order.refund && (
                        <p className="text-xs text-slate-300"><i className="fa-solid fa-rotate-left mr-1.5 text-slate-500" />Refunded {fmt(order.refund.at)}{order.refund.note ? `: ${order.refund.note}` : ''}</p>
                    )}
                    {order.review && (
                        <p className="text-xs text-slate-300">
                            <i className="fa-solid fa-star mr-1.5 text-amber-300" />Buyer left {order.review.rating}/5{order.review.comment ? `: “${order.review.comment}”` : ''}
                        </p>
                    )}
                </div>
            )}

            {/* Cancel and refund: Stripe refund from the seller's balance (our fee
                goes back too), order cancelled, card out of the buyer's collection
                when nothing shipped, both sides notified. Idempotent per order. */}
            {REFUNDABLE.has(order.status) && !order.refund && (
                <div className="glass rounded-2xl border border-white/10 p-4 space-y-3">
                    <div className="flex items-center justify-between gap-3">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Cancel and refund</p>
                        {!refundOpen && (
                            <button onClick={() => setRefundOpen(true)} className="text-xs font-bold text-rose-300 hover:text-rose-200 transition-colors">
                                <i className="fa-solid fa-rotate-left mr-1.5" />Cancel and refund…
                            </button>
                        )}
                    </div>
                    {refundOpen && (
                        <div className="space-y-2">
                            <input
                                value={refundNote}
                                onChange={e => setRefundNote(e.target.value)}
                                maxLength={500}
                                placeholder="Reason, kept on the refund record (not shown to the customer)"
                                className="w-full h-10 rounded-xl bg-black/30 border border-white/10 px-3 text-sm text-white placeholder:text-slate-600 outline-none focus:border-brand-cyan/50"
                            />
                            {order.checkoutSize > 1 && (
                                <label className="flex items-center gap-2 text-xs text-slate-300">
                                    <input type="checkbox" checked={refundScope === 'checkout'} onChange={e => setRefundScope(e.target.checked ? 'checkout' : 'order')} />
                                    Refund all {order.checkoutSize} orders in this checkout
                                </label>
                            )}
                            <label className="flex items-center gap-2 text-xs text-slate-300">
                                <input type="checkbox" checked={alreadyRefunded} onChange={e => setAlreadyRefunded(e.target.checked)} />
                                Already refunded in the Stripe dashboard (record it, make no new refund)
                            </label>
                            {refundError && <p className="text-xs text-rose-300">{refundError}</p>}
                            <div className="flex flex-wrap gap-2">
                                <button
                                    onClick={submitRefund}
                                    disabled={refundBusy}
                                    className="h-9 px-4 rounded-lg bg-rose-500/20 border border-rose-500/40 text-rose-200 text-xs font-bold hover:bg-rose-500/30 transition-colors disabled:opacity-50"
                                >
                                    {refundBusy ? 'Refunding…' : 'Confirm cancel and refund'}
                                </button>
                                <button
                                    onClick={() => { setRefundOpen(false); setRefundError(null) }}
                                    disabled={refundBusy}
                                    className="h-9 px-3 text-xs font-bold text-slate-400 hover:text-white transition-colors"
                                >
                                    Keep the order
                                </button>
                            </div>
                        </div>
                    )}
                </div>
            )}

            {/* People */}
            <div className="grid xl:grid-cols-2 gap-3">
                <PersonCard
                    role="Buyer" contact={order.buyerContact} fallbackName={personName(order.buyer)} addressLabel="Ships to"
                    onShowAccount={onShowAccount} messagePrefix={messagePrefix} onMessageSent={load}
                    thread={threadWith(order.buyer?.id)} notices={live?.buyerNotices ?? null} noticesPending={!live && !liveFailed}
                    prefill={prefill?.to === 'buyer' ? prefill : null}
                />
                <PersonCard
                    role="Seller" contact={order.sellerContact} fallbackName={personName(order.seller)} addressLabel="Pickup address"
                    onShowAccount={onShowAccount} messagePrefix={messagePrefix} onMessageSent={load}
                    thread={threadWith(order.seller?.id)} notices={live?.sellerNotices ?? null} noticesPending={!live && !liveFailed}
                    activity={order.sellerActivity} waitingOnSeller={['paid', 'processing', 'label_generated'].includes(order.status)}
                    prefill={prefill?.to === 'seller' ? prefill : null}
                />
            </div>

            {/* Parcel + timeline */}
            <div className="grid xl:grid-cols-2 gap-3">
                <div className="glass rounded-2xl border border-white/10 p-4 space-y-2 min-w-0">
                    <p className="text-[10px] font-bold uppercase text-slate-500">Parcel</p>
                    {!parcel ? (
                        <p className="text-sm text-slate-400">Not shipped yet. From their To ship list the seller books a Flash courier (which makes the label) or sends it from a counter and enters the number.</p>
                    ) : (
                        <div className="space-y-1.5 text-sm">
                            {trackingNumber ? (
                                <div className="flex items-center gap-2 flex-wrap">
                                    <CopyLine label={parcel.carrier ?? 'Tracking'} value={trackingNumber} mono strong />
                                    {trackingUrl && (
                                        <a href={trackingUrl} target="_blank" rel="noopener noreferrer" className="text-[11px] font-bold text-brand-cyan hover:underline">Track <i className="fa-solid fa-arrow-up-right-from-square text-[9px]" /></a>
                                    )}
                                </div>
                            ) : parcel.trackingNumber === 'MANUAL' ? (
                                <p className="text-amber-300 text-sm">Flash refused the address; the seller ships this one by hand.</p>
                            ) : (
                                <p className="text-slate-400 text-sm">Label being created…</p>
                            )}
                            <Row k="Label" v={parcel.labelStatus ? parcel.labelStatus.replace(/_/g, ' ') : null} />
                            {parcel.handedOffAt
                                ? <Row k="Handed off" v={`${fmt(parcel.handedOffAt)} via ${parcel.handoffCarrier ?? 'another carrier'}`} />
                                : <Row k="Pickup" v={parcel.pickupStatus === 'cancelled'
                                    ? `Courier cancelled${parcel.pickupCancelledAt ? ` ${fmt(parcel.pickupCancelledAt)}` : ''}; seller must book again or send it themselves`
                                    : parcel.pickupStatus === 'dropoff' ? 'No courier booked (old drop-off label)'
                                        : parcel.pickupStatus === 'scheduled' ? 'Courier booked'
                                            : parcel.pickupStatus === 'manual' ? 'No courier (manual)'
                                                : parcel.pickupStatus} />}
                            {parcel.labelUrl && parcel.labelUrl !== 'N/A' && (
                                <a href={parcel.labelUrl} target="_blank" rel="noopener noreferrer" className="inline-block text-[11px] font-bold text-brand-cyan hover:underline">
                                    <i className="fa-solid fa-file-pdf mr-1" />Label PDF
                                </a>
                            )}
                        </div>
                    )}
                    <CarrierNow tracking={live?.tracking ?? null} pending={!live && !liveFailed} failed={liveFailed} hasParcel={!!parcel} />
                    {(canRecordTracking || canCorrectTracking) && (
                        <TrackingEntry
                            key={`${order.id}:${parcel?.handoffTrackingNumber ?? ''}`}
                            orderId={order.id}
                            mode={canCorrectTracking ? 'correct' : 'record'}
                            current={canCorrectTracking ? { carrier: parcel?.handoffCarrier ?? null, number: parcel?.handoffTrackingNumber ?? null } : null}
                            parcelSize={order.items.length}
                            onSaved={reloadAll}
                        />
                    )}
                </div>

                <div className="glass rounded-2xl border border-white/10 p-4 space-y-2">
                    <p className="text-[10px] font-bold uppercase text-slate-500">Timeline</p>
                    <div className="space-y-1 text-sm">
                        <Row k={neverPaid ? 'Checkout started' : 'Paid'} v={fmt(order.times.created)} />
                        {order.status === 'cancelled' && <Row k={neverPaid ? 'Timed out' : 'Cancelled'} v={fmt(order.refund?.at ?? order.updatedAt)} />}
                        <Row k="Label created" v={fmt(order.times.labelCreated)} />
                        <Row k="Handed off" v={fmt(order.times.handedOff)} />
                        <Row k="Delivered" v={fmt(order.times.delivered)} />
                        <Row k="Completed" v={fmt(order.times.completed)} />
                        <Row k="Problem reported" v={fmt(order.times.disputeOpened)} />
                        <Row k="Report closed" v={fmt(order.times.disputeResolved)} />
                        <Row k="Last change" v={fmt(order.updatedAt)} />
                        {order.times.shipReminders > 0 && (
                            <Row k="Ship reminders" v={`${order.times.shipReminders} sent to the seller${order.times.lastShipReminder ? `, last ${fmt(order.times.lastShipReminder)}` : ''}${order.times.shipReminders >= 3 ? ' (inbox paged at 72h)' : ''}`} />
                        )}
                    </div>
                </div>
            </div>

            {/* Support history */}
            <div className="glass rounded-2xl border border-white/10 p-4 space-y-3">
                <p className="text-[10px] font-bold uppercase text-slate-500">Support history</p>
                {order.tickets.length === 0 && order.threads.length === 0 && (
                    <p className="text-sm text-slate-500">No tickets or support chats with either of them yet.</p>
                )}
                {order.tickets.length > 0 && (
                    <div className="space-y-1">
                        {order.tickets.map(t => (
                            <a
                                key={t.id}
                                href={`/admin/inbox?open=ticket:${t.id}`}
                                className="flex items-center gap-2 px-3 py-2 rounded-lg bg-white/[0.03] hover:bg-white/[0.06] transition text-sm"
                            >
                                <i className="fa-solid fa-ticket text-amber-300 text-xs shrink-0" />
                                <span className="truncate flex-1 text-slate-200">{t.subject}</span>
                                {t.aboutThisOrder && <span className="text-[9px] font-black uppercase text-brand-cyan shrink-0">This order</span>}
                                <span className="text-[10px] text-slate-500 shrink-0">
                                    {t.userId === order.buyer?.id ? 'buyer' : t.userId === order.seller?.id ? 'seller' : ''}
                                </span>
                                <StatusChip status={t.status} />
                            </a>
                        ))}
                    </div>
                )}
                {order.threads.length > 0 && (
                    <div className="space-y-1">
                        {order.threads.map(th => (
                            <a
                                key={th.id}
                                href={`/admin/inbox?open=dm:${th.id}`}
                                className="flex items-center gap-2 px-3 py-2 rounded-lg bg-white/[0.03] hover:bg-white/[0.06] transition text-sm"
                            >
                                <i className="fa-regular fa-comment text-brand-cyan text-xs shrink-0" />
                                <span className="text-slate-400 shrink-0">
                                    Support chat with {th.personId === order.buyer?.id ? 'the buyer' : 'the seller'}
                                </span>
                                <span className="truncate flex-1 text-slate-500 text-xs">{th.preview ?? ''}</span>
                                {th.unread && <span className="w-2 h-2 rounded-full bg-brand-cyan shrink-0" aria-label="Unread" />}
                                <span className="text-[10px] text-slate-500 shrink-0">{th.lastMessageAt ? new Date(th.lastMessageAt).toLocaleDateString() : ''}</span>
                            </a>
                        ))}
                    </div>
                )}
            </div>
        </div>
    )
}

function contactLine(c: AdminContact | null): string {
    if (!c) return 'unknown'
    const bits = [c.display_name?.trim() || c.username || c.id, c.username ? `@${c.username}` : null, c.email, c.phone].filter(Boolean)
    return bits.join(' · ')
}

function PersonCard({ role, contact, fallbackName, addressLabel, onShowAccount, messagePrefix, onMessageSent, thread, notices, noticesPending, activity, waitingOnSeller, prefill }: {
    role: string
    contact: AdminContact | null
    fallbackName: string
    addressLabel: string
    onShowAccount?: (userId: string) => void
    messagePrefix: string
    onMessageSent: () => void
    /** The support shop's chat with them, for "did they read our last message". */
    thread: AdminOrderThread | null
    notices: LiveNotices | null
    noticesPending: boolean
    /** Seller only. */
    activity?: SellerActivity | null
    /** The order is still waiting on the seller to send it. */
    waitingOnSeller?: boolean
    /** A drafted message to open the box with. */
    prefill: { text: string; nonce: number } | null
}) {
    const [composing, setComposing] = useState(false)
    useEffect(() => { if (prefill) setComposing(true) }, [prefill])
    const name = contact?.display_name?.trim() || contact?.username || fallbackName
    const banned = !!contact?.bannedAt
    const chatBanned = contact?.chatBannedUntil ? Date.parse(contact.chatBannedUntil) > Date.now() || contact.chatBannedUntil === 'infinity' : false
    return (
        <div className="glass rounded-2xl border border-white/10 p-4 space-y-3">
            <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-full bg-white/10 overflow-hidden flex items-center justify-center text-[11px] font-black text-slate-300 shrink-0">
                    {contact?.avatar_url ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={contact.avatar_url} alt="" className="w-full h-full object-cover" />
                    ) : initials(name)}
                </div>
                <div className="min-w-0 flex-1">
                    <p className="text-[10px] font-bold uppercase text-slate-500">{role}</p>
                    <p className="text-sm font-black text-white truncate">{name}</p>
                    <p className="text-[11px] text-slate-500 truncate">
                        {contact?.username ? `@${contact.username}` : ''}
                        {contact?.joinedAt ? `${contact?.username ? ' · ' : ''}joined ${new Date(contact.joinedAt).toLocaleDateString()}` : ''}
                    </p>
                    <div className="flex flex-wrap gap-1 pt-1">
                        {banned && <Chip tone="red">Banned</Chip>}
                        {chatBanned && <Chip tone="amber">Chat suspended</Chip>}
                        {contact?.stripe && (
                            contact.stripe.chargesEnabled
                                ? <Chip tone="green">Stripe verified</Chip>
                                : contact.stripe.hasAccount
                                    ? <Chip tone="amber">{contact.stripe.detailsSubmitted ? 'Stripe reviewing' : 'Stripe setup unfinished'}</Chip>
                                    : <Chip tone="slate">No Stripe account</Chip>
                        )}
                        {contact?.pushEnabled === false && <Chip tone="amber">No push</Chip>}
                        {contact?.emailKind === 'apple_relay'
                            ? <Chip tone="red">Email bounces (Apple relay)</Chip>
                            : notices?.emailFailing ? <Chip tone="red">Email bouncing</Chip> : null}
                    </div>
                </div>
            </div>

            {!contact ? (
                <p className="text-xs text-slate-500">No profile found for this account.</p>
            ) : (
                <div className="space-y-1.5 text-sm">
                    <ContactRow icon="fa-regular fa-envelope" value={contact.email} href={contact.email ? `mailto:${contact.email}` : null} missing="No email on file" />
                    <ContactRow icon="fa-solid fa-phone" value={contact.phone} href={contact.phone ? `tel:${contact.phone}` : null} missing="No phone on file" />
                    <div className="flex items-start gap-2">
                        <i className="fa-solid fa-location-dot text-slate-500 text-xs mt-1 w-3.5 text-center shrink-0" />
                        {contact.address
                            ? <p className="text-xs text-slate-300 leading-relaxed flex-1"><span className="text-slate-500">{addressLabel}: </span>{contact.address}</p>
                            : <p className="text-xs text-slate-600 flex-1">No address on file</p>}
                        {contact.address && <CopyButton text={contact.address} compact />}
                    </div>
                </div>
            )}

            {contact && (
                <PersonFacts
                    role={role} contact={contact} thread={thread} notices={notices} noticesPending={noticesPending}
                    activity={activity ?? null} waitingOnSeller={!!waitingOnSeller}
                />
            )}

            {contact && (
                <div className="flex flex-wrap gap-2 pt-1">
                    {onShowAccount && (
                        <button onClick={() => onShowAccount(contact.id)} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/5 border border-white/10 text-slate-200 text-xs font-bold hover:bg-white/10 transition">
                            <i className="fa-regular fa-id-card" />Account
                        </button>
                    )}
                    <button
                        onClick={() => setComposing(v => !v)}
                        aria-expanded={composing}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-brand-cyan/15 border border-brand-cyan/30 text-brand-cyan text-xs font-bold hover:bg-brand-cyan/25 transition"
                    >
                        <i className="fa-regular fa-comment" />Message {role.toLowerCase()}
                    </button>
                    {contact.username && (
                        <a href={`/seller/${contact.username}`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/5 border border-white/10 text-slate-300 text-xs font-bold hover:bg-white/10 transition">
                            <i className="fa-solid fa-store" />Shop page
                        </a>
                    )}
                    <a href={`/admin/orders?q=${encodeURIComponent(contact.username || contact.id)}`} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/5 border border-white/10 text-slate-300 text-xs font-bold hover:bg-white/10 transition">
                        <i className="fa-solid fa-list" />All their orders
                    </a>
                </div>
            )}
            {contact && composing && (
                <SupportMessageBox
                    key={prefill?.nonce ?? 'box'}
                    toUserId={contact.id}
                    toName={name}
                    prefix={messagePrefix}
                    initialBody={prefill?.text}
                    onSent={onMessageSent}
                    onClose={() => setComposing(false)}
                />
            )}
        </div>
    )
}

/**
 * Is this person there, and can we reach them? Last time the app saw them,
 * whether they opened our last support chat, a seller's record, and what
 * became of the last notices we sent. These are what decide between chasing
 * a seller and refunding the buyer.
 */
function PersonFacts({ role, contact, thread, notices, noticesPending, activity, waitingOnSeller }: {
    role: string
    contact: AdminContact
    thread: AdminOrderThread | null
    notices: LiveNotices | null
    noticesPending: boolean
    activity: SellerActivity | null
    waitingOnSeller: boolean
}) {
    const lastSeen = contact.lastActiveAt
    const goneSinceSale = waitingOnSeller && activity?.activeSinceSale === false
    const emailBad = contact.emailKind !== 'ok' || notices?.emailFailing === true
    const noPush = contact.pushEnabled === false
    const reach = noPush && emailBad
        ? { tone: 'text-rose-300', text: `Nothing we send notifies them: no push token, and ${contact.emailKind === 'none' ? 'no email on file' : 'email to this address bounces'}. A support chat is seen only when they open the app.` }
        : contact.emailKind === 'apple_relay'
            ? { tone: 'text-amber-300', text: 'Email to this Apple relay address bounces; push still reaches them.' }
            : notices?.emailFailing
                ? { tone: 'text-amber-300', text: 'Our recent emails to them failed; push still reaches them.' }
                : noPush
                    ? { tone: 'text-slate-400', text: 'No push token: they are reached by email only.' }
                    : null

    const chatRead = thread?.lastFromSupport && thread.lastMessageAt
        ? (thread.theirLastReadAt && Date.parse(thread.theirLastReadAt) >= Date.parse(thread.lastMessageAt)
            ? { tone: 'text-slate-300', text: `Read our last support chat ${fmt(thread.theirLastReadAt)}` }
            : { tone: 'text-amber-300', text: `Has not opened our last support chat (sent ${fmt(thread.lastMessageAt)})` })
        : thread?.lastFromSupport === false && thread.lastMessageAt
            ? { tone: thread.unread ? 'text-brand-cyan' : 'text-slate-300', text: `They wrote last in the support chat, ${fmt(thread.lastMessageAt)}${thread.unread ? ' (unanswered)' : ''}` }
            : null

    const r = activity?.record
    return (
        <div className="rounded-xl bg-white/[0.03] border border-white/5 px-3 py-2.5 space-y-1.5">
            <p className="text-xs">
                <span className="text-slate-500">Last in the app: </span>
                {lastSeen
                    ? <span className={goneSinceSale ? 'text-rose-300 font-bold' : 'text-slate-300'}>{ago(lastSeen)} ({fmtDay(lastSeen)}){goneSinceSale ? ', not since this sale' : ''}</span>
                    : <span className="text-slate-600">never recorded</span>}
            </p>
            {r && (
                <p className="text-xs text-slate-300">
                    <span className="text-slate-500">As a seller: </span>
                    {r.completed} delivered · {r.inTransit} on the way · <span className={r.waiting > 0 ? 'text-amber-300' : ''}>{r.waiting} waiting to ship</span> · <span className={r.cancelled > 0 ? 'text-rose-300' : ''}>{r.cancelled} cancelled after payment</span>
                    {activity && activity.unshippedCancels > 0 ? ` · ${activity.unshippedCancels} refunded for not shipping` : ''}
                </p>
            )}
            {chatRead && <p className={`text-xs ${chatRead.tone}`}>{chatRead.text}</p>}
            {reach && <p className={`text-xs ${reach.tone}`}><i className="fa-solid fa-triangle-exclamation mr-1.5" />{reach.text}</p>}
            {noticesPending ? (
                <p className="text-[11px] text-slate-600">Checking what reached the {role.toLowerCase()}…</p>
            ) : notices?.error ? (
                <p className="text-[11px] text-slate-600">{notices.error}</p>
            ) : notices && notices.recent.length > 0 ? (
                <div className="pt-0.5 space-y-0.5">
                    <p className="text-[10px] font-bold uppercase text-slate-500">Last notices we sent</p>
                    {notices.recent.slice(0, 4).map(n => (
                        <p key={`${n.at}:${n.subject ?? n.channels}`} className="text-[11px] flex gap-2">
                            <span className="text-slate-500 shrink-0">{new Date(n.at).toLocaleDateString([], { day: 'numeric', month: 'short' })}</span>
                            <span className="text-slate-400 truncate flex-1">{n.subject ?? `(${n.channels})`}</span>
                            <span className={`shrink-0 font-bold ${n.failed ? 'text-rose-300' : 'text-emerald-300/80'}`}>{n.failed ? 'did not arrive' : n.status.toLowerCase()}</span>
                        </p>
                    ))}
                </div>
            ) : notices?.checked ? (
                <p className="text-[11px] text-slate-600">No notices on record for them.</p>
            ) : null}
        </div>
    )
}

/** Stripe's view of the payment, shown only when there is something to say. */
function MoneyBlock({ money }: { money: LiveMoney | null }) {
    if (!money) return null
    if (!money.mismatch && money.refunds.length === 0 && !money.error) return null
    return (
        <div className="glass rounded-2xl border border-white/10 p-4 space-y-2">
            <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Money in Stripe, checked just now</p>
            {money.mismatch && (
                <div className="rounded-xl border border-brand-red/30 bg-brand-red/5 px-3 py-2.5">
                    <p className="text-xs text-rose-200"><i className="fa-solid fa-triangle-exclamation mr-1.5" />{money.mismatch}</p>
                </div>
            )}
            {money.refunds.map(r => (
                <div key={r.id} className="text-xs space-y-0.5">
                    <p className="text-slate-200">
                        Refund of {baht(r.amountThb)} · <span className={r.status === 'succeeded' ? 'text-emerald-300' : r.waitingOnBuyer ? 'text-amber-300' : 'text-slate-300'}>
                            {r.waitingOnBuyer ? 'waiting on the buyer' : r.status.replace(/_/g, ' ')}
                        </span> · {fmtDay(r.createdAt)}
                    </p>
                    {r.waitingOnBuyer && (
                        <p className="text-slate-400 leading-relaxed">
                            A PromptPay payment cannot be sent back on its own: Stripe emailed the buyer a form for their bank details{r.emailSentAt ? ` (last sent ${fmtDay(r.emailSentAt)})` : ''} and pays once it is filled in.
                            {r.expiresAt ? ` If it is not, the refund lapses on ${fmtDay(r.expiresAt)} and the money returns to the seller.` : ''}
                        </p>
                    )}
                    {r.reference && <CopyLine label="Bank reference (ARN)" value={r.reference} mono />}
                </div>
            ))}
            {money.refunds.length > 0 && money.feeRefunded !== null && (
                <p className="text-[11px] text-slate-500">Our fee was {money.feeRefunded ? 'returned to the seller with the refund' : 'not returned to the seller'}.</p>
            )}
            {money.error && <p className="text-[11px] text-slate-500">{money.error}</p>}
        </div>
    )
}

/** The carrier's own latest word on the parcel, under what our rows say. */
function CarrierNow({ tracking, pending, failed, hasParcel }: { tracking: LiveTracking | null; pending: boolean; failed: boolean; hasParcel: boolean }) {
    if (pending) return hasParcel ? <p className="text-[11px] text-slate-600">Asking the carrier…</p> : null
    if (failed || !tracking) return hasParcel ? <p className="text-[11px] text-slate-600">Could not ask the carrier just now.</p> : null
    if (!tracking.status && !tracking.lastEvent && !tracking.note) return null
    if (!hasParcel) return null
    const delivered = /deliver/i.test(tracking.status ?? '') && !/fail/i.test(tracking.status ?? '')
    return (
        <div className="rounded-xl bg-white/[0.03] border border-white/5 px-3 py-2.5 space-y-1">
            <p className="text-[10px] font-bold uppercase text-slate-500">
                {tracking.source === 'flash' ? 'Flash says, just now' : tracking.source === '17track' ? 'Carrier says (17TRACK), just now' : 'Carrier'}
            </p>
            {tracking.status && <p className={`text-sm font-bold ${delivered ? 'text-emerald-300' : 'text-slate-200'}`}>{tracking.status}</p>}
            {tracking.lastEvent && (
                <p className="text-xs text-slate-400 leading-relaxed">
                    {tracking.lastEvent.at ? `${fmt(tracking.lastEvent.at)}: ` : ''}{tracking.lastEvent.text}
                    {tracking.lastEvent.location ? ` (${tracking.lastEvent.location})` : ''}
                </p>
            )}
            {tracking.note && <p className="text-[11px] text-amber-300/90 leading-relaxed">{tracking.note}</p>}
        </div>
    )
}

/**
 * Record, for the seller, how the parcel left (POST /api/admin/orders/[id]/tracking):
 * the same thing their "Send it myself" button does, for when they send the
 * number to us instead of entering it.
 */
function TrackingEntry({ orderId, mode, current, parcelSize, onSaved }: {
    orderId: string
    mode: 'record' | 'correct'
    current: { carrier: string | null; number: string | null } | null
    parcelSize: number
    onSaved: () => Promise<void> | void
}) {
    const byHandName = CARRIERS.find(c => c.id === BY_HAND_CARRIER_ID)?.name ?? 'Delivered by hand'
    const [open, setOpen] = useState(false)
    const [carrier, setCarrier] = useState(CARRIERS.find(c => c.name === current?.carrier)?.name ?? CARRIERS[0].name)
    const [number, setNumber] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const byHand = carrier === byHandName
    const clean = number.replace(/\s+/g, '')

    const save = async () => {
        if (busy || (!clean && !byHand)) return
        const what = byHand ? byHandName.toLowerCase() : `${carrier} ${clean}`
        const message = mode === 'correct'
            ? `Replace the tracking details with ${what}? The buyer is not notified again.`
            : `Record this parcel as sent (${what})? ${parcelSize > 1 ? 'Every order in the parcel moves' : 'The order moves'} to Shipped and the buyer gets the usual shipped notification.`
        if (!window.confirm(message)) return
        setBusy(true)
        setError(null)
        try {
            const res = await fetch(`/api/admin/orders/${orderId}/tracking`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ carrier, trackingNumber: byHand ? '' : clean }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok) { setError(data?.error || `Could not save (${res.status})`); return }
            setOpen(false)
            setNumber('')
            await onSaved()
        } catch {
            setError('Could not save. Check the connection and try again.')
        } finally {
            setBusy(false)
        }
    }

    if (!open) {
        return (
            <button onClick={() => setOpen(true)} className="text-xs font-bold text-brand-cyan hover:underline">
                <i className="fa-solid fa-barcode mr-1.5" />{mode === 'correct' ? 'Correct the tracking number' : 'The seller sent a tracking number? Enter it'}
            </button>
        )
    }
    return (
        <div className="rounded-xl border border-brand-cyan/20 bg-black/20 p-3 space-y-2">
            <p className="text-[10px] font-bold uppercase text-slate-500">
                {mode === 'correct' ? 'Correct how this parcel was sent' : 'Record how the seller sent this parcel'}
            </p>
            <div className="flex flex-wrap gap-2">
                <select
                    value={carrier}
                    onChange={e => setCarrier(e.target.value)}
                    aria-label="Carrier"
                    className="h-9 rounded-lg bg-black/30 border border-white/10 px-2 text-xs text-slate-200 outline-none focus:border-brand-cyan/50"
                >
                    {CARRIERS.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
                </select>
                {!byHand && (
                    <input
                        value={number}
                        onChange={e => setNumber(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void save() } }}
                        placeholder="Tracking number from the receipt"
                        maxLength={70}
                        className="h-9 flex-1 min-w-[12rem] rounded-lg bg-black/30 border border-white/10 px-3 text-sm font-mono text-white placeholder:text-slate-600 placeholder:font-sans outline-none focus:border-brand-cyan/50"
                    />
                )}
            </div>
            {error && <p className="text-xs text-rose-300">{error}</p>}
            <div className="flex items-center gap-2">
                <button onClick={save} disabled={busy || (!clean && !byHand)} className="h-8 px-4 rounded-lg bg-brand-cyan text-brand-darker text-xs font-black hover:brightness-110 transition disabled:opacity-40">
                    {busy ? 'Saving…' : mode === 'correct' ? 'Save the correction' : 'Mark as sent'}
                </button>
                <button onClick={() => { setOpen(false); setError(null) }} disabled={busy} className="h-8 px-2 text-xs font-bold text-slate-400 hover:text-white transition">Cancel</button>
            </div>
        </div>
    )
}

function ContactRow({ icon, value, href, missing }: { icon: string; value: string | null; href: string | null; missing: string }) {
    return (
        <div className="flex items-center gap-2">
            <i className={`${icon} text-slate-500 text-xs w-3.5 text-center shrink-0`} />
            {value ? (
                <>
                    {href ? <a href={href} className="text-slate-200 hover:text-brand-cyan transition break-all flex-1">{value}</a> : <span className="text-slate-200 break-all flex-1">{value}</span>}
                    <CopyButton text={value} compact />
                </>
            ) : <span className="text-xs text-slate-600">{missing}</span>}
        </div>
    )
}

function Chip({ tone, children }: { tone: 'red' | 'amber' | 'green' | 'slate'; children: ReactNode }) {
    const cls = {
        red: 'bg-brand-red/15 text-rose-300 border-brand-red/30',
        amber: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
        green: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
        slate: 'bg-white/5 text-slate-400 border-white/10',
    }[tone]
    return <span className={`text-[9px] font-black uppercase px-1.5 py-0.5 rounded border ${cls}`}>{children}</span>
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
    return (
        <div className="rounded-lg bg-white/[0.03] px-3 py-2 min-w-0">
            <p className="text-[9px] font-bold uppercase text-slate-500 truncate">{label}</p>
            <p className="text-sm font-bold text-slate-200">{value}</p>
            {hint && <p className="text-[9px] text-slate-600">{hint}</p>}
        </div>
    )
}

function Row({ k, v }: { k: string; v: string | null | undefined }) {
    if (!v) return null
    return (
        <p className="text-xs flex gap-2">
            <span className="text-slate-500 w-28 shrink-0">{k}</span>
            <span className="text-slate-300 min-w-0 break-words">{v}</span>
        </p>
    )
}

function CopyLine({ label, value, mono, strong }: { label: string; value: string; mono?: boolean; strong?: boolean }) {
    return (
        <span className="inline-flex items-center gap-1.5 text-[11px] min-w-0">
            <span className="text-slate-500">{label}</span>
            <span className={`${mono ? 'font-mono' : ''} ${strong ? 'text-sm font-bold text-white' : 'text-slate-400'} truncate`}>{value}</span>
            <CopyButton text={value} compact />
        </span>
    )
}

function CopyButton({ text, label, icon, compact }: { text: string; label?: string; icon?: string; compact?: boolean }) {
    const [done, setDone] = useState(false)
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(text)
            setDone(true)
            setTimeout(() => setDone(false), 1500)
        } catch { /* clipboard blocked: nothing to do */ }
    }
    if (compact) {
        return (
            <button onClick={copy} title="Copy" className="text-slate-600 hover:text-brand-cyan transition shrink-0">
                <i className={`${done ? 'fa-solid fa-check text-emerald-300' : 'fa-regular fa-copy'} text-[11px]`} />
            </button>
        )
    }
    return (
        <button onClick={copy} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/5 border border-white/10 text-slate-300 text-xs font-bold hover:bg-white/10 transition shrink-0">
            <i className={done ? 'fa-solid fa-check text-emerald-300' : icon ?? 'fa-regular fa-copy'} />{done ? 'Copied' : label ?? 'Copy'}
        </button>
    )
}
