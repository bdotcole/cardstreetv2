// The marketplace grid's page cache (browser only).
//
// Measured 2026-12-03, when the app's marketplace felt slow and its sort pills
// laggy: the listings query itself runs in 5 ms. The wait was in how the grid
// asked. Every page was two requests end to end (the rows, then their sellers
// and watcher counts), nothing was kept, so going Deals -> New -> Deals read
// the same rows three times, and the tiles on screen stayed put until the last
// byte landed. This keeps a page for a short while, joins a second request for
// a page already on its way, and lets the grid read the other sorts ahead of
// the tap. The watcher counts ride behind the rows instead of holding them.
//
// The loaders are passed in, so the rules can be checked without a browser or
// a database: `npx tsx scripts/check-marketplace-feed.ts` (must pass).

import type { ListingFilters, MarketplaceListing } from '@/services/marketplaceService';
import { isFailedResult } from '@/lib/search/failedResult';

export interface FeedPage {
    /**
     * The rows as the service returned them: ungrouped, sellers attached. They
     * belong to the cache. A caller copies what it keeps (groupSiblingListings
     * does) and never edits them.
     */
    rows: MarketplaceListing[];
    /** The read failed. `rows` is empty and the page was not kept. */
    failed: boolean;
    /**
     * Watchers for every row of this page, by listing id (0 when nobody
     * watches). Arrives after the rows and never rejects; a failed read is
     * all zeroes, the same "no number on the tile" a count of zero draws.
     */
    watchCounts: Promise<Map<string, number>>;
}

export interface FeedDeps {
    loadRows: (filters: ListingFilters) => Promise<MarketplaceListing[]>;
    loadWatchCounts: (listingIds: string[]) => Promise<Map<string, number>>;
    now?: () => number;
    /** How long a page answers a request by itself. */
    freshMs?: number;
    /** How long a page may still be shown while a newer read is fetched. */
    keepMs?: number;
    maxEntries?: number;
}

export interface CachedFeedPage {
    page: FeedPage;
    ageMs: number;
}

export interface MarketplaceFeed {
    /** The kept page for these filters, however it was read, or null. Synchronous. */
    peek(filters: ListingFilters): CachedFeedPage | null;
    /** A page no older than `freshMs`: from memory, from a read already under way, or read now. */
    load(filters: ListingFilters): Promise<FeedPage>;
    /** Reads the page again whatever is kept (joining a read already under way). */
    revalidate(filters: ListingFilters): Promise<FeedPage>;
    clear(): void;
}

/** Sort pills stay answered from memory for this long. */
export const FEED_FRESH_MS = 45_000;
const FEED_KEEP_MS = 5 * 60_000;
// Four sorts of a couple of filter sets, plus the pages scrolled through.
const FEED_MAX_ENTRIES = 32;

/** One key per distinct question. Unset, empty and default-order fields do not make a new one. */
export function feedKey(filters: ListingFilters): string {
    const entries = Object.entries(filters)
        .filter(([, value]) => value !== undefined && value !== null && value !== ''
            && !(Array.isArray(value) && value.length === 0))
        .map(([name, value]) => [name, typeof value === 'string' ? value.trim() : value] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return JSON.stringify(entries);
}

export function createMarketplaceFeed(deps: FeedDeps): MarketplaceFeed {
    const now = deps.now ?? Date.now;
    const freshMs = deps.freshMs ?? FEED_FRESH_MS;
    const keepMs = deps.keepMs ?? FEED_KEEP_MS;
    const maxEntries = deps.maxEntries ?? FEED_MAX_ENTRIES;
    const kept = new Map<string, { page: FeedPage; at: number }>();
    const underWay = new Map<string, Promise<FeedPage>>();

    const read = (key: string, filters: ListingFilters): Promise<FeedPage> => {
        const request = (async (): Promise<FeedPage> => {
            let rows: MarketplaceListing[] = [];
            let failed = false;
            try {
                rows = await deps.loadRows(filters);
                failed = isFailedResult(rows);
            } catch {
                failed = true;
            }

            const ids = rows.map((row) => row.id);
            const watchCounts: Promise<Map<string, number>> = (ids.length
                ? deps.loadWatchCounts(ids).catch(() => new Map<string, number>())
                : Promise.resolve(new Map<string, number>())
            ).then((counts) => {
                const all = new Map<string, number>();
                for (const row of rows) {
                    const watchers = counts.get(row.id) ?? 0;
                    all.set(row.id, watchers);
                    // The kept rows carry the count from here on, so the next
                    // time this page is shown the tiles draw with it.
                    row.watch_count = watchers;
                }
                return all;
            });

            const page: FeedPage = { rows, failed, watchCounts };
            if (!failed) {
                // Re-inserted so the map's order stays oldest read first.
                kept.delete(key);
                kept.set(key, { page, at: now() });
                while (kept.size > maxEntries) {
                    const oldest = kept.keys().next().value;
                    if (oldest === undefined) break;
                    kept.delete(oldest);
                }
            }
            return page;
        })();

        underWay.set(key, request);
        void request.finally(() => {
            if (underWay.get(key) === request) underWay.delete(key);
        });
        return request;
    };

    const lookup = (key: string): CachedFeedPage | null => {
        const hit = kept.get(key);
        if (!hit) return null;
        const ageMs = now() - hit.at;
        if (ageMs > keepMs) {
            kept.delete(key);
            return null;
        }
        return { page: hit.page, ageMs };
    };

    return {
        peek: (filters) => lookup(feedKey(filters)),
        load(filters) {
            const key = feedKey(filters);
            const hit = lookup(key);
            if (hit && hit.ageMs <= freshMs) return Promise.resolve(hit.page);
            return underWay.get(key) ?? read(key, filters);
        },
        revalidate(filters) {
            const key = feedKey(filters);
            return underWay.get(key) ?? read(key, filters);
        },
        clear() {
            kept.clear();
        },
    };
}

/**
 * Sets the watcher counts on the tiles they belong to. A tile whose count did
 * not move keeps its object, and a list where none moved is returned as it
 * came, so nothing redraws for a page nobody is watching.
 */
export function withWatchCounts<T extends { id: string; watch_count?: number }>(
    tiles: T[],
    counts: Map<string, number>,
): T[] {
    let moved = false;
    const next = tiles.map((tile) => {
        const watchers = counts.get(tile.id);
        if (watchers === undefined || watchers === (tile.watch_count ?? 0)) return tile;
        moved = true;
        return { ...tile, watch_count: watchers };
    });
    return moved ? next : tiles;
}
