'use client'

import React, { useEffect, useMemo, useRef, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/client';
import { mapSupabaseCardToInternal } from '@/lib/cardMapper';
import { marketplaceService, MarketplaceListing } from '@/services/marketplaceService';
import { getOptimizedImageUrl, shouldSkipNextOptimization } from '@/lib/imageUtils';
import { Card, SiblingCard } from '@/types';
import { formatTHB, listingToCartItem } from '@/components/desktop/DesktopMarketplace';
import { groupSiblingListings, listingUnits, pickSiblingIds } from '@/lib/listingSiblings';
import { useDesktopCart } from '@/components/desktop/DesktopCartContext';
import { useTranslation } from '@/lib/hooks/useTranslation';
import { getSellerTrust } from '@/lib/sellerTrust';
import { getDealPercent, conditionBadgeLabel, isTopCondition } from '@/lib/listingDisplay';
import ListingWatchBadge from '@/components/ListingWatchBadge';
import { useUserCollections } from '@/lib/hooks/useUserCollections';
import { useWishlist } from '@/lib/hooks/useWishlist';
import { useToast } from '@/lib/contexts/ToastContext';
import AuthModal from '@/components/AuthModal';
import OfferModal from '@/components/OfferModal';
import PriceHistoryChart from '@/components/PriceHistoryChart';
import CardMarketContext from '@/components/CardMarketContext';
import ListingPhotoSourceMark from '@/components/ListingPhotoSourceMark';
import { minOrderNote, minOrderShortfall } from '@/lib/minOrder';

// OBO best-offer is dark-launched behind this flag; nothing renders when off.
const OFFERS_ENABLED = process.env.NEXT_PUBLIC_ENABLE_OFFERS === '1';

// Real graded market prices for a card (PriceCharting market + actual Cardstreet
// sales), served by /api/cards/[cardId]/graded-prices. Prices are already in THB.
interface GradedPrice {
    company: string;   // PSA | BGS | CGC | SGC | ARS
    grade: number;
    label: string;     // e.g. "PSA 10"
    price: number;     // THB
    source: 'app_sale' | 'market' | 'thai_estimate';
    basis?: 'jp_twin' | 'en_name';
}

type SortKey = 'lowest' | 'highest' | 'best' | 'condition';
type CondFilter = 'all' | 'raw' | 'graded';

// Company accent for graded chips, matching the mobile Graded Dashboard.
const GRADED_COMPANY_COLOR: Record<string, string> = {
    PSA: 'text-brand-cyan',
    BGS: 'text-brand-green',
    CGC: 'text-brand-red',
};

// One grid template shared by the listings header and every row so prices read
// straight down a single right-aligned column. Collapses to a wrapped flex row
// below sm (rare on the desktop shell, but must never scroll the page body).
// The leading 3.5rem column is the seller condition photo.
const ROW_GRID = 'sm:grid sm:grid-cols-[3.5rem_6.5rem_minmax(0,1fr)_5.5rem_7rem_auto] sm:items-center sm:gap-4';

// The seller photographs the exact copy on sale, front and optionally back.
// Catalog art is identical across every listing of a card, so these shots are
// the only per-listing visual -- and the only way a desktop buyer can judge
// centering, edges and surface before paying. Mobile has shown them since
// launch (components/ListingDetails.tsx); desktop rendered them nowhere.
function listingPhotos(listing: MarketplaceListing): string[] {
    return [listing.image_front_url, listing.image_back_url].filter(
        (u): u is string => typeof u === 'string' && u.trim().length > 0,
    );
}

// Shared by the listing rows and the phone buy bar, so the copy the bar sells
// wears the same badge as its row further down the page.
function conditionBadgeClass(listing: MarketplaceListing): string {
    if (listing.is_graded) return 'bg-brand-cyan/15 text-brand-cyan border-brand-cyan/30';
    return isTopCondition(listing)
        ? 'bg-brand-green/15 text-brand-green border-brand-green/30'
        : 'bg-slate-700/60 text-slate-300 border-slate-600';
}

// Below lg the page is a two-column grid whose children are placed one by one
// (see the layout comment in the component). Every block under the art-and-name
// row spans both columns; the order utilities only take effect while the right
// column is display:contents, and lg:order-none hands the desktop back its
// source order.
const PHONE_FULL_ROW = 'col-span-2 min-w-0 lg:order-none';

// A stable default, so a page rendered without minimums does not hand the
// component a new object on every render.
const EMPTY_MINIMUMS: Record<string, number> = {};

export default function DesktopCardDetail({
    cardId,
    initialCard = null,
    initialListings = [],
    shopMinimums = EMPTY_MINIMUMS,
    setId = null,
    summary = null,
    siblings = [],
    pathPrefix = '',
}: {
    cardId: string;
    // Provided by the server component so the initial HTML is fully rendered
    // (SEO) and there's no loading flash. When present we skip the client fetch.
    initialCard?: Card | null;
    initialListings?: MarketplaceListing[];
    // seller id -> that shop's minimum order (THB), resolved server-side with
    // the listings; only shops with a minimum in force appear. Empty when it
    // could not be read, which the buy bar treats as "no minimum known".
    shopMinimums?: Record<string, number>;
    // The card's set id, for the breadcrumb link to its set page.
    setId?: string | null;
    // Localized, per-card prose built server-side (buildCardSummary) so the page
    // ships an indexable sentence about this specific card. A server-render
    // snapshot: the live market panel below is the source of truth for prices.
    summary?: string | null;
    // Other cards from the same set, resolved server-side (getSetSiblings) and
    // ranked by market price. Empty for sealed products, which have no set_id.
    siblings?: SiblingCard[];
    // '' on the Thai canonical, '/en' under the English prefix. Passed in as a
    // plain string because lib/i18nRouting imports next/headers and so cannot be
    // imported from a client component. Keeps breadcrumbs and seller links
    // inside the locale the visitor is actually on.
    pathPrefix?: string;
}) {
    // Shared auth state from the cart provider (single gotrue subscription
    // for the whole desktop shell).
    const { addItem, buyNow, openCart, user, items: cartItems } = useDesktopCart();
    // Each Add to Cart click takes the next copy of a multi-unit listing that
    // is not in the cart yet; with every copy taken the button rests.
    const nextUnitId = (listing: MarketplaceListing): string | undefined =>
        pickSiblingIds(listing, 1, cartItems.map((i) => i.id))[0];
    const { t, isThai } = useTranslation();
    const { showToast } = useToast();
    const { collections, addCollection, addCardToCollection } = useUserCollections();
    const { isInWishlist, addToWishlist, removeFromWishlist } = useWishlist();
    const [card, setCard] = useState<Card | null>(initialCard);
    const [listings, setListings] = useState<MarketplaceListing[]>(initialListings);
    const [loading, setLoading] = useState(!initialCard);
    // If catalog art fails to load (TCGdex outages black out most EN card
    // art), fall back to a seller's condition photo from our own storage.
    const [catalogArtFailed, setCatalogArtFailed] = useState(false);
    const [authOpen, setAuthOpen] = useState(false);
    const [addingToCollection, setAddingToCollection] = useState(false);
    // Real graded prices for this card; empty until a grade tier actually has
    // data — the dashboard stays hidden rather than inventing values.
    const [gradedPrices, setGradedPrices] = useState<GradedPrice[]>([]);
    // Client-side listing controls (reorder/filter the already-fetched array; no refetch).
    const [sortKey, setSortKey] = useState<SortKey>('lowest');
    const [condFilter, setCondFilter] = useState<CondFilter>('all');
    // OBO: the listing the buyer is making an offer on (null = modal closed).
    const [offerListing, setOfferListing] = useState<MarketplaceListing | null>(null);
    // OBO: listing ids on which the current buyer already has a pending offer.
    // This screen can show several listings for one card, so it's a Set keyed by
    // listing id. Seeded from the buyer's active offers on mount and updated
    // optimistically after a successful submit (no refetch), so each per-listing
    // "Make an Offer" button greys out to reflect the 409-OFFER_ALREADY_LIVE state.
    const [pendingOfferListingIds, setPendingOfferListingIds] = useState<Set<string>>(new Set());
    // The listing whose seller photos are open full-size (null = viewer closed).
    const [photoListing, setPhotoListing] = useState<MarketplaceListing | null>(null);
    // The catalog art opened full-size. Below lg the art is a thumbnail beside
    // the name, so this is the only way a phone visitor sees the card large.
    const [artOpen, setArtOpen] = useState(false);
    // The phone buy bar steps aside once the reader is past the card's own
    // content, so it never sits on top of the footer's last links.
    const endRef = useRef<HTMLDivElement>(null);
    const [pastEnd, setPastEnd] = useState(false);

    const handleAddToCollection = async () => {
        if (!card) return;
        if (!user) { setAuthOpen(true); return; }
        setAddingToCollection(true);
        try {
            // useUserCollections auto-heals a default collection for legacy
            // accounts, but a brand-new user may momentarily have none loaded —
            // create one on demand so the add never fails.
            let colId = collections[0]?.id;
            if (!colId) colId = await addCollection(t('desktop.collection.defaultName'));
            await addCardToCollection(colId, card);
            showToast(t('desktop.collection.added'), 'success');
        } catch {
            showToast(t('desktop.collection.addFailed'), 'error');
        } finally {
            setAddingToCollection(false);
        }
    };

    const handleToggleWishlist = async () => {
        if (!card) return;
        if (!user) { setAuthOpen(true); return; }
        try {
            if (isInWishlist(card.id)) {
                await removeFromWishlist(card.id);
                showToast(t('desktop.collection.wishlistRemoved'), 'success');
            } else {
                await addToWishlist(card);
                showToast(t('desktop.collection.wishlistAdded'), 'success');
            }
        } catch {
            showToast(t('desktop.collection.addFailed'), 'error');
        }
    };

    // Wishlisting IS the listing alert (lib/wishlistAlerts), so this is the
    // heart button's toggle with toasts that say what was asked for.
    const handleToggleListingAlert = async () => {
        if (!card) return;
        if (!user) { setAuthOpen(true); return; }
        try {
            if (isInWishlist(card.id)) {
                await removeFromWishlist(card.id);
                showToast(t('desktop.card.notifyOnListingOffToast'), 'success');
            } else {
                await addToWishlist(card);
                showToast(t('desktop.card.notifyOnListingOn'), 'success');
            }
        } catch {
            showToast(t('desktop.collection.addFailed'), 'error');
        }
    };

    useEffect(() => {
        // Server already supplied the data — nothing to fetch.
        if (initialCard) return;
        let cancelled = false;
        (async () => {
            const rows = await marketplaceService.getListingsForCard(cardId);
            let resolved: Card | null = rows[0]?.card_data ?? null;

            // No active listings — pull the card straight from the catalog.
            // Covers Pokemon only; other games without listings 404 for now.
            if (!resolved) {
                const supabase = createClient();
                const { data } = await supabase
                    .from('pokemon_cards')
                    .select('id, name, english_name, set_id, number, rarity, image_small, image_large, language, raw_data->tcgplayer, pokemon_sets(name, printed_total, total), market_values(condition, language, market_avg, currency, last_updated)')
                    .eq('id', cardId)
                    .maybeSingle();
                if (data) resolved = mapSupabaseCardToInternal(data);
            }

            if (cancelled) return;
            setListings(rows);
            setCard(resolved);
            setLoading(false);
        })();
        return () => {
            cancelled = true;
        };
    }, [cardId, initialCard]);

    // Graded prices are a card-level signal (independent of active listings), so
    // fetch them once per card. Mirrors the mobile CardDetails pattern.
    useEffect(() => {
        if (!card?.id) return;
        let cancelled = false;
        setGradedPrices([]);
        fetch(`/api/cards/${encodeURIComponent(card.id)}/graded-prices`)
            .then((res) => (res.ok ? res.json() : { prices: [] }))
            .then((data) => { if (!cancelled) setGradedPrices(Array.isArray(data?.prices) ? data.prices : []); })
            .catch(() => { if (!cancelled) setGradedPrices([]); });
        return () => { cancelled = true; };
    }, [card?.id]);

    // OBO: seed the set of listings this buyer already has a pending offer on,
    // so their per-listing "Make an Offer" button greys out. One fetch of the
    // buyer's active offers; only runs when the offer button could show.
    useEffect(() => {
        if (!OFFERS_ENABLED || !user) return;
        let cancelled = false;
        (async () => {
            try {
                const res = await fetch('/api/offers?role=buyer&state=active');
                if (!res.ok) return;
                const data = await res.json().catch(() => ({}));
                if (cancelled || !Array.isArray(data?.offers)) return;
                const ids = new Set<string>(
                    data.offers
                        .filter((o: { status?: string }) => o.status === 'pending')
                        .map((o: { listing_id: string }) => o.listing_id),
                );
                if (ids.size > 0) setPendingOfferListingIds(ids);
            } catch { /* leave buttons enabled; server still guards with 409 */ }
        })();
        return () => {
            cancelled = true;
        };
    }, [user]);

    // Escape closes whichever viewer is open. Registered only while one is, so
    // the page keeps no stray key listener.
    useEffect(() => {
        if (!photoListing && !artOpen) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== 'Escape') return;
            setPhotoListing(null);
            setArtOpen(false);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [photoListing, artOpen]);

    // Watches the marker at the end of the card's content. "Past it" is in view
    // or already above the viewport: an observer alone reports the second case
    // as not intersecting, which would bring the bar back over the footer.
    const hasCard = !!card;
    useEffect(() => {
        const marker = endRef.current;
        if (!marker || typeof IntersectionObserver === 'undefined') return;
        const observer = new IntersectionObserver(([entry]) => {
            setPastEnd(entry.isIntersecting || entry.boundingClientRect.top < 0);
        });
        observer.observe(marker);
        return () => observer.disconnect();
    }, [hasCard, loading]);

    // ─── Derived market stats (all real, straight off the live listings array) ──
    const marketPrice = card?.marketPrice ?? 0;
    const lowest = listings.length ? Math.min(...listings.map((l) => l.price)) : 0;
    const highest = listings.length ? Math.max(...listings.map((l) => l.price)) : 0;
    const hasRange = listings.length > 1 && highest !== lowest;
    const sellerCount = useMemo(() => new Set(listings.map((l) => l.seller_id)).size, [listings]);
    const gradedCount = useMemo(() => listings.filter((l) => l.is_graded).length, [listings]);
    // The globally cheapest listing, computed from the RAW array so re-sorting
    // never moves the "Best price" marker off the actually-cheapest row.
    const bestId = useMemo(
        () => (listings.length ? listings.reduce((a, b) => (a.price <= b.price ? a : b)).id : null),
        [listings],
    );
    const lowestDeal = marketPrice > 0 && listings.length ? getDealPercent(lowest, marketPrice) : null;
    // What the phone buy bar sells: the cheapest copy the viewer can buy, so
    // never one of their own. Grouped first, because Add to cart takes the next
    // free unit of a multi-copy listing exactly as its row does.
    const viewerId = user?.id;
    const barListing = useMemo(() => {
        const buyable = groupSiblingListings(listings).filter((l) => l.seller_id !== viewerId);
        return buyable.length ? buyable.reduce((a, b) => (a.price <= b.price ? a : b)) : null;
    }, [listings, viewerId]);
    // A shop's minimum applies to the buyer's total from that shop, and Buy Now
    // checks out this one copy by itself. So Buy Now is offered only when the
    // copy clears its shop's minimum alone; under it the bar names the minimum
    // and offers the cart, whose drawer already says how much is missing and
    // links to the shop. Offering Buy Now anyway would take the buyer to the
    // shop page instead of to payment, on more than half of all listed cards.
    const barMinimum = barListing ? shopMinimums[barListing.seller_id] ?? 0 : 0;
    const barBuyableAlone = !!barListing && minOrderShortfall(barListing.price, barMinimum) === 0;

    // Freshness of the market price. cardMapper now emits null when there's no
    // real market-data timestamp, so any present, parseable value is genuine.
    const lastUpdatedMs = card?.prices?.lastUpdated ? Date.parse(card.prices.lastUpdated) : NaN;
    const showUpdated = marketPrice > 0 && Number.isFinite(lastUpdatedMs);
    const updatedText = showUpdated
        ? t('desktop.card.updatedOn').replace(
              '{date}',
              new Date(lastUpdatedMs).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }),
          )
        : '';

    // Filter chips only make sense when there's an actual mix of raw and graded.
    const showFilter = gradedCount > 0 && gradedCount < listings.length;
    const gradedEstimateShown = gradedPrices.some((g) => g.source === 'thai_estimate');

    const visibleListings = useMemo(() => {
        // Identical copies from one seller collapse into a single row with a
        // unit count (lib/listingSiblings.ts).
        let arr = groupSiblingListings(listings);
        if (showFilter && condFilter === 'raw') arr = arr.filter((l) => !l.is_graded);
        else if (showFilter && condFilter === 'graded') arr = arr.filter((l) => l.is_graded);
        const sorted = [...arr];
        const dealRatio = (l: MarketplaceListing) => (marketPrice > 0 ? l.price / marketPrice : Infinity);
        switch (sortKey) {
            case 'highest':
                sorted.sort((a, b) => b.price - a.price);
                break;
            case 'best':
                // Deepest discount first; listings with no usable market price sort last.
                sorted.sort((a, b) => dealRatio(a) - dealRatio(b));
                break;
            case 'condition':
                sorted.sort(
                    (a, b) => (isTopCondition(b) ? 1 : 0) - (isTopCondition(a) ? 1 : 0) || a.price - b.price,
                );
                break;
            default:
                sorted.sort((a, b) => a.price - b.price);
        }
        return sorted;
    }, [listings, showFilter, condFilter, sortKey, marketPrice]);

    if (loading) {
        return (
            <div className="grid grid-cols-1 lg:grid-cols-[minmax(280px,380px)_1fr] gap-10">
                <div className="rounded-2xl bg-white/5 animate-pulse aspect-[3/4]"></div>
                <div className="space-y-4">
                    <div className="h-8 w-2/3 rounded bg-white/5 animate-pulse"></div>
                    <div className="h-4 w-1/3 rounded bg-white/5 animate-pulse"></div>
                    <div className="h-20 rounded-xl bg-white/5 animate-pulse mt-8"></div>
                    <div className="h-20 rounded-xl bg-white/5 animate-pulse"></div>
                </div>
            </div>
        );
    }

    if (!card) {
        return (
            <div className="text-center py-24">
                <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-white/5 mb-4">
                    <i className="fa-solid fa-circle-question text-2xl text-slate-600"></i>
                </div>
                <h1 className="text-white font-bold uppercase tracking-widest text-sm mb-1">{t('desktop.card.notFoundTitle')}</h1>
                <p className="text-slate-500 text-sm mb-6">{t('desktop.card.notFoundDesc')}</p>
                <Link href={pathPrefix || '/'} prefetch={false} className="text-brand-cyan text-sm font-bold hover:text-white transition-colors">
                    {t('desktop.card.backToMarketplace')}
                </Link>
            </div>
        );
    }

    const sellerPhoto = listings.find((l) => l.image_front_url)?.image_front_url;
    const imageUrl = catalogArtFailed && sellerPhoto
        ? getOptimizedImageUrl(sellerPhoto, 640, 85)
        : getOptimizedImageUrl(card.images?.large || card.imageUrl || card.images?.small, 640, 85);

    const showMarketPanel = marketPrice > 0 || listings.length > 0 || gradedPrices.length > 0;

    const microLabel = 'text-[10px] text-slate-500 font-black uppercase tracking-widest';

    const gradedSourceLabel = (g: GradedPrice) =>
        g.source === 'app_sale'
            ? t('desktop.card.gradedSourceSale')
            : g.source === 'thai_estimate'
                ? t(g.basis === 'jp_twin' ? 'desktop.card.gradedSourceEstimateJp' : 'desktop.card.gradedSourceEstimate')
                : t('desktop.card.gradedSourceMarket');

    return (
        <div>
            <nav className="text-sm text-slate-500">
                <Link href={pathPrefix || '/'} prefetch={false} className="hover:text-slate-300 transition-colors">{t('desktop.navMarketplace')}</Link>
                <span className="mx-2">›</span>
                {setId && card.set && (
                    <>
                        <Link href={`${pathPrefix}/sets/${setId}`} prefetch={false} className="hover:text-slate-300 transition-colors">{card.set}</Link>
                        <span className="mx-2">›</span>
                    </>
                )}
                <span className="text-slate-300">{card.name}</span>
            </nav>

            {/* Two layouts from one source order.
                lg and up: art on the left, everything else in the right column,
                exactly as before.
                Below lg: these pages are what a phone arriving from search
                lands on, and the full-width art used to fill the first screen,
                with the price a screen down and the first buy button two
                screens down (measured 2026-11-29 at 375x812: art to 663px,
                first Add to cart at 1711px). So the art becomes a thumbnail
                beside the name, the right column dissolves (display:contents)
                and its blocks are re-ordered as grid rows: price panel first,
                then the collection buttons, the summary, the chart, the
                listings. The DOM order is unchanged, so crawlers and screen
                readers read the page as they always did. */}
            <div className="grid grid-cols-[8.25rem_minmax(0,1fr)] gap-x-4 sm:grid-cols-[12.5rem_minmax(0,1fr)] sm:gap-x-6 lg:grid-cols-[minmax(280px,380px)_1fr] lg:gap-10 mt-6">
                <div>
                    <button
                        type="button"
                        onClick={() => setArtOpen(true)}
                        aria-label={t('desktop.card.enlargeArt')}
                        className="relative block w-full aspect-[3/4] rounded-xl lg:rounded-2xl overflow-hidden border border-white/10 bg-brand-darker cursor-zoom-in lg:sticky lg:top-24"
                    >
                        <Image
                            src={imageUrl}
                            alt={card.name}
                            fill
                            sizes="(min-width: 1024px) 380px, (min-width: 640px) 200px, 132px"
                            priority
                            unoptimized={shouldSkipNextOptimization(imageUrl)}
                            onError={() => setCatalogArtFailed(true)}
                            className={card.isSealed ? 'object-contain p-4' : 'object-cover'}
                        />
                        {/* Says the thumbnail opens. Not needed at lg, where
                            the art is already large. */}
                        <span className="lg:hidden absolute bottom-1.5 right-1.5 w-6 h-6 rounded-full bg-black/65 flex items-center justify-center" aria-hidden="true">
                            <i className="fa-solid fa-magnifying-glass-plus text-[10px] text-white"></i>
                        </span>
                    </button>
                </div>

                <div className="contents lg:block">
                    <div className="self-center min-w-0">
                        <h1 className="text-xl sm:text-2xl lg:text-3xl leading-tight lg:leading-9 font-black text-white break-words">{card.name}</h1>
                        <p className="text-xs lg:text-sm text-slate-400 font-bold uppercase tracking-wide mt-1.5 lg:mt-2">
                            {card.set}
                            {/* Sealed products have no collector number or rarity */}
                            {!card.isSealed && card.number ? ` · #${card.number}` : ''}
                            {!card.isSealed && card.rarity ? ` · ${card.rarity}` : ''}
                        </p>
                    </div>

                    {summary && (
                        <p className={`${PHONE_FULL_ROW} order-3 text-sm text-slate-400 leading-relaxed mt-4 max-w-2xl`}>{summary}</p>
                    )}

                    {/* Tighter below lg so the two Thai labels share one row on a
                        375px phone instead of taking two. */}
                    <div className={`${PHONE_FULL_ROW} order-2 flex flex-wrap items-center gap-2 lg:gap-3 mt-5`}>
                        <button
                            onClick={handleAddToCollection}
                            disabled={addingToCollection}
                            className="inline-flex items-center gap-2 bg-white/5 hover:bg-white/10 border border-white/10 text-white text-sm font-bold px-3.5 lg:px-5 py-2.5 rounded-xl transition-colors disabled:opacity-50"
                        >
                            <i className="fa-solid fa-plus text-xs text-brand-green"></i>
                            {t('desktop.collection.addToCollection')}
                        </button>
                        <button
                            onClick={handleToggleWishlist}
                            className="inline-flex items-center gap-2 bg-white/5 hover:bg-white/10 border border-white/10 text-white text-sm font-bold px-3.5 lg:px-5 py-2.5 rounded-xl transition-colors"
                        >
                            <i className={`${isInWishlist(card.id) ? 'fa-solid text-brand-red' : 'fa-regular text-slate-400'} fa-heart text-xs`}></i>
                            {isInWishlist(card.id) ? t('desktop.collection.wishlisted') : t('desktop.collection.addToWishlist')}
                        </button>
                    </div>

                    {/* ─── Market overview: real price + live ask stats + graded dashboard ─── */}
                    {showMarketPanel && (
                        <div className={`${PHONE_FULL_ROW} order-1 mt-6 rounded-2xl bg-white/5 border border-white/10 p-5`}>
                            <div className={`${microLabel} mb-4`}>{t('desktop.card.marketTitle')}</div>

                            {/* Band 1 — stat strip. Each block renders only when its data exists. */}
                            <div className="flex flex-wrap items-end gap-x-8 gap-y-4">
                                <div>
                                    <div className={microLabel}>{t('desktop.card.marketPrice')}</div>
                                    {marketPrice > 0 ? (
                                        <div className="text-3xl font-black text-white leading-tight">{formatTHB(marketPrice)}</div>
                                    ) : (
                                        <div className="text-sm text-slate-500 font-bold mt-1">{t('desktop.card.noMarketPrice')}</div>
                                    )}
                                    {showUpdated && <div className="text-[10px] text-slate-500 mt-1">{updatedText}</div>}
                                </div>

                                {listings.length > 0 && (
                                    <div>
                                        <div className={microLabel}>{t('desktop.card.lowestAsk')}</div>
                                        <div className="text-2xl font-black text-brand-cyan leading-tight">{formatTHB(lowest)}</div>
                                        {lowestDeal != null && (
                                            <div className="text-[11px] text-brand-green font-black mt-1">
                                                {t('desktop.card.belowMarket').replace('{pct}', String(lowestDeal))}
                                            </div>
                                        )}
                                    </div>
                                )}

                                {hasRange && (
                                    <div>
                                        <div className={microLabel}>{t('desktop.card.priceRange')}</div>
                                        <div className="text-lg font-black text-slate-200 leading-tight mt-1">
                                            {formatTHB(lowest)} <span className="text-slate-600">–</span> {formatTHB(highest)}
                                        </div>
                                    </div>
                                )}

                                {listings.length > 0 && (
                                    <div className="flex items-end gap-5">
                                        <div>
                                            <div className={microLabel}>{t('desktop.card.statListings')}</div>
                                            <div className="text-lg font-black text-white leading-tight mt-1">{listings.length}</div>
                                        </div>
                                        <div>
                                            <div className={microLabel}>{t('desktop.card.statSellers')}</div>
                                            <div className="text-lg font-black text-white leading-tight mt-1">{sellerCount}</div>
                                        </div>
                                        {gradedCount > 0 && (
                                            <div>
                                                <div className={microLabel}>{t('desktop.card.statGraded')}</div>
                                                <div className="text-lg font-black text-white leading-tight mt-1">{gradedCount}</div>
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>

                            {/* Band 2 — real graded prices (hidden entirely when none exist). */}
                            {gradedPrices.length > 0 && (
                                <div className="mt-5 pt-5 border-t border-white/10">
                                    <div className={`${microLabel} mb-3`}>{t('desktop.card.gradedTitle')}</div>
                                    <div className="flex flex-wrap gap-2">
                                        {gradedPrices.map((g) => (
                                            <div
                                                key={`${g.company}-${g.grade}`}
                                                className="inline-flex items-center gap-2 rounded-lg bg-white/5 border border-white/10 px-3 py-1.5"
                                            >
                                                <span className={`text-xs font-black ${GRADED_COMPANY_COLOR[g.company] || 'text-white'}`}>{g.label}</span>
                                                <span className="text-sm font-black text-white">{formatTHB(g.price)}</span>
                                                <span className="text-[9px] text-slate-500 font-bold uppercase tracking-wider">{gradedSourceLabel(g)}</span>
                                            </div>
                                        ))}
                                    </div>
                                    {gradedEstimateShown && (
                                        <p className="text-[10px] text-slate-500 mt-2 max-w-lg">{t('desktop.card.gradedEstimateNote')}</p>
                                    )}
                                </div>
                            )}
                        </div>
                    )}

                    {/* ─── Real market-value-over-time (price_snapshots via
                        /api/price-history). Self-hides until there is genuine history
                        to draw — no synthesized trend. Works for sealed and singles. ─── */}
                    <PriceHistoryChart
                        subjectId={card.id}
                        language={card.language || 'en'}
                        condition={card.isSealed ? 'Sealed' : 'Market'}
                        currentPriceThb={marketPrice}
                        isThai={isThai}
                        title={t('priceHistory.title')}
                        panelClassName={`${PHONE_FULL_ROW} order-4 mt-6 rounded-2xl bg-white/5 border border-white/10 p-5`}
                        titleClassName={`${microLabel} mb-4`}
                    />

                    {/* What the card has sold for on Cardstreet, and whether the
                        market price is from those sales or an estimate. */}
                    <CardMarketContext
                        cardId={card.id}
                        hidden={!!card.isSealed}
                        panelClassName={`${PHONE_FULL_ROW} order-4 mt-4 rounded-2xl bg-white/5 border border-white/10 p-5 max-w-xl`}
                        titleClassName={`${microLabel} mb-2`}
                        formatPrice={formatTHB}
                    />

                    {/* ─── Listings ─── The id is the phone buy bar's "see all"
                        target; scroll-mt clears the sticky header. */}
                    <div id="listings" className={`${PHONE_FULL_ROW} order-5 scroll-mt-24 flex flex-wrap items-center justify-between gap-3 mt-10 mb-4`}>
                        <h2 className="text-sm font-black text-white uppercase tracking-widest">
                            {t('desktop.card.activeListings')} <span className="text-slate-500">({listings.length})</span>
                        </h2>
                        {listings.length > 1 && (
                            <div className="flex items-center gap-3">
                                {showFilter && (
                                    <div className="flex items-center gap-1 bg-white/5 border border-white/10 rounded-lg p-0.5">
                                        {(['all', 'raw', 'graded'] as CondFilter[]).map((f) => (
                                            <button
                                                key={f}
                                                onClick={() => setCondFilter(f)}
                                                className={`text-xs font-bold px-2.5 py-1 rounded-md transition-colors ${condFilter === f ? 'bg-white/10 text-white' : 'text-slate-400 hover:text-white'}`}
                                            >
                                                {t(`desktop.card.filter${f === 'all' ? 'All' : f === 'raw' ? 'Raw' : 'Graded'}`)}
                                            </button>
                                        ))}
                                    </div>
                                )}
                                <label className="flex items-center gap-2 text-xs text-slate-500 font-bold">
                                    <span className="uppercase tracking-widest">{t('desktop.card.sortLabel')}</span>
                                    <select
                                        value={sortKey}
                                        onChange={(e) => setSortKey(e.target.value as SortKey)}
                                        className="bg-white/5 border border-white/10 rounded-lg px-3 py-1.5 text-sm text-white outline-none focus:border-brand-cyan/50 [&>option]:bg-brand-dark"
                                    >
                                        <option value="lowest">{t('desktop.card.sortLowest')}</option>
                                        <option value="highest">{t('desktop.card.sortHighest')}</option>
                                        <option value="best">{t('desktop.card.sortBestDeal')}</option>
                                        <option value="condition">{t('desktop.card.sortTopCondition')}</option>
                                    </select>
                                </label>
                            </div>
                        )}
                    </div>

                    {listings.length === 0 ? (
                        <div className={`${PHONE_FULL_ROW} order-5 flex flex-wrap items-center gap-x-4 gap-y-3`}>
                            <p className="text-slate-500 text-sm">{t('desktop.card.noListings')}</p>
                            {/* Stays a button when on: a static line that ignores
                                clicks reads as broken. */}
                            {isInWishlist(card.id) ? (
                                <button
                                    onClick={handleToggleListingAlert}
                                    className="group inline-flex items-center gap-2 bg-brand-green/10 hover:bg-white/10 border border-brand-green/25 text-brand-green text-sm font-bold px-4 py-2 rounded-xl transition-colors"
                                >
                                    <i className="fa-solid fa-bell text-xs"></i>
                                    {t('desktop.card.notifyOnListingOn')}
                                    <span className="text-slate-500 group-hover:text-white font-semibold underline underline-offset-2 transition-colors">
                                        {t('desktop.card.notifyOnListingOff')}
                                    </span>
                                </button>
                            ) : (
                                <button
                                    onClick={handleToggleListingAlert}
                                    className="inline-flex items-center gap-2 bg-white/5 hover:bg-white/10 border border-white/10 text-brand-cyan text-sm font-bold px-4 py-2 rounded-xl transition-colors"
                                >
                                    <i className="fa-regular fa-bell text-xs"></i>
                                    {t('desktop.card.notifyOnListing')}
                                </button>
                            )}
                        </div>
                    ) : (
                        <div className={`${PHONE_FULL_ROW} order-5`}>
                            {/* Column labels — aligned to the same grid as the rows (sm+ only). */}
                            <div className={`hidden ${ROW_GRID} px-4 pb-2 ${microLabel}`}>
                                <span>{t('desktop.card.photoColumn')}</span>
                                <span>{t('desktop.card.conditionColumn')}</span>
                                <span>{t('desktop.card.sellerColumn')}</span>
                                <span className="text-right">{t('desktop.card.dealColumn')}</span>
                                <span className="text-right">{t('desktop.card.priceColumn')}</span>
                                <span></span>
                            </div>

                            <div className="space-y-2">
                                {visibleListings.map((listing) => {
                                    const trust = getSellerTrust(listing.seller);
                                    const dealPct = marketPrice > 0 ? getDealPercent(listing.price, marketPrice) : null;
                                    const isBest = listings.length > 1 && listing.id === bestId;
                                    const photos = listingPhotos(listing);
                                    const photoThumb = getOptimizedImageUrl(photos[0], 120, 75);
                                    const badgeClass = conditionBadgeClass(listing);
                                    return (
                                        <div
                                            key={listing.id}
                                            className={`rounded-xl border px-4 py-3 flex flex-wrap items-center gap-x-4 gap-y-3 transition-colors ${ROW_GRID} ${isBest ? 'bg-brand-green/[0.05] border-brand-green/30 border-l-2 border-l-brand-green' : 'bg-slate-800/40 border-white/5 hover:border-white/10'}`}
                                        >
                                            {/* The seller's own shot of this copy. Opens full
                                                size; a listing with no photo keeps the column
                                                aligned with a placeholder instead of shifting
                                                every following cell left. */}
                                            {photos.length > 0 ? (
                                                <button
                                                    type="button"
                                                    onClick={() => setPhotoListing(listing)}
                                                    aria-label={t('desktop.card.viewPhotos')}
                                                    className="group/photo relative w-12 h-16 rounded-md overflow-hidden border border-white/10 bg-brand-darker hover:border-brand-cyan/60 transition-colors shrink-0"
                                                >
                                                    <Image
                                                        src={photoThumb}
                                                        alt=""
                                                        fill
                                                        sizes="48px"
                                                        loading="lazy"
                                                        unoptimized={shouldSkipNextOptimization(photoThumb)}
                                                        className="object-cover"
                                                    />
                                                    <span className="absolute inset-0 flex items-center justify-center bg-black/0 group-hover/photo:bg-black/45 transition-colors">
                                                        <i className="fa-solid fa-up-right-and-down-left-from-center text-white text-[10px] opacity-0 group-hover/photo:opacity-100 transition-opacity"></i>
                                                    </span>
                                                    {photos.length > 1 && (
                                                        <span className="absolute bottom-0 right-0 px-1 rounded-tl bg-black/75 text-[9px] font-black text-slate-200">
                                                            {photos.length}
                                                        </span>
                                                    )}
                                                </button>
                                            ) : (
                                                <span
                                                    title={t('desktop.card.noPhoto')}
                                                    className="w-12 h-16 rounded-md border border-dashed border-white/10 flex items-center justify-center shrink-0"
                                                >
                                                    <i className="fa-regular fa-image text-slate-700 text-xs"></i>
                                                </span>
                                            )}

                                            {/* Condition (+ best-price marker, + watchers) */}
                                            <div className="flex flex-col gap-1">
                                                {isBest && (
                                                    <span className="text-[9px] text-brand-green font-black uppercase tracking-widest">{t('desktop.card.bestPrice')}</span>
                                                )}
                                                <span className={`self-start text-[10px] font-black px-2 py-1 rounded border ${badgeClass}`}>
                                                    {conditionBadgeLabel(listing)}
                                                </span>
                                                <ListingWatchBadge
                                                    listing={listing}
                                                    onRequireAuth={() => setAuthOpen(true)}
                                                    size="md"
                                                    className="self-start"
                                                />
                                            </div>

                                            {/* Seller cluster */}
                                            <div className="flex items-center gap-2.5 min-w-0">
                                                <span className="w-6 h-6 rounded-full bg-slate-700 overflow-hidden shrink-0">
                                                    {listing.seller?.avatar_url && (
                                                        // eslint-disable-next-line @next/next/no-img-element
                                                        <img src={listing.seller.avatar_url} alt="" loading="lazy" className="w-full h-full object-cover" />
                                                    )}
                                                </span>
                                                <div className="min-w-0">
                                                    {listing.seller?.username ? (
                                                        <Link
                                                            href={`${pathPrefix}/seller/${listing.seller.username}`} prefetch={false}
                                                            className="block text-sm font-bold text-slate-200 hover:text-brand-cyan truncate transition-colors"
                                                        >
                                                            {listing.seller.display_name || listing.seller.username}
                                                        </Link>
                                                    ) : (
                                                        <span className="block text-sm font-bold text-slate-200 truncate">
                                                            {listing.seller?.display_name || t('desktop.unknownSeller')}
                                                        </span>
                                                    )}
                                                    {trust.kind === 'partner' && (
                                                        <span className="text-[11px] text-brand-cyan font-bold whitespace-nowrap flex items-center gap-0.5">
                                                            <i className="fa-solid fa-circle-check"></i>
                                                            {t('seller.officialPartner')}
                                                        </span>
                                                    )}
                                                    {(trust.kind === 'owner' || trust.kind === 'rated') && (
                                                        <span className="text-[11px] text-slate-400 font-bold whitespace-nowrap">
                                                            {trust.rating.toFixed(1)} ★
                                                        </span>
                                                    )}
                                                    {trust.kind === 'new' && (
                                                        <span className="text-[11px] text-slate-600 font-bold whitespace-nowrap">
                                                            {t('desktop.card.newSeller')}
                                                        </span>
                                                    )}
                                                </div>
                                            </div>

                                            {/* Deal vs market */}
                                            <div className="text-right shrink-0 sm:w-auto">
                                                {dealPct != null ? (
                                                    <span className="text-xs text-brand-green font-black whitespace-nowrap">
                                                        {t('desktop.card.belowMarket').replace('{pct}', String(dealPct))}
                                                    </span>
                                                ) : (
                                                    <span className="text-slate-600 hidden sm:inline">—</span>
                                                )}
                                            </div>

                                            {/* Price */}
                                            <div className="text-right shrink-0">
                                                <span className="text-lg font-black text-brand-cyan">{formatTHB(listing.price)}</span>
                                                {listingUnits(listing) > 1 && (
                                                    <span className="block text-[10px] text-slate-400 font-bold whitespace-nowrap">
                                                        {t('cart.available').replace('{n}', String(listingUnits(listing)))}
                                                    </span>
                                                )}
                                            </div>

                                            {/* Actions */}
                                            <div className="flex items-center gap-2 shrink-0 ml-auto sm:ml-0">
                                                {/* OBO: buyers (not the seller) can make an offer on
                                                    OBO-enabled listings when the feature flag is on. */}
                                                {OFFERS_ENABLED && listing.accepts_offers && user && user.id !== listing.seller_id && (
                                                    pendingOfferListingIds.has(listing.id) ? (
                                                        <button
                                                            disabled
                                                            className="bg-white/5 border border-white/10 text-slate-500 text-xs font-black px-4 py-2 rounded-lg cursor-not-allowed"
                                                        >
                                                            {t('offer.pending')}
                                                        </button>
                                                    ) : (
                                                        <button
                                                            onClick={() => setOfferListing(listing)}
                                                            className="bg-brand-cyan/10 hover:bg-brand-cyan/20 border border-brand-cyan/40 text-brand-cyan text-xs font-black px-4 py-2 rounded-lg transition-colors"
                                                        >
                                                            {t('offer.makeOffer')}
                                                        </button>
                                                    )
                                                )}
                                                <button
                                                    onClick={() => {
                                                        const id = nextUnitId(listing);
                                                        if (id) addItem({ ...listingToCartItem(listing), id });
                                                    }}
                                                    disabled={!nextUnitId(listing)}
                                                    className="bg-brand-cyan hover:bg-cyan-400 text-brand-darker text-xs font-black px-4 py-2 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                                                >
                                                    {t('desktop.card.addToCart')}
                                                </button>
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    )}
                </div>
            </div>

            {/* More from this set. Server-rendered from props, never fetched on the
                client: its whole purpose is to be in the initial HTML, where it
                takes the page from one outlink (the breadcrumb) to thirteen and
                adds a few hundred characters of card-specific text. */}
            {siblings.length >= 1 && (
                <section className="mt-12 border-t border-white/10 pt-8">
                    <div className="flex items-baseline justify-between gap-4">
                        {/* A block topped up from the wider game is not "more from
                            this set", and mislabelling it would be a claim the
                            tiles themselves contradict. */}
                        <h2 className="text-lg font-black text-white">
                            {t(siblings.some((s) => s.fromOtherSet) ? 'desktop.card.moreFromGame' : 'desktop.card.moreFromSet')}
                        </h2>
                        {setId && card.set && (
                            <Link
                                href={`${pathPrefix}/sets/${setId}`} prefetch={false}
                                className="text-sm font-bold text-brand-cyan hover:text-white transition-colors shrink-0"
                            >
                                {t('desktop.card.viewWholeSet')}
                            </Link>
                        )}
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3 mt-4">
                        {siblings.map((sibling) => (
                            <Link
                                // pathPrefix, not a bare '/', or the /en tree starts
                                // linking back into Thai again (see e5aaddc).
                                key={sibling.id}
                                href={`${pathPrefix}/card/${sibling.id}`} prefetch={false}
                                className="group block rounded-xl border border-white/10 bg-white/[0.03] hover:border-brand-cyan/40 hover:bg-white/[0.06] transition-colors overflow-hidden"
                            >
                                <div className="relative aspect-[3/4] bg-brand-darker">
                                    {sibling.imageSmall && (
                                        <Image
                                            src={sibling.imageSmall}
                                            alt={sibling.name}
                                            fill
                                            sizes="(max-width: 640px) 50vw, 180px"
                                            unoptimized={shouldSkipNextOptimization(sibling.imageSmall)}
                                            className="object-cover"
                                        />
                                    )}
                                </div>
                                <div className="p-2">
                                    <p className="text-xs font-bold text-slate-200 leading-snug line-clamp-2 group-hover:text-white transition-colors">
                                        {sibling.name}
                                    </p>
                                    <p className="text-[10px] text-slate-500 font-bold mt-1 truncate">
                                        {sibling.number ? `#${sibling.number}` : ''}
                                        {sibling.number && sibling.rarity ? ' · ' : ''}
                                        {sibling.rarity || ''}
                                    </p>
                                    {sibling.marketPrice ? (
                                        <p className="text-xs font-black text-brand-cyan mt-1">{formatTHB(sibling.marketPrice)}</p>
                                    ) : null}
                                </div>
                            </Link>
                        ))}
                    </div>
                </section>
            )}

            {/* End of the card's own content: the phone buy bar watches this. */}
            <div ref={endRef} aria-hidden="true"></div>

            {/* Phone buy bar. The cheapest copy and its condition, with a way to
                buy it, on every screen of the page until the footer. Two
                states (see barBuyableAlone): a copy that can be checked out by
                itself gets Buy Now, the cart's own buyNow (one item, straight
                to the gated checkout, the call the marketplace tiles make); a
                copy under its shop's minimum says so and leads with the cart.
                z-40 keeps it under the header's menus and the cart drawer
                (both z-50). */}
            {barListing && !pastEnd && (
                <div
                    className="lg:hidden fixed inset-x-0 bottom-0 z-40 border-t border-white/10 bg-brand-darker/95 backdrop-blur"
                    style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
                >
                    <div className="flex items-center gap-2.5 px-4 py-2.5">
                        <a href="#listings" className="min-w-0 flex-1">
                            {/* Wraps the badge under the price when a long
                                price and a graded label ("PSA 10") meet a
                                narrow phone, instead of running into the
                                buttons. */}
                            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                <span className="text-xl font-black text-brand-cyan leading-none whitespace-nowrap">{formatTHB(barListing.price)}</span>
                                <span className={`shrink-0 text-[10px] font-black px-1.5 py-0.5 rounded border ${conditionBadgeClass(barListing)}`}>
                                    {conditionBadgeLabel(barListing)}
                                </span>
                            </span>
                            {barBuyableAlone ? (
                                <span className="block text-[11px] text-slate-400 font-bold truncate mt-1.5">
                                    {barListing.seller?.display_name || barListing.seller?.username || t('desktop.unknownSeller')}
                                    {listings.length > 1 && (
                                        <span className="text-slate-500">
                                            {` · ${listings.length} ${t('desktop.card.statListings').toLowerCase()}`}
                                        </span>
                                    )}
                                </span>
                            ) : (
                                // Wraps, never truncates: on a 360px phone the
                                // Thai note is a few pixels too long for one
                                // line, and an ellipsis would cut the amount.
                                <span className="block text-[11px] leading-snug text-amber-300/90 font-bold mt-1.5">
                                    {minOrderNote(isThai, barMinimum)}
                                </span>
                            )}
                        </a>
                        {barBuyableAlone ? (
                            <>
                                <button
                                    type="button"
                                    onClick={() => {
                                        const id = nextUnitId(barListing);
                                        if (id) addItem({ ...listingToCartItem(barListing), id });
                                    }}
                                    disabled={!nextUnitId(barListing)}
                                    aria-label={t('desktop.card.addToCart')}
                                    className="shrink-0 h-11 px-3 inline-flex items-center gap-1.5 rounded-xl bg-white/5 border border-white/15 text-white text-xs font-black transition-colors active:bg-white/10 disabled:opacity-40"
                                >
                                    <i className="fa-solid fa-cart-plus" aria-hidden="true"></i>
                                    {/* The label needs the width of a larger
                                        phone; under it the icon stands alone,
                                        named by aria-label. */}
                                    <span className="hidden min-[430px]:inline">{t('desktop.card.addToCart')}</span>
                                </button>
                                <button
                                    type="button"
                                    onClick={() => buyNow(listingToCartItem(barListing))}
                                    className="shrink-0 h-11 px-4 inline-flex items-center gap-1.5 rounded-xl bg-brand-green text-brand-darker text-sm font-black transition-colors active:bg-brand-green/90"
                                >
                                    <i className="fa-solid fa-bolt text-xs" aria-hidden="true"></i>
                                    {t('marketplace.buyNow')}
                                </button>
                            </>
                        ) : (
                            <button
                                type="button"
                                onClick={() => {
                                    const id = nextUnitId(barListing);
                                    if (id) addItem({ ...listingToCartItem(barListing), id });
                                    // Every copy already in the cart: the tap
                                    // still has somewhere to go.
                                    else openCart();
                                }}
                                className="shrink-0 h-11 px-4 inline-flex items-center gap-1.5 rounded-xl bg-brand-cyan text-brand-darker text-sm font-black transition-colors active:bg-cyan-400"
                            >
                                <i className="fa-solid fa-cart-plus text-xs" aria-hidden="true"></i>
                                {t('desktop.card.addToCart')}
                            </button>
                        )}
                    </div>
                </div>
            )}

            {/* The catalog art, full size. Tap anywhere to close. */}
            {artOpen && (
                <div
                    className="fixed inset-0 z-[60] flex items-center justify-center p-4"
                    role="dialog"
                    aria-modal="true"
                    aria-label={card.name}
                    onClick={() => setArtOpen(false)}
                >
                    <div className="absolute inset-0 bg-black/90 backdrop-blur-sm"></div>
                    <div className="relative w-full max-w-[min(92vw,35rem)] aspect-[3/4] max-h-[86dvh]">
                        <Image
                            src={imageUrl}
                            alt={card.name}
                            fill
                            sizes="(min-width: 640px) 560px, 92vw"
                            unoptimized={shouldSkipNextOptimization(imageUrl)}
                            className="object-contain"
                        />
                    </div>
                    <button
                        type="button"
                        aria-label={t('desktop.card.closePhotos')}
                        className="absolute top-4 right-4 w-10 h-10 rounded-full bg-white/10 hover:bg-white/20 text-white transition-colors"
                    >
                        <i className="fa-solid fa-xmark" aria-hidden="true"></i>
                    </button>
                </div>
            )}

            <AuthModal isOpen={authOpen} onClose={() => setAuthOpen(false)} />

            {OFFERS_ENABLED && offerListing && (
                <OfferModal
                    listingId={offerListing.id}
                    listingPrice={offerListing.price}
                    cardName={offerListing.card_data?.name || card.name}
                    onClose={() => setOfferListing(null)}
                    onSubmitted={() => {
                        // Grey this listing's offer button immediately — no refetch.
                        const submittedId = offerListing.id;
                        setPendingOfferListingIds((prev) => new Set(prev).add(submittedId));
                        showToast(t('offer.submitted'), 'success');
                    }}
                />
            )}

            {/* Full-size seller photos. The buy control rides along so inspecting
                the actual card and adding it to the cart is one flow, not two. */}
            {photoListing && (
                <div className="fixed inset-0 z-[60] flex items-center justify-center p-4" role="dialog" aria-modal="true">
                    <div className="absolute inset-0 bg-black/85 backdrop-blur-sm" onClick={() => setPhotoListing(null)}></div>

                    <div className="relative w-full max-w-3xl bg-slate-900 border border-white/10 rounded-2xl shadow-2xl max-h-[90dvh] overflow-y-auto">
                        <div className="bg-brand-darker/50 px-5 py-4 border-b border-white/5 flex items-center justify-between gap-4">
                            <div className="min-w-0">
                                <h3 className="text-white font-black uppercase tracking-widest text-xs">
                                    {t('desktop.card.sellerPhotos')}
                                </h3>
                                <p className="text-[11px] text-slate-400 truncate mt-0.5">
                                    {photoListing.seller?.display_name || photoListing.seller?.username || t('desktop.unknownSeller')}
                                    {' · '}
                                    {conditionBadgeLabel(photoListing)}
                                </p>
                                {/* Shown only when the seller shot the photo in the app. */}
                                <ListingPhotoSourceMark listingId={photoListing.id} hasPhoto className="mt-2" />
                            </div>
                            <button
                                onClick={() => setPhotoListing(null)}
                                aria-label={t('desktop.card.closePhotos')}
                                className="text-slate-400 hover:text-white shrink-0"
                            >
                                <i className="fa-solid fa-xmark text-lg"></i>
                            </button>
                        </div>

                        <div className="p-5 grid grid-cols-1 sm:grid-cols-2 gap-4">
                            {listingPhotos(photoListing).map((url, i) => (
                                <figure key={url} className="min-w-0">
                                    <div className="relative aspect-[3/4] rounded-xl overflow-hidden border border-white/10 bg-black/40">
                                        <Image
                                            src={getOptimizedImageUrl(url, 640, 85)}
                                            alt={i === 0 ? t('desktop.card.photoFront') : t('desktop.card.photoBack')}
                                            fill
                                            sizes="(min-width: 640px) 340px, 90vw"
                                            unoptimized={shouldSkipNextOptimization(getOptimizedImageUrl(url, 640, 85))}
                                            className="object-contain"
                                        />
                                    </div>
                                    <figcaption className={`mt-2 ${microLabel}`}>
                                        {i === 0 ? t('desktop.card.photoFront') : t('desktop.card.photoBack')}
                                    </figcaption>
                                </figure>
                            ))}
                        </div>

                        <div className="px-5 pb-5 flex items-center justify-between gap-4">
                            <span className="text-2xl font-black text-brand-cyan">{formatTHB(photoListing.price)}</span>
                            <button
                                onClick={() => {
                                    const id = nextUnitId(photoListing);
                                    if (id) addItem({ ...listingToCartItem(photoListing), id });
                                    setPhotoListing(null);
                                }}
                                className="bg-brand-cyan hover:bg-cyan-400 text-brand-darker text-xs font-black px-5 py-2.5 rounded-lg transition-colors"
                            >
                                {t('desktop.card.addToCart')}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
