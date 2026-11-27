import * as Sentry from '@sentry/nextjs';
import { checkRateLimit } from '@/lib/rateLimit';

/**
 * Server-side brakes on what may count toward `profiles.total_downloads`.
 *
 * total_downloads sets the partner fee tier (lib/partnerTiers.ts: 100 downloads
 * is 4.5%, 10,000 is 2%), so it is money. Both counting paths are reachable by
 * anyone with no login: GET /join/<slug> counted every request carrying an
 * iPhone user agent, deduped only by a cookie the caller controls, and
 * POST /api/referrals/install accepts any well-formed install id. A partner
 * could therefore script their own link to the 2% tier (2026-11 audit).
 *
 * Neither path can be made exact (Apple exposes no install referrer, and a
 * Play install id cannot be verified server-side), so the fix is to bound it:
 *   - one network address adds at most a few downloads to one partner per day
 *     (a few, not one: Thai mobile carriers put many real phones behind one
 *     address);
 *   - one partner gains at most a fixed number per day. Hitting that ceiling
 *     raises one Sentry warning per partner per day, so a real viral day and
 *     a scripted one both get a human look.
 *
 * Fails closed: when the limiter is unavailable nothing is counted. Under-
 * counting a referral is recoverable (partner_downloads still has the row);
 * a wrongly lowered fee is not.
 */
export const DOWNLOADS_PER_ADDRESS_PER_DAY = 3;
export const DOWNLOADS_PER_PARTNER_PER_DAY = 300;

const DAY_SECONDS = 24 * 60 * 60;

export async function mayCountPartnerDownload(partnerId: string, ip: string): Promise<boolean> {
    const perAddress = await checkRateLimit(`partner-dl-ip:${partnerId}:${ip}`, {
        windowSeconds: DAY_SECONDS,
        max: DOWNLOADS_PER_ADDRESS_PER_DAY,
        failClosed: true,
    });
    if (!perAddress.allowed) return false;

    const perPartner = await checkRateLimit(`partner-dl-day:${partnerId}`, {
        windowSeconds: DAY_SECONDS,
        max: DOWNLOADS_PER_PARTNER_PER_DAY,
        failClosed: true,
    });
    if (!perPartner.allowed) {
        // Exactly the first refusal of the window, so this is one event a day.
        if (perPartner.count === DOWNLOADS_PER_PARTNER_PER_DAY + 1) {
            Sentry.captureMessage('Partner hit the daily counted-download ceiling', {
                level: 'warning',
                tags: { area: 'referrals', kind: 'download_ceiling' },
                extra: { partnerId, ceiling: DOWNLOADS_PER_PARTNER_PER_DAY },
            });
        }
        return false;
    }
    return true;
}
