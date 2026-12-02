import React, { useState, useMemo, useRef, useEffect, useDeferredValue } from 'react';
import dynamic from 'next/dynamic';
import { CustomCollection, Card, CardCondition, UserCollectionItem, OrphanListing } from '../types';
import { MAX_LISTING_UNITS } from '@/lib/listingSiblings';
import { COLLECTION_FOLDERS, MOCK_CARDS } from '../constants';
import ListingForm from './ListingForm';
import { useBetaFeatures } from '@/lib/hooks/useBetaFeatures';
import { useWishlistDemand } from '@/lib/hooks/useWishlistDemand';
import MostWantedList from './MostWantedList';
import BulkListSheet, { type BulkListRow } from './BulkListSheet';
import MasterSetPicker from './MasterSetPicker';
import GamePicker from './GamePicker';
import SetBrowser from './SetBrowser';
import MasterSetDetail from './MasterSetDetail';
import { gameHasMultipleLanguages } from '@/lib/games';
import { ApiSet } from '../services/pokemonService';
import CardDetails from './CardDetails';
import { useTranslation } from '@/lib/hooks/useTranslation';
import { useToast } from '@/lib/contexts/ToastContext';
import { useSearchResolution } from '@/lib/hooks/useSearchResolution';
import { cardMatchesQuery, prepareCardKeys, prepareQueryKeys } from '@/lib/search/clientMatch';
import Image from 'next/image';
import { getThumbnailUrl, getPreviewUrl, shouldSkipNextOptimization } from '@/lib/imageUtils';
import { WishlistShareButton } from './wishlist/WishlistShareSheet';
import { priceSourceText, useCardMarketContext } from './CardMarketContext';
import { saleConditionLabel } from '@/lib/marketContext';
import { isGiftSeason } from '@/lib/wishlistShare';

// recharts is ~100KB. Defer until the chart actually renders.
const PriceChart = dynamic(() => import('./PriceChart'), {
    ssr: false,
    loading: () => (
        <div className="w-full h-64 rounded-lg bg-brand-darker/40 animate-pulse" />
    ),
});

interface VaultProps {
  customCollections: CustomCollection[];
  wishlist: Card[];
  onUpdateCollections: (collections: CustomCollection[]) => void;
  onAddToCollection: (card: Card) => void;
  onToggleWishlist: (card: Card) => void;
  onListCard: (colId: string, item: UserCollectionItem, card: Card) => void;
  onRemoveListing: (colId: string, item: UserCollectionItem, card: Card) => void | Promise<void>;
  onUpdateListingPrice: (colId: string, item: UserCollectionItem, card: Card, price: number) => Promise<void>;
  /**
   * Copies on the market for a listing entry (the Quantity control). Omitted
   * and the control is not rendered.
   */
  onUpdateListingUnits?: (colId: string, item: UserCollectionItem, card: Card, units: number) => Promise<void>;
  /** Live listings with no vault item behind them, rendered as entries of their own. */
  orphanListings?: OrphanListing[];
  listingTarget: { colId: string, item: UserCollectionItem, card: Card } | null;
  onCancelListing: () => void;
  onPublishListing: (data: any) => void;
  totalValue: number;
  currencySymbol: string;
  currency: string;
  exchangeRate: number;
  onRemoveFromCollection?: (collectionId: string, itemId: string) => Promise<void>;
  /**
   * Card id from a stale-listing nudge (/?tab=vault&reprice=<cardId>). Opens
   * the listings view with that card's inline price editor already open, so a
   * "reprice to ฿X" push lands on the control instead of on a list.
   */
  repriceCardId?: string | null;
  /**
   * Lists several vault cards at once. Omitted and the multi-select action bar
   * never appears, so a surface that cannot handle bulk simply keeps the
   * one-at-a-time flow.
   */
  onBulkListCards?: (
    rows: BulkListRow[],
    opts: { condition: CardCondition; useCatalogArt: boolean },
  ) => Promise<void>;
  /**
   * The signed-in seller. The reprice editor leaves their own shop out of
   * "lowest other listing"; without it that line is not shown.
   */
  currentUserId?: string | null;
}

type VaultView = 'folders' | 'wishlist' | 'listings' | 'collections' | 'master-game' | 'master' | 'sets' | 'set-detail';
type SortOption = 'date_desc' | 'date_asc' | 'price_desc' | 'price_asc' | 'name_asc';
// Order of a seller's own listings. 'over_market' puts the asking prices furthest
// above the market price first: the rows a repricing pass is looking for.
type ListingSortOption = 'listed_desc' | 'listed_asc' | 'ask_desc' | 'ask_asc' | 'name_asc' | 'over_market';
const LISTING_SORTS: ListingSortOption[] = ['listed_desc', 'listed_asc', 'ask_desc', 'ask_asc', 'name_asc', 'over_market'];

