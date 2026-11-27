/**
 * The `Authorization` header a cron request must carry.
 *
 * Every cron route used to compare the header against
 * `Bearer ${process.env.CRON_SECRET}` inline. On any deployment where the
 * variable is missing (a preview, a new environment) that template evaluates
 * to the literal string "Bearer undefined", so anyone sending exactly that ran
 * every cron: refunds, order cancellation, the notification sweeps (2026-11
 * audit). This helper fails closed instead: with no secret configured it
 * returns a value no request can match.
 *
 *   if (request.headers.get('authorization') !== expectedCronAuth()) { 401 }
 *
 * No imports, so it is safe in both the nodejs and edge runtimes.
 */

// An HTTP header value cannot contain a line break, so no request equals this.
const UNMATCHABLE = 'Bearer \n(CRON_SECRET is not configured)';

export function expectedCronAuth(): string {
    const secret = process.env.CRON_SECRET;
    if (!secret || !secret.trim()) return UNMATCHABLE;
    return `Bearer ${secret}`;
}
