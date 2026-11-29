import { expectedCronAuth } from '@/lib/cronAuth';
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createClient } from '@supabase/supabase-js';
import { EXCHANGE_RATES } from '@/constants';
import {
    TCGPLAYER_GAMES,
    TCGPLAYER_FEED_MAX_AGE_MS,
    TCGPLAYER_LINK_PREFIX,
    chunkByLength,
    codeByProduct,
    isSameCard,
    marketByProduct,
    priceChangePoints,
    tcgcsvGroupsUrl,
    tcgcsvLastUpdatedUrl,
    tcgcsvPricesUrl,
    tcgcsvProductsUrl,
    vendorOfLinks,
    type PriorPrice,
    type TcgcsvPriceRow,
    type TcgcsvProduct,
} from '@/lib/tcgplayerPrices';

// Daily ungraded (Raw_NM) prices for English One Piece cards, from TCGplayer's
// market price. lib/tcgplayerPrices.ts says why this one game does not take its
// ungraded price from PriceCharting, and what was measured.
//
// One run:
//   1. reads tcgcsv.com's whole feed for the game (products and prices of each
//      set, about 180 requests);
//   2. walks every card of the game that has a `tcgplayer_id`, mapped to
//      PriceCharting or not, and writes its Raw_NM row from the market price of
//      exactly that product, once the product's card code is seen to equal the
//      card's own (isSameCard);
//   3. writes a price_snapshots change point when the price moved, the old value
//      included, the same rule as the PriceCharting cron.
//
// A card TCGplayer has no market price for is not touched: PriceCharting keeps
// pricing it. The PriceCharting cron in turn leaves a row this run wrote alone
// for three days (isOwnedByTcgplayer), so the two never take turns overwriting
// each other, and if the mirror dies PriceCharting takes the rows back.
//
// Scheduled at 21:10 UTC: tcgcsv republishes around 20:00 UTC.
//
// Auth: Vercel Cron `Authorization: Bearer ${CRON_SECRET}`.

export const runtime = 'nodejs';
export const maxDuration = 300;

const TIME_BUDGET_MS = 240_000;
const FETCH_TIMEOUT_MS = 15_000;
// The mirror is a volunteer's server; six lanes finishes 90 sets in a few
// seconds without leaning on it.
const FEED_CONCURRENCY = 6;
const CARD_PAGE = 1000;
const UPSERT_BATCH = 1000;
const THB_PER_USD = 1 / (EXCHANGE_RATES['USD'] || 0.028);
// Sent to the mirror. No contact details: it asks for none.
const FEED_HEADERS = { 'user-agent': 'card-price-sync/1.0', accept: 'application/json' };

