import 'server-only';
import { createAdminClient } from '@/lib/supabase/admin';
import { computeMarketThb } from '@/lib/cardMapper';
import { isCardPageIndexable, LISTING_ONLY_INDEX_GAMES } from '@/lib/cardIndexing';

// Catalog rows read per card-sitemap file. Capped at 1000 because PostgREST
// returns at most 1000 rows per query (a single .range() past that is silently
// truncated), so one file == one query keeps the code simple. A file carries
// FEWER than 1000 URLs since 2026-11-29: rows the indexing rule turns away
// (no price) are read and dropped, so the page count below is a count of rows,
// not of URLs. ~64 files, far below the sitemaps.org 50k-URL / 50MB-per-file
// and 50k-sitemap-index caps.
export const CARDS_PER_SITEMAP = 1000;

// Service-role client, deliberately. pokemon_cards is public catalog data and
// the anon key used to be enough, but the anon role runs under Supabase's 3s
// statement_timeout and both queries below cross it on a cold instance: the
// exact count right after a deploy, and the deep-offset shard pages (~2.8s with
// the price embed). The cancelled query came back as a null count / empty data
// and was published as a 1-shard index or a 404 shard (see the guards below).
// The service role's timeout is 8s. This module is `server-only`, imported by
// two route handlers, and reads ids and timestamps only, so bypassing RLS
// changes nothing about what is exposed.
function catalogClient() {
    return createAdminClient();
}

// The part of the indexing rule (lib/cardIndexing.ts) that Postgres can apply:
// the card has an image, and its game is not one whose card pages are indexable
// only while listed. Both the count and the shard query go through this, so the
// index never advertises a shard the shard query cannot fill. The price half of
// the rule needs the mapper's display-price logic and is applied per row in
// cardsForPage.
//
// `game.is.null` is kept in the OR because `NOT IN` is NULL for a NULL game and
// would silently drop such a row; the mapper reads a missing game as Pokémon.
//
// A listed card from a listing-only game IS indexable and is deliberately not
// submitted here (2 cards on 2026-11-29): finding them means a second query
// against listings on every shard. They are reached through the marketplace and
// seller pages, and lib/indexNow.ts pings the engines that take it on listing.
const LISTING_ONLY = [...LISTING_ONLY_INDEX_GAMES];
const SUBMITTABLE = (q: any) => {
    const withImage = q.not('image_small', 'is', null);
    return LISTING_ONLY.length
        ? withImage.or(`game.is.null,game.not.in.(${LISTING_ONLY.join(',')})`)
        : withImage;
};

// A sitemap that silently shrinks is worse than one that fails. Google treats a
// 200 as the truth and a 5xx as "try again later", so every query here THROWS
// on error instead of degrading: with `revalidate = 86400` on the routes, a throw
// during background revalidation keeps the last good response in the cache, and
// a throw on a cold first render returns a 500 that Google retries. The
// degrading version published a 1-shard index for a day on 2026-10-15, 10-19
// and 10-30 (Search Console read it as 1,000 pages instead of ~116k), and
// turned slow shards into 404s.
//
// 63,230 rows pass SUBMITTABLE (2026-11-29, Yu-Gi-Oh and Magic held out); a
// count below this floor is a failed query, not a smaller catalog. It was
// 50,000 while all ~131k imaged cards were submitted. Lower it only if the
// catalog is deliberately shrunk or another game joins LISTING_ONLY_INDEX_GAMES.
const SANITY_FLOOR = 40_000;

export async function countSitemapCards(): Promise<number> {
    const { count, error } = await SUBMITTABLE(
        catalogClient().from('pokemon_cards').select('id', { count: 'exact', head: true })
    );
    if (error) throw new Error(`cards-sitemap count failed: ${error.message}`);
    if (!count || count < SANITY_FLOOR) throw new Error(`cards-sitemap count implausible: ${count}`);
    return count;
}

export async function sitemapPageCount(): Promise<number> {
    return Math.ceil((await countSitemapCards()) / CARDS_PER_SITEMAP);
}

