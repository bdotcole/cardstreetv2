/**
 * Which card pages search engines are asked to index.
 *
 * One rule, read by the card page (robots meta) and the cards sitemap, so the
 * two can never disagree about a URL.
 *
 * WHY (measured 2026-11-29). The catalog is 132,684 cards and each has a Thai
 * and an /en page. Google had indexed 92.8K of our pages, 97% of them card
 * pages, and was refusing another 108K ("Crawled - currently not indexed"
 * 56,864, "Discovered - currently not indexed" 51,108). All card pages together
 * earned 480 search clicks in three months. Over the same weeks the indexed
 * count fell from 113K to 83-93K and /pokemon lost its top-3 position. A site
 * whose index is mostly pages nobody searches for is judged by those pages.
 *
 * A price alone does not make a page worth indexing: 92% of a sample of the
 * refused pages had one. What the refusals track is demand. Yu-Gi-Oh and Magic
 * are 52% of the catalog (68,585 cards) with 2 cards listed for sale and 102
 * search clicks in three months, so their card pages are offered only when
 * someone is actually selling the card. Their set pages and game landings stay
 * indexed and are where their search traffic lands.
 *
 * Nothing is deleted, redirected or blocked in robots.txt. A page outside the
 * rule still renders for people and still passes its links (noindex, follow).
 * The rule is evaluated on every request, so a page becomes indexable by itself
 * the moment the card is listed or priced.
 */

/**
 * Games whose card pages are indexable only while a seller has the card listed.
 * Emptying this set gives the narrower rule (any card with a price or a
 * listing): 121,400 cards kept instead of 57,637.
 *
 * Take a game out of here once it has real supply. Its card pages then return
 * to the sitemap on the next daily revalidation.
 */
export const LISTING_ONLY_INDEX_GAMES: ReadonlySet<string> = new Set(['yugioh', 'mtg']);

export interface CardIndexingFacts {
  /** pokemon_cards.game; a missing value is a legacy Pokemon row. */
  game?: string | null;
  hasImage: boolean;
  /** Display market price in THB, 0 when the card has none. */
  marketPrice: number;
  /** Active marketplace listings for this card. */
  activeListings: number;
}

export function isCardPageIndexable(facts: CardIndexingFacts): boolean {
  // Something to buy is always worth a searcher's click, whatever the game,
  // and the listing brings its own photos.
  if (facts.activeListings > 0) return true;
  if (LISTING_ONLY_INDEX_GAMES.has(facts.game || 'pokemon')) return false;
  // No price: the page can only say "no price yet". No image: the cards
  // sitemap has always treated that page as thin.
  return facts.hasImage && facts.marketPrice > 0;
}
