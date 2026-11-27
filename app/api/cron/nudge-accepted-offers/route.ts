/**
 * Hourly Vercel cron: remind buyers holding an ACCEPTED but unpaid offer.
 *
 * QC 2026-08-14 motivation: 12 offers had been accepted and not one was ever
 * paid. Acceptance is only an invitation to check out — there is no reserve, so
 * the listing stays buyable the whole time — and nothing followed up.
 *
 * Timing (lib/offerPaymentReminders.ts): an accepted offer is payable for 48
 * hours, and gets two reminders against that deadline, one after it has gone
 * unpaid for 6 hours and a last call with 12 hours left. This used to be a
 * once-a-day run with a 24-hour wait, which put the only reminder anywhere up
 * to an hour before expiry and made the second one impossible (2026-11 audit).
 * Hourly because the thresholds are hours, not days. Nothing is sent during
 * Bangkok night hours; those offers are picked up by the first morning run.
 *
 * Selection: offer still `accepted`, never linked to an order, not yet expired,
 * the listing still `active` (never nudge someone toward a card that has since
 * sold), and a reminder due by the rules above.
 *
 * Each send is CAS-claimed on payment_nudge_count BEFORE the notification goes
 * out, so a crash mid-run re-sends nothing. Mirrors the shape of
 * app/api/cron/stripe-setup-nudge/route.ts and app/api/cron/expire-offers.
 */

import { expectedCronAuth } from '@/lib/cronAuth';
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createAdminClient } from '@/lib/supabase/admin';
import { sendOfferPaymentReminderNotification } from '@/lib/courier';
import { ACCEPTED_PAY_WINDOW_MS, cardNameFromListingEmbed } from '@/lib/offerPolicy';
import {
    FIRST_REMINDER_AFTER_MS,
    MAX_REMINDERS,
    hoursLeftToPay,
    isQuietHourBangkok,
    reminderDue,
} from '@/lib/offerPaymentReminders';

export const runtime = 'nodejs';
export const maxDuration = 60;

const BATCH_LIMIT = 50;
const TIME_BUDGET_MS = 50_000;

export async function GET(request: NextRequest) {
    if (request.headers.get('authorization') !== expectedCronAuth()) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (process.env.NEXT_PUBLIC_ENABLE_OFFERS !== '1') {
        return NextResponse.json({ ok: true, skipped: 'flag off' });
    }

    const now = new Date();
    if (isQuietHourBangkok(now)) {
        return NextResponse.json({ ok: true, skipped: 'quiet hours' });
    }

    const admin = createAdminClient();
    const started = Date.now();
    const summary = { considered: 0, nudged: 0, skippedSold: 0, notDue: 0, errors: 0 };

    // Everything still payable whose FIRST reminder could be due: accepted at
    // least FIRST_REMINDER_AFTER_MS ago means it expires no later than this.
    // expires_at is set by the accept route (now + the pay window) and, unlike
    // updated_at, is not moved by this route's own claim-write.
    const firstDueBy = new Date(now.getTime() + ACCEPTED_PAY_WINDOW_MS - FIRST_REMINDER_AFTER_MS).toISOString();

    const { data: candidates, error } = await admin
        .from('offers')
        .select('id, buyer_id, listing_id, amount, expires_at, payment_nudge_count, payment_nudge_sent_at')
        .eq('status', 'accepted')
        .is('accepted_order_id', null)
        .gt('expires_at', now.toISOString())
        .lte('expires_at', firstDueBy)
        .lt('payment_nudge_count', MAX_REMINDERS)
        .order('expires_at', { ascending: true })
        .limit(BATCH_LIMIT);

    if (error) {
        // Pre-migration guard: the payment_nudge_* columns land with
        // 20260814_offer_payment_nudge.sql, which is applied by hand in the
        // Supabase SQL editor. No-op until then rather than 500ing every hour.
        if (/column|does not exist/i.test(error.message || '')) {
            console.warn('[NudgeAcceptedOffers] Awaiting migration 20260814_offer_payment_nudge — skipping run');
            return NextResponse.json({ ok: true, skipped: 'awaiting migration' });
        }
        Sentry.captureException(new Error(`nudge-accepted-offers query failed: ${error.message}`));
        return NextResponse.json({ error: error.message }, { status: 500 });
    }

    for (const offer of candidates || []) {
        if (Date.now() - started > TIME_BUDGET_MS) break;
        summary.considered++;

        const due = reminderDue(
            {
                expiresAt: offer.expires_at,
                reminderCount: offer.payment_nudge_count,
                lastReminderAt: offer.payment_nudge_sent_at,
            },
            now,
            ACCEPTED_PAY_WINDOW_MS,
        );
        if (due === 0) { summary.notDue++; continue; }

        // Never point a buyer at a card that has since sold out from under them
        // (no reserve — Buy-Now can win at any time). card_data rides along for
        // the notification's card name.
        const { data: listing } = await admin
            .from('listings')
            .select('id, status, card_data')
            .eq('id', offer.listing_id)
            .maybeSingle();
        if (!listing || listing.status !== 'active') { summary.skippedSold++; continue; }

        // CAS the claim before sending: only one runner can take this touch, and
        // a crash after this point costs a missed reminder rather than a repeat.
        const { data: claimed, error: claimErr } = await admin
            .from('offers')
            .update({
                payment_nudge_count: (offer.payment_nudge_count ?? 0) + 1,
                payment_nudge_sent_at: new Date().toISOString(),
            })
            .eq('id', offer.id)
            .eq('status', 'accepted')
            .is('accepted_order_id', null)
            .eq('payment_nudge_count', offer.payment_nudge_count ?? 0)
            .select('id');
        if (claimErr) { summary.errors++; Sentry.captureException(claimErr); continue; }
        if (!claimed || claimed.length !== 1) continue; // lost the race

        try {
            await sendOfferPaymentReminderNotification(offer.buyer_id, {
                offerId: offer.id,
                listingId: offer.listing_id,
                amount: offer.amount,
                cardName: cardNameFromListingEmbed({ card_data: listing.card_data }),
                hoursLeft: hoursLeftToPay(offer.expires_at, now),
            });
            summary.nudged++;
        } catch (e) {
            // The claim stands — a failed send is not worth re-queuing into a
            // retry loop that could double-deliver.
            console.error('[NudgeAcceptedOffers] notify (non-fatal):', e);
        }
    }

    return NextResponse.json({ ok: true, ...summary, tookMs: Date.now() - started });
}
