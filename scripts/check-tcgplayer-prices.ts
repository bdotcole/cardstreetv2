/**
 * Offline check of the TCGplayer price rules (lib/tcgplayerPrices.ts).
 *
 *   npx tsx scripts/check-tcgplayer-prices.ts
 *
 * No network, no database. Run it after changing that file; it must exit 0.
 * Two cron routes read it (app/api/cron/tcgplayer-prices and
 * app/api/cron/pricecharting): which price a product gets, when PriceCharting
 * must leave a row alone, and what a price change writes into chart history.
 */
import {
  TCGPLAYER_OWNERSHIP_MS,
  TWIN_MAX_RATIO,
  TWIN_MIN_GAP_USD,
  chunkByLength,
  codeByProduct,
  englishTwinId,
  isImplausibleBesideTwin,
  isOwnedByTcgplayer,
  isPlainProductName,
  isSameCard,
  isTcgplayerRow,
  marketByProduct,
  normalizeCardCode,
  twinPriceFor,
  type TwinRow,
  priceChangePoints,
  utcMs,
  vendorOfLinks,
  type PriorPrice,
} from '../lib/tcgplayerPrices';

let failed = 0;
function expect(label: string, got: unknown, want: unknown) {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  if (a !== b) {
    failed++;
    console.error(`FAIL  ${label}: got ${a}, want ${b}`);
  } else {
    console.log(`ok    ${label}`);
  }
}

// --- Which price a product gets -------------------------------------------------

const market = marketByProduct([
  { productId: 730161, subTypeName: 'Foil', marketPrice: 0.35 },
  // An asking price is never a market price: low/mid are not even read.
  { productId: 111, subTypeName: 'Foil', marketPrice: null, ...({ lowPrice: 50, midPrice: 60 } as object) },
  { productId: 222, subTypeName: 'Normal', marketPrice: 0 },
  // Two finishes of one product: the plain copy wins, in either order.
  { productId: 333, subTypeName: 'Foil', marketPrice: 0.39 },
  { productId: 333, subTypeName: 'Normal', marketPrice: 0.33 },
  { productId: 444, subTypeName: 'Normal', marketPrice: 0.2 },
  { productId: 444, subTypeName: 'Foil', marketPrice: 0.31 },
  // Normal has no sale, Foil does: Foil is the only market price there is.
  { productId: 555, subTypeName: 'Normal', marketPrice: null },
  { productId: 555, subTypeName: 'Foil', marketPrice: 12.5 },
  { productId: '666', subTypeName: 'Foil', marketPrice: 9999.994 },
]);
expect('a product with one price', market.get('730161'), 0.35);
expect('no market price, only asks: left out', market.has('111'), false);
expect('a zero market price: left out', market.has('222'), false);
expect('Foil then Normal: Normal wins', market.get('333'), 0.33);
expect('Normal then Foil: Normal wins', market.get('444'), 0.2);
expect('Normal unpriced: Foil is used', market.get('555'), 12.5);
expect('rounded to cents, string id', market.get('666'), 9999.99);
expect('nothing else in the map', market.size, 5);
expect('empty feed', marketByProduct([]).size, 0);

// --- Is the product the card our row is ----------------------------------------------

const codes = codeByProduct([
  { productId: 730161, extendedData: [{ name: 'Rarity', value: 'R' }, { name: 'Number', value: 'OP18-096' }] },
  { productId: '558149', extendedData: [{ name: 'Number', value: 'OP08-109' }] },
  // A sealed box or a DON!! card: no card code, so nothing can be checked against it.
  { productId: 999, extendedData: [{ name: 'Description', value: 'Booster Box' }] },
  { productId: 998, extendedData: null },
]);
expect('code read from the Number field', codes.get('730161'), 'OP18096');
expect('a product with no Number has no code', [codes.has('999'), codes.has('998')], [false, false]);
expect('same card, same code', isSameCard('OP18-096', codes.get('730161')), true);
expect('case and punctuation do not matter', [isSameCard('op18-096', 'OP18 096'), normalizeCardCode(' p-084 ')], [true, 'P084']);
// The real case: our OP07-109 row (the OP-08 treasure-rare Luffy) held the id of
// Mont Blanc Noland, OP08-109.
expect('same number, different set code: refused', isSameCard('OP07-109', codes.get('558149')), false);
expect('product with no code: refused', isSameCard('OP18-096', codes.get('999')), false);
expect('our row with no code: refused', [isSameCard(null, 'OP18096'), isSameCard('', '')], [false, false]);

// --- Who owns a row ---------------------------------------------------------------

