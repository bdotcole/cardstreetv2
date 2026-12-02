'use client'

import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import Image from 'next/image';
import { useSearchParams } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { marketplaceService, MarketplaceListing, ProfileIncompleteError } from '@/services/marketplaceService';
import { ListingPhotosRequiredError } from '@/lib/listingPhotoPolicy';
import { pokemonService } from '@/services/pokemonService';
import { sealedProductToCard } from '@/lib/sealedProduct';
import { getPreviewUrl, getThumbnailUrl, shouldSkipNextOptimization } from '@/lib/imageUtils';
import { SELLER_REQUIRED_PROFILE_FIELDS, checkSellerProfileComplete, isStripeOnlyIncomplete } from '@/lib/profileValidation';
import { useToast } from '@/lib/contexts/ToastContext';
import { useTranslation } from '@/lib/hooks/useTranslation';
import ListingForm from '@/components/ListingForm';
import AuthModal from '@/components/AuthModal';
import SellerStateBanner from '@/components/SellerStateBanner';
import SellerChecklist from '@/components/SellerChecklist';
import MostWantedList from '@/components/MostWantedList';
import { resolveSellerState, needsPayoutActionInState } from '@/lib/sellerState';
import ShopPauseSection from '@/components/ShopPauseSection';
import ShopMinOrderSection from '@/components/ShopMinOrderSection';
import StripePreScreen from '@/components/StripePreScreen';
import RequestCardModal from '@/components/RequestCardModal';
import RequestCardLink from '@/components/RequestCardLink';
import { useCardRequest } from '@/lib/hooks/useCardRequest';
import { Card } from '@/types';
import { useDesktopCart } from '@/components/desktop/DesktopCartContext';
import { formatTHB } from '@/components/desktop/DesktopMarketplace';
import { groupSiblingListings, listingUnits, MAX_LISTING_UNITS } from '@/lib/listingSiblings';
import { useSearchResolution } from '@/lib/hooks/useSearchResolution';
import { cardMatchesQuery, prepareCardKeys, prepareQueryKeys } from '@/lib/search/clientMatch';
import { priceSourceText, useCardMarketContext } from '@/components/CardMarketContext';
import { saleConditionLabel } from '@/lib/marketContext';

// Order of "Your listings". 'over_market' puts the asking prices furthest above
// the market price first: the rows a repricing pass is looking for.
type ListingSort = 'listed_desc' | 'listed_asc' | 'ask_desc' | 'ask_asc' | 'name_asc' | 'over_market';
const LISTING_SORTS: ListingSort[] = ['listed_desc', 'listed_asc', 'ask_desc', 'ask_asc', 'name_asc', 'over_market'];

interface StripeStatus {
    connected: boolean;
    chargesEnabled: boolean | null;
    detailsSubmitted: boolean | null;
}

