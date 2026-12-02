// Offline check for the pure rules shipped on 2026-12-02. No network, no database.
//
//   npx tsx scripts/check-market-context.ts      (must pass)
//
// Covers: where a market price comes from (lib/marketContext.ts), who may upload
// a listing photo rather than shoot it (lib/listingPhotoPolicy.ts:uploadAllowed),
// the photo copy measure (lib/listingPhotoPrint.ts), and who sees the "Switch to
// desktop site" strip (components/SwitchToDesktopStrip.tsx).

import { describePriceSource, saleConditionLabel } from '../lib/marketContext';
import { LIVE_SHOT_REQUIRED_FROM_THB, UPLOADS_UNLOCK_AT_DELIVERED_SALES, uploadAllowed } from '../lib/listingPhotoPolicy';
import { COPY_MAX_MAD, PRINT_BYTES, byteaToPrint, isCopy, printDistance, printToBytea } from '../lib/listingPhotoPrint';
import { isComputerInMobileView } from '../components/SwitchToDesktopStrip';

let failed = 0;
function check(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`}`);
}

// ── Where a price comes from ───────────────────────────────────────────────
// Rows as they stand in market_values (2026-12-02).
check('no price at all', describePriceSource(null, false), { kind: 'none', saleCount: 0 });
check('price with no row (embedded catalog price)', describePriceSource(null, true), { kind: 'market', saleCount: 0 });
check(
  'Thai card on the English twin',
  describePriceSource({ source: 'api', source_prices: { method: 'th_en_ratio', sales_considered: 0 }, source_links: ['English twin me04-076'] }, true),
  { kind: 'estimate_en', saleCount: 0 },
);
check(
  'Thai card on the Japanese band',
  describePriceSource({ source: 'api', source_prices: { method: 'th_ja_band' } }, true),
  { kind: 'estimate_ja', saleCount: 0 },
);
check(
  'Thai card on a Japanese ratio estimate',
  describePriceSource({ source: 'api', source_prices: { method: 'th_ja_ratio_estimate' } }, true),
  { kind: 'estimate_ja', saleCount: 0 },
);
check(
  'a Cardstreet-owned row that is still a formula is not "from sales"',
  describePriceSource({ source: 'cardstreet', source_prices: { method: 'th_jp_retail_calibrated_estimate' }, internal_sale_count: 0 }, true),
  { kind: 'estimate_ja', saleCount: 0 },
);
// recompute_internal_price rewrites the price and the count and leaves the old
// estimate's method on the row (M-P-158-th, MA6-143-th, MA6-150-th on 2026-12-02).
check(
  'a card priced from its sales keeps the old estimate method: still "from sales"',
  describePriceSource({ source: 'cardstreet', source_prices: { method: 'th_jp_retail_calibrated_estimate' }, internal_sale_count: 3 }, true),
  { kind: 'sales', saleCount: 3 },
);
check(
  'the same, with a Japanese ratio estimate left behind',
  describePriceSource({ source: 'cardstreet', source_prices: { method: 'th_ja_ratio_estimate' }, internal_sale_count: 1 }, true),
  { kind: 'sales', saleCount: 1 },
);
check(
  'legacy jp_0.60x pin set by staff carries no label',
  describePriceSource({ source: 'admin', source_prices: { method: 'jp_0.60x' } }, true),
  { kind: 'market', saleCount: 0 },
);
check(
  'three sales (new rule)',
  describePriceSource({ source: 'cardstreet', source_prices: { method: 'th_sales_avg', sales_considered: 4 }, internal_sale_count: 4 }, true),
  { kind: 'sales', saleCount: 4 },
);
check(
  'one sale above the formula (old rule, still in the table)',
  describePriceSource({ source: 'cardstreet', source_prices: { method: 'th_sale_above' }, internal_sale_count: 1 }, true),
  { kind: 'sales', saleCount: 1 },
);
check(
  'English card priced by recompute_internal_price (no method)',
  describePriceSource({ source: 'cardstreet', source_prices: null, internal_sale_count: 3 }, true),
  { kind: 'sales', saleCount: 3 },
);
check(
  'PriceCharting row',
  describePriceSource({ source: 'api', source_prices: null, source_links: ['pricecharting:13025518'] }, true),
  { kind: 'market', saleCount: 0 },
);
check(
  'Japanese One Piece card shown at its English twin',
  describePriceSource({ source: 'api', source_prices: { pricecharting_price: 119.24 }, source_links: ['english-twin:op18-096'] }, true),
  { kind: 'estimate_en', saleCount: 0 },
);
check('Raw_NM reads Near Mint', saleConditionLabel('Raw_NM'), 'Near Mint');
check('a graded sale keeps its label', saleConditionLabel('PSA 10'), 'PSA 10');

