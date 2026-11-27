/**
 * When an accepted, unpaid offer gets its payment reminders.
 *
 * An accepted offer is payable for 48 hours (ACCEPTED_PAY_WINDOW_MS) and is
 * not reserved: the card stays on sale the whole time. The reminders used to
 * come from a once-a-day run with a 24-hour wait, so the single reminder
 * landed anywhere from 24 to 48 hours after acceptance, sometimes an hour
 * before the offer expired, and the second one (48 hours after the first)
 * could never be sent at all (2026-11 audit: of the accepted offers read on
 * 2026-10-08, two sat unpaid past 30 hours with no reminder yet).
 *
 * Now two reminders, timed against the offer's own deadline:
 *   1. once it has gone unpaid for FIRST_REMINDER_AFTER_MS, and
 *   2. a last call when LAST_REMINDER_BEFORE_MS of the window is left.
 * Neither is sent during Bangkok night hours; it waits for the morning run.
 *
 * Pure module (no imports) so the timing can be tested without a database.
 * The cron that uses it is app/api/cron/nudge-accepted-offers/route.ts.
 */

export const FIRST_REMINDER_AFTER_MS = 6 * 3_600_000;
export const LAST_REMINDER_BEFORE_MS = 12 * 3_600_000;
export const MAX_REMINDERS = 2;
/** Two reminders never land closer together than this. */
export const MIN_REMINDER_SPACING_MS = 6 * 3_600_000;

/** Reminders wait outside 08:00-22:00 Bangkok time (UTC+7, no daylight saving). */
export const QUIET_FROM_HOUR = 22;
export const QUIET_UNTIL_HOUR = 8;

export function isQuietHourBangkok(now: Date): boolean {
    const hour = (now.getUTCHours() + 7) % 24;
    return hour >= QUIET_FROM_HOUR || hour < QUIET_UNTIL_HOUR;
}

export interface ReminderCandidate {
    /** offers.expires_at: acceptance time plus the pay window. */
    expiresAt: string | null;
    /** offers.payment_nudge_count */
    reminderCount: number | null;
    /** offers.payment_nudge_sent_at */
    lastReminderAt: string | null;
}

/**
 * Which reminder (1 or 2) is due for this offer right now, or 0 for none.
 * Does not look at the clock's quiet hours; the caller decides that once per
 * run.
 */
export function reminderDue(offer: ReminderCandidate, now: Date, payWindowMs: number): 0 | 1 | 2 {
    if (!offer.expiresAt) return 0;
    const expires = new Date(offer.expiresAt).getTime();
    const left = expires - now.getTime();
    // Written so an unreadable date also returns 0 (NaN comparisons are false).
    if (!(left > 0)) return 0;

    const count = offer.reminderCount ?? 0;
    if (count >= MAX_REMINDERS) return 0;

    const unpaidFor = payWindowMs - left;
    if (count === 0) {
        return unpaidFor >= FIRST_REMINDER_AFTER_MS ? 1 : 0;
    }

    // count === 1: the last call.
    if (left > LAST_REMINDER_BEFORE_MS) return 0;
    if (offer.lastReminderAt) {
        const since = now.getTime() - new Date(offer.lastReminderAt).getTime();
        if (since < MIN_REMINDER_SPACING_MS) return 0;
    }
    return 2;
}

/** Whole hours left to pay, never less than 1, for the reminder's wording. */
export function hoursLeftToPay(expiresAt: string, now: Date): number {
    const left = new Date(expiresAt).getTime() - now.getTime();
    return Math.max(1, Math.round(left / 3_600_000));
}