const now = Date.parse('2026-11-30T04:00:00Z');
const hours = (h: number) => now - h * 3_600_000;
expect('TCGplayer row, 7h old: owned', isOwnedByTcgplayer(['tcgplayer:730161'], hours(7), now), true);
expect('TCGplayer row, 71h old: owned', isOwnedByTcgplayer(['tcgplayer:730161'], hours(71), now), true);
expect('TCGplayer row, 73h old: PriceCharting takes it back', isOwnedByTcgplayer(['tcgplayer:730161'], hours(73), now), false);
expect('PriceCharting row: not owned', isOwnedByTcgplayer(['pricecharting:15186467'], hours(1), now), false);
expect('JustTCG row: not owned', isOwnedByTcgplayer(['https://justtcg.com/cards/x'], hours(1), now), false);
expect('no links: not owned', isOwnedByTcgplayer(null, hours(1), now), false);
expect('TCGplayer row with no date: not owned', isOwnedByTcgplayer(['tcgplayer:1'], 0, now), false);
expect('links stored as a JSON string', isOwnedByTcgplayer('["tcgplayer:1"]', hours(1), now), true);
expect('the window is three days', TCGPLAYER_OWNERSHIP_MS, 3 * 86_400_000);
expect('isTcgplayerRow', [isTcgplayerRow(['tcgplayer:1']), isTcgplayerRow(['pricecharting:1']), isTcgplayerRow(undefined)], [true, false, false]);

expect('vendor: tcgplayer', vendorOfLinks(['tcgplayer:730161']), 'tcgplayer');
expect('vendor: justtcg', vendorOfLinks(['https://justtcg.com/cards/x']), 'justtcg');
expect('vendor: pricecharting', vendorOfLinks(['pricecharting:15186467']), 'pricecharting');
expect('vendor: none recorded', vendorOfLinks(null), 'catalog');
expect('vendor: empty list', vendorOfLinks([]), 'catalog');

// --- Japanese cards: the English twin as a stand-in ------------------------------------

expect('twin of a Japanese card', englishTwinId('op-op-18-jp-op18-096', 'op-op-18-jp'), 'op-op-18-op18-096');
expect('twin of a reprint inside a set', englishTwinId('op-eb-05-jp-st17-004', 'op-eb-05-jp'), 'op-eb-05-st17-004');
expect('OP-14: the English set id is irregular', englishTwinId('op-op-14-jp-op14-118', 'op-op-14-jp'), 'op-op14-eb04-op14-118');
expect('OP-15 likewise', englishTwinId('op-op-15-jp-op15-053', 'op-op-15-jp'), 'op-op15-eb04-op15-053');
expect('an English card has no twin', englishTwinId('op-op-18-op18-096', 'op-op-18'), null);
expect('an id not shaped like its set: no twin', [
  englishTwinId('op-promo-jp-op13-118', 'op-op-13-jp'),
  englishTwinId('op-op-18-jp', 'op-op-18-jp'),
  englishTwinId(null, 'op-op-18-jp'),
  englishTwinId('op-op-18-jp-op18-096', null),
], [null, null, null, null]);

expect('plain product name', isPlainProductName("I'll Make the Call OP18-096"), true);
expect('tagged printings are not plain', [
  isPlainProductName('Monkey.D.Luffy [SP] ST31-004'),
  isPlainProductName('Monkey.D.Luffy [Manga] EB04-061'),
  isPlainProductName("I'Ll Make The Call [Alternate Art] OP18-096"),
  isPlainProductName('Cross Guild [Foil] OP09-057'),
], [false, false, false, false]);
expect('a missing name is not plain', [isPlainProductName(''), isPlainProductName(null)], [false, false]);

expect('the band is 5x and $2', [TWIN_MAX_RATIO, TWIN_MIN_GAP_USD], [5, 2]);
expect('$88.75 beside $0.35: not believable', isImplausibleBesideTwin(88.75, 0.35), true);
expect('$2.47 beside $0.43 (5.7x, $2.04 apart): not believable', isImplausibleBesideTwin(2.47, 0.43), true);
expect('$0.30 beside $0.05 (6x, 25 cents apart): left alone', isImplausibleBesideTwin(0.3, 0.05), false);
expect('$12 beside $3 (4x): left alone', isImplausibleBesideTwin(12, 3), false);
expect('exactly 5x: left alone', isImplausibleBesideTwin(15, 3), false);
expect('cheaper than its twin: left alone', isImplausibleBesideTwin(0.5, 40), false);
expect('no twin price: left alone', [isImplausibleBesideTwin(88.75, 0), isImplausibleBesideTwin(88.75, NaN)], [false, false]);