// ── Who may upload a file ──────────────────────────────────────────────────
const under = LIVE_SHOT_REQUIRED_FROM_THB - 1;
check('new seller, cheap card: upload', uploadAllowed(under, 0), true);
check('new seller, expensive card: live shot', uploadAllowed(LIVE_SHOT_REQUIRED_FROM_THB, 0), false);
check('the 2026-10-21 Charizard (฿220,944, no sales): live shot', uploadAllowed(220944, 0), false);
check('seller one sale short, expensive card: live shot', uploadAllowed(50000, UPLOADS_UNLOCK_AT_DELIVERED_SALES - 1), false);
check('seller with a record, expensive card: upload', uploadAllowed(50000, UPLOADS_UNLOCK_AT_DELIVERED_SALES), true);
check('price not typed yet: allowed, asked again at submit', uploadAllowed(NaN, 0), true);
check('an auction (unknown final price), no record: live shot', uploadAllowed(Infinity, 0), false);
check('a failed record lookup reads as no record', uploadAllowed(5000, null), false);

// ── The copy measure ───────────────────────────────────────────────────────
const flat = (level: number) => Buffer.alloc(PRINT_BYTES, level);
const noisy = (base: number, amplitude: number) => {
  const b = Buffer.alloc(PRINT_BYTES);
  for (let i = 0; i < PRINT_BYTES; i++) b[i] = Math.max(0, Math.min(255, base + ((i * 37) % (2 * amplitude + 1)) - amplitude));
  return b;
};
check('identical prints are 0 apart', printDistance(flat(120), flat(120)), 0);
check('a re-encoded copy (a few grey levels of noise) is a copy', isCopy(flat(120), noisy(120, 4)), true);
check('measured worst copy (3.66) is under the threshold', 3.66 <= COPY_MAX_MAD, true);
check('measured closest honest pair (29.79) is over the threshold', 29.79 > COPY_MAX_MAD, true);
check('two different photos are not a copy', isCopy(flat(120), flat(160)), false);
check('a print of the wrong size never matches', isCopy(flat(120), Buffer.alloc(10, 120)), false);
check('a missing print never matches', isCopy(flat(120), null), false);
const round = byteaToPrint(printToBytea(noisy(90, 20)));
check('bytea round trip', round ? printDistance(round, noisy(90, 20)) : 'null', 0);
check('a malformed bytea is rejected', byteaToPrint('\\xzz'), null);

// ── Switch to desktop strip ────────────────────────────────────────────────
const CHROME_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SAFARI_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
const CHROME_ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
const APP = `${CHROME_ANDROID} CardStreetApp GOOGLE_PAY_SUPPORTED`;
check('Windows Chrome in the mobile shell: shown', isComputerInMobileView(CHROME_WIN, false), true);
check('Mac Safari in the mobile shell: shown', isComputerInMobileView(SAFARI_MAC, false), true);
check('Android Chrome: hidden', isComputerInMobileView(CHROME_ANDROID, false), false);
check('iPhone Safari: hidden', isComputerInMobileView(IPHONE, false), false);
check('the Android app (user-agent marker): hidden', isComputerInMobileView(APP, false), false);
check('a native shell with a desktop-looking user-agent: hidden', isComputerInMobileView(CHROME_WIN, true), false);

console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
