/**
 * Offline check of the marketplace grid's page cache and tile grouping
 * (lib/marketplaceFeed.ts, lib/listingSiblings.ts). No network, no database.
 *
 *   npx tsx scripts/check-marketplace-feed.ts
 *
 * Must pass before a change to either file ships.
 */
import { createMarketplaceFeed, feedKey, withWatchCounts } from '../lib/marketplaceFeed';
import { appendSiblingListings, groupSiblingListings } from '../lib/listingSiblings';
import { markFailedResult } from '../lib/search/failedResult';
import type { ListingFilters, MarketplaceListing } from '../services/marketplaceService';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
    if (!ok) failures++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : `  (${detail})`}`);
}

function row(id: string, over: Partial<MarketplaceListing> = {}): MarketplaceListing {
    return {
        id,
        seller_id: 'seller-a',
        card_id: 'sv1-1',
        card_data: { id: 'sv1-1', name: 'Card' } as MarketplaceListing['card_data'],
        price: 100,
        condition: 'NM',
        is_graded: false,
        status: 'active',
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
        ...over,
    };
}

function harness(over: { freshMs?: number; keepMs?: number; maxEntries?: number } = {}) {
    const calls: ListingFilters[] = [];
    const countCalls: string[][] = [];
    let clock = 1_000_000;
    let nextRows: (filters: ListingFilters) => MarketplaceListing[] | Promise<MarketplaceListing[]> =
        (filters) => [row(`${filters.sort}-1`), row(`${filters.sort}-2`)];
    let counts = new Map<string, number>();
    let countsFail = false;
    const feed = createMarketplaceFeed({
        loadRows: async (filters) => {
            calls.push(filters);
            return nextRows(filters);
        },
        loadWatchCounts: async (ids) => {
            countCalls.push(ids);
            if (countsFail) throw new Error('rpc down');
            return counts;
        },
        now: () => clock,
        ...over,
    });
    return {
        feed,
        calls,
        countCalls,
        advance: (ms: number) => { clock += ms; },
        setRows: (fn: typeof nextRows) => { nextRows = fn; },
        setCounts: (m: Map<string, number>) => { counts = m; },
        failCounts: () => { countsFail = true; },
    };
}

const deals: ListingFilters = { sort: 'best_deals', kind: 'singles', limit: 40, offset: 0 };

async function main() {
    // ── Keys ────────────────────────────────────────────────────────────────
    check('key ignores field order', feedKey({ sort: 'newest', kind: 'singles' }) === feedKey({ kind: 'singles', sort: 'newest' }));
    check('key ignores unset and empty fields',
        feedKey({ sort: 'newest', search: '', language: undefined, rarities: [] }) === feedKey({ sort: 'newest' }));
    check('key trims the search term', feedKey({ search: ' pikachu ' }) === feedKey({ search: 'pikachu' }));
    check('a different sort is a different key', feedKey({ sort: 'newest' }) !== feedKey({ sort: 'price_asc' }));
    check('a different page is a different key', feedKey({ sort: 'newest', offset: 0 }) !== feedKey({ sort: 'newest', offset: 40 }));
    check('offset 0 is not "no offset" dropped into another page', feedKey({ offset: 0 }) !== feedKey({ offset: 40 }));

    // ── A page is read once and then answered from memory ───────────────────
    {
        const h = harness();
        const first = await h.feed.load(deals);
        const again = await h.feed.load(deals);
        check('second load of a fresh page reads nothing', h.calls.length === 1 && again === first);
        check('peek finds it', h.feed.peek(deals)?.page === first);
        check('peek of another sort is empty', h.feed.peek({ ...deals, sort: 'newest' }) === null);
    }

    // ── Two requests for a page on its way share one read ───────────────────
    {
        const h = harness();
        let release: (rows: MarketplaceListing[]) => void = () => undefined;
        h.setRows(() => new Promise<MarketplaceListing[]>((resolve) => { release = resolve; }));
        const a = h.feed.load(deals);
        const b = h.feed.load(deals);
        const c = h.feed.revalidate(deals);
        await Promise.resolve();
        release([row('x')]);
        const [pa, pb, pc] = await Promise.all([a, b, c]);
        check('a read ahead and a tap share one request', h.calls.length === 1 && pa === pb && pb === pc);
    }

    // ── Freshness, keep window, revalidate ──────────────────────────────────
    {
        const h = harness({ freshMs: 1000, keepMs: 5000 });
        const first = await h.feed.load(deals);
        h.advance(1500);
        check('past fresh: still shown by peek', h.feed.peek(deals)?.page === first && h.feed.peek(deals)?.ageMs === 1500);
        const second = await h.feed.load(deals);
        check('past fresh: load reads again', h.calls.length === 2 && second !== first);
        const third = await h.feed.revalidate(deals);
        check('revalidate reads even a fresh page', h.calls.length === 3 && third !== second);
        check('the newer read replaces the kept page', h.feed.peek(deals)?.page === third);
        h.advance(6000);
        check('past keep: peek is empty', h.feed.peek(deals) === null);
    }

    // ── A failed read is returned, marked, and not kept ─────────────────────
    {
        const h = harness();
        h.setRows(() => markFailedResult([] as MarketplaceListing[]));
        const page = await h.feed.load(deals);
        check('failed read is marked', page.failed && page.rows.length === 0);
        check('failed read is not kept', h.feed.peek(deals) === null);
        h.setRows(() => { throw new Error('network'); });
        const thrown = await h.feed.load(deals);
        check('a throwing loader is a failed page, not a rejection', thrown.failed);
        h.setRows(() => [row('ok')]);
        const good = await h.feed.load(deals);
        check('the next load after a failure reads again', !good.failed && good.rows.length === 1);
    }

    // ── A failed revalidation keeps the page already shown ──────────────────
    {
        const h = harness();
        const first = await h.feed.load(deals);
        h.setRows(() => markFailedResult([] as MarketplaceListing[]));
        const retry = await h.feed.revalidate(deals);
        check('failed revalidation leaves the kept page', retry.failed && h.feed.peek(deals)?.page === first);
    }

    // ── Watcher counts follow the rows ──────────────────────────────────────
    {
        const h = harness();
        h.setRows(() => [row('a'), row('b')]);
        h.setCounts(new Map([['a', 3]]));
        const page = await h.feed.load(deals);
        const counts = await page.watchCounts;
        check('every row of the page has a count', counts.get('a') === 3 && counts.get('b') === 0 && counts.size === 2);
        check('the kept rows carry the counts for the next show', page.rows[0].watch_count === 3 && page.rows[1].watch_count === 0);
        check('counts are read once per page', h.countCalls.length === 1);

        const empty = harness();
        empty.setRows(() => []);
        const none = await empty.feed.load(deals);
        check('no rows: no count request', (await none.watchCounts).size === 0 && empty.countCalls.length === 0);

        const down = harness();
        down.failCounts();
        const page2 = await down.feed.load(deals);
        const zeroes = await page2.watchCounts;
        check('a failed count read is zeroes, not a rejection', zeroes.size === 2 && [...zeroes.values()].every((n) => n === 0));
    }

    // ── The cache is bounded ────────────────────────────────────────────────
    {
        const h = harness({ maxEntries: 3 });
        for (const offset of [0, 40, 80, 120]) await h.feed.load({ ...deals, offset });
        check('oldest page is dropped past the cap', h.feed.peek({ ...deals, offset: 0 }) === null
            && h.feed.peek({ ...deals, offset: 120 }) !== null);
        h.feed.clear();
        check('clear empties it', h.feed.peek({ ...deals, offset: 120 }) === null);
    }

    // ── withWatchCounts redraws only what moved ─────────────────────────────
    {
        const tiles = [row('a'), row('b', { watch_count: 2 }), row('c')];
        const same = withWatchCounts(tiles, new Map([['a', 0], ['b', 2]]));
        check('nothing moved: the same list comes back', same === tiles);
        const moved = withWatchCounts(tiles, new Map([['a', 1], ['b', 2]]));
        check('a moved count gets a new tile object', moved !== tiles && moved[0] !== tiles[0] && moved[0].watch_count === 1);
        check('untouched tiles keep their object', moved[1] === tiles[1] && moved[2] === tiles[2]);
        check('a tile outside the page is left alone', moved[2].watch_count === undefined);
    }

    // ── Appending a page equals regrouping, and keeps untouched tiles ────────
    {
        const pageOne = [
            row('1'), row('2'), row('3', { price: 250 }),
            row('4', { seller_id: 'seller-b' }), row('5', { card_id: 'sv1-2' }),
        ];
        const pageTwo = [
            row('6'), row('7', { price: 250 }), row('8', { card_id: 'sv1-9' }),
            row('2'), // already rendered: an offset page shifted by a new listing
            row('9', { seller_id: 'seller-b', is_graded: true, grading_company: 'PSA', grade: 10 }),
        ];
        const grouped = groupSiblingListings(pageOne);
        const appended = appendSiblingListings(grouped, pageTwo);
        const regrouped = groupSiblingListings([...grouped, ...pageTwo]);
        const shape = (list: MarketplaceListing[]) => JSON.stringify(list.map((l) => [l.id, l.units, l.siblingIds]));
        check('append gives the same tiles as regrouping', shape(appended) === shape(regrouped), `${shape(appended)} vs ${shape(regrouped)}`);
        check('a tile that gained a copy is a new object', appended[0] !== grouped[0] && appended[0].units === 3);
        check('a tile that gained nothing keeps its object', appended[2] === grouped[2] && appended[3] === grouped[3]);
        check('the input list is not edited', grouped[0].units === 2 && grouped.length === 4);
        check('a row already on screen is not counted twice', appended[0].siblingIds?.filter((id) => id === '2').length === 1);

        // Random pages that overlap (ids 20-39 are in both ranges, as when an
        // offset page shifts): append must always agree with regroup. What a
        // listing is follows from its id, as it does in the table.
        let seed = 7;
        const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
        const listing = (n: number) => row(String(n), {
            seller_id: `s${n % 3}`, card_id: `c${n % 4}`, price: [50, 100][n % 2],
        });
        let agree = true;
        for (let round = 0; round < 200 && agree; round++) {
            const make = (from: number) => dedupe(Array.from({ length: 14 }, () => listing(from + rand(40))));
            const a = groupSiblingListings(make(0));
            const b = make(20);
            agree = shape(appendSiblingListings(a, b)) === shape(groupSiblingListings([...a, ...b]));
        }
        check('append agrees with regroup over 200 random pages', agree);
    }

    console.log(failures === 0 ? '\nAll marketplace feed checks passed.' : `\n${failures} check(s) FAILED.`);
    process.exit(failures === 0 ? 0 : 1);
}

/** One row per id, as a real page has. */
function dedupe(rows: MarketplaceListing[]): MarketplaceListing[] {
    const seen = new Set<string>();
    return rows.filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
}

void main();