export default function DesktopSell() {
    const searchParams = useSearchParams();
    const { showToast } = useToast();
    const { t, isThai } = useTranslation();

    // Shared auth state from the cart provider (single gotrue subscription
    // for the whole desktop shell).
    const { user, authChecked } = useDesktopCart();
    const [authOpen, setAuthOpen] = useState(false);

    const [stripeStatus, setStripeStatus] = useState<StripeStatus | null>(null);
    const [stripeLoading, setStripeLoading] = useState(false);
    const [showPreScreen, setShowPreScreen] = useState(false);
    const [profileIncomplete, setProfileIncomplete] = useState(false);
    // Raw profile row, so the shared seller-state helper can be given the same
    // inputs the mobile shell gives it (see lib/sellerState.ts).
    const [sellerProfile, setSellerProfile] = useState<Record<string, string | boolean | null> | null>(null);
    // Focus target for the checklist's "list one" step.
    const searchInputRef = useRef<HTMLInputElement>(null);

    // What's being listed: single cards or sealed products (boxes, ETBs, ...).
    // Sealed results are mapped to Card-shaped snapshots so the same results
    // grid and ListingForm flow works unchanged.
    const [mode, setMode] = useState<'cards' | 'sealed'>('cards');
    const [query, setQuery] = useState('');
    const [results, setResults] = useState<Card[]>([]);
    const [searching, setSearching] = useState(false);
    const [searched, setSearched] = useState(false);
    // A seller cannot list a card the catalog does not have, so the search
    // offers to request it. No sign-in wall: this page renders signed in only.
    const cardRequest = useCardRequest();

    const [listingCard, setListingCard] = useState<Card | null>(null);
    const [myListings, setMyListings] = useState<MarketplaceListing[]>([]);

    // Inline quick price edit on a live listing (one at a time, keyed by listing id)
    const [editingPriceId, setEditingPriceId] = useState<string | null>(null);
    const [priceDraft, setPriceDraft] = useState('');
    const [savingPrice, setSavingPrice] = useState(false);
    // Inline copies editor on a live listing group (same one-at-a-time rule)
    const [editingUnitsId, setEditingUnitsId] = useState<string | null>(null);
    const [unitsDraft, setUnitsDraft] = useState(1);
    const [savingUnits, setSavingUnits] = useState(false);

    // Find one listing among hundreds, and order them. The list used to come
    // in load order with no way to search it; a shop with 328 listings scrolled.
    const [listingQuery, setListingQuery] = useState('');
    const [listingSort, setListingSort] = useState<ListingSort>('listed_desc');
    const listingCardKeys = useMemo(
        () => myListings.map((l) => prepareCardKeys(l.card_data as Card)),
        [myListings],
    );
    const deferredListingQuery = useDeferredValue(listingQuery);
    const listingQueryKeys = useMemo(() => prepareQueryKeys(deferredListingQuery), [deferredListingQuery]);
    const listingResolution = useSearchResolution(listingQuery);
    const visibleListings = useMemo(() => {
        const filtered = listingQueryKeys.key
            ? myListings.filter((_, i) => cardMatchesQuery(listingCardKeys[i], listingQueryKeys, listingResolution))
            : myListings.slice();
        const listedTime = (l: MarketplaceListing) => new Date(l.created_at || 0).getTime() || 0;
        const overMarket = (l: MarketplaceListing) => {
            const market = Number(l.card_data?.marketPrice) || 0;
            return market > 0 ? l.price / market : -1;
        };
        return filtered.sort((a, b) => {
            switch (listingSort) {
                case 'name_asc': return String(a.card_data?.name || '').localeCompare(String(b.card_data?.name || ''));
                case 'ask_desc': return b.price - a.price;
                case 'ask_asc': return a.price - b.price;
                case 'over_market': return overMarket(b) - overMarket(a);
                case 'listed_asc': return listedTime(a) - listedTime(b);
                case 'listed_desc':
                default: return listedTime(b) - listedTime(a);
            }
        });
    }, [myListings, listingCardKeys, listingQueryKeys, listingResolution, listingSort]);

    // Live figures for the listing whose price is being edited: the catalog's
    // price now, the cheapest listing from another shop, and the last sale.
    const editingListing = editingPriceId ? myListings.find((l) => l.id === editingPriceId) ?? null : null;
    const repriceContext = useCardMarketContext(editingListing?.card_id, {
        excludeSeller: user?.id ?? null,
        enabled: !!editingListing && !editingListing.card_data?.isSealed,
    });

    // Bookkeeping for cancelListing, which takes a line off the list before
    // its cancel has landed. A refetch that read the table before that write
    // landed would put the line back until the next refetch, so a refetch is
    // thrown away when a cancel is still in flight, or when one started or
    // settled after the refetch began. (useUserCollections.removeListedGroup
    // is the same idea for the mobile Vault.)
    const cancelsInFlightRef = useRef(0);
    const listEpochRef = useRef(0);
    const refetchOwedRef = useRef(false);

    const refreshMyListings = useCallback(() => {
        const read = () => {
            const epochAtStart = listEpochRef.current;
            // One row per copy in the DB (createListing's quantity); one line
            // per group here, with the copy count, like the marketplace grid.
            // Price and cancel act on the whole group through siblingIds.
            marketplaceService.getMyListings().then((rows) => {
                // Null: the list could not be read. Keep what is on screen.
                if (!rows) return;
                // Thrown away, but not lost: whoever asked still gets a
                // refetch, from the cancel when it settles or by reading again.
                if (cancelsInFlightRef.current > 0) { refetchOwedRef.current = true; return; }
                if (epochAtStart !== listEpochRef.current) { read(); return; }
                setMyListings(groupSiblingListings(rows));
            });
        };
        read();
    }, []);

    useEffect(() => {
        if (!user) {
            setMyListings([]);
            setStripeStatus(null);
            return;
        }
        refreshMyListings();

        // Force a Stripe re-read when we just landed back from hosted onboarding.
        const justReturned = searchParams?.get('stripe_connect') === 'complete';
        fetch(`/api/stripe/connect/status${justReturned ? '?refresh=1' : ''}`)
            .then((res) => (res.ok ? res.json() : null))
            .then((data) => data && setStripeStatus(data))
            .catch(() => setStripeStatus(null));

        const supabase = createClient();
        supabase
            .from('profiles')
            .select(SELLER_REQUIRED_PROFILE_FIELDS.join(','))
            .eq('id', user.id)
            .single<Record<string, string | boolean | null>>()
            .then(({ data }) => {
                if (data) {
                    // Stripe-only incompleteness is the amber payouts banner's
                    // job (and listings save as drafts now) — the red profile
                    // panel is for missing shipping fields only.
                    const completeness = checkSellerProfileComplete(data);
                    setProfileIncomplete(
                        !completeness.complete && !isStripeOnlyIncomplete(completeness.missing)
                    );
                    setSellerProfile(data as Record<string, string | boolean | null>);
                }
            });
    }, [user, searchParams, refreshMyListings]);

    const startStripeOnboarding = async () => {
        setStripeLoading(true);
        try {
            const origin = window.location.origin;
            const res = await fetch('/api/stripe/connect/start', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    returnUrl: `${origin}/sell?stripe_connect=complete`,
                    refreshUrl: `${origin}/sell?stripe_connect=refresh`,
                }),
            });
            const data = await res.json();
            if (!res.ok || !data.url) throw new Error(data.error || t('desktop.sell.toastStripeError'));
            window.location.href = data.url;
        } catch (err: any) {
            showToast(err.message || t('desktop.sell.toastStripeError'), 'error');
            setStripeLoading(false);
        }
    };

    // Show the prep step before handing off, unless the seller already
    // submitted the KYC form (nothing left to prepare — they're fixing a
    // specific field). Mirrors StripeConnectSection's launchOnboarding.
    const launchStripeOnboarding = () => {
        if (stripeStatus?.detailsSubmitted) startStripeOnboarding();
        else setShowPreScreen(true);
    };

    // Universal search: every game and every language. A seller listing a Thai
    // print or a One Piece box shouldn't have to pick the right catalog first —
    // the result tiles carry set + number + art to disambiguate.
    const runSearch = async (e?: React.FormEvent) => {
        e?.preventDefault();
        const q = query.trim();
        if (q.length < 2) return;
        setSearching(true);
        setSearched(true);
        try {
            if (mode === 'sealed') {
                const products = await pokemonService.fetchSealedProducts({ game: 'all', q });
                setResults(products.map(sealedProductToCard));
            } else {
                const cards = await pokemonService.searchCards(q, false, undefined, 'all');
                setResults(cards);
            }
        } finally {
            setSearching(false);
        }
    };

    const publishListing = async (listingData: any) => {
        if (!listingCard) return;
        // null = ListingForm already created an auction itself (beta) — nothing
        // to publish here, just reset and refresh.
        if (!listingData) {
            setListingCard(null);
            refreshMyListings();
            return;
        }
        try {
            const created = await marketplaceService.createListing({
                cardId: listingCard.id,
                cardData: listingCard,
                price: listingData.price,
                condition: listingData.condition,
                isGraded: listingData.is_graded,
                gradingCompany: listingData.grading_company,
                grade: listingData.grade,
                image_front_url: listingData.image_front_url,
                image_back_url: listingData.image_back_url,
                acceptsOffers: listingData.accepts_offers,
                quantity: listingData.quantity,
            });
            setListingCard(null);
            if (created?.status === 'draft') {
                // Stripe onboarding unfinished — saved as a draft that goes
                // live automatically once the seller completes setup. The
                // amber payouts banner above carries the resume CTA.
                showToast(t('desktop.sell.toastDraftSaved'), 'success');
            } else {
                showToast(t('desktop.sell.toastPublished'), 'success');
            }
            refreshMyListings();
        } catch (error) {
            if (error instanceof ProfileIncompleteError) {
                setListingCard(null);
                setProfileIncomplete(true);
                showToast(t('desktop.sell.toastCompleteShipping'), 'error');
                return;
            }
            throw error; // ListingForm surfaces the message inline
        }
    };

    // The line leaves the list the moment the seller confirms; the cancel runs
    // behind it. It used to stay, with nothing to show the click had
    // registered, until the cancel and then a full refetch had both finished.
    const cancelListing = async (listing: MarketplaceListing) => {
        if (!window.confirm(t('desktop.sell.cancelConfirm'))) return;
        const position = myListings.findIndex((l) => l.id === listing.id);
        cancelsInFlightRef.current++;
        listEpochRef.current++;
        setMyListings((prev) => prev.filter((l) => l.id !== listing.id));

        const ok = await marketplaceService
            .cancelListingsByIds(listing.siblingIds ?? [listing.id])
            .catch(() => false);
        cancelsInFlightRef.current--;
        listEpochRef.current++;

        if (ok) {
            refetchOwedRef.current = true;
            showToast(t('desktop.sell.toastCancelled'), 'success');
        } else {
            // Put the line back where it was. A refetch could not be relied
            // on for that: the usual reason a cancel fails is no connection.
            setMyListings((prev) => {
                if (prev.some((l) => l.id === listing.id)) return prev;
                const at = position < 0 ? prev.length : Math.min(position, prev.length);
                return [...prev.slice(0, at), listing, ...prev.slice(at)];
            });
            showToast(t('desktop.sell.toastCancelFailed'), 'error');
        }

        // One refetch once the last cancel has settled (an earlier one would
        // be thrown away by the guard in refreshMyListings), and only if a
        // cancel landed or a refetch was thrown away while this one ran.
        if (cancelsInFlightRef.current === 0 && refetchOwedRef.current) {
            refetchOwedRef.current = false;
            refreshMyListings();
        }
    };

    const saveUnits = async (listing: MarketplaceListing) => {
        if (savingUnits) return;
        if (unitsDraft === listingUnits(listing)) {
            setEditingUnitsId(null);
            return;
        }
        setSavingUnits(true);
        try {
            const result = await marketplaceService.setListingUnitsByIds(listing.siblingIds ?? [listing.id], unitsDraft);
            if (result === null) {
                // Sold/cancelled while editing — the refresh below reconciles.
                showToast(t('desktop.sell.toastQuantityUpdateFailed'), 'error');
            } else {
                showToast(t('desktop.sell.toastQuantityUpdated'), 'success');
                setEditingUnitsId(null);
            }
            refreshMyListings();
        } catch (error) {
            showToast(
                error instanceof ListingPhotosRequiredError ? t('listingPhotos.photosRequired') : t('desktop.sell.toastQuantityUpdateFailed'),
                'error',
            );
        } finally {
            setSavingUnits(false);
        }
    };

    const draftPrice = parseFloat(priceDraft);
    // Mirror the bounds enforced by /api/listings' zod schema.
    const isPriceDraftValid = Number.isFinite(draftPrice) && draftPrice > 0 && draftPrice <= 10_000_000;

    const savePrice = async (listing: MarketplaceListing) => {
        if (!isPriceDraftValid || savingPrice) return;
        if (draftPrice === Number(listing.price)) {
            setEditingPriceId(null);
            return;
        }
        setSavingPrice(true);
        try {
            const ok = await marketplaceService.updateListingPriceByIds(listing.siblingIds ?? [listing.id], draftPrice);
            if (ok) {
                showToast(t('desktop.sell.toastPriceUpdated'), 'success');
                setEditingPriceId(null);
            } else {
                // Sold/cancelled while editing — the refresh below reconciles.
                showToast(t('desktop.sell.toastPriceUpdateFailed'), 'error');
            }
            refreshMyListings();
        } catch (error) {
            // Raising a catalog-art listing to the photo threshold is refused
            // by the database; say so rather than "update failed".
            showToast(
                error instanceof ListingPhotosRequiredError ? t('listingPhotos.photosRequired') : t('desktop.sell.toastPriceUpdateFailed'),
                'error',
            );
        } finally {
            setSavingPrice(false);
        }
    };

    if (!authChecked) {
        return <div className="h-64 rounded-2xl bg-white/5 animate-pulse"></div>;
    }

    if (!user) {
        return (
            <div className="text-center py-24">
                <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-white/5 mb-4">
                    <i className="fa-solid fa-tag text-2xl text-slate-600"></i>
                </div>
                <h1 className="text-white font-bold uppercase tracking-widest text-sm mb-1">{t('desktop.sell.signedOutTitle')}</h1>
                <p className="text-slate-500 text-sm mb-6">{t('desktop.sell.signedOutDesc')}</p>
                <button
                    onClick={() => setAuthOpen(true)}
                    className="bg-brand-cyan hover:bg-cyan-400 text-brand-darker text-sm font-black px-6 py-2.5 rounded-xl transition-colors"
                >
                    {t('desktop.signIn')}
                </button>
                <AuthModal isOpen={authOpen} onClose={() => setAuthOpen(false)} />
            </div>
        );
    }

    // One derivation for both shells. The old banner keyed on chargesEnabled
    // alone, so a seller Stripe was still reviewing was told to "finish payout
    // setup" and handed a button that reopened a form they had completed.
    const sellerState = resolveSellerState(!!user, sellerProfile, stripeStatus);

    return (
        <div>
            <h1 className="text-2xl font-black text-white">{t('desktop.sell.title')}</h1>
            <p className="text-sm text-slate-400 mt-1">{t('desktop.sell.subtitle')}</p>

            {stripeStatus && (
                <SellerStateBanner
                    state={sellerState}
                    busy={stripeLoading}
                    className="mt-6"
                    onAction={
                        needsPayoutActionInState(sellerState)
                            ? launchStripeOnboarding
                            : sellerState === 'shipping_incomplete'
                                // Plain navigation, not the router: /settings is
                                // middleware-routed per device, so it must be a
                                // real request.
                                ? () => { window.location.href = '/settings?tab=profile'; }
                                : undefined
                    }
                />
            )}

            {/* The banner is silent once payouts work, so without this row a
                desktop seller had no sign a payout account existed, nor a way
                to Stripe (mobile has the Seller Dashboard card). */}
            {stripeStatus && sellerState === 'ready' && (
                <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-slate-900/40 px-5 py-3">
                    <p className="text-sm text-slate-300">
                        <i className="fa-solid fa-circle-check mr-2 text-brand-green"></i>
                        {t('desktop.sell.payoutsActive')}
                    </p>
                    <a href="/settings?tab=payouts" className="text-xs font-black text-brand-cyan hover:underline shrink-0">
                        {t('desktop.sell.payoutsManage')}
                    </a>
                </div>
            )}

            {/* Back from Stripe's hosted onboarding — the moment the seller has
                just done something effortful and has no idea what remains.
                Shown only on that return, not permanently. */}
            {searchParams?.get('stripe_connect') === 'complete' && (
                <div className="mt-6 max-w-2xl">
                    <SellerChecklist
                        state={sellerState}
                        hasListing={myListings.length > 0}
                        onFixShipping={() => { window.location.href = '/settings?tab=profile'; }}
                        onSetupPayouts={launchStripeOnboarding}
                        onList={() => searchInputRef.current?.focus()}
                    />
                </div>
            )}

            {profileIncomplete && (
                <div className="bg-brand-red/10 border border-brand-red/30 rounded-2xl px-5 py-4 mt-4">
                    <p className="text-rose-300 font-bold text-sm">{t('desktop.sell.incompleteTitle')}</p>
                    <p className="text-slate-400 text-xs mt-0.5">
                        {t('desktop.sell.incompleteBody1')}
                        <a href="/settings?tab=profile" className="text-brand-cyan hover:underline">{t('desktop.sell.incompleteLink')}</a>
                        {t('desktop.sell.incompleteBody2')}
                    </p>
                </div>
            )}

            <form onSubmit={runSearch} className="mt-8">
                <div className="flex flex-wrap gap-2 mb-4">
                    {/* Cards / Sealed toggle — mirrors the mobile Explore toggle.
                        There is deliberately no game or language picker: search
                        spans every catalog, so typing the name is enough. */}
                    <div className="flex gap-1 bg-white/5 border border-white/10 rounded-full p-1">
                        {(['cards', 'sealed'] as const).map((m) => (
                            <button
                                key={m}
                                type="button"
                                onClick={() => {
                                    if (mode === m) return;
                                    setMode(m);
                                    setResults([]);
                                    setSearched(false);
                                }}
                                className={`px-4 py-1 rounded-full text-xs font-bold transition-colors ${
                                    mode === m
                                        ? 'bg-brand-cyan text-brand-darker'
                                        : 'text-slate-300 hover:text-white'
                                }`}
                            >
                                {m === 'cards' ? (isThai ? 'การ์ด' : 'Cards') : (isThai ? 'สินค้าซีล' : 'Sealed')}
                            </button>
                        ))}
                    </div>
                </div>
                <div className="flex gap-3">
                    <div className="relative flex-1 max-w-2xl">
                        <i className="fa-solid fa-magnifying-glass absolute left-4 top-1/2 -translate-y-1/2 text-slate-500 text-sm"></i>
                        <input
                            ref={searchInputRef}
                            type="search"
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            placeholder={t('desktop.sell.searchPlaceholder')}
                            className="w-full bg-white/5 border border-white/10 rounded-xl py-2.5 pl-11 pr-4 text-sm text-white placeholder:text-slate-500 outline-none focus:border-brand-cyan/50 transition-colors"
                        />
                    </div>
                    <button
                        type="submit"
                        disabled={searching || query.trim().length < 2}
                        className="bg-brand-cyan hover:bg-cyan-400 text-brand-darker text-sm font-black px-6 py-2.5 rounded-xl transition-colors disabled:opacity-50"
                    >
                        {searching ? t('desktop.sell.searching') : t('desktop.sell.search')}
                    </button>
                </div>
            </form>

            {searched && !searching && results.length === 0 && (
                <p className="text-slate-500 text-sm mt-6">{t('desktop.sell.noMatches')}</p>
            )}

            {/* With results as well as without: search returns its nearest
                matches for almost any text, so a missing card still gets a
                grid. Cards only; the form asks for a card. */}
            {searched && !searching && mode === 'cards' && (
                <RequestCardLink onRequest={() => cardRequest.open(query.trim())} className="mt-4 max-w-md" />
            )}

            {results.length > 0 && (
                <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-4 mt-6">
                    {results.map((card) => {
                        const imageUrl = getPreviewUrl(card.images?.small || card.imageUrl);
                        return (
                            <div key={card.id} className="bg-slate-800/40 border border-white/5 rounded-2xl overflow-hidden">
                                <div className="relative aspect-[3/4] bg-brand-darker">
                                    <Image
                                        src={imageUrl}
                                        alt={card.name}
                                        fill
                                        sizes="(min-width: 1024px) 16vw, 40vw"
                                        loading="lazy"
                                        unoptimized={shouldSkipNextOptimization(imageUrl)}
                                        className={card.isSealed ? 'object-contain p-2' : 'object-cover'}
                                    />
                                </div>
                                <div className="p-3">
                                    <h3 className="text-sm font-bold text-white truncate">{card.name}</h3>
                                    <p className="text-[11px] text-slate-500 font-bold uppercase tracking-wide truncate mt-0.5">
                                        {card.isSealed ? card.set : `${card.set}${card.number ? ` · #${card.number}` : ''}`}
                                    </p>
                                    {card.marketPrice > 0 && (
                                        <p className="text-xs text-slate-400 mt-1">{t('desktop.marketShort')} {formatTHB(card.marketPrice)}</p>
                                    )}
                                    <button
                                        onClick={() => setListingCard(card)}
                                        className="w-full mt-2.5 bg-brand-cyan/10 hover:bg-brand-cyan text-brand-cyan hover:text-brand-darker border border-brand-cyan/30 text-xs font-black py-2 rounded-lg transition-colors"
                                    >
                                        {t('desktop.sell.listThis')}
                                    </button>
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}

            {/* What buyers are asking for and nobody is selling. Above the
                seller's own listings on purpose: it is the only part of this
                page that answers "what should I list next". */}
            <div className="mt-12 max-w-2xl">
                {/* No ownedCardIds here: this page loads the seller's LISTINGS,
                    not their vault, and every card with an active listing is
                    already excluded server-side — passing them would highlight
                    nothing. The mobile vault does have the collection and
                    passes it. */}
                <MostWantedList onSelect={(cardId) => { window.location.href = `/card/${cardId}`; }} />
            </div>

            {/* Vacation mode: pause/reopen the whole shop. Refetch the list on
                flip so the Paused badges below track the new status. Hidden
                until its migration runs. */}
            {user && <ShopPauseSection className="mt-12 max-w-2xl" onChanged={refreshMyListings} />}

            {/* Smallest order the shop accepts: what makes ฿10 commons worth
                listing now that shipping is inside the price. Hidden until its
                migration runs. */}
            {user && <ShopMinOrderSection className="mt-4 max-w-2xl" />}

            <h2 className="text-sm font-black text-white uppercase tracking-widest mt-12 mb-4">
                {t('desktop.sell.yourListings')} <span className="text-slate-500">({myListings.length})</span>
            </h2>
            {myListings.length === 0 ? (
                <p className="text-slate-500 text-sm">{t('desktop.sell.noListings')}</p>
            ) : (
                <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-3 mb-3">
                        <div className="relative flex-1 min-w-[14rem] max-w-md">
                            <i className="fa-solid fa-magnifying-glass absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-500 text-xs"></i>
                            <input
                                type="search"
                                value={listingQuery}
                                onChange={(e) => setListingQuery(e.target.value)}
                                placeholder={t('vault.searchListings')}
                                aria-label={t('vault.searchListings')}
                                className="w-full bg-brand-darker border border-white/10 focus:border-brand-cyan/50 rounded-lg pl-9 pr-3 py-2 text-white text-sm outline-none transition-colors placeholder:text-slate-500"
                            />
                        </div>
                        <select
                            value={listingSort}
                            onChange={(e) => setListingSort(e.target.value as ListingSort)}
                            aria-label={t('vault.sortBy')}
                            className="bg-brand-darker border border-white/10 focus:border-brand-cyan/50 rounded-lg px-3 py-2 text-slate-200 text-sm font-bold outline-none"
                        >
                            {LISTING_SORTS.map((id) => (
                                <option key={id} value={id}>{t(`vault.listingSort.${id}`)}</option>
                            ))}
                        </select>
                        {listingQuery && (
                            <span className="text-xs text-slate-500 tabular-nums">
                                {t('vault.listingsShown').replace('{shown}', String(visibleListings.length)).replace('{total}', String(myListings.length))}
                            </span>
                        )}
                    </div>
                    {visibleListings.length === 0 && (
                        <p className="text-slate-500 text-sm py-6">
                            {t('vault.noListingMatches')}{' '}
                            <button onClick={() => setListingQuery('')} className="text-brand-cyan font-bold hover:underline">
                                {t('vault.clearSearch')}
                            </button>
                        </p>
                    )}
                    {visibleListings.map((listing) => (
                        <div
                            key={listing.id}
                            className="bg-slate-800/40 border border-white/5 rounded-xl px-4 py-3"
                        >
                          <div className="flex items-center justify-between gap-4">
                            <div className="flex items-center gap-3 min-w-0">
                                <span className="w-10 h-14 rounded-md bg-brand-darker overflow-hidden shrink-0 border border-white/10">
                                    {/* eslint-disable-next-line @next/next/no-img-element */}
                                    <img
                                        src={getThumbnailUrl(listing.card_data.images?.small || listing.card_data.imageUrl)}
                                        alt=""
                                        loading="lazy"
                                        className={`w-full h-full ${listing.card_data.isSealed ? 'object-contain' : 'object-cover'}`}
                                    />
                                </span>
                                <div className="min-w-0">
                                    <p className="text-sm font-bold text-white truncate">
                                        {listing.card_data.name}
                                        {listing.status === 'draft' && (
                                            <span className="ml-2 align-middle inline-block bg-amber-400/15 border border-amber-400/40 text-amber-300 text-[9px] font-black uppercase tracking-widest px-1.5 py-0.5 rounded">
                                                {t('desktop.sell.draftBadge')}
                                            </span>
                                        )}
                                        {listing.status === 'paused' && (
                                            <span className="ml-2 align-middle inline-block bg-slate-500/15 border border-slate-400/40 text-slate-300 text-[9px] font-black uppercase tracking-widest px-1.5 py-0.5 rounded">
                                                {t('desktop.sell.pausedBadge')}
                                            </span>
                                        )}
                                    </p>
                                    <p className="text-[11px] text-slate-500 uppercase font-bold tracking-wide truncate">
                                        {listing.card_data.set} · {listing.condition}
                                        {listing.is_graded && listing.grading_company ? ` · ${listing.grading_company} ${listing.grade ?? ''}` : ''}
                                        {listingUnits(listing) > 1 ? ` · ${listingUnits(listing)} ${t('desktop.sell.units')}` : ''}
                                    </p>
                                </div>
                            </div>
                            <div className="flex items-center gap-3 shrink-0">
                                {editingPriceId === listing.id ? (
                                    <>
                                        <div className="relative">
                                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-xs font-black">฿</span>
                                            <input
                                                type="number"
                                                min="1"
                                                autoFocus
                                                value={priceDraft}
                                                onChange={(e) => setPriceDraft(e.target.value)}
                                                onKeyDown={(e) => {
                                                    if (e.key === 'Enter') savePrice(listing);
                                                    if (e.key === 'Escape') setEditingPriceId(null);
                                                }}
                                                className="w-32 bg-brand-darker border border-white/10 focus:border-brand-cyan/50 rounded-lg pl-7 pr-2 py-2 text-white text-sm font-black outline-none transition-colors"
                                            />
                                        </div>
                                        <button
                                            onClick={() => savePrice(listing)}
                                            disabled={savingPrice || !isPriceDraftValid}
                                            className="bg-brand-cyan hover:bg-cyan-400 text-brand-darker text-xs font-black px-4 py-2 rounded-lg transition-colors disabled:opacity-40"
                                        >
                                            {savingPrice ? <i className="fa-solid fa-spinner fa-spin"></i> : t('desktop.sell.savePrice')}
                                        </button>
                                        <button
                                            onClick={() => setEditingPriceId(null)}
                                            disabled={savingPrice}
                                            aria-label={t('desktop.sell.cancel')}
                                            className="bg-white/5 hover:bg-white/10 border border-white/10 text-slate-400 hover:text-white text-xs font-bold px-3 py-2 rounded-lg transition-colors"
                                        >
                                            <i className="fa-solid fa-xmark"></i>
                                        </button>
                                    </>
                                ) : editingUnitsId === listing.id ? (
                                    <>
                                        <span className="text-[11px] text-slate-500 uppercase font-bold tracking-wide">{t('desktop.sell.unitsOnMarket')}</span>
                                        <button
                                            type="button"
                                            onClick={() => setUnitsDraft((q) => Math.max(1, q - 1))}
                                            disabled={savingUnits || unitsDraft <= 1}
                                            aria-label="Fewer copies"
                                            className="w-9 h-9 rounded-lg bg-white/5 border border-white/10 text-white font-black disabled:opacity-30 transition-colors"
                                        >
                                            −
                                        </button>
                                        <span className="w-8 text-center text-white font-black tabular-nums">{unitsDraft}</span>
                                        <button
                                            type="button"
                                            onClick={() => setUnitsDraft((q) => Math.min(MAX_LISTING_UNITS, q + 1))}
                                            disabled={savingUnits || unitsDraft >= MAX_LISTING_UNITS}
                                            aria-label="More copies"
                                            className="w-9 h-9 rounded-lg bg-white/5 border border-white/10 text-white font-black disabled:opacity-30 transition-colors"
                                        >
                                            +
                                        </button>
                                        <button
                                            onClick={() => saveUnits(listing)}
                                            disabled={savingUnits}
                                            className="bg-brand-cyan hover:bg-cyan-400 text-brand-darker text-xs font-black px-4 py-2 rounded-lg transition-colors disabled:opacity-40"
                                        >
                                            {savingUnits ? <i className="fa-solid fa-spinner fa-spin"></i> : t('desktop.sell.saveQuantity')}
                                        </button>
                                        <button
                                            onClick={() => setEditingUnitsId(null)}
                                            disabled={savingUnits}
                                            aria-label={t('desktop.sell.cancel')}
                                            className="bg-white/5 hover:bg-white/10 border border-white/10 text-slate-400 hover:text-white text-xs font-bold px-3 py-2 rounded-lg transition-colors"
                                        >
                                            <i className="fa-solid fa-xmark"></i>
                                        </button>
                                    </>
                                ) : (
                                    <>
                                        <span className="text-lg font-black text-brand-cyan">{formatTHB(listing.price)}</span>
                                        <button
                                            onClick={() => {
                                                setEditingUnitsId(null);
                                                setPriceDraft(String(listing.price));
                                                setEditingPriceId(listing.id);
                                            }}
                                            className="bg-white/5 hover:bg-white/10 border border-white/10 text-slate-400 hover:text-white text-xs font-bold px-4 py-2 rounded-lg transition-colors"
                                        >
                                            {t('desktop.sell.editPrice')}
                                        </button>
                                        <button
                                            onClick={() => {
                                                setEditingPriceId(null);
                                                setUnitsDraft(listingUnits(listing));
                                                setEditingUnitsId(listing.id);
                                            }}
                                            className="bg-white/5 hover:bg-white/10 border border-white/10 text-slate-400 hover:text-white text-xs font-bold px-4 py-2 rounded-lg transition-colors"
                                        >
                                            {t('desktop.sell.editQuantity')}
                                        </button>
                                        <button
                                            onClick={() => cancelListing(listing)}
                                            className="bg-white/5 hover:bg-brand-red/20 border border-white/10 hover:border-brand-red/40 text-slate-400 hover:text-rose-300 text-xs font-bold px-4 py-2 rounded-lg transition-colors"
                                        >
                                            {t('desktop.sell.cancel')}
                                        </button>
                                    </>
                                )}
                            </div>
                          </div>
                          {/* Beside the price being edited: what the catalog says
                              now, the cheapest other shop and the last sale. */}
                          {editingPriceId === listing.id && repriceContext && !listing.is_graded && (
                              <div className="mt-2 flex flex-wrap items-center justify-end gap-x-4 gap-y-1 text-xs text-slate-400">
                                  {repriceContext.marketThb > 0 && (
                                      <button
                                          onClick={() => setPriceDraft(String(Math.max(1, Math.round(repriceContext.marketThb))))}
                                          className="hover:text-white transition-colors"
                                      >
                                          {t('vault.useMarket')}: <span className="font-black text-brand-cyan">{formatTHB(repriceContext.marketThb)}</span>
                                      </button>
                                  )}
                                  {repriceContext.lowestListing ? (
                                      <button
                                          onClick={() => setPriceDraft(String(repriceContext.lowestListing!.priceThb))}
                                          className="hover:text-white transition-colors"
                                      >
                                          {t('marketContext.lowestOther')}: <span className="font-black text-white">{formatTHB(repriceContext.lowestListing.priceThb)}</span>
                                          <span className="text-slate-500"> · {repriceContext.lowestListing.condition}</span>
                                      </button>
                                  ) : (
                                      <span>{t('marketContext.noOtherListings')}</span>
                                  )}
                                  {repriceContext.recentSales[0] && (
                                      <span>
                                          {t('marketContext.lastSold')}: <span className="font-black text-white">{formatTHB(repriceContext.recentSales[0].priceThb)}</span>
                                          <span className="text-slate-500">
                                              {' '}· {saleConditionLabel(repriceContext.recentSales[0].condition)} · {new Date(repriceContext.recentSales[0].soldAt).toLocaleDateString(isThai ? 'th-TH' : 'en-GB', { day: 'numeric', month: 'short' })}
                                          </span>
                                      </span>
                                  )}
                                  {priceSourceText(t, repriceContext.priceSource) && (
                                      <span className="basis-full text-right text-slate-500">{priceSourceText(t, repriceContext.priceSource)}</span>
                                  )}
                              </div>
                          )}
                        </div>
                    ))}
                </div>
            )}

            {listingCard && (
                <ListingForm
                    card={listingCard}
                    onClose={() => setListingCard(null)}
                    onSuccess={publishListing}
                />
            )}

            {showPreScreen && (
                <StripePreScreen
                    onCancel={() => setShowPreScreen(false)}
                    onContinue={() => {
                        setShowPreScreen(false);
                        startStripeOnboarding();
                    }}
                    loading={stripeLoading}
                />
            )}

            <RequestCardModal
                isOpen={cardRequest.isOpen}
                onClose={cardRequest.close}
                initialQuery={cardRequest.query}
                onFoundCard={setListingCard}
            />
        </div>
    );
}
