import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { CURRENCY_SYMBOLS } from '@/constants';
import { getThumbnailUrl } from '@/lib/imageUtils';
import { useTranslation } from '@/lib/hooks/useTranslation';
import MarketMovers, { MARKET_MOVERS_ENABLED } from '@/components/MarketMovers';
import MarketplaceListingTile from '@/components/MarketplaceListingTile';
import {
  MarketplaceListing,
  marketplaceFeed,
  type ListingFilters,
  type ListingSort,
  type SellerProfile,
} from '@/services/marketplaceService';
import { FEED_FRESH_MS, withWatchCounts, type FeedPage } from '@/lib/marketplaceFeed';
import { pokemonService } from '@/services/pokemonService';
import { preloadSearchDictionary } from '@/lib/search/dictionary';
import { flushSettledSearch, trackSettledSearch } from '@/lib/searchEvents';
import { Card } from '@/types';
import { gamesAvailableInLanguage, getGame, CATALOG_LANGUAGES } from '@/lib/games';
import {
  LISTING_GRADING_COMPANIES,
  MIN_GRADE_OPTIONS,
  minGradeLabel,
  NO_GRADING_FILTER,
  isGradingFilterActive,
  gradingFilterLabel,
  type GradingFilter,
} from '@/lib/listingDisplay';
import { appendSiblingListings, groupSiblingListings } from '@/lib/listingSiblings';
import ShopSearchResults from '@/components/ShopSearchResults';
import { useShopSearch } from '@/lib/hooks/useShopSearch';
import type { ShopSearchResult } from '@/lib/shopSearch';

interface MarketplaceProps {
  initialGame?: string;
  onSelectCard: (card: Card) => void;
  onSelectListing?: (listing: any) => void;
  onSellerClick: (seller: any) => void;
  /** Opens a shop that matched the search by seller name. */
  onSelectShop?: (shop: ShopSearchResult) => void;
  /** Straight-to-payment purchase of a single listing (skips the cart). */
  onBuyNow?: (listing: MarketplaceListing) => void;
  /** Opens the OBO "Make an offer" modal for an offer-accepting listing. */
  onMakeOffer?: (listing: MarketplaceListing) => void;
  /** Signed-in buyer id (null for guests) — gates which tiles show "Make Offer". */
  currentUserId?: string | null;
  /** Opens the sign-in wall when a guest taps Watch on a tile. */
  onRequireAuth?: () => void;
  currency?: string;
  exchangeRate?: number;
  /**
   * Opens Live Breaks. When omitted the Live section is not rendered at all —
   * the shell only passes it behind the 'live_streams' beta grant, so a tab
   * that leads nowhere never appears.
   */
  onLive?: () => void;
  /**
   * Returns to the Shop hub. Rendered as a back button in place of the
   * "Cardstreet's Market" wordmark; when omitted (no hub for this account)
   * the wordmark stays, since there is nowhere to go back to.
   */
  onBack?: () => void;
}

// Listing ROWS per request, not tiles. Identical copies fold into one tile (a
// seller's twenty copies of a card are one tile with "x20"), and copies sort
// next to each other, so a page of 20 rows drew as few as 5 tiles ("New") or
// 10 ("Deals") and the first screen took two or three requests, one after the
// other, to fill. Measured 2026-12-03: 40 rows is at least 17 tiles under
// every sort, in the same response time (the query is 5 ms either way) and
// about 5 KB gzipped.
const PAGE_SIZE = 40;

// The four pills, in the order they are read ahead once a page is on screen.
const LISTING_SORTS: ListingSort[] = ['best_deals', 'newest', 'price_asc', 'price_desc'];

// A page kept from before this screen opened (the buyer left the Shop tab and
// came back) is shown at once but read again unless it is this recent: a card
// they just bought must not sit there for sale.
const TRUST_ON_OPEN_MS = 10_000;

// How far ahead of the last row the next page starts loading, so a scroll runs
// into tiles and not into skeletons.
const LOAD_AHEAD_PX = 1200;

