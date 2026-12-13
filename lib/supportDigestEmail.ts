/**
 * The morning support report as an email body: one Elemental `html` element
 * inside the Courier brand wrapper (lib/courier sendSupportDigestEmail), built
 * from the cases lib/supportDigest.server gathers.
 *
 * Until 2026-12-13 the report was a run of equal-weight text paragraphs: a
 * heading in capitals, each fact on a line of its own, and the full admin URL
 * printed under every case, so nothing told the eye where one case ended. Now
 * a case is one block that leads with what is wrong, then who and how much,
 * then the quieter facts, with the link as a label rather than a URL.
 *
 * Inline styles and tables only: the wrapper drops a <style> block, and mail
 * clients are unreliable with anything newer. Every value is escaped (names
 * and ticket subjects are written by users).
 *
 * Pure and import-free: npx tsx scripts/check-support-digest.ts
 */

export type DigestTone = 'red' | 'amber' | 'slate'

export interface DigestEmailCase {
    /** What is wrong, in a few words. The line the eye lands on. */
    problem: string
    /** Colours the bar down the side of the block. */
    tone: DigestTone
    /** "#E1915459"; null for a ticket, whose subject is the problem line. */
    ref: string | null
    /** Who and how much: "Pokepark to APH · ฿270 · 2 cards". */
    summary: string
    /** Quieter facts, one per line. */
    details: string[]
    /** Claude's suggested step, when there is one. */
    action?: string | null
    link: string
    /** "Open order", "Open ticket". */
    linkLabel: string
}

export interface DigestEmailSection {
    title: string
    cases: DigestEmailCase[]
}

export interface DigestEmail {
    /** "Sunday 13 December", Bangkok. */
    dateLabel: string
    /** The counts in a sentence, as in the subject line. */
    summary: string
    /** Claude's two or three sentences on what matters most today. */
    headline: string | null
    sections: DigestEmailSection[]
    ordersUrl: string
    inboxUrl: string
    /** Whether the suggestions are present, so the note about them is. */
    advised: boolean
}

const esc = (value: string) =>
    value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[c])

const FONT = 'font-family:Helvetica,Arial,sans-serif;'
const INK = '#111827'
const MUTED = '#6b7280'
const LINK = '#0e7490'
const BAR: Record<DigestTone, string> = { red: '#dc2626', amber: '#d97706', slate: '#9ca3af' }

function renderCase(c: DigestEmailCase): string {
    const bar = BAR[c.tone]
    const who = `${c.ref ? `<strong>${esc(c.ref)}</strong> &middot; ` : ''}${esc(c.summary)}`
    return (
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 10px;"><tr>` +
        `<td width="4" bgcolor="${bar}" style="width:4px;background-color:${bar};font-size:0;line-height:0;">&nbsp;</td>` +
        `<td bgcolor="#f9fafb" style="background-color:#f9fafb;padding:12px 14px;">` +
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>` +
        `<td style="${FONT}font-size:15px;line-height:21px;font-weight:700;color:${INK};">${esc(c.problem)}</td>` +
        `<td align="right" valign="top" style="${FONT}font-size:13px;line-height:21px;white-space:nowrap;padding-left:12px;">` +
        `<a href="${esc(c.link)}" style="color:${LINK};font-weight:700;text-decoration:none;">${esc(c.linkLabel)} &rsaquo;</a></td>` +
        `</tr></table>` +
        `<p style="margin:3px 0 0;${FONT}font-size:14px;line-height:20px;color:${INK};">${who}</p>` +
        c.details.map((d) => `<p style="margin:2px 0 0;${FONT}font-size:13px;line-height:19px;color:${MUTED};">${esc(d)}</p>`).join('') +
        (c.action
            ? `<p style="margin:9px 0 0;padding-top:9px;border-top:1px solid #e5e7eb;${FONT}font-size:13px;line-height:19px;color:${INK};">` +
              `<strong>Suggested:</strong> ${esc(c.action)}</p>`
            : '') +
        `</td></tr></table>`
    )
}

export function renderSupportDigestHtml(d: DigestEmail): string {
    const sections = d.sections
        .filter((s) => s.cases.length > 0)
        .map((s) =>
            `<p style="margin:24px 0 10px;padding-bottom:6px;border-bottom:1px solid #e5e7eb;${FONT}font-size:15px;line-height:20px;font-weight:700;color:${INK};">` +
            // Non-breaking, so on a phone the count wraps with the last word instead of onto a line of its own.
            `${esc(s.title)}&nbsp;<span style="font-weight:400;color:${MUTED};">&middot;&nbsp;${s.cases.length}</span></p>` +
            s.cases.map(renderCase).join(''))
        .join('')

    return (
        `<p style="margin:0 0 4px;${FONT}font-size:12px;line-height:16px;letter-spacing:0.06em;text-transform:uppercase;color:${MUTED};">` +
        `Support report &middot; ${esc(d.dateLabel)}</p>` +
        `<p style="margin:0 0 10px;${FONT}font-size:20px;line-height:26px;font-weight:700;color:${INK};">${esc(d.summary)}</p>` +
        (d.headline ? `<p style="margin:0;${FONT}font-size:14px;line-height:21px;color:#374151;">${esc(d.headline)}</p>` : '') +
        sections +
        `<p style="margin:22px 0 0;"><a href="${esc(d.ordersUrl)}" style="display:inline-block;padding:11px 20px;border-radius:8px;background-color:#0891b2;` +
        `color:#ffffff;${FONT}font-size:14px;font-weight:700;text-decoration:none;">Open orders that need attention</a></p>` +
        `<p style="margin:12px 0 0;${FONT}font-size:13px;line-height:19px;"><a href="${esc(d.inboxUrl)}" style="color:${LINK};text-decoration:none;">Open the support inbox &rsaquo;</a></p>` +
        (d.advised
            ? `<p style="margin:18px 0 0;${FONT}font-size:12px;line-height:18px;color:#9ca3af;">The suggestions are written by Claude from the facts shown. ` +
              `Nothing has been sent or changed; every action is yours to take in the admin.</p>`
            : '')
    )
}