const twin = (over: Partial<TwinRow> = {}): TwinRow => ({
  market_avg: 0.35, currency: 'USD', source_links: ['tcgplayer:730161'], last_updated: '2026-11-29T21:10:05', ...over,
});
const plainJa = { productName: "I'll Make the Call OP18-096", pricechartingUsd: 88.75, nowMs: now };
expect('flagged plain card takes its twin\'s price', twinPriceFor({ ...plainJa, twin: twin() }), 0.35);
expect('a believable price stands', twinPriceFor({ ...plainJa, pricechartingUsd: 0.6, twin: twin() }), null);
expect('no twin row: PriceCharting stands', twinPriceFor({ ...plainJa, twin: undefined }), null);
expect('a special printing is never compared', twinPriceFor({ ...plainJa, productName: 'Monkey.D.Luffy [SP] ST31-004', pricechartingUsd: 430.99, twin: twin({ market_avg: 3 }) }), null);
expect('twin priced by PriceCharting: not trusted', twinPriceFor({ ...plainJa, twin: twin({ source_links: ['pricecharting:15186467'] }) }), null);
expect('twin last priced by TCGplayer four days ago: not trusted', twinPriceFor({ ...plainJa, twin: twin({ last_updated: '2026-11-26T03:00:00' }) }), null);
expect('twin itself an estimate: not trusted', twinPriceFor({ ...plainJa, twin: twin({ source_links: ['english-twin:x'] }) }), null);
expect('twin in baht: not compared', twinPriceFor({ ...plainJa, twin: twin({ currency: 'THB', market_avg: 13 }) }), null);
expect('twin with no price: PriceCharting stands', twinPriceFor({ ...plainJa, twin: twin({ market_avg: null }) }), null);
expect('twin price stored as text', twinPriceFor({ ...plainJa, twin: twin({ market_avg: '0.35' }) }), 0.35);
expect('an estimate row is labelled as one', vendorOfLinks(['english-twin:op-op-18-op18-096']), 'english_twin');
expect('an estimate row is not TCGplayer\'s to keep', isOwnedByTcgplayer(['english-twin:op-op-18-op18-096'], hours(1), now), false);

// --- What a price change writes into chart history ---------------------------------
//
// The rule moved out of the PriceCharting cron into the shared file on
// 2026-11-29. `reference` is that cron's code as it stood, kept here so the
// move can be shown to change nothing: both are run over a grid of cases.

const THB_PER_USD = 1 / 0.028;
function reference(
  cardId: string, cardLang: string, condition: string, newUsd: number,
  old: PriorPrice | undefined, oldSource: string, capturedOn: string, yesterday: string,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (old?.source === 'cardstreet' || old?.source === 'admin') return out;
  const newThb = Math.max(1, Math.round(newUsd * THB_PER_USD));
  const oldAvg = old?.market_avg == null ? null : Number(old.market_avg);
  const oldThb = oldAvg == null || !(oldAvg > 0) ? null
    : Math.max(1, Math.round(old?.currency === 'USD' ? oldAvg * THB_PER_USD : oldAvg));
  if (oldThb === newThb) return out;
  const base = { subject_id: cardId, language: cardLang, condition, is_sealed: false };
  out.push({ ...base, market_thb: newThb, market_native: newUsd, currency: 'USD', source: 'pricecharting', captured_on: capturedOn });
  if (oldThb != null && oldAvg != null) {
    const setOn = old?.last_updated ? new Date(utcMs(old.last_updated)).toISOString().slice(0, 10) : yesterday;
    out.push({
      ...base,
      market_thb: oldThb,
      market_native: old?.currency === 'USD' ? oldAvg : null,
      currency: old?.currency === 'USD' ? 'USD' : 'THB',
      source: oldSource,
      captured_on: setOn < capturedOn ? setOn : yesterday,
    });
  }
  return out;
}

