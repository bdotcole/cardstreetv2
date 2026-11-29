import 'server-only';
import { unstable_cache } from 'next/cache';
import { createClient as createPlainClient } from '@supabase/supabase-js';
import { sentryFetch } from '@/lib/supabase/sentryFetch';
import { mapSupabaseCardToInternal } from '@/lib/cardMapper';

/**
 * The price list on a game landing page: for each language the game is printed
 * in, the highest-priced cards of its newest set.
 *
 * WHY. /pokemon ranks for "เช็คราคาการ์ดโปเกม่อน" (check Pokémon card prices) and
 * held Google's top 3 for it on and off until 2026-11-03, yet the page showed
 * no price at all: 0 baht figures and 0 card links in 8,700 characters that
 * said "check price" 14 times. Every rival on the first results page shows
 * prices, and Google had started showing one of our own set pages (110 prices)
 * for the query instead. This puts real prices, and links to the card pages
 * behind them, in the server HTML of the page that is meant to answer it.
 */

export interface LandingPriceRow {
    id: string;
    name: string;
    /** English name of a Thai or Japanese print; '' when `name` is already it. */
    englishName: string;
    /** Collector number as the card page prints it, "012/204". */
    number: string;
    rarity: string;
    imageSmall: string | null;
    /** Market price in THB. Always > 0: unpriced cards are never listed. */
    marketPrice: number;
}

export interface LandingPriceBlock {
    setId: string;
    setName: string;
    /** Catalog language code: 'th' | 'ja' | 'en'. */
    language: string;
    /** Newest price timestamp among the rows shown (ISO), null when none has one. */
    updatedAt: string | null;
    rows: LandingPriceRow[];
}

const ROWS_PER_BLOCK = 8;

/**
 * A set needs this many priced cards before its "highest-priced" list means
 * anything. Without the floor the newest set is often the wrong one to show:
 * a 24-card deck, or a set priced days after release (One Piece OP-18 in
 * Japanese had 31 of 125 cards priced on 2026-11-29, so its real chase cards
 * were missing and a "top 8" would have been the top of the wrong 31).
 */
const MIN_PRICED = 60;

/** Sets tried per language, newest first, before the language is left out. */
const CANDIDATES_PER_LANGUAGE = 4;

const DAY_MS = 86_400_000;

/** Thai first: this is a Thai marketplace and Thai prints are what its users collect. */
const LANGUAGE_ORDER = ['th', 'ja', 'en'];

/**
 * Prices move once a day (the PriceCharting cron), so an hour-old list is
 * current. The landings are among the most crawled pages on the site; without
 * the cache every crawler hit would read several whole sets.
 */
const TTL_SECONDS = 3600;

// `game` is projected so the mapper does not fall back to Pokémon rules for
// another game's set. No `raw_data->tcgplayer`: every priced card has a
// market_values row (scripts/price-en-from-rawdata.mjs), and the slice would
// de-toast the raw_data blob of every card in the set. Always project
// `currency` with `market_avg`.
const CARD_COLUMNS =
    'id, name, english_name, set_id, number, rarity, image_small, image_large, language, game, pokemon_sets(name, printed_total, total), market_values(condition, language, market_avg, currency, last_updated)';

interface SetCandidate {
    id: string;
    language: string;
    printed_total: number | null;
    total: number | null;
    release_date: string | null;
}

export interface LandingPriceOptions {
    /**
     * Leave a set out until it has been on sale this many days (0 = no wait).
     *
     * For games whose alternate arts share a card code with the plain print
     * (One Piece: OP18-096 is both a 13 baht card and a 7,300 baht alternate
     * art). PriceCharting files a new set's alternate-art sales under the plain
     * card until it separates the two, and the plain card is the row we price.
     * Measured against TCGplayer on 2026-11-29: English OP-18, 9 days on sale,
     * had 24 of 125 prices more than double the real one, two of them in its
     * top eight ("I'll Make the Call" at $119 for a $0.35 card). EB-05 at 30
     * days had 6 of 70 off, none in its top eight; OP-17 at 93 days had none.
     *
     * English One Piece has been priced from TCGplayer since that day
     * (lib/tcgplayerPrices.ts), which ends the fault for the English list. The
     * wait stays for the Japanese list: a Japanese print is only checked against
     * its English twin, and a new Japanese set usually has no English twin yet.
     */
    settleDays?: number;
}