const Vault: React.FC<VaultProps> = ({
  customCollections,
  wishlist,
  onUpdateCollections,
  onAddToCollection,
  onToggleWishlist,
  onListCard,
  onRemoveListing,
  onUpdateListingPrice,
  onUpdateListingUnits,
  orphanListings = [],
  listingTarget,
  onCancelListing,
  onPublishListing,
  totalValue,
  currencySymbol,
  currency,
  exchangeRate,
  onRemoveFromCollection,
  repriceCardId,
  onBulkListCards,
  currentUserId = null
}) => {
  const { t, isThai } = useTranslation();
  const { showToast } = useToast();
  const [view, setView] = useState<VaultView>('folders');
  const [selectedGame, setSelectedGame] = useState<string>('pokemon');
  const [selectedRegion, setSelectedRegion] = useState<string>('');
  const [selectedSet, setSelectedSet] = useState<ApiSet | null>(null);
  const [selectedLanguage, setSelectedLanguage] = useState<'en' | 'jp' | 'th'>('en');
  const [isSelectingForListing, setIsSelectingForListing] = useState(false);
  // Which tab the listing form opens on. The Auction House's "Start an
  // auction" door lands here via /?tab=vault with a one-shot flag (the
  // cs_open_offers pattern), opens the card picker straight away and
  // pre-selects the auction tab, so a seller never has to know the auction
  // lives inside the ordinary listing form.
  const [listingIntent, setListingIntent] = useState<'fixed' | 'auction'>('fixed');
  useEffect(() => {
    try {
      if (sessionStorage.getItem('cs_start_auction') !== '1') return;
      sessionStorage.removeItem('cs_start_auction');
    } catch {
      return;
    }
    setListingIntent('auction');
    setView('listings');
    setIsSelectingForListing(true);
  }, []);
  // Auction actions render only for 'auctions' grant holders (GRANT_ONLY).
  const { hasBeta } = useBetaFeatures();
  const canAuction = hasBeta('auctions');
  // A listed card being moved to auction. The fixed-price listing is retired
  // only once the auction actually exists (see the ListingForm onSuccess), so
  // dismissing the form leaves the card on the market untouched.
  const switchFromListingRef = useRef<{ colId: string; item: UserCollectionItem; card: Card } | null>(null);
  const switchToAuction = (colId: string, item: UserCollectionItem, card: Card) => {
    switchFromListingRef.current = { colId, item, card };
    setListingIntent('auction');
    onListCard(colId, item, card);
  };
  // Inline quick price edit on an active listing (one at a time, keyed by item id)
  const [editingPriceItemId, setEditingPriceItemId] = useState<string | null>(null);
  const [priceDraft, setPriceDraft] = useState('');
  // Inline copies editor on a listing entry (same one-at-a-time rule).
  const [editingUnitsItemId, setEditingUnitsItemId] = useState<string | null>(null);
  const [unitsDraft, setUnitsDraft] = useState(1);
  const [isSavingUnits, setIsSavingUnits] = useState(false);
  const repriceHandledRef = useRef<string | null>(null);

  // Multi-select for bulk listing, keyed by collection-item id. Empty set =
  // ordinary single-tap behaviour, so the existing one-card flow is untouched
  // until the seller deliberately starts a selection.
  const [selectedForBulk, setSelectedForBulk] = useState<Set<string>>(new Set());
  const [bulkSubmitting, setBulkSubmitting] = useState(false);
  const [bulkSheetOpen, setBulkSheetOpen] = useState(false);
  const longPressRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const toggleBulkSelection = (itemId: string) => {
    setSelectedForBulk((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };
  // 450ms: long enough not to fire on a normal tap, short enough not to feel
  // stuck. Cancelled on touchmove so a scroll never starts a selection.
  const startLongPress = (itemId: string) => {
    cancelLongPress();
    longPressRef.current = setTimeout(() => toggleBulkSelection(itemId), 450);
  };
  const cancelLongPress = () => {
    if (longPressRef.current) { clearTimeout(longPressRef.current); longPressRef.current = null; }
  };
  const [isSavingPrice, setIsSavingPrice] = useState(false);
  // Snapshots are daily (the portfolio-snapshots cron), so the shortest window
  // that can hold more than the live point is a week; 1D only ever showed the
  // empty state.
  const [timeframe, setTimeframe] = useState<'1W' | '1M' | '3M' | '1Y'>('1M');
  const [chartData, setChartData] = useState<{ date: string; label: string; price: number; items?: number }[]>([]);
  const [isLoadingChart, setIsLoadingChart] = useState(true);

  // Fetch real portfolio history from API. Each point already carries a real ISO
  // date and value from the snapshot pipeline — label every point from its own date
  // and let the chart's minTickGap thin them (no index-based blanking, which fought
  // the axis when the series was short).
  useEffect(() => {
    let cancelled = false;
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

    const fetchPortfolioHistory = async () => {
      setIsLoadingChart(true);
      try {
        const response = await fetch(`/api/portfolio/history?range=${timeframe}&t=${Date.now()}`, {
          cache: 'no-store',
          headers: { 'Cache-Control': 'no-cache' }
        });
        const result = await response.json();
        if (cancelled) return;

        if (result.success && Array.isArray(result.data)) {
          const formattedData = result.data.map((point: { date: string; value: number; items?: number }) => {
            const d = new Date(point.date);
            let label: string;
            if (timeframe === '1W') label = dayNames[d.getDay()];
            else if (timeframe === '1Y') label = monthNames[d.getMonth()];
            // Day numbers alone ("10 14 18 ... 3 6") lost the month boundary.
            else label = `${monthNames[d.getMonth()]} ${d.getDate()}`;
            return { date: point.date, label, price: point.value, items: point.items };
          });
          setChartData(formattedData);
        } else {
          setChartData([]);
        }
      } catch {
        if (!cancelled) setChartData([]);
      } finally {
        if (!cancelled) setIsLoadingChart(false);
      }
    };

    fetchPortfolioHistory();
    return () => { cancelled = true; };
  }, [timeframe]);

  // Movement across the tracked window: first real point to the live "now" point.
  const percentageChange = useMemo(() => {
    if (chartData.length < 2) return 0;
    const firstPrice = chartData[0].price;
    const lastPrice = chartData[chartData.length - 1].price;
    if (firstPrice === 0) return 0;
    return ((lastPrice - firstPrice) / firstPrice) * 100;
  }, [chartData]);

  // The same move in baht, for the line under the window pills: a percentage
  // alone leaves people guessing what it is worth.
  const valueChange = useMemo(() => {
    if (chartData.length < 2) return 0;
    return chartData[chartData.length - 1].price - chartData[0].price;
  }, [chartData]);

  const hasHistory = chartData.length >= 2;

  // Card Details Popup State
  const [viewingCard, setViewingCard] = useState<Card | null>(null);
  const [viewingItem, setViewingItem] = useState<{ colId: string, item: UserCollectionItem } | null>(null);

  // Collection View State
  const [collectionSearchQuery, setCollectionSearchQuery] = useState('');
  const [sortOption, setSortOption] = useState<SortOption>('date_desc');
  const [isSortMenuOpen, setIsSortMenuOpen] = useState(false);
  const sortMenuRef = useRef<HTMLDivElement>(null);

  // Listings view: find one listing among hundreds, and order them. A seller
  // with 328 listings had only the order they were loaded in and a long scroll.
  const [listingSearchQuery, setListingSearchQuery] = useState('');
  const [listingSort, setListingSort] = useState<ListingSortOption>('listed_desc');

  // Hardware back inside the Vault. The page shell owns the single Capacitor
  // backButton listener and dispatches a cancelable 'vault-back' event while
  // this tab is active. Consume it (preventDefault) when there is an overlay
  // to close or a sub-view to step out of — a card open from a collection
  // must land back in that collection, not at the Vault root — and leave it
  // unconsumed at the root so the shell's tab fallback runs.
  useEffect(() => {
    const handleBack = (event: Event) => {
      const consume = (step: () => void) => { event.preventDefault(); step(); };

      if (viewingCard) return consume(() => { setViewingCard(null); setViewingItem(null); });
      if (listingTarget) return consume(() => onCancelListing());
      if (isSelectingForListing) return consume(() => setIsSelectingForListing(false));
      if (view === 'set-detail') return consume(() => setView('sets'));
      if (view === 'sets') return consume(() => setView(gameHasMultipleLanguages(selectedGame) ? 'master' : 'master-game'));
      if (view === 'master') return consume(() => setView('master-game'));
      if (view !== 'folders') return consume(() => setView('folders'));
      // At the Vault root — leave unconsumed, the shell decides.
    };

    window.addEventListener('vault-back', handleBack);
    return () => window.removeEventListener('vault-back', handleBack);
  }, [view, selectedGame, viewingCard, listingTarget, isSelectingForListing, onCancelListing]);

  // Close sort menu when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (sortMenuRef.current && !sortMenuRef.current.contains(event.target as Node)) {
        setIsSortMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Close sort menu when clicking outside

  // Flatten all owned card IDs for fast lookup in Master Set view
  const ownedCardIds = useMemo(() => {
    const ids = new Set<string>();
    customCollections.forEach(col => {
      col.items.forEach(item => {
        if (item.quantity > 0) {
          ids.add(item.cardId);
        }
      });
    });
    return ids;
  }, [customCollections]);

  // Create wishlist card IDs Set for fast lookup
  const wishlistCardIds = useMemo(() => new Set(wishlist.map(card => card.id)), [wishlist]);

  const myVaultListings = useMemo(() => {
    const list: { colId: string, item: UserCollectionItem, card: Card }[] = [];
    // One entry per market group (the rows Edit price, Remove and Quantity
    // act on). Two vault copies listed at the same condition used to show as
    // two entries whose buttons did the same thing.
    const seen = new Set<string>();
    customCollections.forEach(col => {
      col.items.forEach(item => {
        if (!item.isListing) return;
        const key = item.listedGroupKey ?? `${item.cardId}|${item.condition}`;
        if (seen.has(key)) return;
        seen.add(key);
        const card = item.card || MOCK_CARDS.find(c => c.id === item.cardId);
        if (card) list.push({ colId: col.id, item, card });
      });
    });
    // Live listings with no vault item behind them (one copy sold and
    // fulfilment removed the item while the rest stayed on the market). An
    // empty colId marks the entry as item-less; price, quantity and Remove
    // are keyed by card + condition, so they work on it all the same.
    orphanListings.forEach(orphan => {
      list.push({
        colId: '',
        item: {
          id: `listing:${orphan.id}`,
          cardId: orphan.cardId,
          card: orphan.card,
          quantity: orphan.units,
          condition: orphan.condition,
          purchasePrice: 0,
          addedAt: orphan.createdAt,
          isListing: true,
          listingPrice: orphan.price,
          listingStatus: orphan.status,
          listedUnits: orphan.units,
          listedGroupKey: `${orphan.cardId}|${orphan.condition}`,
        },
        card: orphan.card,
      });
    });
    return list;
  }, [customCollections, orphanListings]);

  // Combined flat list of all cards in collection
  const allVaultItems = useMemo(() => {
    const list: { colId: string, item: UserCollectionItem, card: Card }[] = [];
    customCollections.forEach(col => {
      col.items.forEach(item => {
        const card = item.card || MOCK_CARDS.find(c => c.id === item.cardId);
        if (card) list.push({ colId: col.id, item, card });
      });
    });
    return list;
  }, [customCollections]);

  // Search keys per card, folded once per collection change instead of on
  // every keystroke: a big vault re-filters on each character typed.
  const vaultCardKeys = useMemo(
    () => allVaultItems.map(({ card }) => prepareCardKeys(card)),
    [allVaultItems],
  );

  // The filter trails the input so typing stays responsive on a large vault.
  // The resolution lets the box match a species by any of its names (Magikarp
  // finds コイキング and คอยคิง cards); exact names only, never typo guesses.
  const deferredSearchQuery = useDeferredValue(collectionSearchQuery);
  const searchQueryKeys = useMemo(() => prepareQueryKeys(deferredSearchQuery), [deferredSearchQuery]);
  const searchResolution = useSearchResolution(collectionSearchQuery);

  // Filter and Sort Items
  const processedItems = useMemo(() => {
    // Copy even when unfiltered: the sort below works in place and must not
    // reorder allVaultItems, which other views read.
    const filtered = searchQueryKeys.key
      ? allVaultItems.filter((_, i) => cardMatchesQuery(vaultCardKeys[i], searchQueryKeys, searchResolution))
      : allVaultItems.slice();

    return filtered.sort((a, b) => {
      switch (sortOption) {
        case 'name_asc':
          return a.card.name.localeCompare(b.card.name);
        case 'price_desc':
          return b.card.marketPrice - a.card.marketPrice;
        case 'price_asc':
          return a.card.marketPrice - b.card.marketPrice;
        case 'date_asc':
          return new Date(a.item.addedAt).getTime() - new Date(b.item.addedAt).getTime();
        case 'date_desc':
        default:
          return new Date(b.item.addedAt).getTime() - new Date(a.item.addedAt).getTime();
      }
    });
  }, [allVaultItems, vaultCardKeys, searchQueryKeys, searchResolution, sortOption]);

  // The same search the collection view uses, over the seller's own listings.
  const listingCardKeys = useMemo(
    () => myVaultListings.map(({ card }) => prepareCardKeys(card)),
    [myVaultListings],
  );
  const deferredListingQuery = useDeferredValue(listingSearchQuery);
  const listingQueryKeys = useMemo(() => prepareQueryKeys(deferredListingQuery), [deferredListingQuery]);
  const listingResolution = useSearchResolution(listingSearchQuery);

  const visibleListings = useMemo(() => {
    const filtered = listingQueryKeys.key
      ? myVaultListings.filter((_, i) => cardMatchesQuery(listingCardKeys[i], listingQueryKeys, listingResolution))
      : myVaultListings.slice();
    const listedTime = (e: { item: UserCollectionItem }) => new Date(e.item.listedAt || e.item.addedAt).getTime() || 0;
    const ask = (e: { item: UserCollectionItem }) => e.item.listingPrice ?? 0;
    // Asking price over market price; a card with no market price has nothing to
    // be above, so it sorts last.
    const overMarket = (e: { item: UserCollectionItem; card: Card }) =>
      e.card.marketPrice > 0 ? ask(e) / e.card.marketPrice : -1;
    return filtered.sort((a, b) => {
      switch (listingSort) {
        case 'name_asc': return a.card.name.localeCompare(b.card.name);
        case 'ask_desc': return ask(b) - ask(a);
        case 'ask_asc': return ask(a) - ask(b);
        case 'over_market': return overMarket(b) - overMarket(a);
        case 'listed_asc': return listedTime(a) - listedTime(b);
        case 'listed_desc':
        default: return listedTime(b) - listedTime(a);
      }
    });
  }, [myVaultListings, listingCardKeys, listingQueryKeys, listingResolution, listingSort]);

  // Live figures for the card whose price editor is open. The price stored on
  // the Vault row is as old as the last nightly refresh (and was as old as the
  // day the card was added until 2026-12); a seller setting a price gets the
  // catalog's current number, the cheapest other listing and what it sold for.
  const editingListing = useMemo(
    () => (editingPriceItemId ? myVaultListings.find(({ item }) => item.id === editingPriceItemId) ?? null : null),
    [editingPriceItemId, myVaultListings],
  );
  // Not for a slab: the figures are the ungraded card's (catalog price, cheapest
  // ungraded listing), and offering them as a one-tap price for a PSA 10 would
  // be a wrong number. A slab keeps the editor it had, on the stored price.
  const editingIsSlab = !!editingListing && (!!editingListing.item.isGraded || !!editingListing.item.listingIsGraded);
  const repriceContext = useCardMarketContext(editingListing?.card.id, {
    excludeSeller: currentUserId,
    enabled: !!editingListing && !editingListing.card.isSealed && !editingIsSlab,
  });

  // Land a reprice nudge on the actual control. Declared here, AFTER
  // allVaultItems, because the dependency array is evaluated during render —
  // referencing it from above would be a temporal-dead-zone crash, not just
  // untidy. Runs once per card id, and only once the item exists.
  useEffect(() => {
    if (!repriceCardId || repriceHandledRef.current === repriceCardId) return;
    // myVaultListings, not allVaultItems: an item-less listing (OrphanListing)
    // has an entry here but no vault item.
    const match = myVaultListings.find(({ card }) => card.id === repriceCardId);
    if (!match) return;
    repriceHandledRef.current = repriceCardId;
    setView('listings');
    setEditingUnitsItemId(null);
    setEditingPriceItemId(match.item.id);
    setPriceDraft(String(match.item.listingPrice ?? ''));
  }, [repriceCardId, myVaultListings]);

  // Wishlist demand for everything in the vault. Batched and cached by the
  // hook, so the whole list costs one request rather than one per tile.
  const vaultCardIds = useMemo(
    () => [...new Set(allVaultItems.map(({ card }) => card.id))],
    [allVaultItems],
  );
  const demandCounts = useWishlistDemand(vaultCardIds);

  const handleRemoveCard = async (e: React.MouseEvent, colId: string, itemId: string) => {
    e.stopPropagation();
    if (confirm("Are you sure you want to remove this card from your collection?")) {
      if (onRemoveFromCollection) {
        try {
          await onRemoveFromCollection(colId, itemId);
          showToast('Card removed successfully.', 'success');
        } catch (error: any) {
          console.error('Failed to remove card:', error);
          const detail = error?.message ? `: ${error.message}` : '';
          showToast(`Couldn't remove the card${detail}. Try refreshing your Vault.`, 'error');
        }
      } else {
        // Fallback for legacy
        const col = customCollections.find(c => c.id === colId);
        if (col) {
          const updatedItems = col.items.filter(item => item.id !== itemId);
          onUpdateCollections(customCollections.map(c => c.id === colId ? { ...c, items: updatedItems } : c));
        }
      }
    }
  };

  const getSortLabel = () => {
    switch (sortOption) {
      case 'price_desc': return isThai ? 'ราคา (สูง-ต่ำ)' : 'Price (High-Low)';
      case 'price_asc': return isThai ? 'ราคา (ต่ำ-สูง)' : 'Price (Low-High)';
      case 'name_asc': return isThai ? 'ชื่อ (ก-ฮ)' : 'Name (A-Z)';
      default: return isThai ? 'วางขายล่าสุด' : 'Recently Added';
    }
  };

  const renderFolders = () => (
    <div className="space-y-4 animate-fadeIn pb-24">
      {/* Portfolio Header */}
      <div className="pt-4 relative">
        <div className="absolute top-0 right-0 w-32 h-32 bg-gradient-to-br from-brand-cyan to-brand-green opacity-20 blur-3xl rounded-full"></div>

        <div className="flex justify-between items-end mb-1 px-2">
          <p className="text-brand-cyan text-[10px] font-black uppercase tracking-[0.2em] italic skew-x-[-10deg]">{t('vault.myPortfolio')}</p>
          {hasHistory && (
            <div className={`flex items-center gap-1.5 px-2 py-1 rounded-md border ${percentageChange >= 0 ? 'bg-brand-green/10 border-brand-green/20' : 'bg-brand-red/10 border-brand-red/20'}`}>
              <i className={`fa-solid ${percentageChange >= 0 ? 'fa-arrow-trend-up text-brand-green' : 'fa-arrow-trend-down text-brand-red'} text-[10px]`}></i>
              <span className={`${percentageChange >= 0 ? 'text-brand-green' : 'text-brand-red'} text-[10px] font-black`}>
                {percentageChange >= 0 ? '+' : ''}{percentageChange.toFixed(1)}%
              </span>
            </div>
          )}
        </div>

        <h2 className="px-2 text-[clamp(2rem,11vw,3rem)] font-black text-white tracking-tighter leading-none italic skew-x-[-6deg] drop-shadow-lg mb-4">
          {currencySymbol}{totalValue.toLocaleString(undefined, { maximumFractionDigits: 0 })}
        </h2>

        {/* Chart Card */}
        <div className="glass-panel rounded-2xl p-0.5 border-brand-cyan/20 overflow-hidden shadow-2xl mb-6 mx-1">
          <div className="bg-slate-900 rounded-2xl p-4">
            <div className="flex justify-between items-center mb-4 gap-2">
              <div className="flex items-center gap-2">
                {(['1W', '1M', '3M', '1Y'] as const).map((tf) => (
                  <button
                    key={tf}
                    onClick={() => setTimeframe(tf)}
                    className={`px-3 py-1 rounded-md text-[10px] font-black tracking-widest transition-all skew-x-[-10deg] ${timeframe === tf ? 'bg-brand-cyan text-brand-darker' : 'text-slate-600 hover:text-slate-300 bg-white/5'
                      }`}
                  >
                    {tf}
                  </button>
                ))}
              </div>
              {hasHistory && (
                <p className="text-right text-[10px] font-bold leading-tight min-w-0">
                  <span className={valueChange >= 0 ? 'text-brand-green' : 'text-brand-red'}>
                    {valueChange >= 0 ? '+' : '−'}฿{Math.abs(Math.round(valueChange)).toLocaleString()}
                  </span>
                  <span className="block text-[9px] font-medium text-slate-500">{t(`vault.window${timeframe}`)}</span>
                </p>
              )}
            </div>
            <div className="h-40">
              {isLoadingChart ? (
                <div className="w-full h-full rounded-lg bg-white/5 animate-pulse" />
              ) : hasHistory ? (
                <PriceChart data={chartData} itemsLabel={isThai ? 'ใบ' : 'cards'} />
              ) : (
                <div className="w-full h-full flex items-center justify-center text-center px-6 text-[11px] text-slate-500">
                  {t('vault.historyEmpty')}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Folders */}
        <div className="grid grid-cols-2 gap-4">
          {COLLECTION_FOLDERS.map((folder) => {
            let count = 0;
            let iconColor = 'text-slate-500';

            if (folder.id === 'wishlist') {
              count = wishlist.length;
              iconColor = 'text-brand-red';
            } else if (folder.id === 'listings') {
              count = myVaultListings.length;
              iconColor = 'text-brand-cyan';
            } else if (folder.id === 'collections') {
              count = allVaultItems.length;
              iconColor = 'text-brand-green';
            } else {
              count = folder.count;
            }

            const targetView = folder.id === 'collections' ? 'collections'
              : folder.id === 'master' ? 'master-game'
              : folder.id as VaultView;

            return (
              <div
                key={folder.id}
                // Reset any picker state left over from a previous visit so
                // Listings always opens on the active-listings list.
                onClick={() => { setIsSelectingForListing(false); setView(targetView); }}
                className="glass p-5 rounded-[2rem] border-white/5 active:scale-95 transition-all group cursor-pointer hover:border-brand-cyan/20"
              >
                <div className="w-12 h-12 rounded-2xl glass border-white/10 flex items-center justify-center mb-3 group-hover:border-white/20 transition-colors">
                  <i className={`fa-solid ${folder.icon} ${iconColor} group-hover:scale-110 transition-transform`}></i>
                </div>
                <h4 className="text-white text-sm font-bold tracking-tight mb-1">
                  {folder.id === 'collections' ? t('vault.collection') :
                    folder.id === 'listings' ? t('vault.listings') :
                      folder.id === 'wishlist' ? t('vault.wishlist') :
                        folder.id === 'master' ? t('vault.masterSets') : folder.name}
                </h4>
                <p className="text-[9px] text-slate-600 font-black uppercase tracking-widest">{count} {t('vault.items')}</p>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );

  // Listing/market amounts are stored in THB; convert for display the same
  // way the Marketplace grid does (exchangeRate is 1 when displaying THB).
  const formatDisplayPrice = (thb: number) => {
    const v = (thb || 0) * exchangeRate;
    return `${currencySymbol}${v < 1 ? v.toFixed(2) : Math.round(v).toLocaleString()}`;
  };

  const startPriceEdit = (item: UserCollectionItem) => {
    setEditingUnitsItemId(null);
    setPriceDraft(item.listingPrice != null ? String(item.listingPrice) : '');
    setEditingPriceItemId(item.id);
  };

  const startUnitsEdit = (item: UserCollectionItem) => {
    setEditingPriceItemId(null);
    setUnitsDraft(Math.max(1, item.listedUnits ?? item.quantity ?? 1));
    setEditingUnitsItemId(item.id);
  };

  const saveUnitsEdit = async (colId: string, item: UserCollectionItem, card: Card) => {
    if (!onUpdateListingUnits || isSavingUnits) return;
    if (unitsDraft === (item.listedUnits ?? item.quantity)) {
      setEditingUnitsItemId(null);
      return;
    }
    setIsSavingUnits(true);
    try {
      await onUpdateListingUnits(colId, item, card, unitsDraft);
      setEditingUnitsItemId(null);
    } catch {
      // The page shell already toasts the failure; keep the editor open for retry.
    } finally {
      setIsSavingUnits(false);
    }
  };

  const draftPrice = parseFloat(priceDraft);
  // Mirror the bounds enforced by /api/listings' zod schema.
  const isPriceDraftValid = Number.isFinite(draftPrice) && draftPrice > 0 && draftPrice <= 10_000_000;

  const savePriceEdit = async (colId: string, item: UserCollectionItem, card: Card) => {
    if (!isPriceDraftValid || isSavingPrice) return;
    if (draftPrice === item.listingPrice) {
      setEditingPriceItemId(null);
      return;
    }
    setIsSavingPrice(true);
    try {
      await onUpdateListingPrice(colId, item, card, draftPrice);
      setEditingPriceItemId(null);
    } catch {
      // The page shell already toasts the failure; keep the editor open for retry.
    } finally {
      setIsSavingPrice(false);
    }
  };

  const renderListings = () => (
    <div className="space-y-6 animate-fadeIn pb-20">
      <div className="flex justify-between items-center pt-4 gap-4">
        <div className="flex items-center gap-4 min-w-0 flex-1">
          {/* While the asset picker is open, back steps out to the listings
              list (mirroring the hardware-back handler) instead of jumping
              to the Vault root. */}
          <button onClick={() => { if (isSelectingForListing) { setListingIntent('fixed'); setIsSelectingForListing(false); } else { setView('folders'); } }} className="flex-shrink-0 w-10 h-10 rounded-xl glass border-white/10 flex items-center justify-center active:scale-90 transition-all">
            <i className="fa-solid fa-chevron-left text-slate-500 text-xs"></i>
          </button>
          <h3 className="min-w-0 truncate text-white text-xl font-black uppercase tracking-tight italic skew-x-[-10deg]">
            {isSelectingForListing
              ? (listingIntent === 'auction'
                ? (t('auction.pickCardToAuction') || 'Pick a card to auction')
                : (isThai ? 'ประกาศขายใหม่' : 'New Listing'))
              : (isThai ? 'กำลังประกาศขาย' : 'Active Listings')}
          </h3>
        </div>
        {/* Toggles the asset picker; reads as Cancel while it's open so the
            button is never a silent no-op. */}
        <button
          onClick={() => { if (isSelectingForListing) setListingIntent('fixed'); setIsSelectingForListing(!isSelectingForListing); }}
          className={`flex-shrink-0 px-6 h-10 rounded-xl text-[10px] font-black uppercase tracking-widest active:scale-95 transition-all whitespace-nowrap ${isSelectingForListing
            ? 'glass border border-white/10 text-slate-300'
            : 'bg-brand-cyan text-brand-darker shadow-lg shadow-brand-cyan/10'}`}
        >
          {isSelectingForListing ? t('report.cancel') : (isThai ? 'ประกาศขายใหม่' : 'New Listing')}
        </button>
      </div>

      {isSelectingForListing ? (
        <div className="space-y-4 animate-fadeIn">
          <div className="flex items-center justify-between gap-3 px-2">
            <p className={`text-[9px] text-slate-500 font-black ${isThai ? '' : 'uppercase tracking-widest'}`}>
              {selectedForBulk.size > 0
                ? `${selectedForBulk.size} ${isThai ? 'ใบที่เลือก' : 'selected'}`
                : t('vault.selectAsset')}
            </p>
            {selectedForBulk.size > 0 && (
              <button
                onClick={() => setSelectedForBulk(new Set())}
                className="text-[10px] font-black text-slate-400 hover:text-white transition-colors"
              >
                {isThai ? 'ล้าง' : 'Clear'}
              </button>
            )}
          </div>
          <div className="space-y-3">
            {allVaultItems.filter(({ item }) => !item.isListing && !item.inAuction).length === 0 ? (
              <div className="py-20 text-center glass rounded-[2.5rem] border-dashed border-white/5">
                <p className="text-[10px] text-slate-600 font-black uppercase tracking-widest">{t('vault.noUnlisted')}</p>
              </div>
            ) : (
              allVaultItems.filter(({ item }) => !item.isListing && !item.inAuction).map(({ colId, item, card }) => (
                <button
                  key={item.id}
                  // Tap lists one card, as before. Long-press starts a
                  // multi-select; once anything is selected, a plain tap
                  // toggles instead of opening the form — so a bulk pass is
                  // never interrupted by the single-card modal.
                  onClick={() => {
                    if (selectedForBulk.size > 0) toggleBulkSelection(item.id);
                    else onListCard(colId, item, card);
                  }}
                  onContextMenu={(e) => { e.preventDefault(); toggleBulkSelection(item.id); }}
                  onTouchStart={() => startLongPress(item.id)}
                  onTouchEnd={cancelLongPress}
                  onTouchMove={cancelLongPress}
                  className={`w-full glass p-4 rounded-3xl flex items-center gap-4 border-white/5 active:scale-[0.98] transition-all text-left group ${
                    selectedForBulk.has(item.id) ? 'ring-2 ring-brand-cyan bg-brand-cyan/5' : ''
                  }`}
                >
                  <span
                    onClick={(e) => { e.stopPropagation(); toggleBulkSelection(item.id); }}
                    className={`w-6 h-6 rounded-lg flex items-center justify-center shrink-0 border transition-colors ${
                      selectedForBulk.has(item.id)
                        ? 'bg-brand-cyan border-brand-cyan text-brand-darker'
                        : 'border-white/15 text-transparent'
                    }`}
                  >
                    <i className="fa-solid fa-check text-[10px]"></i>
                  </span>
                  <div className="w-12 h-16 rounded-xl overflow-hidden bg-white/5 p-1 flex-shrink-0 relative">
                    <Image 
                      src={getThumbnailUrl(card.images?.small || card.imageUrl)} 
                      alt={card.name}
                      fill
                      sizes="48px"
                      className="object-contain"
                      unoptimized={shouldSkipNextOptimization(getThumbnailUrl(card.images?.small || card.imageUrl))}
                    />
                  </div>
                  <div className="flex-1">
                    <h4 className="text-white text-sm font-bold group-hover:text-brand-cyan transition-colors">{card.name}</h4>
                    <p className="text-[9px] text-slate-500 uppercase font-black">{item.condition} • {card.set}</p>
                  </div>
                  <div className="text-right">
                    <p className="text-white text-xs font-black">{formatDisplayPrice(card.marketPrice)}</p>
                  </div>
                </button>
              ))
            )}
          </div>

          {/* Sticky action bar — only once something is selected. */}
          {selectedForBulk.size > 0 && (
            <div className="sticky bottom-24 z-30">
              <button
                onClick={() => setBulkSheetOpen(true)}
                className="w-full h-14 rounded-2xl bg-brand-green text-brand-darker font-black text-sm shadow-2xl shadow-brand-green/20 active:scale-95 transition-all"
              >
                {isThai ? `ลงขาย ${selectedForBulk.size} ใบ` : `List ${selectedForBulk.size} selected`}
              </button>
            </div>
          )}
        </div>
      ) : myVaultListings.length === 0 ? (
        <div className="space-y-6">
          <div className="text-center py-20 glass rounded-[2.5rem] border-dashed border-white/5">
            <i className="fa-solid fa-tag text-4xl text-slate-800 mb-6"></i>
            <p className={`text-[10px] text-slate-600 font-bold px-12 leading-relaxed ${isThai ? '' : 'uppercase tracking-[0.2em]'}`}>{t('vault.noActiveListings')}</p>
            <button
              onClick={() => setIsSelectingForListing(true)}
              className={`mt-8 px-8 h-12 bg-white/5 border border-white/10 rounded-2xl text-[10px] font-black text-slate-300 hover:bg-white/10 transition-colors ${isThai ? '' : 'uppercase tracking-widest'}`}
            >
              {t('vault.startSelling')}
            </button>
          </div>
          {/* A seller with no listings is exactly who needs to be told what
              buyers are asking for. Tapping a row they own opens that card. */}
          <MostWantedList
            ownedCardIds={vaultCardIds}
            onSelect={(cardId) => {
              const owned = allVaultItems.find(({ card }) => card.id === cardId);
              if (owned) { setViewingCard(owned.card); setViewingItem({ colId: owned.colId, item: owned.item }); }
            }}
          />
        </div>
      ) : (
        <div className="space-y-4">
          {/* Search and sort. The count says how much of the shop is showing,
              so a filtered list never reads as "the rest are gone". */}
          <div className="space-y-2">
            <div className="flex gap-2">
              <div className="relative group flex-1 min-w-0">
                <i className="fa-solid fa-magnifying-glass absolute left-4 top-1/2 -translate-y-1/2 text-slate-500 group-focus-within:text-brand-cyan transition-colors"></i>
                <input
                  type="search"
                  enterKeyHint="search"
                  placeholder={t('vault.searchListings')}
                  aria-label={t('vault.searchListings')}
                  className="w-full h-12 pl-10 pr-4 bg-slate-800 border border-white/10 rounded-xl focus:border-brand-cyan outline-none text-sm font-medium text-white placeholder:text-slate-500 transition-all shadow-inner"
                  value={listingSearchQuery}
                  onChange={(e) => setListingSearchQuery(e.target.value)}
                />
              </div>
              <div className="relative shrink-0">
                <i className="fa-solid fa-arrow-up-wide-short absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-xs pointer-events-none"></i>
                <select
                  value={listingSort}
                  onChange={(e) => setListingSort(e.target.value as ListingSortOption)}
                  aria-label={t('vault.sortBy')}
                  className="h-12 max-w-[9.5rem] pl-8 pr-2 bg-slate-800 border border-white/10 rounded-xl text-[11px] font-bold text-slate-200 outline-none focus:border-brand-cyan"
                >
                  {LISTING_SORTS.map((id) => (
                    <option key={id} value={id}>{t(`vault.listingSort.${id}`)}</option>
                  ))}
                </select>
              </div>
            </div>
            <p className="px-1 text-[10px] font-bold text-slate-500 tabular-nums">
              {listingSearchQuery
                ? t('vault.listingsShown').replace('{shown}', String(visibleListings.length)).replace('{total}', String(myVaultListings.length))
                : t('vault.listingsTotal').replace('{total}', String(myVaultListings.length))}
            </p>
          </div>

          {visibleListings.length === 0 && (
            <div className="text-center py-14 glass rounded-[2rem] border-dashed border-white/5">
              <p className="text-xs font-bold text-slate-500">{t('vault.noListingMatches')}</p>
              <button
                onClick={() => setListingSearchQuery('')}
                className="mt-3 text-[11px] font-black text-brand-cyan"
              >
                {t('vault.clearSearch')}
              </button>
            </div>
          )}

          {visibleListings.map(({ colId, item, card }) => (
            <div key={item.id} className="glass p-5 rounded-[2rem] border-white/5 space-y-4">
              <div className="flex gap-4 items-center">
                <div className="w-16 aspect-[3/4] glass rounded-xl overflow-hidden p-1 flex-shrink-0 relative">
                  <Image 
                    src={getThumbnailUrl(card.images?.small || card.imageUrl)} 
                    alt={card.name}
                    fill
                    sizes="64px"
                    className="object-contain"
                    unoptimized={shouldSkipNextOptimization(getThumbnailUrl(card.images?.small || card.imageUrl))}
                  />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1">
                    {item.listingStatus === 'draft' ? (
                      <>
                        <span className="w-1.5 h-1.5 rounded-full bg-amber-400"></span>
                        <span className="text-[8px] text-amber-400 font-black uppercase tracking-widest">{isThai ? 'ฉบับร่าง — รอตั้งค่าการรับเงิน' : 'Draft — finish payout setup'}</span>
                      </>
                    ) : item.listingStatus === 'paused' ? (
                      <>
                        <span className="w-1.5 h-1.5 rounded-full bg-slate-400"></span>
                        <span className="text-[8px] text-slate-400 font-black uppercase tracking-widest">{isThai ? 'หยุดชั่วคราว — ร้านปิดอยู่' : 'Paused — shop is closed'}</span>
                      </>
                    ) : (
                      <>
                        <span className="w-1.5 h-1.5 rounded-full bg-brand-green animate-pulse"></span>
                        <span className="text-[8px] text-brand-green font-black uppercase tracking-widest">{isThai ? 'วางขายในตลาด' : 'Live on Market'}</span>
                      </>
                    )}
                  </div>
                  <h4 className="text-white text-base font-black truncate">{card.name}</h4>
                  <p className="text-[9px] text-slate-500 font-black uppercase tracking-widest">{item.condition} • {item.listedUnits ?? item.quantity} {isThai ? 'ใบ' : 'Unit(s)'}</p>
                </div>
                <button onClick={() => startPriceEdit(item)} className="text-right active:scale-95 transition-transform">
                  <p className="text-xl font-black text-brand-cyan">
                    {formatDisplayPrice(item.listingPrice ?? 0)}
                    <i className="fa-solid fa-pen text-[10px] text-slate-500 ml-1.5 align-middle"></i>
                  </p>
                  <p className="text-[8px] text-slate-600 font-black uppercase tracking-widest">{t('card.askPrice')}</p>
                </button>
              </div>
              {editingPriceItemId === item.id ? (
                <div className="pt-2 space-y-2">
                  {(() => {
                    // The catalog's price now, once it has loaded; the Vault
                    // row's stored price until then (or if the lookup fails).
                    const live = editingListing?.item.id === item.id ? repriceContext : null;
                    const marketNow = live ? live.marketThb : card.marketPrice;
                    const sourceLine = live ? priceSourceText(t, live.priceSource) : null;
                    const lastSale = live?.recentSales[0] ?? null;
                    return (
                      <>
                        <div className="flex items-center justify-between gap-3 px-1">
                          <p className="text-[9px] text-slate-500 font-black uppercase tracking-widest">{t('vault.newAskPrice')}</p>
                          {marketNow > 0 && (
                            <button
                              onClick={() => setPriceDraft(String(Math.max(1, Math.round(marketNow))))}
                              className="text-[9px] text-brand-cyan font-black uppercase tracking-widest"
                            >
                              {t('vault.useMarket')}: ฿{Math.round(marketNow).toLocaleString()}
                            </button>
                          )}
                        </div>
                        {live && !item.isGraded && !item.listingIsGraded && (
                          <div className="px-1 space-y-1 text-[11px] leading-snug text-slate-400">
                            {sourceLine && <p className="text-slate-500">{sourceLine}</p>}
                            {currentUserId && (
                              live.lowestListing ? (
                                <button
                                  onClick={() => setPriceDraft(String(live.lowestListing!.priceThb))}
                                  className="block text-left"
                                >
                                  {t('marketContext.lowestOther')}:{' '}
                                  <span className="font-black text-white">฿{Math.round(live.lowestListing.priceThb).toLocaleString()}</span>
                                  <span className="text-slate-500"> · {live.lowestListing.condition}</span>
                                </button>
                              ) : (
                                <p>{t('marketContext.noOtherListings')}</p>
                              )
                            )}
                            {lastSale && (
                              <p>
                                {t('marketContext.lastSold')}:{' '}
                                <span className="font-black text-white">฿{Math.round(lastSale.priceThb).toLocaleString()}</span>
                                <span className="text-slate-500">
                                  {' '}· {saleConditionLabel(lastSale.condition)} · {new Date(lastSale.soldAt).toLocaleDateString(isThai ? 'th-TH' : 'en-GB', { day: 'numeric', month: 'short' })}
                                </span>
                              </p>
                            )}
                          </div>
                        )}
                      </>
                    );
                  })()}
                  <div className="flex gap-2">
                    <div className="relative flex-1 min-w-0">
                      <span className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-500 text-sm font-black">฿</span>
                      <input
                        type="number"
                        inputMode="decimal"
                        min="1"
                        autoFocus
                        value={priceDraft}
                        onChange={(e) => setPriceDraft(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') savePriceEdit(colId, item, card); }}
                        className="w-full h-12 bg-white/5 border border-white/10 focus:border-brand-cyan/50 rounded-xl pl-9 pr-3 text-white text-base font-black outline-none transition-colors"
                      />
                    </div>
                    <button
                      onClick={() => savePriceEdit(colId, item, card)}
                      disabled={isSavingPrice || !isPriceDraftValid}
                      className="px-5 h-12 bg-brand-cyan text-brand-darker rounded-xl text-[10px] font-black uppercase tracking-widest active:scale-95 transition-all disabled:opacity-40"
                    >
                      {isSavingPrice ? <i className="fa-solid fa-spinner fa-spin"></i> : t('vault.savePrice')}
                    </button>
                    <button
                      onClick={() => setEditingPriceItemId(null)}
                      disabled={isSavingPrice}
                      aria-label={t('report.cancel')}
                      className="w-12 h-12 glass border-white/5 rounded-xl text-slate-400 active:scale-95 transition-all"
                    >
                      <i className="fa-solid fa-xmark"></i>
                    </button>
                  </div>
                </div>
              ) : editingUnitsItemId === item.id ? (
                <div className="pt-2 space-y-2">
                  <p className="text-[9px] text-slate-500 font-black uppercase tracking-widest px-1">{t('vault.unitsOnMarket')}</p>
                  <div className="flex gap-2">
                    <div className="flex-1 min-w-0 h-12 flex items-center justify-between bg-white/5 border border-white/10 rounded-xl px-1.5">
                      <button
                        type="button"
                        onClick={() => setUnitsDraft((q) => Math.max(1, q - 1))}
                        disabled={isSavingUnits || unitsDraft <= 1}
                        aria-label={isThai ? 'ลดจำนวน' : 'Fewer copies'}
                        className="w-9 h-9 rounded-lg bg-white/5 border border-white/10 text-white font-black disabled:opacity-30 active:scale-95 transition-all"
                      >
                        −
                      </button>
                      <span className="text-white font-black tabular-nums text-lg">{unitsDraft}</span>
                      <button
                        type="button"
                        onClick={() => setUnitsDraft((q) => Math.min(MAX_LISTING_UNITS, q + 1))}
                        disabled={isSavingUnits || unitsDraft >= MAX_LISTING_UNITS}
                        aria-label={isThai ? 'เพิ่มจำนวน' : 'More copies'}
                        className="w-9 h-9 rounded-lg bg-white/5 border border-white/10 text-white font-black disabled:opacity-30 active:scale-95 transition-all"
                      >
                        +
                      </button>
                    </div>
                    <button
                      onClick={() => saveUnitsEdit(colId, item, card)}
                      disabled={isSavingUnits}
                      className="px-5 h-12 bg-brand-cyan text-brand-darker rounded-xl text-[10px] font-black uppercase tracking-widest active:scale-95 transition-all disabled:opacity-40"
                    >
                      {isSavingUnits ? <i className="fa-solid fa-spinner fa-spin"></i> : t('vault.saveQuantity')}
                    </button>
                    <button
                      onClick={() => setEditingUnitsItemId(null)}
                      disabled={isSavingUnits}
                      aria-label={t('report.cancel')}
                      className="w-12 h-12 glass border-white/5 rounded-xl text-slate-400 active:scale-95 transition-all"
                    >
                      <i className="fa-solid fa-xmark"></i>
                    </button>
                  </div>
                  <p className="text-[9px] text-slate-500 leading-snug px-1">{t('vault.unitsHint')}</p>
                </div>
              ) : (
                <div className="flex gap-2 pt-2">
                  <button
                    onClick={() => startPriceEdit(item)}
                    className="flex-1 h-10 glass border-white/5 rounded-xl text-[9px] font-black uppercase tracking-widest text-slate-400 hover:text-white transition-colors"
                  >
                    {t('vault.editPrice')}
                  </button>
                  {onUpdateListingUnits && (
                    <button
                      onClick={() => startUnitsEdit(item)}
                      className="flex-1 h-10 glass border-white/5 rounded-xl text-[9px] font-black uppercase tracking-widest text-slate-400 hover:text-white transition-colors"
                    >
                      {t('vault.editQuantity')}
                    </button>
                  )}
                  {canAuction && !!colId && (
                    <button
                      onClick={() => switchToAuction(colId, item, card)}
                      className="flex-1 h-10 rounded-xl text-[9px] font-black uppercase tracking-widest bg-amber-400/15 border border-amber-400/30 text-amber-300 hover:bg-amber-400/25 transition-colors"
                    >
                      {t('auction.switchToAuctionShort') || 'Auction'}
                    </button>
                  )}
                  <button
                    onClick={() => {
                      if (confirm(isThai ? 'นำประกาศนี้ออกจากตลาดหรือไม่?' : 'Remove this listing from the market?')) {
                        onRemoveListing(colId, item, card);
                      }
                    }}
                    className="flex-1 h-10 glass border-white/5 rounded-xl text-[9px] font-black uppercase tracking-widest text-brand-red/60 hover:text-brand-red transition-colors"
                  >
                    {isThai ? 'ลบ' : 'Remove'}
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {bulkSheetOpen && onBulkListCards && (
        <BulkListSheet
          entries={allVaultItems.filter(({ item }) => selectedForBulk.has(item.id))}
          submitting={bulkSubmitting}
          onCancel={() => setBulkSheetOpen(false)}
          onConfirm={async (rows, opts) => {
            setBulkSubmitting(true);
            try {
              await onBulkListCards(rows, opts);
              setSelectedForBulk(new Set());
              setBulkSheetOpen(false);
              setIsSelectingForListing(false);
              setView('listings');
            } finally {
              setBulkSubmitting(false);
            }
          }}
        />
      )}

      {listingTarget && (
        <ListingForm
          card={listingTarget.card}
          initialCondition={listingTarget.item.condition}
          initialSaleFormat={listingIntent}
          onClose={() => { switchFromListingRef.current = null; setListingIntent('fixed'); onCancelListing(); }}
          onSuccess={async (data) => {
            if (data) {
              await onPublishListing(data);
            } else {
              // null = ListingForm created an auction itself. If this was a
              // listed card being switched over, retire the fixed listing now
              // that the auction exists, then land the seller on the Auction
              // House's Selling tab where the new auction is.
              const from = switchFromListingRef.current;
              switchFromListingRef.current = null;
              if (from) await onRemoveListing(from.colId, from.item, from.card);
              window.location.assign('/auctions?scope=selling');
              return;
            }
            setListingIntent('fixed');
            setIsSelectingForListing(false);
            setView('listings');
          }}
        />
      )}
    </div>
  );

  const renderWishlist = () => (
    <div className="space-y-6 animate-fadeIn pb-20">
      <div className="flex items-center gap-4 pt-4">
        <button onClick={() => setView('folders')} className="w-10 h-10 rounded-xl glass border-white/10 flex items-center justify-center active:scale-90 transition-all">
          <i className="fa-solid fa-chevron-left text-slate-500 text-xs"></i>
        </button>
        <h3 className="text-white text-xl font-black uppercase tracking-tight italic skew-x-[-10deg]">{t('vault.wishlist')}</h3>
        {wishlist.length > 0 && (
          <WishlistShareButton
            cardCount={wishlist.length}
            label={t('wishlistShare.button')}
            className="ml-auto h-10 px-4 rounded-xl glass border-white/10 flex items-center gap-2 text-xs font-bold text-white active:scale-95 transition-all"
          />
        )}
      </div>
      {/* Gift-season nudge (lib/wishlistShare isGiftSeason): the share button
          alone is easy to miss, and the holiday promotion lives or dies on
          people finding it. Opens the same sheet. */}
      {wishlist.length > 0 && isGiftSeason() && (
        <WishlistShareButton
          cardCount={wishlist.length}
          className="w-full text-left rounded-3xl border border-brand-cyan/30 bg-brand-cyan/10 p-4 flex items-center gap-4 active:scale-[0.99] transition-all"
        >
          <div className="w-11 h-11 rounded-2xl bg-brand-cyan/20 flex items-center justify-center shrink-0">
            <i className="fa-solid fa-gift text-brand-cyan"></i>
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-white text-sm font-bold">{t('wishlistShare.seasonStripTitle')}</p>
            <p className="text-[11px] text-slate-400 leading-snug mt-0.5">{t('wishlistShare.seasonStripBody')}</p>
          </div>
          <i className="fa-solid fa-chevron-right text-slate-500 text-xs"></i>
        </WishlistShareButton>
      )}
      <div className="space-y-3">
        {wishlist.length === 0 ? (
          <div className="text-center py-20 opacity-20">
            <i className="fa-solid fa-heart text-4xl mb-4"></i>
            <p className="text-xs font-black uppercase tracking-widest">{t('vault.wishlistEmpty')}</p>
          </div>
        ) : (
          wishlist.map(card => (
            <div
              key={card.id}
              onClick={() => { setViewingCard(card); setViewingItem(null); }}
              className="glass p-4 rounded-3xl flex items-center gap-4 border-white/5 active:bg-white/[0.05] transition-colors cursor-pointer"
            >
              <div className="w-12 h-16 relative flex-shrink-0">
                <Image 
                  src={getThumbnailUrl(card.images?.small || card.imageUrl)} 
                  alt={card.name}
                  fill
                  sizes="48px"
                  className="object-contain"
                  unoptimized={shouldSkipNextOptimization(getThumbnailUrl(card.images?.small || card.imageUrl))}
                />
              </div>
              <div className="flex-1 min-w-0">
                <h4 className="text-white text-sm font-bold truncate">{card.name}</h4>
                <p className="text-[9px] text-slate-500 uppercase font-bold">{card.set} • {card.rarity}</p>
              </div>
              <div className="text-right">
                <p className="text-white text-xs font-black">{formatDisplayPrice(card.marketPrice)}</p>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );

  const renderCollections = () => {
    return (
      <div className="space-y-6 animate-fadeIn pb-20">
        <div className="flex justify-between items-center pt-4">
          <div className="flex items-center gap-4">
            <button onClick={() => setView('folders')} className="w-10 h-10 rounded-xl glass border-white/10 flex items-center justify-center active:scale-90 transition-all">
              <i className="fa-solid fa-chevron-left text-slate-500 text-xs"></i>
            </button>
            <h3 className="text-white text-xl font-black uppercase tracking-tight italic skew-x-[-10deg]">{t('vault.collection')}</h3>
          </div>
          <div className="bg-white/5 px-3 py-1.5 rounded-lg border border-white/5">
            <span className="text-[9px] font-black uppercase tracking-widest text-slate-400">{allVaultItems.length} Cards</span>
          </div>
        </div>

        {/* Search & Sort Bar */}
        <div className="flex gap-2">
          <div className="relative group flex-1">
            <i className="fa-solid fa-magnifying-glass absolute left-4 top-1/2 -translate-y-1/2 text-slate-500 group-focus-within:text-brand-green transition-colors"></i>
            <input
              type="text"
              placeholder={t('vault.searchCards')}
              className="w-full h-12 pl-10 pr-4 bg-slate-800 border border-white/10 rounded-xl focus:border-brand-green outline-none text-sm font-medium text-white placeholder:text-slate-500 transition-all shadow-inner"
              value={collectionSearchQuery}
              onChange={(e) => setCollectionSearchQuery(e.target.value)}
            />
          </div>

          <div className="relative" ref={sortMenuRef}>
            <button
              onClick={() => setIsSortMenuOpen(!isSortMenuOpen)}
              className="h-12 w-12 bg-slate-800 border border-white/10 rounded-xl flex items-center justify-center text-slate-400 hover:text-white hover:border-brand-green transition-all shadow-inner active:scale-95"
            >
              <i className="fa-solid fa-arrow-up-wide-short text-sm"></i>
            </button>

            {isSortMenuOpen && (
              <div className="absolute right-0 top-full mt-2 w-48 bg-slate-900 border border-white/10 rounded-2xl shadow-2xl z-50 overflow-hidden animate-fadeIn">
                <div className="p-2 border-b border-white/5 bg-white/[0.02]">
                  <span className="text-[9px] font-black uppercase tracking-widest text-slate-500 pl-2">{isThai ? 'จัดเรียงตาม' : 'Sort By'}</span>
                </div>
                <div className="p-1">
                  {[
                    { id: 'date_desc', label: isThai ? 'วางขายล่าสุด' : 'Recently Added' },
                    { id: 'name_asc', label: isThai ? 'ชื่อ (ก-ฮ)' : 'Name (A-Z)' },
                    { id: 'price_desc', label: isThai ? 'ราคา (สูง-ต่ำ)' : 'Price (High-Low)' },
                    { id: 'price_asc', label: isThai ? 'ราคา (ต่ำ-สูง)' : 'Price (Low-High)' },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      onClick={() => { setSortOption(opt.id as SortOption); setIsSortMenuOpen(false); }}
                      className={`w-full text-left px-3 py-2.5 rounded-xl text-[10px] font-bold uppercase tracking-wider mb-1 last:mb-0 transition-colors ${sortOption === opt.id
                        ? 'bg-brand-green/10 text-brand-green'
                        : 'text-slate-400 hover:bg-white/5 hover:text-white'
                        }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Current Sort Indicator */}
        <div className="flex justify-end -mt-2">
          <span className="text-[8px] text-slate-600 font-bold uppercase tracking-widest">{isThai ? 'จัดเรียงตาม' : 'Sort By'}: {getSortLabel()}</span>
        </div>

        {/* Card List */}
        <div className="space-y-3">
          {processedItems.length === 0 ? (
            <div className="text-center py-20 opacity-20">
              <i className="fa-solid fa-layer-group text-4xl mb-4"></i>
              <p className="text-xs font-black uppercase tracking-widest">
                {collectionSearchQuery ? t('vault.noMatches') : t('vault.collectionEmpty')}
              </p>
            </div>
          ) : (
            processedItems.map(({ item, card, colId }) => (
              <div
                key={item.id}
                onClick={() => { setViewingCard(card); setViewingItem({ colId, item }); }}
                className="glass p-4 rounded-3xl flex items-center gap-4 border-white/5 group relative overflow-hidden active:bg-white/[0.05] transition-colors cursor-pointer"
              >
                <div className="w-14 h-20 bg-slate-900 rounded-xl overflow-hidden flex-shrink-0 p-1 border border-white/5 relative">
                  <Image 
                    src={getThumbnailUrl(card.images?.small || card.imageUrl)} 
                    alt={card.name}
                    fill
                    sizes="56px"
                    className="object-contain filter drop-shadow-md" 
                    unoptimized={shouldSkipNextOptimization(getThumbnailUrl(card.images?.small || card.imageUrl))}
                  />
                </div>

                <div className="flex-1 min-w-0 space-y-1">
                  <div className="flex justify-between items-start">
                    <h4 className="text-white text-sm font-bold truncate pr-2">{card.name}</h4>
                    {item.inAuction ? (
                      <span className="text-[7px] bg-amber-400/20 text-amber-300 px-1.5 py-0.5 rounded font-black uppercase tracking-widest border border-amber-400/20">
                        {item.auctionStatus === 'sold' ? (t('auction.soldUnpaid') || 'Sold · unpaid') : (t('auction.inAuction') || 'In auction')}
                      </span>
                    ) : item.isListing && (
                      <span className="text-[7px] bg-brand-cyan/20 text-brand-cyan px-1.5 py-0.5 rounded font-black uppercase tracking-widest border border-brand-cyan/20">Listed</span>
                    )}
                  </div>
                  <p className="text-[9px] text-slate-500 font-black uppercase tracking-widest truncate">{card.set} • #{card.number}</p>

                  <div className="flex items-center gap-3 pt-1">
                    <div className="flex items-center gap-1.5 bg-white/5 px-2 py-0.5 rounded-md border border-white/5">
                      <i className="fa-regular fa-clock text-[8px] text-slate-500"></i>
                      <span className="text-[8px] text-slate-400 font-bold">
                        {new Date(item.addedAt).toLocaleDateString(isThai ? 'th-TH' : 'en-US', { month: 'short', day: 'numeric' })}
                      </span>
                    </div>
                    <span className="text-[8px] text-slate-600 font-bold uppercase tracking-widest">{item.condition}</span>
                    {/* Wishlist demand. The one number that turns a vault from
                        a list of things you own into a list of things someone
                        else is waiting for — and it was collected all along
                        (297 rows) with nobody able to see it. */}
                    {(demandCounts[card.id] ?? 0) > 0 && (
                      <span className="flex items-center gap-1 text-[8px] font-black text-amber-300 bg-amber-400/10 border border-amber-400/20 px-2 py-0.5 rounded-md">
                        <i className="fa-solid fa-heart text-[7px]"></i>
                        {demandCounts[card.id]} {t('sell.wanted')}
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex flex-col items-end gap-2">
                  <p className="text-white text-xs font-black">{formatDisplayPrice(card.marketPrice)}</p>
                  <button
                    onClick={(e) => handleRemoveCard(e, colId, item.id)}
                    className="w-8 h-8 rounded-xl flex items-center justify-center bg-white/5 hover:bg-brand-red/20 hover:text-brand-red text-slate-600 transition-colors"
                  >
                    <i className="fa-solid fa-trash-can text-[10px]"></i>
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    );
  };

  if (view === 'wishlist') return (
    <>
      {renderWishlist()}
      {viewingCard && (
        <CardDetails
          card={viewingCard}
          // Live, not hard-coded true: the card stays open after the heart or
          // the listing-alert button removes it, and both must show that.
          isWishlisted={wishlist.some(c => c.id === viewingCard.id)}
          onClose={() => { setViewingCard(null); setViewingItem(null); }}
          onToggleWishlist={onToggleWishlist}
          onAddToCollection={onAddToCollection}
          currency={currency}
          exchangeRate={exchangeRate}
        />
      )}
    </>
  );

  if (view === 'collections') return (
    <>
      {renderCollections()}
      {viewingCard && viewingItem && (
        <CardDetails
          card={viewingCard}
          isWishlisted={wishlist.some(c => c.id === viewingCard.id)}
          onClose={() => { setViewingCard(null); setViewingItem(null); }}
          onToggleWishlist={onToggleWishlist}
          onAddToCollection={onAddToCollection}
          isVaultView={true}
          vaultActionButtons={
            viewingItem.item.inAuction ? (
              // Committed to an auction: no relisting; the auction is the place to act.
              <button
                onClick={() => { window.location.assign('/auctions?scope=selling'); }}
                className="w-full h-14 mt-4 bg-amber-400 text-brand-darker font-black text-[10px] tracking-[0.2em] rounded-xl shadow-lg shadow-amber-400/20 active:scale-95 transition-all uppercase flex items-center justify-center gap-2"
              >
                <i className="fa-solid fa-gavel"></i>
                {viewingItem.item.auctionStatus === 'sold' ? (t('auction.soldUnpaid') || 'Sold · unpaid') : (t('auction.viewAuction') || 'View auction')}
              </button>
            ) : !viewingItem.item.isListing ? (
              <button
                onClick={() => {
                  onListCard(viewingItem.colId, viewingItem.item, viewingCard);
                  setViewingCard(null);
                  setViewingItem(null);
                  setIsSelectingForListing(false);
                  setView('listings');
                }}
                className="w-full h-14 mt-4 bg-brand-cyan text-brand-darker font-black text-[10px] tracking-[0.2em] rounded-xl shadow-lg shadow-brand-cyan/20 active:scale-95 transition-all uppercase flex items-center justify-center gap-2"
              >
                <i className="fa-solid fa-tag"></i>
                {t('vault.sellAsset')}
              </button>
            ) : (
              <div className="mt-4 space-y-2">
                <div className="flex items-center justify-center gap-2 text-brand-cyan font-black uppercase tracking-widest text-xs py-2">
                  <span className="w-2 h-2 rounded-full bg-brand-cyan animate-pulse"></span>
                  {t('vault.currentlyListed')}
                </div>
                {/* Listed cards get the two moves sellers kept asking for:
                    hand the copy to the Auction House, or pull it off the
                    market. Both without leaving the card. */}
                <div className="flex gap-2">
                  {canAuction && (
                    <button
                      onClick={() => {
                        const { colId, item } = viewingItem;
                        setViewingCard(null);
                        setViewingItem(null);
                        setIsSelectingForListing(false);
                        setView('listings');
                        switchToAuction(colId, item, viewingCard);
                      }}
                      className="flex-1 h-12 bg-amber-400 text-brand-darker font-black text-[10px] tracking-widest rounded-xl active:scale-95 transition-all uppercase flex items-center justify-center gap-2"
                    >
                      <i className="fa-solid fa-gavel"></i>
                      {t('auction.switchToAuction') || 'Switch to auction'}
                    </button>
                  )}
                  <button
                    onClick={() => {
                      if (!confirm(isThai ? 'นำประกาศนี้ออกจากตลาดหรือไม่?' : 'Remove this listing from the market?')) return;
                      const { colId, item } = viewingItem;
                      setViewingCard(null);
                      setViewingItem(null);
                      void onRemoveListing(colId, item, viewingCard);
                    }}
                    className="flex-1 h-12 glass border border-white/10 text-brand-red/80 font-black text-[10px] tracking-widest rounded-xl active:scale-95 transition-all uppercase"
                  >
                    {t('auction.removeListing') || 'Remove listing'}
                  </button>
                </div>
              </div>
            )
          }
          currency={currency}
          exchangeRate={exchangeRate}
        />
      )}
    </>
  );

  if (view === 'listings') return renderListings();
  if (view === 'master-game') return (
    <GamePicker
      onBack={() => setView('folders')}
      onSelectGame={(gameId) => {
        setSelectedGame(gameId);
        // Only games with multiple languages need a region/language step
        // (currently just Pokemon). Single-language games jump straight to sets.
        if (gameHasMultipleLanguages(gameId)) {
          setView('master');
        } else {
          setSelectedRegion(`${gameId}-en`);
          setView('sets');
        }
      }}
    />
  );
  if (view === 'master') return (
    <MasterSetPicker
      game={selectedGame}
      onBack={() => setView('master-game')}
      onSelectGame={(region) => {
        setSelectedRegion(region);
        setView('sets');
      }}
    />
  );
  if (view === 'sets') return (
    <SetBrowser
      region={selectedRegion}
      onBack={() => setView(gameHasMultipleLanguages(selectedGame) ? 'master' : 'master-game')}
      onSelectSet={(set: ApiSet, language: 'en' | 'jp' | 'th') => {
        setSelectedSet(set);
        setSelectedLanguage(language);
        setView('set-detail');
      }}
    />
  );
  if (view === 'set-detail' && selectedSet) {
    return (
      <MasterSetDetail
        set={selectedSet}
        ownedCardIds={ownedCardIds}
        wishlistCardIds={wishlistCardIds}
        onBack={() => setView('sets')}
        onToggleWishlist={onToggleWishlist}
        language={selectedLanguage}
        game={selectedGame}
      />
    );
  }

  return renderFolders();
};

export default Vault;