const capturedOn = '2026-11-30';
const yesterday = '2026-11-29';
const olds: Array<PriorPrice | undefined> = [
  undefined,
  { market_avg: null, currency: 'USD', source: 'api', last_updated: null },
  { market_avg: 0, currency: 'USD', source: 'api', last_updated: '2026-11-20T10:00:00' },
  { market_avg: 119.24, currency: 'USD', source: 'api', last_updated: '2026-11-29T10:01:07.278' },
  { market_avg: '119.24', currency: 'USD', source: 'api', last_updated: '2026-11-30T03:00:00' },
  { market_avg: 0.35, currency: 'USD', source: 'api', last_updated: '2026-10-01T00:00:00Z' },
  { market_avg: 4275, currency: 'THB', source: 'api', last_updated: '2026-11-12T08:00:00' },
  { market_avg: 13, currency: 'THB', source: 'api', last_updated: null },
  { market_avg: 500, currency: 'USD', source: 'cardstreet', last_updated: '2026-11-01T00:00:00' },
  { market_avg: 500, currency: 'USD', source: 'admin', last_updated: '2026-11-01T00:00:00' },
];
let compared = 0;
let mismatched = 0;
for (const old of olds) {
  for (const newUsd of [0.01, 0.35, 0.36, 119.24, 9999.99]) {
    for (const condition of ['Market', 'PSA 10']) {
      for (const oldSource of ['pricecharting', 'justtcg', 'catalog']) {
        const want = reference('op-op-18-op18-096', 'en', condition, newUsd, old, oldSource, capturedOn, yesterday);
        const got = priceChangePoints({
          cardId: 'op-op-18-op18-096', cardLanguage: 'en', condition, newUsd, newSource: 'pricecharting',
          old, oldSource, capturedOn, yesterday, thbPerUsd: THB_PER_USD,
        });
        compared++;
        if (JSON.stringify(got) !== JSON.stringify(want)) {
          mismatched++;
          if (mismatched <= 3) console.error('differs:', JSON.stringify({ old, newUsd, condition, oldSource, got, want }));
        }
      }
    }
  }
}
expect(`chart rule matches the PriceCharting cron's old code over ${compared} cases`, mismatched, 0);

// The correction this file exists for: PriceCharting's $119.24 replaced by
// TCGplayer's $0.35. Today's point is TCGplayer's; the old level stays in
// history under PriceCharting's name, dated when it was set.
const correction = priceChangePoints({
  cardId: 'op-op-18-op18-096', cardLanguage: 'en', condition: 'Market', newUsd: 0.35, newSource: 'tcgplayer',
  old: { market_avg: 119.24, currency: 'USD', source: 'api', last_updated: '2026-11-29T10:01:07.278' },
  oldSource: 'pricecharting', capturedOn, yesterday, thbPerUsd: THB_PER_USD,
});
expect('a correction writes two points', correction.length, 2);
expect('today is labelled tcgplayer', [correction[0].source, correction[0].captured_on, correction[0].market_thb], ['tcgplayer', '2026-11-30', 13]);
expect('the replaced price keeps its vendor and date', [correction[1].source, correction[1].captured_on, correction[1].market_thb], ['pricecharting', '2026-11-29', 4259]);
expect('an unchanged price writes nothing', priceChangePoints({
  cardId: 'x', cardLanguage: 'en', condition: 'Market', newUsd: 0.35, newSource: 'tcgplayer',
  old: { market_avg: 0.35, currency: 'USD', source: 'api', last_updated: '2026-11-29T21:10:00' },
  oldSource: 'tcgplayer', capturedOn, yesterday, thbPerUsd: THB_PER_USD,
}).length, 0);
expect('a pinned price writes nothing', priceChangePoints({
  cardId: 'x', cardLanguage: 'en', condition: 'Market', newUsd: 0.35, newSource: 'tcgplayer',
  old: { market_avg: 500, currency: 'USD', source: 'admin', last_updated: '2026-11-01T00:00:00' },
  oldSource: 'catalog', capturedOn, yesterday, thbPerUsd: THB_PER_USD,
}).length, 0);
expect('a first price writes one point', priceChangePoints({
  cardId: 'x', cardLanguage: 'en', condition: 'Market', newUsd: 2, newSource: 'tcgplayer',
  old: undefined, oldSource: 'catalog', capturedOn, yesterday, thbPerUsd: THB_PER_USD,
}).length, 1);

// --- Small helpers ----------------------------------------------------------------

expect('utcMs reads a zoneless stamp as UTC', utcMs('2026-11-29T10:00:00'), Date.parse('2026-11-29T10:00:00Z'));
expect('utcMs keeps an explicit zone', utcMs('2026-11-29T10:00:00+07:00'), Date.parse('2026-11-29T03:00:00Z'));
expect('utcMs of nothing', [utcMs(null), utcMs(''), utcMs('not a date')], [0, 0, 0]);
const ids = Array.from({ length: 1200 }, (_, i) => `op-op-18-op18-${String(i).padStart(4, '0')}`);
const chunks = chunkByLength(ids, 6_000, 300);
expect('chunks keep every id once, in order', chunks.flat(), ids);
expect('no chunk over 300 ids or 6,000 characters', chunks.every((c) => c.length <= 300 && c.join(',').length <= 6_000), true);

if (failed) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
