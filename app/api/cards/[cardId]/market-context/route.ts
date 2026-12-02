import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { computeMarketThb, pickDisplayMarketValue } from '@/lib/cardMapper';
import { describePriceSource, type MarketContext, type RecentSale } from '@/lib/marketContext';

// What stands behind one card's market price: where the number comes from, what
// the card has sold for on Cardstreet, and the cheapest listing of it (see
// lib/marketContext.ts for why). Public and read-only: prices, conditions and
// dates only, never who bought or sold.
//
// Service role because market_value_sales has RLS on and no policies.

export const runtime = 'nodejs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SALES_SHOWN = 5;
// Read a few more than are shown: staff sales are dropped after the read.
const SALES_READ = 20;

export async function GET(request: NextRequest, props: { params: Promise<{ cardId: string }> }) {
    const { cardId } = await props.params;
    if (!cardId || cardId.length > 120) {
        return NextResponse.json({ error: 'Missing cardId' }, { status: 400 });
    }
    // The caller's own shop, left out of the lowest listing: a seller repricing a
    // card wants the cheapest listing that is not theirs. Seller ids are public
    // (every shop page carries one), so this is a plain filter, not a credential.
    const excludeSellerRaw = request.nextUrl.searchParams.get('excludeSeller') || '';
    const excludeSeller = UUID_RE.test(excludeSellerRaw) ? excludeSellerRaw : null;

    const admin = createAdminClient();
    const empty: MarketContext = { marketThb: 0, priceSource: { kind: 'none', saleCount: 0 }, recentSales: [], lowestListing: null };

    try {
        const [cardRes, salesRes, listingsRes] = await Promise.all([
            admin
                .from('pokemon_cards')
                .select('id, language, tcgplayer:raw_data->tcgplayer, market_values(condition, language, market_avg, currency, last_updated, source, source_prices, source_links, internal_sale_count)')
                .eq('id', cardId)
                .maybeSingle(),
            admin
                .from('market_value_sales')
                .select('order_id, condition, sale_amount_thb, sold_at')
                .eq('card_id', cardId)
                .eq('is_sealed', false)
                .order('sold_at', { ascending: false })
                .limit(SALES_READ),
            admin
                .from('listings')
                .select('seller_id, price, condition')
                .eq('card_id', cardId)
                .eq('status', 'active')
                // "not true" rather than "false": an old row with no graded flag is ungraded.
                .not('is_graded', 'is', true)
                .order('price', { ascending: true })
                .limit(200),
        ]);

        // supabase-js returns a failed read, it does not throw one. Unchecked, a
        // failed card or listings read answered 200 "no price, no other listings"
        // and was cached for a minute: the reprice editor then hid its Market
        // button and told the seller nobody else was selling the card.
        const failed = cardRes.error || salesRes.error || listingsRes.error;
        if (failed) throw new Error(`market-context read failed: ${failed.message}`);

        const card = cardRes.data as any;
        const context: MarketContext = { ...empty };

        if (card) {
            const { marketThb } = computeMarketThb(card);
            context.marketThb = Math.round(marketThb * 100) / 100;
            const picked = pickDisplayMarketValue(card.market_values, card.language);
            const pickedHasPrice = !!picked && Number(picked.market_avg) > 0;
            context.priceSource = describePriceSource(pickedHasPrice ? picked : null, context.marketThb > 0);
        }

        const sales = (salesRes.data || []) as Array<{ order_id: string; condition: string; sale_amount_thb: number; sold_at: string }>;
        if (sales.length) {
            // A sale by a staff account is a seed listing (priced from ฿1 to put
            // stock on the shelf), not a market price: never show it as one.
            const staffOrders = await staffSoldOrderIds(admin, sales.map((s) => s.order_id));
            const shown: RecentSale[] = [];
            for (const s of sales) {
                if (staffOrders.has(s.order_id)) continue;
                const priceThb = Number(s.sale_amount_thb);
                if (!(priceThb > 0)) continue;
                shown.push({ priceThb, condition: s.condition, soldAt: s.sold_at });
                if (shown.length >= SALES_SHOWN) break;
            }
            context.recentSales = shown;
        }

        const listings = ((listingsRes.data || []) as Array<{ seller_id: string; price: number; condition: string }>)
            .filter((l) => !excludeSeller || l.seller_id !== excludeSeller);
        if (listings.length) {
            context.lowestListing = {
                priceThb: Number(listings[0].price),
                condition: listings[0].condition || 'Near Mint',
                count: listings.length,
            };
        }

        return NextResponse.json(context, {
            headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300' },
        });
    } catch (error) {
        console.error('[market-context] failed:', error);
        // The page works without this panel. A failure must read as "unknown",
        // not as "this card has no price": callers fall back on a non-2xx.
        return NextResponse.json(empty, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }
}

/**
 * Of these orders, the ones sold by a staff (admin) account. A failed lookup
 * throws (the route then answers 503): guessing "none" would show a seed sale
 * at ฿1 as what the card sells for.
 */
async function staffSoldOrderIds(admin: ReturnType<typeof createAdminClient>, orderIds: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    const ids = Array.from(new Set(orderIds.filter(Boolean)));
    if (!ids.length) return out;
    const { data: orders, error: ordersError } = await admin.from('orders').select('id, seller_id').in('id', ids);
    if (ordersError) throw new Error(`market-context orders read failed: ${ordersError.message}`);
    const sellerIds = Array.from(new Set((orders || []).map((o: any) => o.seller_id).filter(Boolean)));
    if (!sellerIds.length) return out;
    const { data: staff, error: staffError } = await admin.from('profiles').select('id').in('id', sellerIds).eq('role', 'admin');
    if (staffError) throw new Error(`market-context staff read failed: ${staffError.message}`);
    const staffIds = new Set((staff || []).map((p: any) => p.id));
    for (const o of orders || []) {
        if (staffIds.has((o as any).seller_id)) out.add((o as any).id);
    }
    return out;
}
