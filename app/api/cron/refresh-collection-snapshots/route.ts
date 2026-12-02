import { expectedCronAuth } from '@/lib/cronAuth';
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createAdminClient } from '@/lib/supabase/admin';
import { computeMarketThb } from '@/lib/cardMapper';

/**
 * Nightly resync of the market price frozen into each Vault card's snapshot.
 *
 * collection_items.card_data is written once, when the card is added, and the
 * Vault reads its price from there (useUserCollections), never from the catalog.
 * Listings got this refresh on 2026-09 (refresh-listing-snapshots); Vault cards
 * never did. Measured 2026-12-02: of 15,448 Vault rows about 48% stood 25% or more
 * off the live price, 22% were off by 2x or more, and 1,492 showed no price though
 * the catalog had one. A seller's reprice screen offered "market price ฿3" on a
 * card whose page said ฿12 (the copy was stamped ฿3.21 two months earlier), and
 * the Vault value graph summed these frozen prices, so it moved only when cards
 * were added or removed.
 *
 * Same rule as the listing refresh, so the Vault, the marketplace and the card
 * page agree: recompute THB with the mapper's own helper and rewrite marketPrice
 * + prices.* when it moved by more than 1%. A card the catalog no longer prices
 * goes to 0, as it reads on its own page. Sealed rows price from sealed_products,
 * and a graded row's stored price may be a slab value that the ungraded catalog
 * price would overwrite, so both are left alone.
 *
 * Runs after the Thai rule (03:45 UTC) and the listing refresh (04:15), and before
 * portfolio-snapshots (04:45), which sums what this wrote.
 * Auth: Vercel Cron `Authorization: Bearer ${CRON_SECRET}`.
 */

export const runtime = 'nodejs';
export const maxDuration = 300;

const TIME_BUDGET_MS = 250_000;
const PAGE = 500;
const CHUNK = 150;
// The first run rewrites about half the table; one update at a time would not
// finish inside the function limit.
const WRITE_CONCURRENCY = 12;

type Write = () => Promise<boolean>;

async function runWrites(writes: Write[]): Promise<{ ok: number; failed: number }> {
    let ok = 0;
    let failed = 0;
    for (let i = 0; i < writes.length; i += WRITE_CONCURRENCY) {
        const results = await Promise.all(writes.slice(i, i + WRITE_CONCURRENCY).map((w) => w().catch(() => false)));
        for (const r of results) { if (r) ok++; else failed++; }
    }
    return { ok, failed };
}

export async function GET(request: NextRequest) {
    if (request.headers.get('authorization') !== expectedCronAuth()) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const admin = createAdminClient();
    const started = Date.now();
    const summary = { scanned: 0, updated: 0, unchanged: 0, unpriced: 0, skipped: 0, errors: 0, truncated: false };

    // Keyset pagination on id: an OFFSET walk would skip rows as soon as two pages
    // disagree on order, and PostgREST caps an unranged select at 1,000 rows.
    let cursor: string | null = null;
    for (;;) {
        if (Date.now() - started > TIME_BUDGET_MS) { summary.truncated = true; break; }
        let query = admin
            .from('collection_items')
            .select('id, card_id, card_data, is_graded')
            .order('id', { ascending: true })
            .limit(PAGE);
        if (cursor) query = query.gt('id', cursor);
        const { data: items, error } = await query;
        if (error) {
            Sentry.captureException(new Error(`refresh-collection-snapshots page failed: ${error.message}`));
            return NextResponse.json({ ok: false, error: error.message, ...summary }, { status: 500 });
        }
        if (!items || items.length === 0) break;
        cursor = (items[items.length - 1] as any).id as string;

        const singles = (items as any[]).filter((it) => it.card_id && !it.is_graded && !it.card_data?.isSealed);
        summary.skipped += items.length - singles.length;
        summary.scanned += singles.length;

        const writes: Write[] = [];
        for (let i = 0; i < singles.length; i += CHUNK) {
            const chunk = singles.slice(i, i + CHUNK);
            const ids = Array.from(new Set(chunk.map((it) => it.card_id as string)));
            const { data: cards, error: cardsError } = await admin
                .from('pokemon_cards')
                .select('id, language, tcgplayer:raw_data->tcgplayer, market_values(condition, language, market_avg, currency, last_updated)')
                .in('id', ids);
            // A failed lookup must never read as "no price": leave the chunk as it is.
            if (cardsError) { summary.errors++; continue; }
            const byId = new Map((cards || []).map((c: any) => [c.id, c]));

            for (const it of chunk) {
                const card = byId.get(it.card_id);
                // Not a catalog card (a custom or retired id): nothing to refresh from.
                if (!card) { summary.skipped++; continue; }
                const { marketThb, lastUpdated } = computeMarketThb(card);
                const next = Math.round(marketThb * 100) / 100;
                const cd = (it.card_data || {}) as any;
                const prev = Number(cd.marketPrice) || 0;
                if (next <= 0) summary.unpriced++;
                const moved = prev <= 0 ? next > 0 : Math.abs(next - prev) / prev > 0.01;
                if (!moved) { summary.unchanged++; continue; }

                const prices = { ...(cd.prices || {}), market: next, low: next, mid: next, high: next, lastUpdated: lastUpdated || cd.prices?.lastUpdated || null };
                writes.push(async () => {
                    const { error: upErr } = await admin
                        .from('collection_items')
                        .update({ card_data: { ...cd, marketPrice: next, prices } })
                        .eq('id', it.id);
                    return !upErr;
                });
            }
        }
        const { ok, failed } = await runWrites(writes);
        summary.updated += ok;
        summary.errors += failed;

        if (items.length < PAGE) break;
    }

    if (summary.truncated) {
        Sentry.captureMessage('refresh-collection-snapshots stopped at its time budget', {
            level: 'warning',
            extra: summary,
        });
    }
    // A failed catalog lookup leaves up to 150 rows as they were and a failed
    // write leaves one: counted, and until now only counted. A run where every
    // write failed answered ok, and portfolio-snapshots then summed stale prices.
    if (summary.errors > 0) {
        Sentry.captureMessage('refresh-collection-snapshots finished with failed lookups or writes', {
            level: 'warning',
            extra: summary,
        });
    }
    // Nothing written and something failed is a failed run, and the cron log should say so.
    const failedOutright = summary.errors > 0 && summary.updated === 0;
    return NextResponse.json(
        { ok: summary.errors === 0, ...summary, tookMs: Date.now() - started },
        { status: failedOutright ? 500 : 200 },
    );
}
