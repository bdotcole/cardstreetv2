/**
 * Offline check of the card-page indexing rule (lib/cardIndexing.ts).
 *
 *   npx tsx scripts/check-card-indexing.ts
 *
 * No network, no database. Run it after changing the rule or
 * LISTING_ONLY_INDEX_GAMES; it must exit 0. The card page and the cards
 * sitemap both read the rule, so a wrong answer here is a wrong robots tag on
 * tens of thousands of pages.
 */
import { isCardPageIndexable, LISTING_ONLY_INDEX_GAMES } from '../lib/cardIndexing';
import { computeMarketThb } from '../lib/cardMapper';

let failed = 0;
function expect(label: string, got: boolean, want: boolean) {
  if (got !== want) {
    failed++;
    console.error(`FAIL  ${label}: got ${got}, want ${want}`);
  } else {
    console.log(`ok    ${label}`);
  }
}

const priced = { hasImage: true, marketPrice: 120, activeListings: 0 };

// Games with a market: a price and an image are enough.
for (const game of ['pokemon', 'onepiece', 'lorcana', 'riftbound']) {
  expect(`${game}: priced, imaged, unlisted`, isCardPageIndexable({ game, ...priced }), true);
  expect(`${game}: unpriced, unlisted`, isCardPageIndexable({ game, hasImage: true, marketPrice: 0, activeListings: 0 }), false);
  expect(`${game}: priced, no image, unlisted`, isCardPageIndexable({ game, hasImage: false, marketPrice: 120, activeListings: 0 }), false);
  expect(`${game}: unpriced, no image, listed`, isCardPageIndexable({ game, hasImage: false, marketPrice: 0, activeListings: 1 }), true);
}

// Listing-only games: a price is not enough, a listing is.
for (const game of LISTING_ONLY_INDEX_GAMES) {
  expect(`${game}: priced, imaged, unlisted`, isCardPageIndexable({ game, ...priced }), false);
  expect(`${game}: priced, imaged, listed`, isCardPageIndexable({ game, ...priced, activeListings: 2 }), true);
  expect(`${game}: unpriced, listed`, isCardPageIndexable({ game, hasImage: true, marketPrice: 0, activeListings: 1 }), true);
}

// A row with no game is a legacy Pokemon row, never a listing-only one.
expect('missing game reads as pokemon', isCardPageIndexable({ game: null, ...priced }), true);
expect('undefined game reads as pokemon', isCardPageIndexable({ ...priced }), true);

// The sitemap feeds the rule from computeMarketThb, exactly as the page does
// through the mapper. These are the row shapes the shard query returns.
const usdRow = { game: 'pokemon', language: 'en', market_values: [{ condition: 'Raw_NM', language: 'en', market_avg: 2.5, currency: 'USD', last_updated: '2026-11-01' }] };
const gradedOnlyRow = { game: 'pokemon', language: 'en', market_values: [{ condition: 'PSA 10', language: 'en', market_avg: 900, currency: 'USD', last_updated: '2026-11-01' }] };
const zeroRow = { game: 'pokemon', language: 'th', market_values: [{ condition: 'Raw_NM', language: 'th', market_avg: 0, currency: 'THB', last_updated: '2026-11-01' }] };
const embeddedRow = { game: 'pokemon', language: 'en', market_values: [], tcgplayer: { prices: { holofoil: { market: 4.2 } } } };
const bareRow = { game: 'onepiece', language: 'ja', market_values: [] };
const sitemapKeeps = (row: { game?: string } & Record<string, unknown>) =>
  isCardPageIndexable({ game: row.game, hasImage: true, marketPrice: computeMarketThb(row).marketThb, activeListings: 0 });

expect('sitemap: ungraded USD price is kept', sitemapKeeps(usdRow), true);
expect('sitemap: graded-only price is not a display price', sitemapKeeps(gradedOnlyRow), false);
expect('sitemap: zero price is dropped', sitemapKeeps(zeroRow), false);
expect('sitemap: embedded tcgplayer price is kept', sitemapKeeps(embeddedRow), true);
expect('sitemap: no price at all is dropped', sitemapKeeps(bareRow), false);
expect('sitemap: priced yugioh row is dropped', sitemapKeeps({ ...usdRow, game: 'yugioh' }), false);

if (failed) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nall card-indexing checks passed');
