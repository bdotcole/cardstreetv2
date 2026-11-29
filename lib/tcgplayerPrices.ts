/**
 * TCGplayer market prices for the ungraded (Raw_NM) price of English One Piece
 * cards, read from tcgcsv.com, a public daily mirror of TCGplayer's price feed.
 *
 * WHY, when PriceCharting is the market-data vendor. A One Piece alternate art
 * shares its card code with the plain print (OP18-096 is both), and
 * PriceCharting builds a product's price from eBay sales matched to it by title.
 * Sellers list the alternate art, and the stamped release-event copy, under the
 * plain name, so those sales land on the plain card's product, which is the row
 * we price. Its page for the plain "I'll Make the Call OP18-096" showed $119.24
 * on 2026-11-29 and its sold listings read "Manga Event AA"; TCGplayer sells that
 * plain card for $0.35.
 *
 * Measured the same day over every English One Piece card with a price and a
 * TCGplayer product id: 235 of 3,417 were more than double TCGplayer's market
 * price (and more than $1 apart), 6 were under half. It is not only new sets:
 * OP-07 had 51 of 126 wrong, EB-03 40 of 66, OP-09 33 of 127, OP-18 24 of 125.
 * Nothing inside PriceCharting's data separates a polluted product from a clean
 * one (commons with a single printing are polluted by event copies we do not
 * catalog), so the fix is a source that prices each printing by itself.
 *
 * TCGplayer's `marketPrice` is built from its own completed sales of that one
 * product, and `pokemon_cards.tcgplayer_id` already names the product for 3,428
 * of the 4,522 English rows, so no name matching is involved.
 *
 * Scope, on purpose: Raw_NM of English One Piece only. PriceCharting still
 * writes every graded price, every Japanese price (TCGplayer does not sell
 * Japanese prints), and the Raw_NM of any English card TCGplayer has no market
 * price for. A Japanese plain card whose PriceCharting price is not believable
 * is shown at its English twin's price instead; that rule is further down.
 *
 * No imports: read by two cron routes and by scripts/check-tcgplayer-prices.ts.
 */

export interface TcgplayerGameConfig {
    /** TCGplayer category id, the first path segment after /tcgplayer/ on tcgcsv. */
    category: number;
    /** `pokemon_cards.language` of the rows TCGplayer prices. */
    language: string;
    /**
     * Fewest priced products a whole feed may hold. One Piece held 7,605 on
     * 2026-11-29; a feed far under that is a partial download, and writing from
     * it would leave most cards to lapse back to PriceCharting.
     */
    minPricedProducts: number;
}

export const TCGPLAYER_GAMES: Record<string, TcgplayerGameConfig> = {
    onepiece: { category: 68, language: 'en', minPricedProducts: 4000 },
};

const TCGCSV_BASE = 'https://tcgcsv.com';

export const tcgcsvLastUpdatedUrl = () => `${TCGCSV_BASE}/last-updated.txt`;
export const tcgcsvGroupsUrl = (category: number) => `${TCGCSV_BASE}/tcgplayer/${category}/groups`;
export const tcgcsvPricesUrl = (category: number, groupId: number | string) =>
    `${TCGCSV_BASE}/tcgplayer/${category}/${groupId}/prices`;
export const tcgcsvProductsUrl = (category: number, groupId: number | string) =>
    `${TCGCSV_BASE}/tcgplayer/${category}/${groupId}/products`;

/** Marks a Raw_NM row as written from TCGplayer: `source_links: ['tcgplayer:<productId>']`. */
export const TCGPLAYER_LINK_PREFIX = 'tcgplayer:';

/**
 * How long a TCGplayer-written Raw_NM row stays TCGplayer's. Inside this window
 * the PriceCharting cron leaves the row alone; past it (the mirror is down, the
 * product lost its market price) PriceCharting writes it again, so a card never
 * freezes on a dead source. Three days rides out a missed daily run or two.
 */
export const TCGPLAYER_OWNERSHIP_MS = 3 * 86_400_000;

/**
 * The feed's own timestamp may be this old and still be written from. Older
 * than this the mirror has stopped updating; writing its numbers again would
 * re-stamp stale prices as fresh every day and hold PriceCharting off forever.
 */
export const TCGPLAYER_FEED_MAX_AGE_MS = 3 * 86_400_000;

export interface TcgcsvPriceRow {
    productId: number | string;
    subTypeName?: string | null;
    marketPrice?: number | null;
}

function usd(n: unknown): number | null {
    const v = typeof n === 'string' ? parseFloat(n) : (n as number);
    if (!Number.isFinite(v) || (v as number) <= 0) return null;
    return Math.round((v as number) * 100) / 100;
}

