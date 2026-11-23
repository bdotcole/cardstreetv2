'use client'

import { useState } from 'react'
import type { CaseBrief as Brief } from '@/lib/supportAssist'

// "Brief me": Claude reads the case (the order, its parcel at the carrier, the
// money in Stripe, both people's activity, the tickets and chats) and writes
// what happened, where it stands and what to do next, with a reply drafted in
// Thai and English. It only reads and drafts. The reply goes nowhere until a
// person puts it in a message box and presses Send.

export function CaseBrief({ orderId, ticketId, onUseReply }: {
    orderId?: string
    ticketId?: string
    /** Put the drafted reply into this pane's own message box. */
    onUseReply: (to: 'buyer' | 'seller', text: string) => void
}) {
    const [brief, setBrief] = useState<Brief | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [copied, setCopied] = useState(false)
    const [used, setUsed] = useState(false)

    const ask = async () => {
        if (busy) return
        setBusy(true)
        setError(null)
        setUsed(false)
        try {
            const res = await fetch('/api/admin/assist/brief', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(ticketId ? { ticketId } : { orderId }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok) { setError(data?.error || `Could not write the brief (${res.status}).`); return }
            setBrief(data.brief)
        } catch {
            setError('Could not reach the server. Check the connection and try again.')
        } finally {
            setBusy(false)
        }
    }

    if (!brief) {
        return (
            <div className="glass rounded-2xl border border-white/10 px-4 py-3 flex flex-wrap items-center gap-3">
                <button
                    onClick={ask}
                    disabled={busy}
                    className="inline-flex items-center gap-2 h-9 px-4 rounded-lg bg-brand-cyan/15 border border-brand-cyan/30 text-brand-cyan text-xs font-black hover:bg-brand-cyan/25 transition disabled:opacity-60"
                >
                    <i className={busy ? 'fa-solid fa-circle-notch fa-spin' : 'fa-solid fa-wand-magic-sparkles'} />
                    {busy ? 'Reading the case…' : 'Brief me'}
                </button>
                <p className="text-[11px] text-slate-500 flex-1 min-w-[12rem]">
                    {busy
                        ? 'Claude is checking the carrier, Stripe, the notices and the conversations. About 20 seconds.'
                        : 'Claude reads this case and writes what happened, the next step and a reply in Thai and English. It sends nothing.'}
                </p>
                {error && <p className="w-full text-xs text-amber-300">{error}</p>}
            </div>
        )
    }

    const reply = brief.reply
    const replyText = reply ? [reply.thai, reply.english].filter(Boolean).join('\n\n') : ''
    // The draft fits this pane's own box when it is a ticket reply on this ticket, or a support chat from an order.
    const fitsHere = !!reply && (ticketId
        ? reply.channel === 'ticket' && reply.ticketId === ticketId
        : reply.channel === 'support_chat')
    const elsewhere = reply && !fitsHere
        ? reply.channel === 'ticket' && reply.ticketId
            ? { href: `/admin/inbox?open=ticket:${reply.ticketId}`, label: 'Open their ticket to reply' }
            : reply.userId ? { href: `/admin/inbox?dm=${reply.userId}`, label: `Open the support chat with ${reply.name ?? `the ${reply.to}`}` } : null
        : null

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(replyText)
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
        } catch { /* clipboard blocked: the text is on screen to select */ }
    }

    return (
        <div className="glass rounded-2xl border border-brand-cyan/20 p-4 space-y-3">
            <div className="flex items-center justify-between gap-3">
                <p className="text-[10px] font-bold uppercase tracking-wider text-brand-cyan">
                    <i className="fa-solid fa-wand-magic-sparkles mr-1.5" />Brief from Claude · {new Date(brief.generatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </p>
                <button onClick={ask} disabled={busy} className="text-[11px] font-bold text-slate-400 hover:text-white transition disabled:opacity-50">
                    <i className={`${busy ? 'fa-solid fa-circle-notch fa-spin' : 'fa-solid fa-rotate'} mr-1`} />{busy ? 'Reading…' : 'Ask again'}
                </button>
            </div>

            <ul className="space-y-1">
                {brief.situation.map((s, i) => (
                    <li key={i} className="text-sm text-slate-300 leading-relaxed flex gap-2">
                        <span className="text-slate-600 shrink-0">•</span><span>{s}</span>
                    </li>
                ))}
            </ul>
            {brief.standing && (
                <p className="text-sm text-slate-200 leading-relaxed"><span className="text-[10px] font-bold uppercase text-slate-500 mr-2">Now</span>{brief.standing}</p>
            )}
            {brief.nextStep && (
                <div className="rounded-xl border border-brand-cyan/25 bg-brand-cyan/5 px-3 py-2.5">
                    <p className="text-[10px] font-bold uppercase text-brand-cyan mb-0.5">Suggested next step</p>
                    <p className="text-sm text-white leading-relaxed">{brief.nextStep}</p>
                </div>
            )}
            {brief.caution && (
                <p className="text-xs text-amber-300 leading-relaxed"><i className="fa-solid fa-triangle-exclamation mr-1.5" />{brief.caution}</p>
            )}

            {reply && (
                <div className="space-y-2">
                    <p className="text-[10px] font-bold uppercase text-slate-500">
                        Draft for {reply.name ?? `the ${reply.to}`} ({reply.to}) · {reply.channel === 'ticket' ? 'reply on their ticket' : 'support chat'}
                    </p>
                    <div className="rounded-xl bg-black/25 border border-white/10 px-3 py-2.5 text-sm text-slate-300 leading-relaxed whitespace-pre-wrap break-words max-h-72 overflow-y-auto">
                        {replyText}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        {fitsHere && (
                            <button
                                onClick={() => { onUseReply(reply.to, replyText); setUsed(true) }}
                                className="h-8 px-4 rounded-lg bg-brand-cyan text-brand-darker text-xs font-black hover:brightness-110 transition"
                            >
                                {used ? 'Put in the box again' : 'Use this reply'}
                            </button>
                        )}
                        {elsewhere && (
                            <a href={elsewhere.href} target="_blank" rel="noopener noreferrer" className="inline-flex items-center h-8 px-3 rounded-lg bg-brand-cyan/15 border border-brand-cyan/30 text-brand-cyan text-xs font-bold hover:bg-brand-cyan/25 transition">
                                {elsewhere.label} <i className="fa-solid fa-arrow-up-right-from-square text-[9px] ml-1.5" />
                            </a>
                        )}
                        <button onClick={copy} className="h-8 px-3 rounded-lg bg-white/5 border border-white/10 text-slate-300 text-xs font-bold hover:bg-white/10 transition">
                            <i className={`${copied ? 'fa-solid fa-check text-emerald-300' : 'fa-regular fa-copy'} mr-1.5`} />{copied ? 'Copied' : 'Copy'}
                        </button>
                        <p className="text-[10px] text-slate-500">
                            {used ? 'It is in the message box below: read it, edit it, then send.' : 'Nothing is sent until you press Send yourself. Check names, amounts and dates.'}
                        </p>
                    </div>
                </div>
            )}
            {error && <p className="text-xs text-amber-300">{error}</p>}
        </div>
    )
}