export interface SitemapCard {
    id: string;
    /** ISO timestamp, or null when we have no honest date for the card. */
    lastmod: string | null;
}

/**
 * A card page's real last-modified date.
 *
 * Two things change what the page renders: the catalog row itself
 * (pokemon_cards.updated_at) and its price (market_values.last_updated, one row
 * per condition/printing, so take the newest). The later of the two is the
 * honest answer; when neither exists we emit no <lastmod> at all rather than
 * inventing one, because per-URL lastmod is optional and a wrong date is worse
 * than none — Google ignores lastmod wholesale once it judges a site's dates
 * unreliable.
 *
 * Both inputs were checked for discrimination before this shipped (2026-08-14):
 * pokemon_cards.updated_at moved on 76 rows in 24h / 6,577 in 7d / 29,053 in 30d
 * of 104,992, and market_values.last_updated on 34,167 / 71,817 / 93,689 of
 * 453,284. A column that stamps everything on every run would be no better than
 * the fabricated timestamp this replaces.
 */
function lastmodFor(row: { updated_at?: string | null; market_values?: { last_updated: string | null }[] | null }): string | null {
    let newest = row.updated_at || null;
    for (const mv of row.market_values || []) {
        if (mv.last_updated && (!newest || mv.last_updated > newest)) newest = mv.last_updated;
    }
    return newest;
}

/**
 * One shard of card URLs. Throws on a query error.
 *
 * Returns null for a page number past the end of the catalog, which the route
 * turns into the one legitimate 404. An empty ARRAY is a different thing: a
 * real shard whose every row the indexing rule turned away. The smallest shard
 * held 224 URLs on 2026-11-29, so that is not expected, but a run of unpriced
 * sets must not turn a shard the index advertises into a 404.
 */
export async function cardsForPage(page: number): Promise<SitemapCard[] | null> {
    const from = page * CARDS_PER_SITEMAP;
    const to = from + CARDS_PER_SITEMAP - 1;
    // The embed costs ~0.3-1.7s per chunk against ~0.3s for ids alone, paid once
    // per chunk per day behind the route's revalidate. Verified 2026-08-14 to
    // return exactly the same row count as the id-only query — an embed that
    // silently dropped rows would drop URLs from the sitemap.
    //
    // The price is computed by the same function the card page uses
    // (computeMarketThb), from the same market_values columns; always project
    // `currency` with `market_avg`.
    //
    // DO NOT add `raw_data->tcgplayer` here, although the page reads it as its
    // price fallback. Postgres evaluates the select list for every row the
    // OFFSET skips, so that one column de-toasts the whole raw_data blob tens of
    // thousands of times: with it, every shard from page 28 on was cancelled at
    // the 3s anon timeout (measured 2026-11-29); without it the deepest shard
    // takes about what it did before. Nothing is lost today: no card is priced
    // from the embedded slice alone (0 of 132,684), since
    // scripts/price-en-from-rawdata.mjs writes those prices into market_values.
    // If one ever is, its page is indexable and it is merely missing from this
    // file until that script runs, which is the safe direction: a URL submitted
    // here is never one whose page says noindex.
    const { data, error } = await SUBMITTABLE(
        catalogClient()
            .from('pokemon_cards')
            .select('id, game, language, updated_at, market_values(condition, language, market_avg, currency, last_updated)')
            .order('id', { ascending: true })
    ).range(from, to);
    if (error) throw new Error(`cards-sitemap page ${page} failed: ${error.message}`);
    if (!data || data.length === 0) return null;
    return data
        .filter((r: any) =>
            isCardPageIndexable({
                game: r.game,
                hasImage: true, // SUBMITTABLE already required one
                marketPrice: computeMarketThb(r).marketThb,
                activeListings: 0, // see SUBMITTABLE: listed cards are not looked up here
            }),
        )
        .map((r: any) => ({ id: r.id, lastmod: lastmodFor(r) }));
}