/**
 * productId -> market price in USD.
 *
 * `marketPrice` only: it is TCGplayer's sales-based figure. `lowPrice` and
 * `midPrice` are asking prices, and an asking price never sets a market price
 * here. A product with no recent sale has no market price and is left out, which
 * leaves that card to PriceCharting.
 *
 * 91 of 7,755 One Piece products carry both a Normal and a Foil price (old
 * starter-deck cards, a few cents apart). Normal wins: it is the plain copy.
 */
export function marketByProduct(rows: TcgcsvPriceRow[]): Map<string, number> {
    const out = new Map<string, number>();
    const fromNormal = new Set<string>();
    for (const row of rows || []) {
        if (row?.productId == null) continue;
        const price = usd(row.marketPrice);
        if (price == null) continue;
        const id = String(row.productId);
        const isNormal = (row.subTypeName || '').trim().toLowerCase() === 'normal';
        if (!out.has(id) || (isNormal && !fromNormal.has(id))) {
            out.set(id, price);
            if (isNormal) fromNormal.add(id);
        }
    }
    return out;
}

export interface TcgcsvProduct {
    productId: number | string;
    extendedData?: Array<{ name?: string | null; value?: string | null }> | null;
}

/** "OP18-096", "op18-096" and "OP18 096" are one code. */
export function normalizeCardCode(code: string | null | undefined): string {
    return (code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** productId -> the card code TCGplayer prints on that product (its `Number`). */
export function codeByProduct(products: TcgcsvProduct[]): Map<string, string> {
    const out = new Map<string, string>();
    for (const product of products || []) {
        if (product?.productId == null) continue;
        const number = (product.extendedData || []).find((e) => e?.name === 'Number')?.value;
        const code = normalizeCardCode(number);
        if (code) out.set(String(product.productId), code);
    }
    return out;
}

/**
 * Whether a TCGplayer product is the card our row is: the two card codes must
 * be equal, and both must be known.
 *
 * The product id is the whole basis of a price here, so it is checked on every
 * write. On 2026-11-29 five of 3,428 rows carried another card's product id
 * (same number, different set code): the OP-08 treasure-rare Luffy, OP07-109,
 * held the id of Mont Blanc Noland, OP08-109, and had shown $0.11 for a $120
 * card since the vendor before this one. A row that fails is not written, and
 * the run reports it.
 */
export function isSameCard(ourCode: string | null | undefined, productCode: string | null | undefined): boolean {
    const ours = normalizeCardCode(ourCode);
    return ours.length > 0 && ours === normalizeCardCode(productCode);
}

function linksText(sourceLinks: unknown): string {
    if (sourceLinks == null) return '';
    try {
        return typeof sourceLinks === 'string' ? sourceLinks : JSON.stringify(sourceLinks);
    } catch {
        return '';
    }
}

/** Whether a market_values row was last written from TCGplayer. */
export function isTcgplayerRow(sourceLinks: unknown): boolean {
    return linksText(sourceLinks).includes(TCGPLAYER_LINK_PREFIX);
}

/**
 * Whether the PriceCharting cron must leave this Raw_NM row alone: TCGplayer
 * wrote it, recently. `lastUpdatedMs` is the row's `last_updated` as epoch ms.
 */
export function isOwnedByTcgplayer(sourceLinks: unknown, lastUpdatedMs: number, nowMs: number): boolean {
    if (!isTcgplayerRow(sourceLinks)) return false;
    if (!Number.isFinite(lastUpdatedMs) || lastUpdatedMs <= 0) return false;
    return nowMs - lastUpdatedMs < TCGPLAYER_OWNERSHIP_MS;
}

// --- Japanese prints: the English twin as a stand-in --------------------------------
//
// Japanese One Piece rows have the same fault and no second source: TCGplayer
// does not sell Japanese prints. On 2026-11-29, 361 of the 2,450 Japanese rows
// priced as the plain print stood more than five times above the same card in
// the same English set ("Zehahahahaha" OP16-116: $115.69 against $0.13; they
// showed $2,513 in all against about $100).
//
// So a Japanese plain card whose PriceCharting price is not believable beside
// its English twin is shown at the twin's price until PriceCharting's figure
// comes back inside the band (founder, 2026-11-29). It is an estimate, and it is
// recorded as one: `source_links: ['english-twin:<card id>']`, chart points
// `source = 'english_twin'`, PriceCharting's own figure kept in `source_prices`.
//
// Why the twin's price and not a share of it: over the 319 believable pairs
// where both prints cost $1 or more, the Japanese price was a median 0.94 of the
// English one (a quarter of them under 0.46, a quarter over 1.61, a tenth over
// 2.5). The band is five times: double what only a tenth of real pairs exceed.
//
// What the rule deliberately leaves alone:
//   - a row PriceCharting prices as a special printing ([SP], [Alternate Art],
//     [Manga], a promo pack): its English row may be a different printing, so
//     the two are not comparable;
//   - a card whose English twin is not priced by TCGplayer right now: an
//     English price from PriceCharting may be wrong in the same way;
//   - a card with no English twin (promos, Japan-only decks, a set not yet
//     released in English).

/** A Japanese price this many times its English twin is not believed... */
export const TWIN_MAX_RATIO = 5;
/** ...when the two are also this many dollars apart (so $0.30 against $0.05 passes). */
export const TWIN_MIN_GAP_USD = 2;

/** Marks a Raw_NM row shown at its English twin's price: `['english-twin:<card id>']`. */
export const ENGLISH_TWIN_LINK_PREFIX = 'english-twin:';

/**
 * Japanese sets whose English set id is not just the same id without "-jp".
 * English OP-14 and OP-15 were catalogued together with their EB-04 reprints.
 */
const ENGLISH_SET_OF: Record<string, string> = {
    'op-op-14-jp': 'op-op14-eb04',
    'op-op-15-jp': 'op-op15-eb04',
};

/**
 * The English row that is the same card in the same set:
 * 'op-op-18-jp-op18-096' in set 'op-op-18-jp' -> 'op-op-18-op18-096'.
 * null for anything not shaped that way, which leaves the card to PriceCharting.
 */
export function englishTwinId(cardId: string | null | undefined, setId: string | null | undefined): string | null {
    if (!cardId || !setId || !/-jp$/.test(setId)) return null;
    if (!cardId.startsWith(`${setId}-`) || cardId.length <= setId.length + 1) return null;
    const englishSet = ENGLISH_SET_OF[setId] || setId.replace(/-jp$/, '');
    return `${englishSet}${cardId.slice(setId.length)}`;
}

/** Whether a PriceCharting product name is the plain print: no bracketed tag. */
export function isPlainProductName(productName: string | null | undefined): boolean {
    const name = (productName || '').trim();
    return name.length > 0 && !/\[[^\]]*\]/.test(name);
}

/** Whether a Japanese plain card's PriceCharting price is not believable beside its English twin. */
export function isImplausibleBesideTwin(japaneseUsd: number, twinUsd: number): boolean {
    if (!(japaneseUsd > 0) || !(twinUsd > 0)) return false;
    return japaneseUsd > twinUsd * TWIN_MAX_RATIO && japaneseUsd - twinUsd > TWIN_MIN_GAP_USD;
}

/** The English twin's Raw_NM row, as read from market_values. */
export interface TwinRow {
    market_avg: number | string | null;
    currency: string | null;
    source_links: unknown;
    last_updated: string | null;
}

/**
 * The price to show a Japanese card at in place of PriceCharting's: its English
 * twin's, in USD. null means PriceCharting's price stands, which is the answer
 * whenever anything about the comparison is missing or unsure.
 */
export function twinPriceFor(args: {
    /** PriceCharting's product name for the Japanese card. */
    productName: string | null | undefined;
    pricechartingUsd: number;
    twin: TwinRow | undefined;
    nowMs: number;
}): number | null {
    const { twin } = args;
    if (!twin || !isPlainProductName(args.productName)) return null;
    if (twin.currency !== 'USD') return null;
    const twinUsd = Number(twin.market_avg);
    if (!(twinUsd > 0)) return null;
    // Only an English price TCGplayer is standing behind today. One PriceCharting
    // wrote may be wrong in the same way as the Japanese one beside it.
    if (!isOwnedByTcgplayer(twin.source_links, utcMs(twin.last_updated), args.nowMs)) return null;
    if (!isImplausibleBesideTwin(args.pricechartingUsd, twinUsd)) return null;
    return Math.round(twinUsd * 100) / 100;
}

/** Which vendor wrote a Raw_NM row, for labelling the value a new price replaces. */
export function vendorOfLinks(sourceLinks: unknown): 'tcgplayer' | 'english_twin' | 'justtcg' | 'pricecharting' | 'catalog' {
    const text = linksText(sourceLinks);
    if (text.includes(ENGLISH_TWIN_LINK_PREFIX)) return 'english_twin';
    if (text.includes(TCGPLAYER_LINK_PREFIX)) return 'tcgplayer';
    if (text.includes('justtcg.com')) return 'justtcg';
    if (text.includes('pricecharting')) return 'pricecharting';
    return 'catalog';
}

/** market_values fields read back before a price is overwritten. */
export interface PriorPrice {
    market_avg: number | string | null;
    currency: string | null;
    source: string | null;
    last_updated: string | null;
}

/**
 * market_values.last_updated is `timestamp without time zone` holding UTC, so
 * the string comes back with no zone; read it as UTC, not local time.
 */
export function utcMs(ts: string | null | undefined): number {
    if (!ts) return 0;
    const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? ts : `${ts}Z`);
    return Number.isFinite(ms) ? ms : 0;
}