const loadLandingPrices = unstable_cache(
    async (gameId: string, settleDays: number): Promise<LandingPriceBlock[]> => {
        // Cookie-less: a cross-request cache cannot read cookies, and the catalog
        // reads the same for every visitor. Same client as the card page's
        // sibling window (lib/desktopCardData.ts).
        const supabase = createPlainClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
            { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: sentryFetch } },
        );

        const { data: setRows, error: setError } = await supabase
            .from('pokemon_sets')
            .select('id, language, printed_total, total, release_date')
            .eq('game', gameId)
            .order('release_date', { ascending: false, nullsFirst: false })
            .order('id', { ascending: true })
            .limit(150);
        // Thrown, not swallowed, so a failed read is not kept for the hour.
        if (setError) throw new Error(`landing prices (${gameId}) sets: ${setError.message}`);

        const sets = (setRows || []) as SetCandidate[];
        const languages = LANGUAGE_ORDER.filter((lang) => sets.some((s) => s.language === lang));
        // Newest release date a set may carry and still count as settled. A set
        // with no date cannot be shown to be old enough, so it waits too.
        const settledBy = settleDays > 0 ? new Date(Date.now() - settleDays * DAY_MS).toISOString().slice(0, 10) : null;

        const blocks = await Promise.all(
            languages.map(async (language): Promise<LandingPriceBlock | null> => {
                const candidates = sets
                    .filter((s) => s.language === language)
                    .filter((s) => !settledBy || (!!s.release_date && s.release_date.slice(0, 10) <= settledBy))
                    // A set that declares fewer cards than the floor cannot pass
                    // it; skip it without a query. An undeclared size is tried.
                    .filter((s) => {
                        const size = s.total || s.printed_total || 0;
                        return size === 0 || size >= MIN_PRICED;
                    })
                    .slice(0, CANDIDATES_PER_LANGUAGE);

                for (const set of candidates) {
                    const { data, error } = await supabase
                        .from('pokemon_cards')
                        .select(CARD_COLUMNS)
                        // .eq, never .ilike: the b-tree index on set_id.
                        .eq('set_id', set.id)
                        .limit(1000);
                    if (error) throw new Error(`landing prices (${gameId}) cards of ${set.id}: ${error.message}`);

                    const priced = (data || [])
                        .map((row) => mapSupabaseCardToInternal(row))
                        .filter((card) => card.marketPrice > 0);
                    if (priced.length < MIN_PRICED) continue;

                    // Some catalogs carry one row per rarity of the same print
                    // (Yu-Gi-Oh); keep the dearest of each.
                    const seen = new Set<string>();
                    const top = priced
                        .sort((a, b) => b.marketPrice - a.marketPrice)
                        .filter((card) => {
                            const key = `${card.name}|${card.number}`;
                            if (seen.has(key)) return false;
                            seen.add(key);
                            return true;
                        })
                        .slice(0, ROWS_PER_BLOCK);

                    let updatedAt: string | null = null;
                    for (const card of top) {
                        const at = card.prices?.lastUpdated || null;
                        if (at && (!updatedAt || at > updatedAt)) updatedAt = at;
                    }

                    return {
                        setId: set.id,
                        // The mapper's display name (Thai aliases, English names
                        // for Japanese sets), so it matches the card pages.
                        setName: (top[0].set || '').trim() || set.id,
                        language,
                        updatedAt,
                        rows: top.map((card) => {
                            const art = card.images?.small || '';
                            return {
                                id: card.id,
                                name: card.name,
                                englishName: card.thaiName && card.thaiName !== card.name ? card.thaiName : '',
                                number: card.number,
                                rarity: String(card.rarity || ''),
                                // The mapper fills a missing image with a placeholder URL.
                                imageSmall: art && !/\/placeholder\.png$/.test(art) ? art : null,
                                marketPrice: card.marketPrice,
                            };
                        }),
                    };
                }
                return null;
            }),
        );

        return blocks.filter((b): b is LandingPriceBlock => b !== null);
    },
    ['game-landing-prices-v1'],
    { revalidate: TTL_SECONDS },
);

/**
 * Price blocks for a game landing, Thai first. Never throws: the list is an
 * addition to the page, and the page must render without it.
 */
export async function getLandingPrices(gameId: string, options: LandingPriceOptions = {}): Promise<LandingPriceBlock[]> {
    try {
        // Passed as a plain number so it is part of the cache key.
        return await loadLandingPrices(gameId, Math.max(0, Math.floor(options.settleDays || 0)));
    } catch (err) {
        console.error('[GameLanding] price list failed:', err);
        return [];
    }
}
