import { expectedCronAuth } from '@/lib/cronAuth';
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createAdminClient } from '@/lib/supabase/admin';

// Vercel cron (daily — see vercel.json) records one portfolio_snapshots row per user
// who has a portfolio collection. The work runs here in the Next route rather than
// proxying to a Deno edge function, so it ships with the app (no separate function
// deploy) and can't silently rot. The previous edge function upserted with
// onConflict:'user_id,date_trunc' — a column/constraint that does not exist — so every
// insert failed and the table never grew past its Feb test seed. A plain append is
// correct here: /api/portfolio/history downsamples to one value per day bucket, so
// duplicate same-day rows are harmless.
//
// Every read here is paged. Until 2026-12-02 the collections select had no range,
// so PostgREST returned its first 1,000 rows of 2,151: 331 of the 852 collectors
// holding cards got a daily point and 519 never had one, flat since the table
// passed 1,000 collections in August. The per-collector item select had the same
// cap (one collector holds over 2,000 rows).
//
// It sums the price stored on each Vault row, which refresh-collection-snapshots
// brings up to the live catalog 20 minutes earlier; before that job existed the
// line moved only when cards were added or removed.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;
const TIME_BUDGET_MS = 250_000;
const INSERT_BATCH = 200;
const PAGE = 1000;

interface SnapshotRow {
    user_id: string;
    total_market_value: number;
    item_count: number;
    timestamp: string;
}

export async function GET(request: NextRequest) {
    const authHeader = request.headers.get('authorization');
    if (authHeader !== expectedCronAuth()) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    try {
        const admin = createAdminClient();
        const started = Date.now();

        // Portfolio collection -> owner. Keyset on id, a page at a time.
        const ownerByCollection = new Map<string, string>();
        for (let cursor: string | null = null; ;) {
            let query = admin
                .from('collections')
                .select('id, user_id')
                .eq('include_in_portfolio', true)
                .order('id', { ascending: true })
                .limit(PAGE);
            if (cursor) query = query.gt('id', cursor);
            const { data, error } = await query;
            if (error) throw error;
            if (!data || data.length === 0) break;
            for (const c of data) ownerByCollection.set(c.id, c.user_id);
            cursor = data[data.length - 1].id;
            if (data.length < PAGE) break;
        }

        // One walk over every Vault row, summed per owner in memory. A query per
        // collector was about 2,000 sequential round trips and ran into the time
        // budget; this is a couple of dozen.
        const totals = new Map<string, { value: number; items: number }>();
        let truncated = false;
        for (let cursor: string | null = null; ;) {
            if (Date.now() - started > TIME_BUDGET_MS) { truncated = true; break; }
            let query = admin
                .from('collection_items')
                .select('id, collection_id, quantity, card_data->marketPrice')
                .order('id', { ascending: true })
                .limit(PAGE);
            if (cursor) query = query.gt('id', cursor);
            const { data, error } = await query;
            if (error) throw error;
            if (!data || data.length === 0) break;
            for (const it of data as Array<{ id: string; collection_id: string; quantity?: number; marketPrice?: unknown }>) {
                const owner = ownerByCollection.get(it.collection_id);
                if (!owner) continue; // not a portfolio collection
                const price = Number(it.marketPrice) || 0;
                const qty = it.quantity || 1;
                const t = totals.get(owner) ?? { value: 0, items: 0 };
                t.value += price * qty;
                t.items += qty;
                totals.set(owner, t);
            }
            cursor = (data[data.length - 1] as { id: string }).id;
            if (data.length < PAGE) break;
        }

        // A half-read table would record every collector short of their real value,
        // which plots as a one-day cliff. Record nothing and let tomorrow's run stand.
        if (truncated) {
            Sentry.captureMessage('portfolio-snapshots stopped at its time budget; no snapshot recorded', { level: 'warning' });
            return NextResponse.json({ success: false, truncated: true, snapshotsCreated: 0 }, { status: 500 });
        }

        const timestamp = new Date().toISOString();
        let inserted = 0;
        let rows: SnapshotRow[] = [];
        const flush = async () => {
            if (rows.length === 0) return;
            const { error: insertErr } = await admin.from('portfolio_snapshots').insert(rows);
            if (insertErr) throw insertErr;
            inserted += rows.length;
            rows = [];
        };

        for (const [userId, t] of totals) {
            // Only record users who actually hold something — an empty portfolio
            // collection has no honest value to plot.
            if (t.items <= 0) continue;
            rows.push({
                user_id: userId,
                total_market_value: Math.round(t.value * 100) / 100,
                item_count: t.items,
                timestamp,
            });
            if (rows.length >= INSERT_BATCH) await flush();
        }
        await flush();

        return NextResponse.json({
            success: true,
            snapshotsCreated: inserted,
            collections: ownerByCollection.size,
            truncated: false,
            timestamp,
            tookMs: Date.now() - started,
        });
    } catch (error: any) {
        console.error('Portfolio snapshot cron error:', error);
        Sentry.captureException(error instanceof Error ? error : new Error(String(error?.message || error)));
        return NextResponse.json(
            { error: error.message || 'Failed to create snapshots' },
            { status: 500 }
        );
    }
}