export interface ChangePointInput {
    cardId: string;
    /** The CARD's language ('ja'), which price_snapshots keys on. */
    cardLanguage: string;
    /** 'Market' for the ungraded headline, else the graded condition. */
    condition: string;
    newUsd: number;
    /** Vendor label of the new point: 'pricecharting' | 'tcgplayer'. */
    newSource: string;
    old: PriorPrice | undefined;
    /** Vendor label of the value being replaced. */
    oldSource: string;
    /** Today, YYYY-MM-DD (UTC). */
    capturedOn: string;
    /** Yesterday, YYYY-MM-DD (UTC). */
    yesterday: string;
    thbPerUsd: number;
}

/**
 * The price_snapshots rows a price change earns: today's new point, and the
 * value being replaced, dated when it was last set (yesterday at the latest).
 *
 * PREVIOUS PRICES ARE HISTORY, NEVER DISCARDED (founder, 2026-10-06): the chart
 * keeps the old level even when no earlier point recorded it. Both rows go in
 * with ignoreDuplicates, so a real point already stored for that day wins.
 *
 * Nothing for an unchanged price (charts forward-fill), and nothing for a
 * pinned price ('cardstreet' / 'admin'): the guard trigger keeps those, so the
 * vendor price is not what the card shows.
 */
export function priceChangePoints(input: ChangePointInput): Array<Record<string, unknown>> {
    const { old, thbPerUsd } = input;
    if (old?.source === 'cardstreet' || old?.source === 'admin') return [];
    const newThb = Math.max(1, Math.round(input.newUsd * thbPerUsd));
    const oldAvg = old?.market_avg == null ? null : Number(old.market_avg);
    const oldThb = oldAvg == null || !(oldAvg > 0) ? null
        : Math.max(1, Math.round(old?.currency === 'USD' ? oldAvg * thbPerUsd : oldAvg));
    if (oldThb === newThb) return [];
    const base = { subject_id: input.cardId, language: input.cardLanguage, condition: input.condition, is_sealed: false };
    const rows: Array<Record<string, unknown>> = [{
        ...base,
        market_thb: newThb,
        market_native: input.newUsd,
        currency: 'USD',
        source: input.newSource,
        captured_on: input.capturedOn,
    }];
    if (oldThb != null && oldAvg != null) {
        const setOn = old?.last_updated ? new Date(utcMs(old.last_updated)).toISOString().slice(0, 10) : input.yesterday;
        rows.push({
            ...base,
            market_thb: oldThb,
            market_native: old?.currency === 'USD' ? oldAvg : null,
            currency: old?.currency === 'USD' ? 'USD' : 'THB',
            source: input.oldSource,
            captured_on: setOn < input.capturedOn ? setOn : input.yesterday,
        });
    }
    return rows;
}

