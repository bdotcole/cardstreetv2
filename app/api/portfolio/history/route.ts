import { createClient } from '@/lib/supabase/server';
import { NextRequest, NextResponse } from 'next/server';

interface PortfolioHistoryPoint {
    date: string;
    value: number;
    // Cards held at that snapshot, so the chart can tell a step that came from
    // adding or selling cards apart from one the market made.
    items: number;
}

type Interval = 'hour' | 'day' | 'month';

const ITEMS_PAGE = 1000;

// Window start + the granularity we bucket real snapshots into for each range.
// Snapshots are captured hourly, so a day/month bucket collapses many rows into the
// last real value we saw in that period — never a fabricated one.
function getRangeConfig(timeRange: string): { startTime: Date; interval: Interval } {
    const now = new Date();
    const start = new Date(now);
    switch (timeRange) {
        case '1D':
            start.setHours(now.getHours() - 24);
            return { startTime: start, interval: 'hour' };
        case '1W':
            start.setDate(now.getDate() - 7);
            return { startTime: start, interval: 'day' };
        case '3M':
            start.setDate(now.getDate() - 90);
            return { startTime: start, interval: 'day' };
        case '1Y':
            start.setMonth(now.getMonth() - 12);
            return { startTime: start, interval: 'month' };
        case '1M':
        default:
            start.setDate(now.getDate() - 30);
            return { startTime: start, interval: 'day' };
    }
}

// Truncate an ISO timestamp to the bucket granularity so one real value survives per
// hour / day / month (the last snapshot in the bucket wins).
function bucketKey(iso: string, interval: Interval): string {
    if (interval === 'hour') return iso.slice(0, 13); // YYYY-MM-DDTHH
    if (interval === 'day') return iso.slice(0, 10); // YYYY-MM-DD
    return iso.slice(0, 7); // YYYY-MM
}

export async function GET(request: NextRequest) {
    try {
        const supabase = await createClient();

        const { data: { user }, error: authError } = await supabase.auth.getUser();
        if (authError || !user) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        }

        const timeRange = (request.nextUrl.searchParams.get('range') as '1D' | '1W' | '1M' | '3M' | '1Y') || '1M';
        const { startTime, interval } = getRangeConfig(timeRange);
        const now = new Date();

        // Current live value. Only the price is needed for the sum — pulling the
        // whole card_data JSONB blob per row was a large, pointless payload. Paged:
        // an unranged select stops at 1,000 rows, and a collector with more than
        // that (one holds over 2,000) read a "now" value short of the real one.
        const loadCurrentItems = async () => {
            const rows: any[] = [];
            for (let from = 0; ; from += ITEMS_PAGE) {
                const { data, error } = await supabase
                    .from('collection_items')
                    .select('quantity, card_data->marketPrice, collections!inner(user_id, include_in_portfolio)')
                    .eq('collections.user_id', user.id)
                    .eq('collections.include_in_portfolio', true)
                    .order('id', { ascending: true })
                    .range(from, from + ITEMS_PAGE - 1);
                if (error || !data) break;
                rows.push(...data);
                if (data.length < ITEMS_PAGE) break;
            }
            return rows;
        };

        const [snapshotResult, currentItems] = await Promise.all([
            // Real snapshots inside the window, oldest first.
            supabase
                .from('portfolio_snapshots')
                .select('timestamp, total_market_value, item_count')
                .eq('user_id', user.id)
                .gte('timestamp', startTime.toISOString())
                .lte('timestamp', now.toISOString())
                .order('timestamp', { ascending: true }),
            loadCurrentItems(),
        ]);

        if (snapshotResult.error) throw snapshotResult.error;

        const currentPortfolioValue = currentItems.reduce((total: number, item: any) => {
            const marketPrice = Number(item?.marketPrice) || 0;
            return total + marketPrice * (item?.quantity || 1);
        }, 0);
        const currentItemCount = currentItems.reduce(
            (total: number, item: any) => total + (Number(item?.quantity) || 1),
            0,
        );

        // Downsample the real snapshots to one point per bucket. No zero-fill and no
        // carry-forward before the first tracked snapshot: the line reflects only
        // value we actually recorded, so the fitted Y-axis shows real movement rather
        // than a flat run of invented points. (Mirrors the card price-history chart,
        // which plots stored snapshots and folds in the live price as "now".)
        const byBucket = new Map<string, PortfolioHistoryPoint>();
        for (const s of snapshotResult.data || []) {
            byBucket.set(bucketKey(s.timestamp, interval), {
                date: s.timestamp,
                value: Number(s.total_market_value) || 0,
                items: Number(s.item_count) || 0,
            });
        }
        const bucketed = Array.from(byBucket.values());

        // A ฿0 snapshot of a collection that held cards is a pricing gap (the
        // snapshot ran while every card's price was missing), not a valuation;
        // plotted, it is a cliff to zero and back. Drop those when the series
        // has real values. A collection whose cards are all unpriced keeps its
        // zeros: that is its honest value.
        const hasRealValue = bucketed.some((p) => p.value > 0) || currentPortfolioValue > 0;
        const data: PortfolioHistoryPoint[] = hasRealValue
            ? bucketed.filter((p) => !(p.value === 0 && p.items > 0))
            : bucketed;

        // Fold the live value in as the final "now" point — it's the real valuation
        // this instant. Replace the last point if it lands in the current bucket so we
        // don't double-plot today; otherwise append it. Skip only when there is neither
        // history nor a current value (nothing honest to draw).
        if (currentPortfolioValue > 0 || data.length > 0) {
            const nowIso = now.toISOString();
            const nowKey = bucketKey(nowIso, interval);
            const last = data[data.length - 1];
            if (last && bucketKey(last.date, interval) === nowKey) {
                data[data.length - 1] = { date: nowIso, value: currentPortfolioValue, items: currentItemCount };
            } else {
                data.push({ date: nowIso, value: currentPortfolioValue, items: currentItemCount });
            }
        }

        return NextResponse.json({ success: true, data, range: timeRange }, {
            headers: {
                // Portfolio data is personal — private cache only. 60s is fine for a chart.
                'Cache-Control': 'private, max-age=60, stale-while-revalidate=30',
            },
        });

    } catch (error: any) {
        console.error('Portfolio history error:', error);
        return NextResponse.json(
            { error: error.message || 'Failed to fetch portfolio history' },
            { status: 500 }
        );
    }
}