/** Every tcgcsv list endpoint answers `{ results: [...] }`. */
async function fetchResults<T>(url: string): Promise<T[]> {
    const res = await fetch(url, { headers: FEED_HEADERS, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), cache: 'no-store' });
    if (!res.ok) throw new Error(`${res.status} ${url}`);
    const body = (await res.json()) as { results?: T[] } | null;
    return Array.isArray(body?.results) ? body.results : [];
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function GET(request: NextRequest) {
    if (request.headers.get('authorization') !== expectedCronAuth()) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const game = request.nextUrl.searchParams.get('game') || '';
    const config = TCGPLAYER_GAMES[game];
    if (!config) {
        return NextResponse.json({ error: `unknown game: ${game || '(none)'}` }, { status: 400 });
    }

    const started = Date.now();
    const overBudget = () => Date.now() - started > TIME_BUDGET_MS;
    const fail = (reason: string, extra: Record<string, unknown> = {}) => {
        // Nothing was written, so every row keeps the price it has; PriceCharting
        // takes them back if this goes on for three days. Worth a look before then.
        Sentry.captureMessage(`tcgplayer-prices ${game}: ${reason}`, { level: 'warning' });
        return NextResponse.json({ ok: false, game, reason, ...extra, tookMs: Date.now() - started }, { status: 502 });
    };

    // --- The feed --------------------------------------------------------------
    let feedUpdatedAt: string | null = null;
    try {
        const res = await fetch(tcgcsvLastUpdatedUrl(), { headers: FEED_HEADERS, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), cache: 'no-store' });
        const text = res.ok ? (await res.text()).trim() : '';
        // "2026-11-28T20:04:19+0000": Date.parse wants the offset with a colon.
        const at = Date.parse(text.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
        if (Number.isFinite(at)) feedUpdatedAt = new Date(at).toISOString();
    } catch {
        // Judged just below: an unreadable timestamp is treated as a stale feed.
    }
    if (!feedUpdatedAt) return fail('could not read the feed timestamp');
    if (Date.now() - Date.parse(feedUpdatedAt) > TCGPLAYER_FEED_MAX_AGE_MS) {
        return fail('the feed has stopped updating', { feedUpdatedAt });
    }

    let groups: Array<{ groupId: number }> = [];
    try {
        groups = (await fetchResults<{ groupId: number }>(tcgcsvGroupsUrl(config.category))).filter((g) => g?.groupId != null);
    } catch (e) {
        return fail(`set list: ${messageOf(e)}`);
    }

    const priceRows: TcgcsvPriceRow[] = [];
    const productRows: TcgcsvProduct[] = [];
    const failedGroups: number[] = [];
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(FEED_CONCURRENCY, groups.length) }, async () => {
        while (!overBudget()) {
            const group = groups[cursor++];
            if (!group) return;
            try {
                // Both or neither: a set's prices are no use without the card
                // codes that say which card each product is.
                const [prices, products] = await Promise.all([
                    fetchResults<TcgcsvPriceRow>(tcgcsvPricesUrl(config.category, group.groupId)),
                    fetchResults<TcgcsvProduct>(tcgcsvProductsUrl(config.category, group.groupId)),
                ]);
                for (const row of prices) priceRows.push(row);
                for (const row of products) productRows.push(row);
            } catch {
                // Its cards are simply not written today and stay TCGplayer's for
                // three days; the floor below catches a feed that is mostly gone.
                failedGroups.push(group.groupId);
            }
        }
    }));
    const market = marketByProduct(priceRows);
    const productCode = codeByProduct(productRows);
    if (market.size < config.minPricedProducts) {
        return fail('the feed came back short', { pricedProducts: market.size, groups: groups.length, failedGroups: failedGroups.length });
    }

    // --- The cards -------------------------------------------------------------
    const supabase = createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!,
    );
    // market_values keys Japanese rows as 'jp'; every other language as itself.
    const marketLanguage = config.language === 'ja' ? 'jp' : config.language;
    const errors: string[] = [];
    let cards = 0, written = 0, moved = 0, snapshotPoints = 0, noMarketPrice = 0;
    // Cards whose product is some other card (isSameCard), with a few ids so the
    // catalog can be corrected.
    let wrongProduct = 0;
    const wrongProductSample: string[] = [];
    let complete = false;
    let lastId: string | null = null;

    try {
        while (!overBudget()) {
            // Id cursor, not OFFSET: nothing this loop writes changes which cards
            // match, but a cursor also stays correct if an ingest lands mid-run.
            let query = supabase
                .from('pokemon_cards')
                // The card's own code ("OP18-096"); raw_data is small for this game.
                .select('id, tcgplayer_id, code:raw_data->>card_set_id')
                .eq('game', game)
                .eq('language', config.language)
                .not('tcgplayer_id', 'is', null)
                .order('id', { ascending: true })
                .limit(CARD_PAGE);
            if (lastId) query = query.gt('id', lastId);
            const { data: page, error: pageErr } = await query;
            if (pageErr) throw pageErr;
            if (!page?.length) { complete = true; break; }
            lastId = page[page.length - 1].id;
            cards += page.length;

            const priced: Array<{ id: string; productId: string; usd: number }> = [];
            for (const c of page as Array<{ id: string; tcgplayer_id: string | number; code: string | null }>) {
                const productId = String(c.tcgplayer_id);
                const usd = market.get(productId);
                if (usd == null) { noMarketPrice++; continue; }
                if (!isSameCard(c.code, productCode.get(productId))) {
                    wrongProduct++;
                    if (wrongProductSample.length < 20) wrongProductSample.push(`${c.id} has product ${productId} (${productCode.get(productId) || 'no code'})`);
                    continue;
                }
                priced.push({ id: c.id, productId, usd });
            }

            // The rows being replaced: whether the price moved, and who set it.
            // Throws rather than shrugs: a silent gap here would record every
            // price as a fresh change point.
            const existingByCard = new Map<string, PriorPrice & { source_links: unknown }>();
            for (const chunk of chunkByLength(priced.map((c) => c.id), 6_000, 300)) {
                const { data: existing, error: existingErr } = await supabase
                    .from('market_values')
                    .select('card_id, market_avg, currency, source, source_links, last_updated')
                    .eq('condition', 'Raw_NM')
                    .eq('language', marketLanguage)
                    .in('card_id', chunk);
                if (existingErr) throw existingErr;
                for (const row of existing || []) existingByCard.set(row.card_id, row);
            }

            const stamp = new Date().toISOString();
            const capturedOn = stamp.slice(0, 10);
            const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
            const rawRows: Array<Record<string, unknown>> = [];
            const snapshotRows: Array<Record<string, unknown>> = [];
            for (const card of priced) {
                const existing = existingByCard.get(card.id);
                // Every key on every row: supabase-js upserts a batch with the
                // union of its rows' keys and NULLs the missing ones. `game` and
                // `language` are explicit for the reason the PriceCharting cron
                // gives: both columns have defaults that would mislabel an insert.
                rawRows.push({
                    card_id: card.id, language: marketLanguage, game,
                    condition: 'Raw_NM', printing: null,
                    market_avg: card.usd, currency: 'USD',
                    source_links: [`${TCGPLAYER_LINK_PREFIX}${card.productId}`],
                    source_prices: { market_price: card.usd, source: 'tcgplayer' },
                    last_updated: stamp, last_priced_at: stamp,
                });
                const points = priceChangePoints({
                    cardId: card.id, cardLanguage: config.language, condition: 'Market',
                    newUsd: card.usd, newSource: 'tcgplayer',
                    old: existing, oldSource: vendorOfLinks(existing?.source_links),
                    capturedOn, yesterday, thbPerUsd: THB_PER_USD,
                });
                if (points.length) moved++;
                snapshotRows.push(...points);
            }

            for (let i = 0; i < rawRows.length; i += UPSERT_BATCH) {
                const { error } = await supabase.from('market_values')
                    .upsert(rawRows.slice(i, i + UPSERT_BATCH), { onConflict: 'card_id,language,condition' });
                if (error) throw error;
                written += Math.min(UPSERT_BATCH, rawRows.length - i);
            }
            // Chart points are best-effort, as in the PriceCharting cron: a failure
            // here must not stop the prices. ignoreDuplicates keeps a point the
            // price-snapshots cron already wrote for today.
            for (let i = 0; i < snapshotRows.length; i += UPSERT_BATCH) {
                const { error } = await supabase.from('price_snapshots')
                    .upsert(snapshotRows.slice(i, i + UPSERT_BATCH), {
                        onConflict: 'subject_id,language,condition,captured_on',
                        ignoreDuplicates: true,
                    });
                if (error) {
                    if (errors.length < 10) errors.push(`snapshots: ${error.message}`);
                    break;
                }
                snapshotPoints += Math.min(UPSERT_BATCH, snapshotRows.length - i);
            }

            if (page.length < CARD_PAGE) { complete = true; break; }
        }
    } catch (e) {
        errors.push(`cards: ${messageOf(e)}`);
    }

    const body = {
        ok: errors.length === 0 && complete,
        game,
        feedUpdatedAt,
        // Sets in the feed, sets whose prices could not be fetched, and priced
        // products across the rest.
        groups: groups.length, failedGroups: failedGroups.length, pricedProducts: market.size,
        // Cards with a TCGplayer product id; rows written; of those, prices that
        // moved (each earns chart points); cards TCGplayer has no market price for.
        cards, written, moved, snapshotPoints, noMarketPrice,
        // Cards carrying another card's product id: not written. Fix the id in
        // pokemon_cards.tcgplayer_id and the next run prices them.
        wrongProduct, wrongProductSample,
        complete,
        errors,
        tookMs: Date.now() - started,
    };
    if (!body.ok) {
        Sentry.captureMessage(`tcgplayer-prices ${game}: ${errors[0] || 'ran out of time'}`, { level: 'warning' });
        return NextResponse.json(body, { status: 500 });
    }
    return NextResponse.json(body);
}