/**
 * Split ids into chunks bounded by TOTAL CHARACTER LENGTH, not by count.
 *
 * PostgREST puts `.in()` values in the query STRING, so the limit that actually
 * bites is URL length, and id length varies wildly by game: a Pokemon id is ~8
 * chars ("xy7-27") but an MTG id is a 41-char UUID
 * ("mtg-fbdaa29b-85ff-4a06-b27e-fcdbdfd4a3fe").
 *
 * A flat chunk of 500 is therefore safe for four games and broken for the fifth.
 * Measured 2026-08-30: 500 MTG ids build a 20,499-char list and the request dies
 * with `TypeError: fetch failed` (not a PostgREST error, a transport failure)
 * while the same 500 for Pokemon (4,609 chars) and Lorcana (6,489) succeed. That
 * is why this is length-based: any count-based cap is a guess about the longest
 * id some future catalog might use.
 */
export function chunkByLength(ids: string[], maxChars = 6_000, maxCount = 500): string[][] {
    const out: string[][] = [];
    let cur: string[] = [];
    let len = 0;
    for (const id of ids) {
        if (cur.length && (len + id.length + 1 > maxChars || cur.length >= maxCount)) {
            out.push(cur); cur = []; len = 0;
        }
        cur.push(id); len += id.length + 1;
    }
    if (cur.length) out.push(cur);
    return out;
}