// Data Saver / Lite mode: read only what the buyer asked for.
const prefersLightData = () =>
  typeof navigator !== 'undefined'
  && (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true;

// The service treats maxPrice >= 100000 as "no upper bound" — keep that
// sentinel so an untouched price filter never constrains the query.
const PRICE_MAX = 100000;
const PRICE_PRESETS: Array<[number, number]> = [
  [0, PRICE_MAX],
  [0, 500],
  [500, 2000],
  [2000, 10000],
  [10000, PRICE_MAX],
];

/** What the grid is showing: the search box, the filter sheet and the sort pill. */
interface GridQuery {
  search: string;
  language: string;
  game: string;
  section: 'singles' | 'sealed';
  priceRange: [number, number];
  grading: GradingFilter;
  sort: ListingSort;
}

// The one place a grid state becomes a listings query, so the page the Shop
// hub reads ahead (prewarmMarketplace) is the very page the grid then asks for.
const toListingFilters = (q: GridQuery, offset: number): ListingFilters => ({
  search: q.search,
  language: q.language === 'all' ? undefined : q.language,
  game: q.game === 'all' ? undefined : q.game,
  kind: q.section,
  minPrice: q.priceRange[0],
  maxPrice: q.priceRange[1],
  grading: q.grading.grading === 'any' ? undefined : q.grading.grading,
  gradingCompany: q.grading.gradingCompany || undefined,
  minGrade: q.grading.minGrade || undefined,
  sort: q.sort,
  limit: PAGE_SIZE,
  offset,
});

/**
 * Reads the page the marketplace opens on (best deals, singles, no filters)
 * before the screen itself is up. The Shop hub calls it while its four doors
 * are showing, so tapping Marketplace draws tiles instead of skeletons.
 */
export function prewarmMarketplace(initialGame?: string): void {
  if (prefersLightData()) return;
  void marketplaceFeed.load(toListingFilters({
    search: '',
    language: 'all',
    game: initialGame || 'all',
    section: 'singles',
    priceRange: [0, PRICE_MAX],
    grading: NO_GRADING_FILTER,
    sort: 'best_deals',
  }, 0));
}

/** Removable pill for a currently-applied filter, shown under the filter bar. */
const AppliedChip: React.FC<{ label: React.ReactNode; onRemove: () => void }> = ({ label, onRemove }) => (
  <button
    onClick={onRemove}
    className="flex-shrink-0 inline-flex items-center gap-1.5 h-7 pl-3 pr-2 rounded-full bg-brand-green/10 border border-brand-green/30 text-brand-green text-[10px] font-bold whitespace-nowrap active:scale-95 transition-all"
  >
    {label}
    <i className="fa-solid fa-xmark text-[9px] opacity-70"></i>
  </button>
);

const sheetChipClass = (active: boolean) =>
  `inline-flex items-center gap-2 h-9 px-4 rounded-full text-[11px] font-bold tracking-wide transition-all border active:scale-95 ${active
    ? 'bg-brand-green text-brand-darker border-brand-green shadow-lg shadow-brand-green/20'
    : 'bg-white/5 text-slate-300 border-white/10 hover:bg-white/10'
  }`;

const sheetSectionLabelClass = 'text-[10px] text-slate-500 font-black uppercase tracking-[0.2em] mb-3 block';

const Marketplace: React.FC<MarketplaceProps> = ({
  initialGame,
  onSelectCard,
  onSelectListing,
  onSellerClick,
  onSelectShop,
  onBuyNow,
  onMakeOffer,
  currentUserId = null,
  onRequireAuth,
  currency = 'THB',
  exchangeRate = 1,
  onLive,
  onBack,
}) => {
  const { t, isThai } = useTranslation();

  // ── Filter state ────────────────────────────────────────────────────────────
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const matchingShops = useShopSearch(debouncedSearch);
  const [selectedGame, setSelectedGame] = useState(initialGame || 'all');
  const [selectedLanguage, setSelectedLanguage] = useState('all');
  // Best deals first: discount vs. market snapshot is the default browse order.
  const [sortOrder, setSortOrder] = useState<ListingSort>('best_deals');
  const [priceRange, setPriceRange] = useState<[number, number]>([0, PRICE_MAX]);
  // Raw / graded, grading company, grade floor. Singles only: the sheet
  // hides the section on Sealed and the service ignores it there.
  const [gradingFilter, setGradingFilter] = useState<GradingFilter>(NO_GRADING_FILTER);

  // ── Filter sheet ────────────────────────────────────────────────────────────
  // Selections inside the sheet are drafts; they only hit the query (one fetch,
  // no grid reflow mid-selection) when the user taps "Show Results".
  const [sheetOpen, setSheetOpen] = useState(false);
  const [draftGame, setDraftGame] = useState('all');
  const [draftLanguage, setDraftLanguage] = useState('all');
  const [draftPrice, setDraftPrice] = useState<[number, number]>([0, PRICE_MAX]);
  const [draftGrading, setDraftGrading] = useState<GradingFilter>(NO_GRADING_FILTER);
  // Portal target only exists in the browser; gate on mount so SSR is clean.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  // Grid density: 2 comfortable columns (default) or 3 compact ones. Play
  // reviews asked for an adjustable tile size; the choice sticks per device.
  // Read after mount (not in the initializer) so SSR and hydration agree.
  const [gridCols, setGridCols] = useState<2 | 3>(2);
  useEffect(() => {
    try {
      if (localStorage.getItem('cs_market_grid_cols') === '3') setGridCols(3);
    } catch { /* storage unavailable (private mode) — session-only default */ }
  }, []);
  const toggleGridCols = () => {
    setGridCols(prev => {
      const next = prev === 2 ? 3 : 2;
      try { localStorage.setItem('cs_market_grid_cols', String(next)); } catch { }
      return next;
    });
  };

  const openSheet = () => {
    setDraftGame(selectedGame);
    setDraftLanguage(selectedLanguage);
    setDraftPrice(priceRange);
    setDraftGrading(gradingFilter);
    setSheetOpen(true);
  };

  const applyDrafts = () => {
    const [min, max] = draftPrice;
    // A hand-typed min above a bounded max is a swap, not an error.
    const ordered: [number, number] = max !== PRICE_MAX && min > max ? [max, min] : [min, max];
    setSelectedGame(draftGame);
    setSelectedLanguage(draftLanguage);
    setPriceRange(ordered);
    setGradingFilter(draftGrading);
    setSheetOpen(false);
  };

  const resetDrafts = () => {
    setDraftGame('all');
    setDraftLanguage('all');
    setDraftPrice([0, PRICE_MAX]);
    setDraftGrading(NO_GRADING_FILTER);
  };

  // Lock the page behind the sheet and allow Escape to dismiss it.
  useEffect(() => {
    if (!sheetOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSheetOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, [sheetOpen]);

  // ── Data state ──────────────────────────────────────────────────────────────
  // Singles / Sealed. Not a filter chip inside the sheet but a top-level
  // section: buying a sealed box and buying a single card are different
  // errands, and burying sealed behind a filter is why exactly 1 of 222
  // listings is sealed. 'Live' is the third section and is a navigation, not a
  // listing query — it only appears when the shell passes onLive (beta grant).
  const [section, setSection] = useState<'singles' | 'sealed'>('singles');

  // Demand capture on a dead end: when a search finds no listings, show the
  // catalog cards it matched so the buyer can open one, wishlist it (which now
  // alerts them when a seller lists it), or ask for it. Before this, "Signal
  // Lost" plus a reset button was the whole answer and the intent evaporated.
  //
  // Only once the listings fetch for the term has come back empty (singles
  // section): a catalog search is several catalog queries per term, and
  // running it on every marketplace search paid for a panel that only an empty
  // result ever shows.
  const [emptySearch, setEmptySearch] = useState<string | null>(null);
  const [catalogMatches, setCatalogMatches] = useState<Card[]>([]);
  useEffect(() => {
    const q = (emptySearch ?? '').trim();
    // Drop the previous term's matches up front, so the empty state never
    // shows them under the new term's heading while its search runs.
    setCatalogMatches([]);
    if (q.length < 3) return;
    // Aborted when the term changes, so a superseded search stops at its next
    // stage instead of running every catalog query to completion.
    const controller = new AbortController();
    pokemonService.searchCards(q, false, undefined, 'all', { signal: controller.signal })
      .then((cards) => { if (!controller.signal.aborted) setCatalogMatches(cards.slice(0, 3)); })
      .catch(() => { if (!controller.signal.aborted) setCatalogMatches([]); });
    return () => controller.abort();
  }, [emptySearch]);
  const [listings, setListings] = useState<MarketplaceListing[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  // A new sort or filter has been asked for and its rows are not here yet:
  // the tiles on screen are the previous answer. They dim until it lands,
  // where they used to sit there looking current while nothing else moved.
  const [isSwitching, setIsSwitching] = useState(false);
  const [hasMore, setHasMore] = useState(true);

  // Debounce search input 400ms
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchQuery), 400);
    return () => clearTimeout(t);
  }, [searchQuery]);

  // Every reset starts a new generation; a fetch that resolves after a newer
  // reset is dropped. A search waits on the dictionary chunk (first search
  // only) and may retry once with a typo reading, so a superseded term's
  // response can land after the current one's — and would otherwise overwrite
  // the grid and the empty-state fallback with the old term's results.
  const listingsGenRef = useRef(0);
  // GA4 `search` fires once per distinct settled term, not again when only a
  // filter or the sort changes. The 400 ms debounce above is about the pause
  // between keystrokes on a phone, so trackSettledSearch also waits for the
  // typing to stop: "pik", "pikac", "pikachu" are one search, not three.
  const lastTrackedSearchRef = useRef('');
  // Leaving the tab unmounts the shop: send the term still waiting to settle,
  // and retire the generation so nothing still in flight draws into it.
  useEffect(() => () => {
    flushSettledSearch('marketplace');
    listingsGenRef.current += 1;
  }, []);

  // The pane the tiles scroll in: a new answer starts at its top, and the next
  // page is fetched while its last row is still LOAD_AHEAD_PX below it.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Rows read so far for the current answer (the next page's offset).
  const offsetRef = useRef(0);
  // The generation a "next page" read is in flight for; 0 when none is. Keyed
  // by generation so a read left over from the previous sort cannot block the
  // new one's.
  const loadingMoreGenRef = useRef(0);
  const firstLoadRef = useRef(true);

  const queryFor = useCallback((offset: number): ListingFilters => toListingFilters({
    search: debouncedSearch,
    language: selectedLanguage,
    game: selectedGame,
    section,
    priceRange,
    grading: gradingFilter,
    sort: sortOrder,
  }, offset), [debouncedSearch, selectedLanguage, selectedGame, section, priceRange, gradingFilter, sortOrder]);

  // ── First page, whenever the search, a filter or the sort changes ───────────
  // A page already in memory (this sort was open a moment ago, or was read
  // ahead below) is drawn in the same frame as the tap. Otherwise the tiles on
  // screen dim and one request brings the new ones; their watcher counts
  // follow without holding the tiles back.
  useEffect(() => {
    const gen = ++listingsGenRef.current;
    const current = () => gen === listingsGenRef.current;
    const query = queryFor(0);
    const openedNow = firstLoadRef.current;
    firstLoadRef.current = false;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;

    let readAheadTimer: number | undefined;
    // While the buyer looks at this sort, read the other three for the same
    // search and filters, one at a time. A pill tapped after that is answered
    // from memory. Skipped when there is nothing listed (the other orders of
    // nothing are nothing) and under Data Saver.
    const readOtherSortsAhead = (page: FeedPage) => {
      if (page.failed || page.rows.length === 0 || prefersLightData()) return;
      if (readAheadTimer !== undefined) window.clearTimeout(readAheadTimer);
      readAheadTimer = window.setTimeout(async () => {
        for (const sort of LISTING_SORTS) {
          if (!current()) return;
          if (sort !== query.sort) await marketplaceFeed.load({ ...query, sort });
        }
      }, 600);
    };

    const show = (page: FeedPage) => {
      // Identical copies (createListing's quantity) fold into one tile carrying
      // a unit count; hasMore still reads the raw page size.
      setListings(groupSiblingListings(page.rows));
      offsetRef.current = PAGE_SIZE;
      setHasMore(page.rows.length === PAGE_SIZE);
      setIsLoading(false);
      setIsSwitching(false);
      const term = debouncedSearch.trim();
      // The catalog fallback is a singles-only panel (sealed has no catalog
      // counterpart), so a sealed result never arms it.
      setEmptySearch(term && page.rows.length === 0 && section !== 'sealed' ? term : null);
      if (!term) {
        // Cleared box: searching the same term again is a new search.
        lastTrackedSearchRef.current = '';
      } else if (term !== lastTrackedSearchRef.current) {
        lastTrackedSearchRef.current = term;
        // A failed fetch shows the same empty grid as a miss, but is not one.
        trackSettledSearch({ term, resultsCount: page.failed ? null : page.rows.length, surface: 'marketplace' });
      }
      void page.watchCounts.then((counts) => {
        if (current()) setListings((prev) => withWatchCounts(prev, counts));
      });
      readOtherSortsAhead(page);
    };

    const kept = marketplaceFeed.peek(query);
    if (kept) {
      show(kept.page);
      if (kept.ageMs > (openedNow ? TRUST_ON_OPEN_MS : FEED_FRESH_MS)) {
        void marketplaceFeed.revalidate(query).then((page) => {
          // Swapped in only while the first page is all that is on screen: once
          // the buyer has scrolled into the next one, or it is on its way, the
          // rows under their thumb stay where they are.
          if (!current() || page.failed) return;
          if (offsetRef.current !== PAGE_SIZE || loadingMoreGenRef.current === gen) return;
          show(page);
        });
      }
    } else {
      setIsLoading(true);
      setIsSwitching(true);
      void marketplaceFeed.load(query).then((page) => {
        if (current()) show(page);
      });
    }

    return () => {
      if (readAheadTimer !== undefined) window.clearTimeout(readAheadTimer);
    };
    // queryFor changes exactly when the search, a filter or the sort does;
    // the other two are read by `show` and move with it.
  }, [queryFor, debouncedSearch, section]);

  // ── Next page ────────────────────────────────────────────────────────────────
  const loadMore = useCallback(async () => {
    const gen = listingsGenRef.current;
    if (loadingMoreGenRef.current === gen) return;
    loadingMoreGenRef.current = gen;
    setIsLoading(true);
    const page = await marketplaceFeed.load(queryFor(offsetRef.current));
    if (loadingMoreGenRef.current === gen) loadingMoreGenRef.current = 0;
    // The sort or a filter changed while this was in flight: the new answer
    // owns the grid and the loading flag.
    if (gen !== listingsGenRef.current) return;
    setListings((prev) => appendSiblingListings(prev, page.rows));
    offsetRef.current += PAGE_SIZE;
    setHasMore(page.rows.length === PAGE_SIZE);
    setIsLoading(false);
    void page.watchCounts.then((counts) => {
      if (gen === listingsGenRef.current) setListings((prev) => withWatchCounts(prev, counts));
    });
  }, [queryFor]);

  // ── Infinite scroll observer ─────────────────────────────────────────────────
  const observerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!observerRef.current || !hasMore || isLoading) return;
    const io = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) void loadMore();
    }, { root: scrollRef.current, rootMargin: `0px 0px ${LOAD_AHEAD_PX}px 0px` });
    io.observe(observerRef.current);
    return () => io.disconnect();
  }, [hasMore, isLoading, loadMore]);

  // The shell hands its handlers down as new closures on each of its renders.
  // The tiles are memoised, so they get these stable ones, which read whatever
  // the shell passed last.
  const handlersRef = useRef({ onSelectCard, onSelectListing, onSellerClick, onBuyNow, onMakeOffer, onRequireAuth });
  useEffect(() => {
    handlersRef.current = { onSelectCard, onSelectListing, onSellerClick, onBuyNow, onMakeOffer, onRequireAuth };
  });
  const openListing = useCallback((listing: MarketplaceListing) => {
    const handlers = handlersRef.current;
    if (handlers.onSelectListing) handlers.onSelectListing(listing);
    else handlers.onSelectCard(listing.card_data);
  }, []);
  const openSeller = useCallback((seller: SellerProfile) => handlersRef.current.onSellerClick(seller), []);
  const buyNow = useCallback((listing: MarketplaceListing) => handlersRef.current.onBuyNow?.(listing), []);
  const makeOffer = useCallback((listing: MarketplaceListing) => handlersRef.current.onMakeOffer?.(listing), []);
  const requireAuth = useCallback(() => handlersRef.current.onRequireAuth?.(), []);

  // The previous answer, still on screen while the next one is read.
  const showingStale = isSwitching && listings.length > 0;

  // Grading only counts (and shows) while the grid can honour it.
  const gradingApplies = section !== 'sealed' && isGradingFilterActive(gradingFilter);

  // Count active filters
  const activeFilterCount = [
    selectedGame !== 'all',
    selectedLanguage !== 'all',
    priceRange[0] > 0 || priceRange[1] < PRICE_MAX,
    gradingApplies,
  ].filter(Boolean).length;

  const gradingWords = {
    raw: t('marketplace.gradingRaw') || 'Raw',
    graded: t('marketplace.gradingGraded') || 'Graded',
  };

  const currencySymbol = CURRENCY_SYMBOLS[currency] || currency;
  const formatFilterPrice = (n: number) => `${currencySymbol}${n.toLocaleString()}`;
  const priceRangeLabel = ([min, max]: [number, number]) => {
    if (min === 0 && max === PRICE_MAX) return t('marketplace.anyPrice') || 'Any';
    if (min === 0) return `< ${formatFilterPrice(max)}`;
    if (max === PRICE_MAX) return `${formatFilterPrice(min)}+`;
    return `${formatFilterPrice(min)}–${formatFilterPrice(max)}`;
  };
  const languageLabel = (code: string) =>
    code === 'en' ? (t('marketplace.english') || 'English')
      : code === 'jp' ? (t('marketplace.japanese') || 'Japanese')
        : code === 'th' ? (t('marketplace.thai') || 'Thai')
          : (t('marketplace.allLanguages') || 'All');

  return (
    <div className="flex flex-col h-full animate-fadeIn -mx-6 w-[calc(100%+48px)]">
      {/* Fixed Header Section */}
      <div className="flex-shrink-0 px-3 pt-3 pb-2 space-y-4 bg-brand-darker">
        <div>
          <div className="flex justify-between items-end mb-2">
            {onBack ? (
              <button
                type="button"
                onClick={onBack}
                aria-label={t('common.back')}
                className="flex items-center gap-3 -ml-1 pr-3 rounded-xl text-slate-400 hover:text-white active:scale-95 transition-all"
              >
                <span className="w-10 h-10 rounded-xl glass flex items-center justify-center">
                  <i className="fa-solid fa-arrow-left"></i>
                </span>
                <span className="text-[10px] font-black uppercase tracking-widest text-slate-500">
                  {t('marketplace.title')}
                </span>
              </button>
            ) : (
              <div>
                <h2 className="text-3xl font-black text-white tracking-tighter italic skew-x-[-6deg]">
                  {t('marketplace.market')} <span className="text-brand-green">{t('marketplace.live')}</span>
                </h2>
              </div>
            )}
          </div>

          {/* Search Bar */}
          <div className="relative group z-20">
            <div className="absolute -inset-0.5 bg-gradient-to-r from-brand-cyan via-brand-green to-brand-cyan rounded-xl opacity-20 group-focus-within:opacity-100 transition duration-500 blur"></div>
            <div className="relative flex items-center bg-slate-900 rounded-xl border border-white/10 p-1">
              <i className="fa-solid fa-magnifying-glass text-slate-500 ml-3 mr-2"></i>
              <input
                type="text"
                placeholder={t('marketplace.searchPlaceholder') || 'Search by card name or set...'}
                className="w-full bg-transparent text-white text-xs font-bold focus:outline-none placeholder:text-slate-600 h-10"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                // Start the name-dictionary download now: the listings search
                // waits up to 800 ms for it and goes literal-only after that,
                // so a cold first search ("koiking") would otherwise miss.
                onFocus={preloadSearchDictionary}
              />
              {debouncedSearch !== searchQuery && (
                <div className="w-3 h-3 border-2 border-brand-cyan/60 border-t-transparent rounded-full animate-spin mr-3" />
              )}
            </div>
          </div>
          {searchQuery.trim() && onSelectShop && (
            <ShopSearchResults shops={matchingShops} onSelect={onSelectShop} className="mt-3" />
          )}
        </div>

        {/* Section switch: Singles / Sealed / Live. Above the filters because
            it is not a filter — each is a different thing to shop for, and the
            filter sheet's own state (game, language, price) applies within
            whichever section is selected. */}
        <div className="flex w-full bg-white/5 rounded-full p-1 border border-white/10 mb-3">
          {([
            { id: 'singles' as const, label: t('marketplace.sectionSingles') },
            { id: 'sealed' as const, label: t('marketplace.sectionSealed') },
          ]).map(({ id, label }) => (
            <button
              key={id}
              onClick={() => setSection(id)}
              className={`flex-1 h-9 rounded-full text-[11px] font-black transition-all ${
                section === id ? 'bg-brand-cyan text-brand-darker' : 'text-slate-400 hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
          {onLive && (
            <button
              onClick={onLive}
              className="flex-1 h-9 rounded-full text-[11px] font-black text-slate-400 hover:text-white transition-all flex items-center justify-center gap-1.5"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-brand-red"></span>
              {t('marketplace.sectionLive')}
            </button>
          )}
        </div>

        {/* Filter & Sort Bar */}
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            {/* Filter Button — opens the bottom sheet */}
            <button
              onClick={openSheet}
              className={`flex-shrink-0 flex items-center gap-2 h-9 px-4 rounded-full text-[10px] font-black uppercase tracking-wider transition-all border active:scale-95 ${activeFilterCount > 0
                ? 'bg-brand-green/15 text-brand-green border-brand-green/40'
                : 'bg-white/5 text-slate-300 border-white/10 hover:bg-white/10 hover:text-white'
                }`}
            >
              <i className="fa-solid fa-sliders"></i>
              {t('marketplace.filters') || 'Filters'}
              {activeFilterCount > 0 && (
                <span className="w-4 h-4 rounded-full bg-brand-green text-brand-darker text-[8px] font-black flex items-center justify-center">
                  {activeFilterCount}
                </span>
              )}
            </button>

            {/* Grid density toggle — 2 comfortable / 3 compact columns */}
            <button
              onClick={toggleGridCols}
              aria-label={gridCols === 2 ? 'Switch to compact grid' : 'Switch to large grid'}
              className="flex-shrink-0 w-9 h-9 rounded-full bg-white/5 text-slate-300 border border-white/10 hover:bg-white/10 hover:text-white flex items-center justify-center transition-all active:scale-95"
            >
              <i className={`fa-solid ${gridCols === 2 ? 'fa-table-cells' : 'fa-table-cells-large'} text-xs`}></i>
            </button>

            {/* Sort Options — Thai labels outgrow narrow screens, so the pill
                group scrolls sideways instead of pushing pills off-screen */}
            <div className="flex-1 min-w-0 overflow-x-auto [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none]">
              <div className="flex w-max ml-auto bg-white/5 rounded-full p-1 border border-white/10">
                {([
                  { id: 'best_deals', label: t('marketplace.deals') },
                  { id: 'newest', label: t('marketplace.new') },
                  { id: 'price_asc', label: t('marketplace.lowPrice') },
                  { id: 'price_desc', label: t('marketplace.highPrice') }
                ] as const).map(sort => (
                  <button
                    key={sort.id}
                    onClick={() => setSortOrder(sort.id)}
                    className={`px-3 py-1.5 rounded-full text-[9px] font-black uppercase whitespace-nowrap transition-all ${sortOrder === sort.id ? 'bg-brand-cyan text-brand-darker shadow-md' : 'text-slate-500 hover:text-white'}`}
                  >
                    {sort.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Applied filters — removable without reopening the sheet */}
          {activeFilterCount > 0 && (
            <div className="flex items-center gap-2 overflow-x-auto -mx-3 px-3 [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none]">
              {selectedGame !== 'all' && (
                <AppliedChip label={getGame(selectedGame).shortName} onRemove={() => setSelectedGame('all')} />
              )}
              {selectedLanguage !== 'all' && (
                <AppliedChip label={languageLabel(selectedLanguage)} onRemove={() => setSelectedLanguage('all')} />
              )}
              {(priceRange[0] > 0 || priceRange[1] < PRICE_MAX) && (
                <AppliedChip label={priceRangeLabel(priceRange)} onRemove={() => setPriceRange([0, PRICE_MAX])} />
              )}
              {gradingApplies && (
                <AppliedChip
                  label={gradingFilterLabel(gradingFilter, gradingWords)}
                  onRemove={() => setGradingFilter(NO_GRADING_FILTER)}
                />
              )}
            </div>
          )}
        </div>
      </div>

      {/* Scrollable Listings Grid */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-3 [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none]" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 100px)' }}>
        {/* Market movers above the listings, while browsing (not searching) singles.
            Off for everyone until a better UI exists; see MARKET_MOVERS_ENABLED. */}
        {MARKET_MOVERS_ENABLED && !debouncedSearch && section === 'singles' && (
          <MarketMovers
            game={selectedGame}
            onSelectCard={onSelectCard}
            formatPrice={(thb) => {
              const v = thb * exchangeRate;
              return `${CURRENCY_SYMBOLS[currency] || currency}${v < 1 ? v.toFixed(2) : Math.round(v).toLocaleString()}`;
            }}
            className="mb-4"
          />
        )}
        {/* While a new sort or filter is being read, the previous tiles dim
            and stop taking taps. The short delay keeps an answer that lands
            within a frame or two from flickering. */}
        <div
          aria-busy={showingStale}
          className={`grid ${gridCols === 3 ? 'grid-cols-3 gap-1.5' : 'grid-cols-2 gap-3'} ${showingStale ? 'opacity-40 pointer-events-none' : ''}`}
          style={{ transition: showingStale ? 'opacity 150ms ease 80ms' : 'opacity 100ms ease' }}
        >
          {listings.length > 0 ? listings.map((listing, idx) => (
            <MarketplaceListingTile
              key={listing.id}
              listing={listing}
              eager={idx < 6}
              compact={gridCols === 3}
              currency={currency}
              exchangeRate={exchangeRate}
              currentUserId={currentUserId}
              onOpen={openListing}
              onSellerClick={openSeller}
              onBuyNow={buyNow}
              onMakeOffer={makeOffer}
              onRequireAuth={requireAuth}
            />
          )) : !isLoading ? (
            <div className="col-span-full text-center py-20 px-6">
              <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-white/5 mb-4">
                <i className="fa-solid fa-satellite-dish text-2xl text-slate-600"></i>
              </div>
              <h3 className={`text-white font-bold text-sm mb-1 ${isThai ? '' : 'uppercase tracking-widest'}`}>{t('marketplace.emptyTitle')}</h3>
              <p className="text-slate-500 text-xs">
                {section === 'sealed' ? t('marketplace.sealedEmpty') : t('marketplace.emptyBody')}
              </p>
              {catalogMatches.length > 0 && section !== 'sealed' && (
                <div className="mt-6 text-left max-w-sm mx-auto">
                  <p className={`text-[10px] text-slate-400 font-black mb-1 ${isThai ? '' : 'uppercase tracking-[0.2em]'}`}>
                    {t('searchFallback.title').replace('{q}', debouncedSearch.trim())}
                  </p>
                  <p className="text-xs text-slate-500 mb-3">{t('searchFallback.hint')}</p>
                  <div className="space-y-2">
                    {catalogMatches.map((card) => (
                      <button
                        key={card.id}
                        onClick={() => onSelectCard(card)}
                        className="w-full flex items-center gap-3 p-2 rounded-xl bg-white/5 border border-white/10 hover:bg-white/10 active:scale-[0.99] transition-all text-left"
                      >
                        <span className="w-10 h-14 rounded-md overflow-hidden bg-brand-darker flex-shrink-0">
                          {card.images?.small && (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={getThumbnailUrl(card.images.small)} alt="" loading="lazy" className="w-full h-full object-cover" />
                          )}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-white text-sm font-bold truncate">{card.name}</span>
                          <span className="block text-slate-500 text-[11px] truncate">
                            {card.set}{card.marketPrice ? ` · ฿${Math.round(card.marketPrice).toLocaleString()}` : ''}
                          </span>
                        </span>
                        <span className={`text-brand-cyan text-[10px] font-black ${isThai ? '' : 'uppercase tracking-widest'}`}>{t('searchFallback.viewCard')}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <button
                onClick={() => { setSelectedGame('all'); setSelectedLanguage('all'); setPriceRange([0, PRICE_MAX]); setGradingFilter(NO_GRADING_FILTER); setSearchQuery(''); }}
                className="mt-4 text-brand-cyan text-xs font-bold uppercase tracking-widest hover:text-white transition-colors"
              >
                {t('marketplace.clearFilters') || 'Reset Filters'}
              </button>
            </div>
          ) : null}

          {/* Loading skeleton: the first load and the next page. A new sort
              dims the tiles above instead; skeletons under them would sit
              below the fold. */}
          {isLoading && !showingStale && [1, 2, 3, 4, 5, 6].map(i => (
            <div key={`skeleton-${i}`} className="bg-slate-800/50 border border-white/5 rounded-xl overflow-hidden animate-pulse">
              <div className="aspect-[3/4] bg-white/5" />
              <div className="p-2 space-y-2">
                <div className="h-3 bg-white/5 rounded w-3/4" />
                <div className="h-2 bg-white/5 rounded w-1/2" />
              </div>
            </div>
          ))}

          {/* Infinite scroll trigger */}
          {!isLoading && hasMore && <div ref={observerRef} className="col-span-full h-8" />}

          {/* End of results */}
          {!isLoading && !hasMore && listings.length > 0 && (
            <p className="col-span-full text-center text-[10px] text-slate-600 font-bold uppercase tracking-widest py-4">
              — {listings.length} listings shown —
            </p>
          )}
        </div>
      </div>

      {/* Filter bottom sheet — portaled so the SPA shell's transforms/overflow
          can't clip it. Stays mounted; open/close is pure CSS transitions with
          `inert` gating interaction. Interactivity is state-driven on purpose:
          exit-animation-driven unmounting (AnimatePresence-style) leaves an
          invisible backdrop eating taps whenever the animation clock is
          throttled (hidden/backgrounded tab), because the exit never finishes. */}
      {mounted && createPortal(
        <>
          <div
            onClick={() => setSheetOpen(false)}
            inert={!sheetOpen}
            className="fixed inset-0 z-[60] bg-black/70 backdrop-blur-sm"
            style={{ opacity: sheetOpen ? 1 : 0, transition: 'opacity 300ms ease' }}
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t('marketplace.filters') || 'Filters'}
            inert={!sheetOpen}
            className="fixed inset-x-0 bottom-0 z-[61] bg-slate-900 rounded-t-[1.75rem] border-t border-x border-white/10 shadow-2xl shadow-black/60 max-h-[85dvh] flex flex-col"
            style={{
              transform: sheetOpen ? 'translateY(0%)' : 'translateY(100%)',
              transition: 'transform 350ms cubic-bezier(0.32, 0.72, 0, 1)',
            }}
          >
                {/* Handle — also a tap target to dismiss */}
                <div onClick={() => setSheetOpen(false)} className="pt-3 pb-1 flex justify-center flex-shrink-0">
                  <div className="w-10 h-1 rounded-full bg-white/20" />
                </div>

                {/* Header */}
                <div className="flex items-center justify-between px-6 pt-1 pb-4 flex-shrink-0">
                  <h3 className="text-white text-base font-black uppercase tracking-widest">
                    {t('marketplace.filters') || 'Filters'}
                  </h3>
                  <button
                    onClick={resetDrafts}
                    className="text-[10px] font-black uppercase tracking-widest text-slate-400 hover:text-white transition-colors"
                  >
                    {t('marketplace.reset') || 'Reset'}
                  </button>
                </div>

                {/* Sections */}
                <div className="flex-1 overflow-y-auto overscroll-contain px-6 pb-6 space-y-7">
                  {/* Game */}
                  <section>
                    <label className={sheetSectionLabelClass}>{t('marketplace.game') || 'Card Game'}</label>
                    <div className="flex flex-wrap gap-2">
                      {[{ id: 'all', shortName: t('marketplace.allGames') || 'All Games' }, ...gamesAvailableInLanguage(draftLanguage)].map(g => (
                        <button key={g.id} onClick={() => setDraftGame(g.id)} className={sheetChipClass(draftGame === g.id)}>
                          {draftGame === g.id && <i className="fa-solid fa-check text-[10px]"></i>}
                          {g.shortName}
                        </button>
                      ))}
                    </div>
                  </section>

                  {/* Language */}
                  <section>
                    <label className={sheetSectionLabelClass}>{t('marketplace.language') || 'Language'}</label>
                    <div className="flex flex-wrap gap-2">
                      <button onClick={() => setDraftLanguage('all')} className={sheetChipClass(draftLanguage === 'all')}>
                        <i className="fa-solid fa-globe text-[11px]"></i>
                        {t('marketplace.allLanguages') || 'All'}
                      </button>
                      {CATALOG_LANGUAGES.map(lang => (
                        <button
                          key={lang.code}
                          onClick={() => {
                            setDraftLanguage(lang.code);
                            // The drafted game may not exist in the new language
                            // (its chip is about to disappear) — fall back to all.
                            if (draftGame !== 'all' && !gamesAvailableInLanguage(lang.code).some(g => g.id === draftGame)) {
                              setDraftGame('all');
                            }
                          }}
                          className={sheetChipClass(draftLanguage === lang.code)}
                        >
                          <img src={lang.flagUrl} alt="" className="w-4 h-4 rounded-full object-cover" />
                          {languageLabel(lang.code)}
                        </button>
                      ))}
                    </div>
                  </section>

                  {/* Grading — singles only; a sealed product is never graded.
                      Company and grade floor appear once "Graded" is picked, so
                      the common case (any card) stays a three-chip row. */}
                  {section !== 'sealed' && (
                    <section>
                      <label className={sheetSectionLabelClass}>{t('marketplace.grading') || 'Grading'}</label>
                      <div className="flex flex-wrap gap-2">
                        {([
                          { id: 'any' as const, label: t('marketplace.gradingAny') || 'Any', icon: 'fa-layer-group' },
                          { id: 'raw' as const, label: gradingWords.raw, icon: 'fa-clone' },
                          { id: 'graded' as const, label: gradingWords.graded, icon: 'fa-certificate' },
                        ]).map(({ id, label, icon }) => (
                          <button
                            key={id}
                            onClick={() => setDraftGrading(id === 'graded' ? { ...draftGrading, grading: 'graded' } : { ...NO_GRADING_FILTER, grading: id })}
                            className={sheetChipClass(draftGrading.grading === id)}
                          >
                            <i className={`fa-solid ${icon} text-[11px]`}></i>
                            {label}
                          </button>
                        ))}
                      </div>
                      {draftGrading.grading === 'graded' && (
                        <div className="mt-4 space-y-4 animate-fadeIn">
                          <div>
                            <span className="text-[9px] text-slate-500 font-black uppercase tracking-widest mb-2 block">
                              {t('marketplace.gradingCompany') || 'Grading company'}
                            </span>
                            <div className="flex flex-wrap gap-2">
                              <button
                                onClick={() => setDraftGrading({ ...draftGrading, gradingCompany: '' })}
                                className={sheetChipClass(!draftGrading.gradingCompany)}
                              >
                                {t('marketplace.anyCompany') || 'Any company'}
                              </button>
                              {LISTING_GRADING_COMPANIES.map((company) => (
                                <button
                                  key={company}
                                  onClick={() => setDraftGrading({ ...draftGrading, gradingCompany: company })}
                                  className={sheetChipClass(draftGrading.gradingCompany === company)}
                                >
                                  {company}
                                </button>
                              ))}
                            </div>
                          </div>
                          <div>
                            <span className="text-[9px] text-slate-500 font-black uppercase tracking-widest mb-2 block">
                              {t('marketplace.minGrade') || 'Minimum grade'}
                            </span>
                            <div className="flex flex-wrap gap-2">
                              <button
                                onClick={() => setDraftGrading({ ...draftGrading, minGrade: 0 })}
                                className={sheetChipClass(draftGrading.minGrade === 0)}
                              >
                                {t('marketplace.anyGrade') || 'Any grade'}
                              </button>
                              {MIN_GRADE_OPTIONS.map((grade) => (
                                <button
                                  key={grade}
                                  onClick={() => setDraftGrading({ ...draftGrading, minGrade: grade })}
                                  className={sheetChipClass(draftGrading.minGrade === grade)}
                                >
                                  {minGradeLabel(grade)}
                                </button>
                              ))}
                            </div>
                          </div>
                        </div>
                      )}
                    </section>
                  )}

                  {/* Price */}
                  <section>
                    <label className={sheetSectionLabelClass}>{t('marketplace.priceRange') || 'Price Range'}</label>
                    <div className="flex flex-wrap gap-2 mb-4">
                      {PRICE_PRESETS.map(([min, max]) => (
                        <button
                          key={`${min}-${max}`}
                          onClick={() => setDraftPrice([min, max])}
                          className={sheetChipClass(draftPrice[0] === min && draftPrice[1] === max)}
                        >
                          {priceRangeLabel([min, max])}
                        </button>
                      ))}
                    </div>
                    <div className="flex items-center gap-3">
                      <div className="flex-1">
                        <span className="text-[9px] text-slate-500 font-black uppercase tracking-widest mb-1.5 block">
                          {t('marketplace.minPrice') || 'Min'}
                        </span>
                        <div className="flex items-center h-11 rounded-xl bg-white/5 border border-white/10 focus-within:border-brand-green/50 px-3.5 transition-colors">
                          <span className="text-slate-500 text-xs font-bold mr-1.5">{currencySymbol}</span>
                          <input
                            type="text"
                            inputMode="numeric"
                            placeholder="0"
                            value={draftPrice[0] === 0 ? '' : draftPrice[0]}
                            onChange={(e) => {
                              const n = Number(e.target.value.replace(/\D/g, '')) || 0;
                              setDraftPrice([n, draftPrice[1]]);
                            }}
                            className="w-full bg-transparent text-white text-sm font-bold focus:outline-none placeholder:text-slate-600"
                          />
                        </div>
                      </div>
                      <span className="text-slate-600 font-bold mt-5">–</span>
                      <div className="flex-1">
                        <span className="text-[9px] text-slate-500 font-black uppercase tracking-widest mb-1.5 block">
                          {t('marketplace.maxPrice') || 'Max'}
                        </span>
                        <div className="flex items-center h-11 rounded-xl bg-white/5 border border-white/10 focus-within:border-brand-green/50 px-3.5 transition-colors">
                          <span className="text-slate-500 text-xs font-bold mr-1.5">{currencySymbol}</span>
                          <input
                            type="text"
                            inputMode="numeric"
                            placeholder="∞"
                            value={draftPrice[1] === PRICE_MAX ? '' : draftPrice[1]}
                            onChange={(e) => {
                              const raw = e.target.value.replace(/\D/g, '');
                              setDraftPrice([draftPrice[0], raw === '' ? PRICE_MAX : Number(raw)]);
                            }}
                            className="w-full bg-transparent text-white text-sm font-bold focus:outline-none placeholder:text-slate-600"
                          />
                        </div>
                      </div>
                    </div>
                  </section>
                </div>

                {/* Apply */}
                <div className="flex-shrink-0 px-6 pt-4 border-t border-white/10 bg-slate-900" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 20px)' }}>
                  <button
                    onClick={applyDrafts}
                    className="w-full h-12 rounded-xl bg-brand-green text-brand-darker font-black uppercase tracking-[0.2em] text-xs hover:bg-brand-green/90 active:scale-[0.98] transition-all shadow-lg shadow-brand-green/20"
                  >
                    {t('marketplace.showResults') || 'Show Results'}
                  </button>
                </div>
          </div>
        </>,
        document.body
      )}
    </div>
  );
};

export default Marketplace;
