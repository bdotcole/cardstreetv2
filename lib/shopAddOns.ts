/**
 * "Add from this shop": the cards a cart under its shop's minimum is offered,
 * so the buyer can reach the minimum without leaving the cart.
 *
 * Why it exists. A shop's minimum applies to the buyer's total from that shop
 * (lib/minOrder.ts), and a shop that never set one gets 60 baht. Measured
 * 2026-11-29: 1,293 of the 2,177 active listings were priced under their own
 * shop's minimum, and 429 of the 946 listed cards had no copy that could be
 * checked out alone. The cart already said how much was missing and linked to
 * the shop page, which took the buyer away from the cart to hunt for a filler
 * card. Every one of those 1,293 listings sat in a shop with enough other
 * stock to reach its minimum, so there is always something to offer.
 *
 * Pure apart from loadShopAddOnCandidates, which is handed its fetcher (the
 * cart passes marketplaceService.getShopAddOnRows; the offline check passes a
 * fake).
 */
import type { MarketplaceListing } from '@/services/marketplaceService';

/** Rows the cart shows. */
export const SHOP_ADD_ON_LIMIT = 4;

// Asked for per query. More than are shown, because copies of one card and
// cards already in the cart are dropped after the rows come back.
const COMPLETING_ROWS = 30;
const PARTIAL_ROWS = 12;

export interface ShopAddOnQuery {
    sellerId: string;
    /** Listings priced at or above this. */
    minPrice?: number;
    /** Listings priced under this. */
    belowPrice?: number;
    /** Price order: cheapest first when true. */
    ascending: boolean;
    limit: number;
}

export type ShopAddOnFetcher = (query: ShopAddOnQuery) => Promise<MarketplaceListing[]>;

/**
 * What to show, best first.
 *
 * A card that finishes the order by itself (price at or above the shortfall)
 * comes before one that only moves toward it, and among the finishers the
 * cheapest comes first: the buyer is adding this card because of the minimum,
 * so the least extra spend is the kindest offer. When nothing finishes the
 * order alone, the dearest comes first, the biggest step toward it.
 *
 * One row per card: a shop with six copies of one common would otherwise fill
 * the strip with it. Only listing ids already in the cart are left out, never
 * the card itself, because for a shop that sells a single card in several
 * copies a second copy is the only way to the minimum.
 */
export function pickShopAddOns(
    candidates: MarketplaceListing[],
    shortfall: number,
    inCartIds: Iterable<string>,
    limit: number = SHOP_ADD_ON_LIMIT,
): MarketplaceListing[] {
    const taken = new Set(inCartIds);
    const free = candidates.filter((l) => !taken.has(l.id) && Number.isFinite(l.price) && l.price > 0);
    const finishes = free.filter((l) => l.price >= shortfall).sort((a, b) => a.price - b.price);
    const helps = free.filter((l) => l.price < shortfall).sort((a, b) => b.price - a.price);

    const picked: MarketplaceListing[] = [];
    const seenCards = new Set<string>();
    for (const listing of [...finishes, ...helps]) {
        if (picked.length >= limit) break;
        if (seenCards.has(listing.card_id)) continue;
        seenCards.add(listing.card_id);
        picked.push(listing);
    }
    return picked;
}

/**
 * The rows pickShopAddOns chooses from: the shop's cheapest listings that
 * finish the order, and, only when those do not fill the strip, its dearest
 * listings under the shortfall. One request in the usual case.
 */
export async function loadShopAddOnCandidates(
    fetchRows: ShopAddOnFetcher,
    sellerId: string,
    shortfall: number,
    inCartIds: Iterable<string>,
): Promise<MarketplaceListing[]> {
    const cart = [...inCartIds];
    const finishes = await fetchRows({ sellerId, minPrice: shortfall, ascending: true, limit: COMPLETING_ROWS });
    if (pickShopAddOns(finishes, shortfall, cart).length >= SHOP_ADD_ON_LIMIT) return finishes;
    const helps = await fetchRows({ sellerId, belowPrice: shortfall, ascending: false, limit: PARTIAL_ROWS });
    return [...finishes, ...helps];
}
