/**
 * What stands behind a card's market price, and what has actually sold.
 *
 * A card page showed one number and a chart. A seller could not tell whether the
 * number came from sales on Cardstreet or from a formula over another print, and
 * nothing anywhere showed what the card had sold for here. On 2026-12-02 a seller
 * with 328 listings read "market price ฿3" on one screen and ฿12 on another for a
 * Thai uncommon that had never sold in the app: both were 60% of the English
 * print's price on different days.
 *
 * Shared by GET /api/cards/[cardId]/market-context and the components that read
 * it. No imports, so client components can use the types and the pure helper.
 * Offline check: `npx tsx scripts/check-market-context.ts` (must pass).
 */

export type PriceSourceKind =
  /** Priced from sales on Cardstreet. */
  | 'sales'
  /** A formula over the English print's price (Thai cards, flagged Japanese One Piece). */
  | 'estimate_en'
  /** A formula over the Japanese print's price. */
  | 'estimate_ja'
  /** Some other estimate. */
  | 'estimate'
  /** An outside price guide, or a figure set by staff: shown without a label. */
  | 'market'
  /** No price. */
  | 'none';

export interface PriceSource {
  kind: PriceSourceKind;
  /** Cardstreet sales behind the price; 0 unless kind is 'sales'. */
  saleCount: number;
}

export interface RecentSale {
  priceThb: number;
  /** 'Raw_NM', 'Lightly Played', 'PSA 10' ... as market_value_sales stores it. */
  condition: string;
  soldAt: string;
}

export interface LowestListing {
  priceThb: number;
  condition: string;
  /** Ungraded active listings counted (the caller's own left out when asked). */
  count: number;
}

export interface MarketContext {
  /** Live ungraded market price in THB, from the same helper the catalog uses. */
  marketThb: number;
  priceSource: PriceSource;
  /** Newest first. Sales by staff accounts are left out. */
  recentSales: RecentSale[];
  /** Cheapest ungraded active listing, the caller's own shop left out when asked. */
  lowestListing: LowestListing | null;
}

interface MarketValueRowLike {
  source?: string | null;
  source_prices?: Record<string, unknown> | null;
  source_links?: unknown;
  internal_sale_count?: number | null;
}

/**
 * Reads the origin of a displayed price off its market_values row.
 *
 * `row` is the row pickDisplayMarketValue chose (or null); `hasPrice` says whether
 * the card shows a price at all, which it can without a row (the price embedded in
 * the catalog record).
 */
export function describePriceSource(row: MarketValueRowLike | null | undefined, hasPrice: boolean): PriceSource {
  if (!hasPrice) return { kind: 'none', saleCount: 0 };
  if (!row) return { kind: 'market', saleCount: 0 };

  const source = String(row.source || '').toLowerCase();
  const method = String(row.source_prices?.method ?? '').toLowerCase();

  if (source === 'cardstreet') {
    // The sale count decides, not the method. recompute_internal_price (a card
    // with no English twin, priced from its first sale) rewrites the price and
    // the count and leaves source_prices alone, so the row keeps the method of
    // the estimate it replaced: on 2026-12-02 three Thai cards read "an estimate
    // from the Japanese print" over a price that was their own sales. Only a
    // Cardstreet row with no sales behind it and an estimate's method is one.
    const raw = Number(row.internal_sale_count ?? row.source_prices?.sales_considered ?? 0);
    const count = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
    if (count === 0 && method && !method.includes('sale')) return estimateKind(method);
    return { kind: 'sales', saleCount: count };
  }
  // A figure staff set by hand is not an estimate of ours to explain.
  if (source === 'admin') return { kind: 'market', saleCount: 0 };

  if (method) {
    if (method.includes('sale')) {
      const count = Number(row.internal_sale_count ?? row.source_prices?.sales_considered ?? 0);
      return { kind: 'sales', saleCount: Number.isFinite(count) && count > 0 ? Math.floor(count) : 0 };
    }
    if (method.startsWith('th_') || method.startsWith('en_') || method.startsWith('jp_') || method.includes('estimate')) {
      return estimateKind(method);
    }
  }

  const links = Array.isArray(row.source_links) ? row.source_links.map((l) => String(l).toLowerCase()) : [];
  if (links.some((l) => l.startsWith('english-twin:'))) return { kind: 'estimate_en', saleCount: 0 };

  return { kind: 'market', saleCount: 0 };
}

function estimateKind(method: string): PriceSource {
  // 'th_ja_band', 'th_ja_ratio_estimate', 'jp_0.60x', 'th_jp_retail_calibrated_estimate'
  if (/(^|_)(ja|jp)(_|$)/.test(method)) return { kind: 'estimate_ja', saleCount: 0 };
  // 'th_en_ratio', 'en_0.55x', 'en_mapped_api'
  if (/(^|_)en(_|$)/.test(method)) return { kind: 'estimate_en', saleCount: 0 };
  return { kind: 'estimate', saleCount: 0 };
}

/** 'Raw_NM' is a storage key; every screen says Near Mint. */
export function saleConditionLabel(condition: string): string {
  const c = String(condition || '').trim();
  if (c === '' || c === 'Raw_NM') return 'Near Mint';
  return c;
}
