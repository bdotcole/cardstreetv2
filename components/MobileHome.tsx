'use client'

import * as Sentry from '@sentry/nextjs';

import React, { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'react';
import dynamic from 'next/dynamic';
import Image from 'next/image';
import { Card, UserCollectionItem, CardCondition, CustomCollection, UserProfile, CartItem, Review, Offer } from '@/types';
import { EXCHANGE_RATES, CURRENCY_SYMBOLS } from '@/constants';
import LanguagePicker from '@/components/LanguagePicker';
import RewardsChip from '@/components/rewards/RewardsChip';
// Code-split: the shell used to statically import every tab and modal, so a
// first open parsed the partner portal, rewards hub, buylist, and live chooser
// for users who never touch them. Only Explore, Marketplace, Vault, Profile,
// AddCard, and CardDetails stay in the initial bundle.
const RewardsHub = dynamic(() => import('@/components/rewards/RewardsHub'), { ssr: false });
import { useRewardsSummary } from '@/lib/hooks/useRewardsSummary';
import Explore from '@/components/Explore';
import Marketplace from '@/components/Marketplace';
import AddCard from '@/components/AddCard';
import Vault from '@/components/Vault';
import Profile from '@/components/Profile';
import CardDetails from '@/components/CardDetails';
import CartDrawer from '@/components/CartDrawer';
import AuthModal from '@/components/AuthModal';
import AuthLinkErrorNotice from '@/components/AuthLinkErrorNotice';
import GetAppPrompt from '@/components/GetAppPrompt';
import { captureAcquisitionParams, maybeRecordAcquisition } from '@/lib/social/acquisitionClient';
import SignupTracker from '@/components/SignupTracker';
import { trackSignUp, signUpMethodFromProvider } from '@/lib/signupEvents';
import { readAttributionCookie, unknownAttribution, withWriter } from '@/lib/attribution';
import PurchaseRegionModal from '@/components/PurchaseRegionModal';
import CheckoutAddressSheet, { EMPTY_CHECKOUT_ADDRESS, type CheckoutAddressValues } from '@/components/CheckoutAddressSheet';
import ScanCandidateModal from '@/components/ScanCandidateModal';
import ListingDetails from '@/components/ListingDetails';
const OfferModal = dynamic(() => import('@/components/OfferModal'), { ssr: false });

// Lazy-loaded — these carry heavy deps (Stripe Elements, camera plugin) we
// don't need until the user actually opens checkout or the scanner.
const PaymentModal = dynamic(() => import('@/components/PaymentModal'), { ssr: false });
const WebLiveScanner = dynamic(() => import('@/components/WebLiveScanner'), { ssr: false });
import { geminiService } from '@/services/geminiService';
import { pokemonService } from '@/services/pokemonService';
import { marketplaceService, MarketplaceListing, ProfileIncompleteError } from '@/services/marketplaceService';
import { ListingPhotosRequiredError, catalogArtAllowed } from '@/lib/listingPhotoPolicy';
import { pickSiblingIds } from '@/lib/listingSiblings';
import {
    SELLER_REQUIRED_PROFILE_FIELDS,
    checkSellerProfileComplete,
    isStripeOnlyIncomplete,
    BUYER_REQUIRED_PROFILE_FIELDS,
    checkBuyerProfileComplete,
} from '@/lib/profileValidation';
import { isValidThaiPhone } from '@/lib/utils/phone';

import { createClient } from '@/lib/supabase/client';
import type { User as SupabaseAuthUser } from '@supabase/supabase-js';
import { mapSupabaseCardToInternal } from '@/lib/cardMapper';
import { normalizeCard } from '@/lib/utils/normalizeCard';
import { sendScanFeedback } from '@/lib/scanFeedback';
import { isNativeWebPath } from '@/lib/nativeWebPaths';
import { isOwnHttpsLink, jwtSubject } from '@/lib/authLinkGuard';
import { trackMetaEvent } from '@/lib/metaEvents';
import { trackAddToCart, trackPurchaseRegionBlocked, type RegionBlockEntry } from '@/lib/commerceEvents';
import { fetchSellerMinOrders, minOrderShortfall, minOrderMessage } from '@/lib/minOrder';
import { fetchPublicSellers } from '@/lib/publicProfiles';
import { captureReferralParam, maybeAttributeReferral } from '@/lib/referralClient';
import { maybeReportInstallReferrer } from '@/lib/installReferrer';
import { useUserCollections } from '@/lib/hooks/useUserCollections';
import { useWishlist } from '@/lib/hooks/useWishlist';
import { useUserSettings } from '@/lib/contexts/UserSettingsContext';
import { useTranslation } from '@/lib/hooks/useTranslation';
import { useToast } from '@/lib/contexts/ToastContext';
import { usePurchaseRegion, ensurePurchaseRegion } from '@/lib/hooks/usePurchaseRegion';
import { useOfferBadge, notifyOffersChanged } from '@/lib/hooks/useOfferBadge';
import { useChatUnread } from '@/lib/hooks/useChatUnread';
import { useToShipBadge } from '@/lib/hooks/useToShipBadge';
import { CHAT_BACK_EVENT } from '@/components/chat/ChatOverlay';
import { useBetaFeatures } from '@/lib/hooks/useBetaFeatures';
import { isEntryPointHidden } from '@/lib/betaFeatures';
const ShopHub = dynamic(() => import('@/components/ShopHub'), { ssr: false });

const PartnerPortal = dynamic(() => import('@/components/PartnerPortal'), { ssr: false });
const PartnerRequest = dynamic(() => import('@/components/PartnerRequest'), { ssr: false });
const PartnerFinishSetup = dynamic(() => import('@/components/PartnerFinishSetup'), { ssr: false });
const SellerProfile = dynamic(() => import('@/components/SellerProfile'), { ssr: false });

// What openSellerShop needs to draw a shop header — satisfied by a listing's
// seller embed and by a public_profiles row alike.
type SellerShopHint = {
    display_name?: string | null;
    username?: string | null;
    avatar_url?: string | null;
    rating?: number | string | null;
    review_count?: number | null;
    partner_joined_at?: string | null;
    role?: string | null;
};
const BuylistRequest = dynamic(() => import('@/components/BuylistRequest'), { ssr: false });
const SellPromptSheet = dynamic(() => import('@/components/SellPromptSheet'), { ssr: false });
import { suggestedSellPrice } from '@/lib/listingPriceGuidance';
import { resolveSellerState, sellerStateCopy, type StripeConnectStatus } from '@/lib/sellerState';

// Tabs that are safe to land on directly (via /?tab=<name> or a same-session
// restore). 'seller_profile' needs a seller loaded in state and 'home' no
// longer renders, so neither is a valid landing target.
const LANDING_TABS = ['explore', 'marketplace', 'add', 'vault', 'profile', 'partner'] as const;
type LandingTab = (typeof LANDING_TABS)[number];
const isLandingTab = (v: string | null): v is LandingTab =>
    !!v && (LANDING_TABS as readonly string[]).includes(v);

// Desktop account URLs a phone was bounced off, named as ?tab= values by
// middleware.ts (SPA_TAB_FOR_PATH). They aren't tabs here — the SPA keeps
// selling inside the Vault and orders/settings inside Profile — so each maps
// to the real tab plus, where needed, the sessionStorage flag Profile reads on
// mount to open the right panel (the cs_open_payouts / cs_open_offers pattern).
const TAB_ALIASES: Record<string, { tab: LandingTab; profileFlag?: string }> = {
    sell: { tab: 'vault' },
    orders: { tab: 'profile', profileFlag: 'cs_open_orders' },
    settings: { tab: 'profile', profileFlag: 'cs_open_settings' },
    // The support-reply email's CTA (lib/courier.ts sendSupportReplyNotification).
    support: { tab: 'profile', profileFlag: 'cs_open_support' },
    // The chat email's CTA (sendChatMessageNotification); &thread= picks the conversation.
    messages: { tab: 'profile', profileFlag: 'cs_open_messages' },
    // Watched-listing push taps (hooks/usePushNotifications) land on the
    // Watching list inside Profile.
    watching: { tab: 'profile', profileFlag: 'cs_open_watching' },
};
const ACTIVE_TAB_STORAGE_KEY = 'cs_active_tab';
const USER_SNAPSHOT_STORAGE_KEY = 'cs_user_snapshot';

// An auth-gated action the user attempted while signed out. Remembered when
// the sign-in modal opens and re-dispatched once a real session arrives, so
// the tap that hit the gate completes instead of dying in a toast. In-memory
// only by design: native OAuth keeps the webview alive and email sign-in
// never leaves the page; a web OAuth redirect loses the whole shell state
// anyway, so there is nothing meaningful to resume there.
type PendingAuthAction =
    | { type: 'wishlist'; card: Card }
    | { type: 'vault'; card: Card; collectionId?: string }
    // sellerId carries WHICH seller's items the buyer chose to check out. A
    // mixed cart can only go through one seller at a time, so resuming a
    // per-seller checkout without it would submit the whole cart and earn the
    // multi-seller 400 the per-seller button exists to avoid.
    | { type: 'checkout'; items: CartItem[]; sellerId?: string }
    | { type: 'buyNow'; listing?: MarketplaceListing; quantity?: number };

// A purchase tap that hit the shipping-profile gate. The CheckoutAddressSheet
// collects the missing address/phone inline and this records which entry point
// to re-dispatch on save, so the purchase resumes instead of dead-ending in
// the Profile tab. buyNow carries the resolved listing so the resume works
// even after the ListingDetails modal behind the sheet is gone.
type AddressGateResume =
    // Same reason as PendingAuthAction above: the chosen seller has to survive
    // the address sheet, or the resumed checkout reverts to the whole cart.
    | { type: 'checkout'; sellerId?: string }
    | { type: 'buyNow'; listing: MarketplaceListing; quantity?: number }
    | { type: 'payOffer'; offer: Offer };

// Layout effect that is safe to reference from SSR'd client components —
// effects never run on the server, this alias only silences the
// "useLayoutEffect does nothing on the server" warning.
const useBeforePaint = typeof window === 'undefined' ? useEffect : useLayoutEffect;

// The shell fully remounts when the user comes back from the standalone
// routes (/premium, /grade, /trade, /insights, Stripe redirects). Auth then
// re-resolves asynchronously, which used to paint the signed-out "Join
// Cardstreet" profile for a few frames before the session came back. This
// snapshot lets the remount paint signed-in immediately; onAuthStateChange
// stays the source of truth and clears it when the session is really gone.
// Guests are in-memory only and intentionally not snapshotted.
function readUserSnapshot(): UserProfile | null {
    try {
        const raw = sessionStorage.getItem(USER_SNAPSHOT_STORAGE_KEY);
        if (!raw) return null;
        const u = JSON.parse(raw);
        if (!u || typeof u.id !== 'string' || u.provider === 'guest') return null;
        return u as UserProfile;
    } catch {
        return null;
    }
}

export default function HomePage() {
    const { t, isThai } = useTranslation();
    const { showToast } = useToast();
    const [activeTab, setActiveTab] = useState<'home' | 'explore' | 'marketplace' | 'add' | 'vault' | 'profile' | 'partner' | 'seller_profile'>('marketplace');

    // Shop hub (November layout): the Shop tab opens on a four-way switch —
    // Marketplace / Auction House / Live Breaks / Digital Packs — for accounts
    // holding the GRANT_ONLY 'shop_hub' flag (the founder's preview). hasBeta
    // fails CLOSED while the status is loading (and on any lookup error), so
    // everyone else renders the existing Marketplace path with no hub flash
    // and no extra fetches. Component state (not storage) remembers a
    // Marketplace pick, so returning from /live, /auctions or /packs remounts
    // the shell and lands on the hub again.
    const { hasBeta: hasLiveBeta } = useBetaFeatures();
    const hasShopHub = hasLiveBeta('shop_hub');
    const [shopChooserDismissed, setShopChooserDismissed] = useState(false);
    const showShopChooser = hasShopHub && !shopChooserDismissed;

    // Picking Marketplace pushes a history entry so the phone's BACK gesture
    // (or button) returns to the chooser instead of leaving the Shop tab — the
    // chooser is a real navigation step, and without this it was a one-way
    // door. The Marketplace header's back button and a re-tap of the Shop tab
    // both go through returnToShopHub below, which consumes that entry rather
    // than leaving it stale. The ref proves OUR entry is the one on top, so no
    // path ever calls history.back() blind (which could walk the WebView off
    // the app).
    const shopHistoryRef = useRef(false);
    const enterMarketplace = useCallback(() => {
        setShopChooserDismissed(true);
        try {
            window.history.pushState({ csShop: 'marketplace' }, '');
            shopHistoryRef.current = true;
        } catch {
            // History unavailable — the Capacitor layer's direct-restore
            // fallback still covers the Android back button.
            shopHistoryRef.current = false;
        }
    }, []);

    // The single restore path: popstate fires for the browser/iOS swipe-back
    // AND for the Android back button (whose handler delegates here), so the
    // chooser comes back exactly once per press either way.
    useEffect(() => {
        const onPop = () => {
            if (!shopHistoryRef.current) return;
            shopHistoryRef.current = false;
            setShopChooserDismissed(false);
        };
        window.addEventListener('popstate', onPop);
        return () => window.removeEventListener('popstate', onPop);
    }, []);

    // Card id from a stale-listing nudge's ?reprice= param. Declared up here
    // beside the tab state because the landing effect below consumes it, and
    // handed down to the Vault, which opens that listing's price editor.
    const [repriceCardId, setRepriceCardId] = useState<string | null>(null);
    // Offer id from a pay link. Consumed once the offer is loadable — see the
    // effect near handlePayOffer.
    const [payOfferId, setPayOfferId] = useState<string | null>(null);

    // Back to the hub from the Marketplace: pops our history entry when it is
    // on top (popstate then restores the chooser), else restores it directly.
    const returnToShopHub = useCallback(() => {
        if (shopHistoryRef.current) {
            window.history.back();
        } else {
            setShopChooserDismissed(false);
        }
    }, []);

    // Shop tab press. Re-tapping the tab you're already on returns to that
    // tab's root — here, the Shop hub. Tapping Shop from ANOTHER tab is
    // unchanged: it restores the section the user last picked.
    const handleShopTab = useCallback(() => {
        if (activeTab === 'marketplace' && shopChooserDismissed && hasShopHub) {
            returnToShopHub();
            return;
        }
        setActiveTab('marketplace');
    }, [activeTab, shopChooserDismissed, hasShopHub, returnToShopHub]);

    // Deep-link handling for Stripe Connect onboarding redirects.
    // Stripe returns the user to /?stripe_connect=complete (or =refresh) and
    // the Profile component handles the rest — but the user needs to actually
    // be on the Profile tab for that to mount. Switch them there on arrival.
    //
    // Ref-guarded: StrictMode re-runs this effect after the ?tab= branch has
    // already stripped the URL, and the second pass would fall into the
    // sessionStorage-restore branch (whose value is still stale in the same
    // cycle) and undo the landing choice.
    //
    // Before paint, not after: a passive effect let the marketplace default
    // paint for a frame before the tab switch landed.
    const landingHandledRef = useRef(false);
    useBeforePaint(() => {
        if (typeof window === 'undefined') return;
        if (landingHandledRef.current) return;
        landingHandledRef.current = true;
        const params = new URLSearchParams(window.location.search);
        const cn = params.get('stripe_connect');
        if (cn === 'complete' || cn === 'refresh') {
            setActiveTab('profile');
            return;
        }

        // /?view=offers lands in the profile's Offers panel — the offer-email
        // CTA deep-links here. Flag it for Profile (which opens the panel on
        // mount, like cs_open_payouts) and strip the param so a refresh doesn't
        // re-apply it.
        if (params.get('view') === 'offers') {
            try { sessionStorage.setItem('cs_open_offers', '1'); } catch { /* opens Profile root instead */ }
            setActiveTab('profile');
            params.delete('view');
            const rest = params.toString();
            window.history.replaceState(
                null,
                '',
                `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`
            );
            return;
        }

        // /?payOffer=<offerId> — the accepted-offer pay link (see app/pay/
        // [offerId]/route.ts, which is what actually gets shared on LINE).
        // Held in state; the offers list loads asynchronously, so the pay flow
        // is dispatched by the effect below once the offer is in hand.
        const payOffer = params.get('payOffer');
        if (payOffer) {
            setPayOfferId(payOffer);
            setActiveTab('profile');
            try { sessionStorage.setItem('cs_open_offers', '1'); } catch { /* opens Profile root instead */ }
            params.delete('payOffer');
            const rest = params.toString();
            window.history.replaceState(
                null,
                '',
                `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`
            );
            return;
        }

        // /?reprice=<cardId> — from a stale-listing nudge. Held in state and
        // handed to the Vault, which opens that listing's price editor. Stripped
        // like the others so a refresh does not re-open it.
        const reprice = params.get('reprice');
        if (reprice) {
            setRepriceCardId(reprice);
            params.delete('reprice');
            const rest = params.toString();
            window.history.replaceState(
                null,
                '',
                `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`
            );
            // Falls through: ?tab=vault on the same URL still picks the tab.
        }

        // /?openRewards=1 opens the Rewards Hub — the streak-at-risk push's
        // cold-start fallback, for when the app was killed and no shell was
        // mounted to consume the cs:openRewards event. A sessionStorage flag
        // rather than an event dispatch (the cs_open_payouts pattern): this
        // branch runs in a pre-paint effect, and the hub's own listener is
        // registered by a later passive effect, so an event fired here could
        // arrive before anything is listening.
        if (params.get('openRewards') === '1') {
            try { sessionStorage.setItem('cs_open_rewards', '1'); } catch { /* lands on the tab instead */ }
            params.delete('openRewards');
            // Deliberately falls through: ?tab= on the same URL still decides
            // which tab sits behind the hub.
            const rest = params.toString();
            window.history.replaceState(
                null,
                '',
                `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`
            );
        }

        // /?view=vault lands in the Vault — the first-listing activation
        // email's CTA deep-links here. Strip the param like the branches above.
        if (params.get('view') === 'vault') {
            setActiveTab('vault');
            params.delete('view');
            const rest = params.toString();
            window.history.replaceState(
                null,
                '',
                `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`
            );
            return;
        }

        // /?order=<id> lands on that order inside Profile — the cold-start
        // fallback for an order push tap (hooks/usePushNotifications) when no
        // shell was mounted to consume the cs-open-order event. Flag, not
        // event, for the same reason as openRewards above.
        const focusOrder = params.get('order');
        if (focusOrder && /^[0-9a-f-]{36}$/i.test(focusOrder)) {
            try { sessionStorage.setItem('cs_focus_order', focusOrder); } catch { /* lands on Profile root instead */ }
            setActiveTab('profile');
            params.delete('order');
            const rest = params.toString();
            window.history.replaceState(
                null,
                '',
                `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`
            );
            return;
        }

        // /?tab=<name> lands on an explicit tab — the Pro hub's back button
        // returns via /?tab=profile, and middleware bounces /sell, /orders,
        // /collection and /settings here. Strip the param (keeping everything
        // else) so a refresh doesn't re-apply it.
        const tab = params.get('tab');
        const alias = tab ? TAB_ALIASES[tab] : undefined;
        if (alias || isLandingTab(tab)) {
            if (alias?.profileFlag) {
                try { sessionStorage.setItem(alias.profileFlag, '1'); } catch { /* opens Profile root instead */ }
            }
            const chatThread = tab === 'messages' ? params.get('thread') : null;
            if (chatThread) {
                try { sessionStorage.setItem('cs_open_chat_thread', chatThread); } catch { /* opens the inbox instead */ }
                params.delete('thread');
            }
            setActiveTab(alias ? alias.tab : (tab as LandingTab));
            params.delete('tab');
            const rest = params.toString();
            window.history.replaceState(
                null,
                '',
                `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`
            );
            return;
        }

        // Re-mounting within the same session (back from /premium, /grade,
        // /trade, /insights, OAuth round-trips) would otherwise reset to the
        // marketplace default — restore the tab the user was on.
        try {
            const saved = sessionStorage.getItem(ACTIVE_TAB_STORAGE_KEY);
            if (isLandingTab(saved)) setActiveTab(saved);
        } catch { /* storage unavailable (private mode) */ }
    }, []);

    // Remember the current tab so navigations away from the shell (Pro pages,
    // Stripe redirects) come back to it instead of the marketplace default.
    useEffect(() => {
        if (!isLandingTab(activeTab)) return;
        try { sessionStorage.setItem(ACTIVE_TAB_STORAGE_KEY, activeTab); } catch { /* storage unavailable */ }
    }, [activeTab]);

    // Offer push-notification tap (hooks/usePushNotifications dispatches this
    // instead of hard-navigating when the shell is running): consume the event
    // and switch to Profile without a reload. The dispatcher already set the
    // cs_open_offers flag, which Profile reads on mount; Profile's own listener
    // covers the already-on-profile case where no remount happens.
    useEffect(() => {
        const onOpenOffers = (e: Event) => {
            e.preventDefault();
            setActiveTab('profile');
        };
        window.addEventListener('cs-open-offers', onOpenOffers);
        // Support-reply push tap: same contract, cs_open_support flag.
        window.addEventListener('cs-open-support', onOpenOffers);
        // Chat push tap: same contract, cs_open_chat_thread flag.
        window.addEventListener('cs-open-chat', onOpenOffers);
        // Order push tap / order App Link: same contract, cs_focus_order flag
        // (Profile reads the id and picks the shipment or order panel).
        window.addEventListener('cs-open-order', onOpenOffers);
        // Watched-listing push tap: same contract, cs_open_watching flag.
        window.addEventListener('cs-open-watching', onOpenOffers);
        return () => {
            window.removeEventListener('cs-open-offers', onOpenOffers);
            window.removeEventListener('cs-open-support', onOpenOffers);
            window.removeEventListener('cs-open-chat', onOpenOffers);
            window.removeEventListener('cs-open-order', onOpenOffers);
            window.removeEventListener('cs-open-watching', onOpenOffers);
        };
    }, []);

    // Profile's seller checklist asks the shell to switch tabs rather than
    // navigating: Profile renders inside this shell, and a hard navigation
    // would tear down and rebuild the whole SPA to move one tab.
    useEffect(() => {
        const onOpenVault = () => setActiveTab('vault');
        window.addEventListener('cs-open-vault', onOpenVault);
        return () => window.removeEventListener('cs-open-vault', onOpenVault);
    }, []);
    const [marketGameFilter, setMarketGameFilter] = useState('all');
    const [selectedCard, setSelectedCard] = useState<Card | null>(null);

    // Meta ViewContent: fires once whenever a card detail opens, regardless of
    // which path set selectedCard (marketplace tap, scan match, deep link, etc.).
    useEffect(() => {
        if (selectedCard) {
            trackMetaEvent('ViewContent', {
                content_ids: [selectedCard.id].filter(Boolean),
                content_type: 'product',
            });
        }
    }, [selectedCard]);
    const [selectedListing, setSelectedListing] = useState<any | null>(null);
    // OBO: listing whose "Make an offer" modal is open (from a grid tile). Null
    // when closed. Distinct from selectedListing so the offer modal can open
    // without also opening the full ListingDetails view.
    const [offerListing, setOfferListing] = useState<MarketplaceListing | null>(null);
    const [viewingSeller, setViewingSeller] = useState<UserProfile | null>(null);
    const [viewingSellerReviews, setViewingSellerReviews] = useState<Review[]>([]);
    const [viewingSellerListings, setViewingSellerListings] = useState<MarketplaceListing[]>([]);
    // The tab a shop page was opened from, so Back returns there (Profile's
    // Following list, a search in Explore) rather than always to the market.
    const sellerReturnTabRef = useRef<typeof activeTab>('marketplace');
    useEffect(() => {
        if (activeTab !== 'seller_profile') sellerReturnTabRef.current = activeTab === 'home' ? 'marketplace' : activeTab;
    }, [activeTab]);
    const [scanCandidates, setScanCandidates] = useState<Card[]>([]);
    // Last scan's server event id + the candidate ids it returned. Confirm/reject
    // feedback (candidate pick, add-to-vault, bail to search) references this so the
    // learned-phash index only ever ingests user-verified matches.
    const lastScanRef = useRef<{ scanId: string; cardIds: string[]; at: number } | null>(null);

    // Load a seller's reviews and shop listings when their profile is opened.
    useEffect(() => {
        const sellerId = viewingSeller?.id;
        if (!sellerId || sellerId === 'mock-id') {
            setViewingSellerReviews([]);
            setViewingSellerListings([]);
            return;
        }
        let cancelled = false;
        (async () => {
            try {
                const res = await fetch(`/api/reviews?seller_id=${encodeURIComponent(sellerId)}`, { credentials: 'include' });
                const data = await res.json().catch(() => ({}));
                if (!cancelled) setViewingSellerReviews(res.ok ? (data.reviews || []) : []);
            } catch {
                if (!cancelled) setViewingSellerReviews([]);
            }
        })();
        (async () => {
            const listings = await marketplaceService.getSellerListings(sellerId);
            if (!cancelled) setViewingSellerListings(listings);
        })();
        // The seller object built from listing joins carries no bio and no join
        // date; fetch them separately and fail soft so the About tab just
        // shows the default. The join year is what "Member since" prints: it
        // used to be read from a field nothing ever set, so every shop, however
        // established, said "New Member" (2026-11 audit).
        (async () => {
            try {
                const supabase = createClient();
                // Cross-user read → public_profiles view (base table is locked to
                // own-row SELECT). bio and created_at are public columns of the view.
                const { data } = await supabase.from('public_profiles').select('bio, created_at').eq('id', sellerId).maybeSingle();
                const row = data as { bio?: string | null; created_at?: string | null } | null;
                const joinedYear = row?.created_at ? new Date(row.created_at).getFullYear() : NaN;
                const patch: Partial<UserProfile> = {};
                if (row?.bio) patch.bio = row.bio;
                if (Number.isFinite(joinedYear)) patch.joinedAt = String(joinedYear);
                if (!cancelled && Object.keys(patch).length > 0) {
                    setViewingSeller(prev => (prev && prev.id === sellerId) ? { ...prev, ...patch } : prev);
                }
            } catch { /* column may not exist yet; default bio is fine */ }
        })();
        return () => { cancelled = true; };
    }, [viewingSeller?.id]);
    const [user, setUser] = useState<UserProfile | null>(null);

    // Re-hydrate the last known signed-in user before first paint so a shell
    // remount doesn't flash the signed-out profile (see readUserSnapshot).
    useBeforePaint(() => {
        const snapshot = readUserSnapshot();
        if (snapshot) setUser(prev => prev ?? snapshot);
    }, []);

    // Keep the snapshot in step with auth: written on sign-in / profile
    // hydration, removed on sign-out (also when INITIAL_SESSION reports the
    // restored snapshot's session expired).
    useEffect(() => {
        try {
            if (user && user.provider !== 'guest') {
                sessionStorage.setItem(USER_SNAPSHOT_STORAGE_KEY, JSON.stringify({
                    id: user.id,
                    name: user.name,
                    email: user.email,
                    avatar: user.avatar,
                    provider: user.provider,
                    isPartner: user.isPartner,
                }));
            } else if (!user) {
                sessionStorage.removeItem(USER_SNAPSHOT_STORAGE_KEY);
            }
        } catch { /* storage unavailable (private mode) */ }
    }, [user]);
    // Provisioned partner accounts must finish setup (real email/phone/password)
    // on first login before they can use the app.
    const [partnerSetup, setPartnerSetup] = useState<{ shopName: string } | null>(null);

    // Stalled payout-onboarding nudge: a seller who created a Stripe connected
    // account but never finished the hosted form gets a slim banner steering
    // them back to the payouts panel. Reads the cached DB flags via
    // /api/stripe/connect/status (no Stripe round-trip). Re-checked whenever
    // the user leaves the profile tab, so completing setup clears it without
    // a reload. Session-dismissible.
    const [payoutSetupStalled, setPayoutSetupStalled] = useState(false);
    // The same two inputs DesktopSell feeds lib/sellerState.ts, so both shells
    // describe a seller's situation identically instead of each inventing a
    // rule (see the header of that module for what they used to disagree about).
    const [sellerStripeStatus, setSellerStripeStatus] = useState<StripeConnectStatus | null>(null);
    const [sellerProfileRow, setSellerProfileRow] = useState<Record<string, string | boolean | null> | null>(null);
    // First-listing activation: the seller is fully verified but has never
    // listed a card. Shares the status fetch below; the "has no listings"
    // half of the condition is derived from the vault (hasAnyListing).
    const [firstListingEligible, setFirstListingEligible] = useState(false);
    const [firstListingDismissed, setFirstListingDismissed] = useState(false);
    // Fetch once per login, plus every time the user navigates AWAY from the
    // profile tab (where payout setup lives) so completing setup clears the
    // banner without a reload — not on every tab switch.
    const payoutCheckedForRef = useRef<string | null>(null);
    const prevTabForPayoutRef = useRef(activeTab);
    useEffect(() => {
        const leftProfile = prevTabForPayoutRef.current === 'profile' && activeTab !== 'profile';
        prevTabForPayoutRef.current = activeTab;
        if (!user || user.provider === 'guest') {
            payoutCheckedForRef.current = null;
            setPayoutSetupStalled(false);
            setFirstListingEligible(false);
            return;
        }
        if (activeTab === 'profile') return; // hidden there; re-check on leave
        if (payoutCheckedForRef.current === user.id && !leftProfile) return;
        let payoutNudgeDismissed = false;
        try {
            payoutNudgeDismissed = sessionStorage.getItem('cs_payout_nudge_dismissed') === '1';
            setFirstListingDismissed(sessionStorage.getItem('cs_first_listing_prompt_dismissed') === '1');
        } catch { /* storage unavailable (private mode) */ }
        payoutCheckedForRef.current = user.id;
        let cancelled = false;
        (async () => {
            try {
                const res = await fetch('/api/stripe/connect/status');
                if (!res.ok) return; // banners are best-effort — fail quiet
                const s = await res.json();
                if (!cancelled) {
                    setSellerStripeStatus(s);
                    if (!payoutNudgeDismissed) {
                        setPayoutSetupStalled(
                            !!s.connected && s.detailsSubmitted !== true && s.chargesEnabled !== true
                        );
                    }
                    // details_submitted, not charges_enabled. Stripe's async
                    // review can take days, and a seller who finished the form
                    // is done with their half — telling them nothing until
                    // Stripe finishes wastes the window where they still
                    // remember they meant to list something. Listings created
                    // in the meantime save as drafts and publish themselves.
                    setFirstListingEligible(s.chargesEnabled === true || s.detailsSubmitted === true);
                }
            } catch { /* fail quiet */ }
            try {
                // Shipping fields, so the shared helper can tell
                // 'shipping_incomplete' from a payout problem. Same select the
                // listing gate uses.
                const { data } = await createClient()
                    .from('profiles')
                    .select(SELLER_REQUIRED_PROFILE_FIELDS.join(','))
                    .eq('id', user.id)
                    .single<Record<string, string | boolean | null>>();
                if (!cancelled && data) setSellerProfileRow(data);
            } catch { /* fail quiet — the banner degrades, nothing breaks */ }
        })();
        return () => { cancelled = true; };
    }, [user, activeTab]);

    const openPayoutSetup = () => {
        // Profile reads this flag on mount and lands on the payouts panel.
        try { sessionStorage.setItem('cs_open_payouts', '1'); } catch { /* opens Profile root instead */ }
        setActiveTab('profile');
    };

    const dismissPayoutNudge = () => {
        setPayoutSetupStalled(false);
        try { sessionStorage.setItem('cs_payout_nudge_dismissed', '1'); } catch { /* re-shows next session */ }
    };

    // Supabase hooks for data management
    const {
        collections: customCollections,
        orphanListings,
        isLoading: collectionsLoading,
        addCollection,
        deleteCollection,
        updateCollection,
        addCardToCollection,
        removeCardFromCollection,
        updateCollectionItem,
        removeListedGroup,
        refreshCollections
    } = useUserCollections();

    // First-listing activation banner, second half: does the vault know of any
    // listing (active or draft)? Derived here because useUserCollections is
    // the mobile app's only listings-of-mine surface. The cron's candidate
    // query is the authoritative zero-listings check; this only gates a banner.
    const hasAnyListing = useMemo(
        () => orphanListings.length > 0 || customCollections.some((col) => col.items.some((item) => item.isListing)),
        [customCollections, orphanListings],
    );
    const showFirstListingPrompt =
        firstListingEligible &&
        !firstListingDismissed &&
        !collectionsLoading &&
        !hasAnyListing &&
        !payoutSetupStalled;

    const openFirstListing = () => {
        setActiveTab('vault');
    };

    // Shared derivation, same helper the desktop sell page uses. Falls back to
    // 'no_payout_account' copy while the profile row is still loading, which is
    // the state the banner is almost always shown in anyway.
    const shellSellerState = resolveSellerState(
        !!user && user.provider !== 'guest',
        sellerProfileRow,
        sellerStripeStatus,
    );

    const dismissFirstListingPrompt = () => {
        setFirstListingDismissed(true);
        try { sessionStorage.setItem('cs_first_listing_prompt_dismissed', '1'); } catch { /* re-shows next session */ }
    };

    const {
        wishlist,
        isLoading: wishlistLoading,
        addToWishlist,
        removeFromWishlist,
        isInWishlist
    } = useWishlist();

    const {
        settings,
        updateLanguage
    } = useUserSettings();

    // Derive currency and language from settings
    const currency = settings.currency;
    const language = settings.language;

    // Cart State — persisted to localStorage under a USER-SCOPED key so two
    // accounts on the same device never see each other's items. The cart is
    // hydrated by an effect once the auth listener resolves the current user
    // (the previous global `cardstreet-cart` key leaked between accounts).
    const [cart, setCart] = useState<CartItem[]>([]);
    // Tracks which user the in-memory cart belongs to. Used by the persist
    // effect to guarantee writes only go to the active user's key, even if
    // cart and user.id change in the same render cycle.
    const cartOwnerRef = useRef<string | null>(null);
    const [isCartOpen, setIsCartOpen] = useState(false);
    const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
    // OBO: when a buyer pays an accepted offer, this holds the offer id so the
    // PaymentModal forwards it to /api/orders/checkout (server reads the
    // discounted price from the offer authoritatively). Null for normal buys.
    const [acceptedOfferId, setAcceptedOfferId] = useState<string | null>(null);
    // Set when checking out one seller from a mixed cart (see handleCheckout).
    // null = the whole cart.
    const [checkoutSellerId, setCheckoutSellerId] = useState<string | null>(null);
    // What the payment modal is actually charging for. A Buy Now / pay-offer
    // flow replaces the cart outright, so those are unaffected; only a mixed
    // cart narrows.
    const checkoutItems = useMemo(
        () => (checkoutSellerId ? cart.filter((i) => i.sellerId === checkoutSellerId) : cart),
        [cart, checkoutSellerId],
    );
    // Purchases are Thailand-only for now (shipping isn't configured elsewhere).
    // Warm the geo lookup on mount so the checkout gate is instant; the popup
    // below explains the restriction when a non-TH buyer tries to check out.
    usePurchaseRegion();
    // Offers needing this user's action, for the profile-tab badge. Guests have
    // no offers, so skip the fetch entirely for them.
    const offerBadge = useOfferBadge(
        process.env.NEXT_PUBLIC_ENABLE_OFFERS === '1' && !!user && user.provider !== 'guest',
    );
    // Unread chats and parcels waiting for a label share the profile-tab
    // badge: Messages and the Seller Dashboard both live under Profile.
    const chatUnread = useChatUnread(!!user && user.provider !== 'guest');
    const toShip = useToShipBadge(!!user && user.provider !== 'guest');
    const profileBadge = offerBadge.actionable + chatUnread.unread + toShip.count;
    // Collector Pass rewards: the header coin chip replaced the currency
    // switcher (currency now lives in Profile > Settings). Beta-gated + signed
    // in only; the summary hook fails closed so the chip simply doesn't render
    // until /api/rewards/summary answers enabled.
    const rewardsActive = hasLiveBeta('rewards') && !!user && user.provider !== 'guest';
    const { summary: rewardsSummary, refresh: refreshRewards } = useRewardsSummary(rewardsActive);
    const [isRewardsOpen, setIsRewardsOpen] = useState(false);
    // Profile's Rewards menu row (and future push deep-links) open the hub via
    // a window event — Profile renders inside this shell, so the event is the
    // cheapest cross-component channel that survives its z-[200] panels.
    useEffect(() => {
        const onOpenRewards = (e: Event) => {
            // Mark the event consumed. The streak push's tap handler dispatches
            // this cancelable and hard-navigates when nothing cancels it (the
            // cs-open-offers pattern), so without preventDefault a tap would
            // open the hub AND reload the page out from under it.
            e.preventDefault();
            setIsRewardsOpen(true);
            void refreshRewards();
        };
        window.addEventListener('cs:openRewards', onOpenRewards);
        // Cold-start half of the same deep link: the landing effect (which runs
        // before this one) leaves a flag when the URL carried ?openRewards=1.
        try {
            if (sessionStorage.getItem('cs_open_rewards') === '1') {
                sessionStorage.removeItem('cs_open_rewards');
                setIsRewardsOpen(true);
                void refreshRewards();
            }
        } catch { /* storage unavailable (private mode) */ }
        return () => window.removeEventListener('cs:openRewards', onOpenRewards);
    }, [refreshRewards]);

    // Shop pause / reopen (Profile > Seller Account) flips every listing's
    // status server-side; the vault's "Live on Market" badges are derived from
    // those rows, so refetch them rather than showing stale state until the
    // next cold load.
    useEffect(() => {
        const onShopPauseChanged = () => { void refreshCollections(); };
        window.addEventListener('cs:shopPauseChanged', onShopPauseChanged);
        return () => window.removeEventListener('cs:shopPauseChanged', onShopPauseChanged);
    }, [refreshCollections]);

    const [isRegionBlockOpen, setIsRegionBlockOpen] = useState(false);
    // In-checkout shipping-details gate (see AddressGateResume above).
    const [addressGate, setAddressGate] = useState<{
        initial: CheckoutAddressValues;
        resume: AddressGateResume;
    } | null>(null);

    // Buylist State
    const [buylistCard, setBuylistCard] = useState<Card | null>(null);

    // Search Request State (Object with timestamp to force updates even for same query)
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const [searchRequest, setSearchRequest] = useState<{ term: string, timestamp: number } | null>(null);
    const [isAiLoading, setIsAiLoading] = useState(false);
    const [isWebScannerOpen, setIsWebScannerOpen] = useState(false);

    // Detect Capacitor native platform and set safe area paddings
    // Android WebView often fails to populate env(safe-area-inset-*) correctly
    useEffect(() => {
        const detectPlatform = async () => {
            try {
                const { Capacitor } = await import('@capacitor/core');
                if (Capacitor.isNativePlatform()) {
                    const platform = Capacitor.getPlatform();

                    try {
                        const { StatusBar } = await import('@capacitor/status-bar');
                        await StatusBar.setOverlaysWebView({ overlay: true });
                        // Icon style is set by the theme-sync effect below.
                    } catch (e) {
                        console.warn('StatusBar plugin not available', e);
                    }

                    if (platform === 'android') {
                        // The webview overlays the system bars, but Android WebView often
                        // reports env(safe-area-inset-*) as 0 — so keep hardcoded floors.
                        // max() lets the real inset win on devices that do report it
                        // (3-button navigation is ~48px, taller than the 24px floor).
                        // app/layout.tsx applies the same floors inline before first
                        // paint on every page (keyed on the UA marker), so the pages
                        // the shell navigates to as real URLs get them too; this is
                        // the platform-detected belt to that UA-sniffed suspender.
                        // Change the two together.
                        document.documentElement.style.setProperty('--sab', 'max(24px, env(safe-area-inset-bottom, 0px))');
                        document.documentElement.style.setProperty('--sat', 'max(44px, env(safe-area-inset-top, 0px))');
                    }
                }
            } catch {
                // Ignore web
            }
        };
        detectPlatform();
    }, []);

    // Status bar icons follow the app theme: light icons over the dark UI,
    // dark icons over the light UI. Native shell only; no-op on web.
    useEffect(() => {
        const syncStatusBarStyle = async () => {
            try {
                const { Capacitor } = await import('@capacitor/core');
                if (!Capacitor.isNativePlatform()) return;
                const { StatusBar, Style } = await import('@capacitor/status-bar');
                await StatusBar.setStyle({ style: settings.theme === 'light' ? Style.Light : Style.Dark });
            } catch {
                // StatusBar plugin not available
            }
        };
        syncStatusBarStyle();
    }, [settings.theme]);

    // Supabase Auth and Persistence
    useEffect(() => {
        const supabase = createClient();

        // Partner referral: stash any ?ref=<slug> before auth resolves, so a
        // signup this session can be attributed even if the cs_ref cookie
        // from /join/<slug> didn't survive.
        captureReferralParam();
        // Which social link brought them (utm_* from the tracked short links);
        // written onto the profile at sign-up. Analytics only.
        captureAcquisitionParams();

        // Android native shell only: report the Play install referrer once so
        // the referring partner gets download credit (iOS earns it at QR-scan
        // time in /join). No-op everywhere else.
        //
        // The report seeds the attribution slug into localStorage, but it can
        // resolve AFTER the session-restore below has already run attribution
        // slug-less (the install->signup race). So once it hands back a slug,
        // re-attempt attribution for whoever is signed in now — closing the
        // Android install->signup stitch within the same session instead of
        // leaving it to a later cold open that may fall outside the window.
        void (async () => {
            const seededSlug = await maybeReportInstallReferrer();
            if (!seededSlug) return;
            const { data: { session } } = await supabase.auth.getSession();
            if (session?.user) void maybeAttributeReferral(session.user.id);
        })();

        // Applies a live session to user state. Keeps the flags hydrated
        // outside this effect (isPartner via /api/profile, or the pre-paint
        // snapshot restore) when the same user is being refreshed — a token
        // refresh must not visibly drop the partner menu until the next
        // profile fetch.
        const applySessionUser = (sessionUser: SupabaseAuthUser) => {
            Sentry.setUser({ id: sessionUser.id, email: sessionUser.email });
            void maybeAttributeReferral(sessionUser.id);
            void maybeRecordAcquisition(sessionUser.id);
            setUser(prev => ({
                id: sessionUser.id,
                name: sessionUser.user_metadata.full_name || sessionUser.email?.split('@')[0] || 'User',
                email: sessionUser.email || '',
                avatar: sessionUser.user_metadata.avatar_url || 'https://api.dicebear.com/7.x/avataaars/svg?seed=' + sessionUser.id,
                provider: sessionUser.app_metadata.provider as any || 'email',
                // name too: the profile's display_name replaces the OAuth
                // full_name below, and a token refresh must not revert it.
                ...(prev && prev.id === sessionUser.id
                    ? { name: prev.name, isPartner: prev.isPartner, partnerStats: prev.partnerStats }
                    : {}),
            }));
        };

        // Check active session
        supabase.auth.getSession().then(({ data: { session } }) => {
            if (session?.user) applySessionUser(session.user);
        });

        // Listen for auth changes
        const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
            if (session?.user) {
                applySessionUser(session.user);
            } else {
                Sentry.setUser(null);
                setUser(null);
                // The cart-load effect (keyed on user?.id) handles resetting
                // the in-memory cart to [] when the user becomes null. We do
                // NOT remove `cardstreet-cart-${prevUserId}` here — we keep
                // each user's cart so they get it back on next sign-in.
            }
        });

        return () => subscription.unsubscribe();
    }, []);

    // Hydrate the display name and partner status from the profile. The
    // session only carries the OAuth full_name, so without this a name changed
    // in Edit Profile never shows. Partner status is keyed off
    // partner_joined_at (independent of `role`, so an admin can also be a
    // partner); `role === 'partner'` is kept for legacy partner rows.
    useEffect(() => {
        if (!user?.id || user.id === 'guest') return;
        let cancelled = false;
        (async () => {
            try {
                const res = await fetch('/api/profile');
                if (!res.ok) return;
                const { profile } = await res.json();
                if (cancelled) return;
                const displayName = typeof profile?.display_name === 'string' ? profile.display_name.trim() : '';
                const isPartner = profile?.role === 'partner' || !!profile?.partner_joined_at;
                setUser(prev => {
                    if (!prev) return prev;
                    const name = displayName || prev.name;
                    const partner = !!prev.isPartner || isPartner;
                    return name === prev.name && partner === !!prev.isPartner ? prev : { ...prev, name, isPartner: partner };
                });
                if (!isPartner) return;
                // Provisioned partners (created by an admin with a temp password)
                // must complete setup before using the app.
                if (profile?.partner_joined_at && profile?.partner_onboarding_complete === false) {
                    setPartnerSetup({ shopName: profile.display_name || 'Partner' });
                }
            } catch {
                // Non-fatal: partner dashboard simply stays gated if the fetch fails.
            }
        })();
        return () => { cancelled = true; };
    }, [user?.id]);

    // ONE-TIME OFFLINE DATA MIGRATION (CAPICATOR -> SUPABASE)
    useEffect(() => {
        if (!user) return;
        const hasMigrated = localStorage.getItem(`cardstreet-migrated-${user.id}`);
        if (hasMigrated === 'true') return;

        const migrateOfflineData = async () => {
            let migratedAnything = false;
            const supabase = createClient();
            console.log('[Migration] Checking for stranded Capacitor data...');

            try {
                // 1. Migrate Wishlist
                const wlKeys = ['cardstreet-wishlist', 'wishlist'];
                for (const key of wlKeys) {
                    const data = localStorage.getItem(key);
                    if (data) {
                        const parsed = JSON.parse(data);
                        if (Array.isArray(parsed) && parsed.length > 0) {
                            const inserts = parsed.map((c: any) => ({
                                user_id: user.id,
                                card_id: c.id || c,
                                added_at: new Date().toISOString()
                            }));
                            const { error } = await supabase.from('wishlists').upsert(inserts, { onConflict: 'user_id,card_id' });
                            if (!error) {
                                console.log(`[Migration] Rescued ${parsed.length} wishlist items.`);
                                migratedAnything = true;
                            }
                        }
                    }
                }

                // 2. Migrate Collections (Vault)
                const colKeys = ['cardstreet-collections', 'cardstreet-collection', 'collections', 'vault'];
                for (const key of colKeys) {
                    const data = localStorage.getItem(key);
                    if (data) {
                        const parsed = JSON.parse(data);
                        if (Array.isArray(parsed) && parsed.length > 0) {
                            // Extract all items from all custom collections
                            const allItems: any[] = [];
                            parsed.forEach(col => {
                                if (col.items && Array.isArray(col.items)) {
                                    col.items.forEach((item: any) => {
                                        allItems.push({
                                            user_id: user.id,
                                            card_id: item.cardId || item.id,
                                            collection_name: col.name || 'default',
                                            condition: item.condition || 'NM',
                                            purchase_price: item.purchasePrice || 0,
                                            quantity: item.quantity || 1,
                                            added_at: new Date().toISOString()
                                        });
                                    });
                                }
                            });
                            
                            if (allItems.length > 0) {
                                const { error } = await supabase.from('collections').upsert(allItems, { onConflict: 'user_id,card_id,collection_name' });
                                if (!error) {
                                    console.log(`[Migration] Rescued ${allItems.length} collection items.`);
                                    migratedAnything = true;
                                }
                            }
                        }
                    }
                }

                // Mark flag
                localStorage.setItem(`cardstreet-migrated-${user.id}`, 'true');
                if (migratedAnything) {
                    setTimeout(() => {
                        window.location.reload(); // Force full reload to pull cloud data into view
                    }, 500);
                }
            } catch (e) {
                console.error('[Migration] Critical failure rescuing offline data:', e);
            }
        };

        migrateOfflineData();
    }, [user]);

    // Hydrate the cart from localStorage whenever the active user changes.
    // Empty cart for signed-out state; user-scoped key for signed-in users.
    // Also drops the legacy global `cardstreet-cart` key (one-time cleanup)
    // so it can't be re-hydrated by stale code paths.
    useEffect(() => {
        if (typeof window === 'undefined') return;
        const userId = user?.id ?? null;
        if (cartOwnerRef.current === userId) return; // already loaded for this user

        // Legacy cleanup — the un-scoped key is the source of the cross-account leak.
        localStorage.removeItem('cardstreet-cart');

        cartOwnerRef.current = userId;
        if (!userId) {
            setCart([]);
            return;
        }
        const saved = localStorage.getItem(`cardstreet-cart-${userId}`);
        try {
            setCart(saved ? JSON.parse(saved) : []);
        } catch {
            setCart([]);
        }
    }, [user?.id]);

    // Persist cart to the active user's scoped key. Guarded by cartOwnerRef
    // so a stale cart from user A can't be written to user B's key during
    // the brief window where the user change has fired but the load effect
    // hasn't yet reset cart state.
    useEffect(() => {
        if (typeof window === 'undefined') return;
        const userId = cartOwnerRef.current;
        if (!userId) return; // no write while signed out
        const key = `cardstreet-cart-${userId}`;
        if (cart.length > 0) {
            localStorage.setItem(key, JSON.stringify(cart));
        } else {
            localStorage.removeItem(key);
        }
    }, [cart]);

    // Currency Converter
    const exchangeRate = EXCHANGE_RATES[currency] || 1;
    // Proper symbol ($, €, ...) — the raw code ("USD") read like part of the amount.
    const currencySymbol = CURRENCY_SYMBOLS[currency] || currency;

    // Dynamic Portfolio Value Calculation (Base THB)
    const totalValueTHB = useMemo(() => {
        return customCollections
            .filter(c => c.includeInPortfolio)
            .reduce((acc, col) => {
                return acc + col.items.reduce((sum, item) => {
                    const marketPrice = item.card?.marketPrice ?? item.cardData?.marketPrice ?? (import('@/constants').then(c => c.MOCK_CARDS.find(mc => mc.id === item.cardId)?.marketPrice)) as unknown as number ?? 0;
                    return sum + (marketPrice * item.quantity);
                }, 0);
            }, 0);
    }, [customCollections]);

    const displayValue = totalValueTHB * (currency === 'THB' ? 1 : exchangeRate); // Rough valid assumption, assuming mock prices are THB

    // Auth gate: a signed-out (or guest — guests have no server session, so
    // every DB write would fail anyway) user tapping a gated action gets the
    // sign-in modal right here, with the attempted action remembered so it
    // resumes after sign-in. Replaces the old toast + jump to the Profile
    // tab, which lost the user's context and buried the sign-in CTA.
    const [authGateMessage, setAuthGateMessage] = useState<string | null>(null);
    // Which tab the wall opens on. Sign-in is right for gates a returning user
    // hits (their vault, their wishlist); Buy Now is not one of those — someone
    // tapping it on a listing is far more likely to have no account yet, and a
    // sign-in form asks them for a password they never set.
    const [authGateMode, setAuthGateMode] = useState<'signin' | 'signup'>('signin');
    const pendingAuthActionRef = useRef<(PendingAuthAction & { at: number }) | null>(null);
    const requireAuth = (
        message: string,
        pending?: PendingAuthAction,
        mode: 'signin' | 'signup' = 'signin',
    ): boolean => {
        if (!user || user.provider === 'guest') {
            pendingAuthActionRef.current = pending ? { ...pending, at: Date.now() } : null;
            setAuthGateMode(mode);
            setAuthGateMessage(message);
            return false;
        }
        return true;
    };

    const handleToggleWishlist = async (card: Card) => {
        if (!requireAuth(t('authGate.wishlist') || 'Sign in to manage your wishlist', { type: 'wishlist', card })) return;

        try {
            if (isInWishlist(card.id)) {
                await removeFromWishlist(card.id);
            } else {
                await addToWishlist(card);
            }
        } catch (error: any) {
            console.error('Failed to update wishlist:', error);
            const errorMessage = error?.message || 'Unknown error';
            showToast(`${t('toast.wishlistFailed')}: ${errorMessage}`, 'error');
        }
    };

    const handleAddToCollection = async (card: Card, collectionId: string = 'default') => {
        if (!requireAuth(t('authGate.vault') || 'Sign in to save cards to your vault', { type: 'vault', card, collectionId })) return;

        try {
            // Use the first collection (Main Vault created on signup)
            // If somehow no collections exist, create one
            let targetId = collectionId;
            if (customCollections.length === 0) {
                const newCollectionId = await addCollection('Main Vault', true);
                targetId = newCollectionId;
            } else if (collectionId === 'default') {
                targetId = customCollections[0].id;
            }

            await addCardToCollection(targetId, card, {
                quantity: 1,
                condition: card.isSealed ? CardCondition.Sealed : CardCondition.NM,
                purchasePrice: card.marketPrice
            });

            // Confirm at the top of the screen. On Explore nothing else
            // changes after an add (we deliberately stay on the set), and a
            // sealed product's detail sheet stays open, so without this the
            // tap looked like it did nothing. The item name covers cards and
            // sealed products alike.
            const itemName = card.name?.trim();
            showToast(itemName ? `${itemName} · ${t('toast.vaultAdded')}` : t('toast.vaultAdded'), 'success');

            // Vaulting a just-scanned card is the strongest "the scan was right"
            // signal — feed it to the learned-phash index.
            const lastScan = lastScanRef.current;
            if (lastScan && Date.now() - lastScan.at < 10 * 60_000 && lastScan.cardIds.includes(card.id)) {
                sendScanFeedback(lastScan.scanId, 'confirmed', card.id);
                lastScanRef.current = null;
            }

            // Auto-remove from wishlist if present
            if (isInWishlist(card.id)) {
                await removeFromWishlist(card.id);
            }

            // Keep the user on the Explore set they were browsing — jumping to
            // the vault interrupts a "add several cards from this set" flow.
            // Scan/search flows still jump to vault since those land on a single
            // card and the user typically wants to confirm it landed.
            if (activeTab !== 'explore') {
                setActiveTab('vault');
            }

            // Offer to sell it, at the one moment the card is still in their
            // hand. Not during a bulk Explore add — interrupting every add with
            // a sheet would make adding ten cards unusable. The sheet renders
            // nothing without a usable market value.
            if (activeTab !== 'explore' && suggestedSellPrice(card.marketPrice) > 0) {
                setSellPrompt(card);
            }
        } catch (error: any) {
            console.error('Failed to add card to collection:', error);
            // Show more detailed error for debugging
            const errorMessage = error?.message || 'Unknown error';
            showToast(`${t('toast.vaultAddFailed')}: ${errorMessage}`, 'error');
        }
    };

    // Several units of one listing arrive together (each its own listing id,
    // see lib/listingSiblings.ts): one state update, one cart open, one event.
    const handleAddToCartMany = (items: CartItem[], { openCart = true }: { openCart?: boolean } = {}) => {
        if (items.length === 0) return;
        setCart(prev => {
            const seen = new Set(prev.map(i => i.id));
            return [...prev, ...items.filter(i => !seen.has(i.id))]; // No duplicates
        });
        if (openCart) setIsCartOpen(true);
        // Meta AddToCart (value in the user's display currency, matching the
        // PaymentModal/Purchase convention).
        trackMetaEvent('AddToCart', {
            value: items.reduce((sum, i) => sum + i.price, 0) * (currency === 'THB' ? 1 : exchangeRate),
            currency,
            content_ids: [items[0].cardId || items[0].id].filter(Boolean),
            content_type: 'product',
        });
        trackAddToCart(items, currency, exchangeRate);
    };
    const handleAddToCart = (item: CartItem) => handleAddToCartMany([item]);

    // Open a seller's shop from anywhere that only knows the seller id (the
    // cart, a refused Buy Now). The listing embed is enough for the header when
    // we have it; otherwise one public_profiles read fills it in. Closes the
    // cart and any listing sheet so the shop is what the buyer sees.
    const openSellerShop = async (sellerId: string, hint?: SellerShopHint | null) => {
        let profile: SellerShopHint | null = hint ?? null;
        if (!profile?.display_name || !profile?.avatar_url) {
            const found = (await fetchPublicSellers(createClient(), [sellerId])).get(sellerId);
            if (found) profile = { ...profile, ...found };
        }
        setViewingSeller({
            id: sellerId,
            name: profile?.display_name || profile?.username || 'Seller',
            email: 'seller@example.com',
            avatar: profile?.avatar_url || `https://api.dicebear.com/7.x/avataaars/svg?seed=${sellerId}`,
            provider: 'google',
            rating: parseFloat(String(profile?.rating ?? '')) || 0,
            reviewCount: profile?.review_count || 0,
            isPartner: !!(profile?.partner_joined_at || profile?.role === 'partner'),
            badges: [],
        });
        setSelectedListing(null);
        setIsCartOpen(false);
        setActiveTab('seller_profile');
        window.scrollTo({ top: 0 });
    };

    // THB the cart already holds from the shop being viewed, for its
    // minimum-order notice. THB because the minimum is a THB rule.
    const cartTotalForViewingSeller = useMemo(
        () => viewingSeller ? cart.filter((i) => i.sellerId === viewingSeller.id).reduce((sum, i) => sum + i.price, 0) : 0,
        [cart, viewingSeller],
    );

    const handleRemoveFromCart = (id: string) => {
        setCart(prev => prev.filter(item => item.id !== id));
    };

    // Geo gate shared by every purchase entry point (cart checkout + Buy Now).
    // Purchases are limited to Thailand for now, so a buyer outside TH gets a
    // clear "coming soon to your country" popup instead of the payment modal.
    // The server re-enforces this in /api/orders/checkout; failures fall open
    // (the server has the final say). Returns true when purchasing may proceed.
    // A block is reported to GA4 with what the buyer was trying to buy: it is
    // the only record of foreign buying intent (Buy Now gates before any other
    // event fires).
    const ensureCanPurchase = async (
        entry: RegionBlockEntry,
        items: Parameters<typeof trackPurchaseRegionBlocked>[0]['items'],
    ): Promise<boolean> => {
        const region = await ensurePurchaseRegion();
        if (!region.purchaseAllowed) {
            trackPurchaseRegionBlocked({ country: region.country, entry, items });
            setIsCartOpen(false);
            setSelectedListing(null);
            setIsRegionBlockOpen(true);
            return false;
        }
        return true;
    };

    // Client-side mirror of the /api/orders/checkout buyer-profile gate: the
    // buyer needs a complete shipping address AND a valid phone before we open
    // the payment modal, so they hit a clean "fill your details" UX instead of
    // failing halfway through checkout. Shared by all purchase entry points
    // (cart Checkout + Buy Now + pay-an-offer). With a `resume` payload the
    // missing details are collected inline in CheckoutAddressSheet and the
    // purchase re-dispatches on save; without one it falls back to the old
    // bounce into the Profile tab. The server-side gate stays authoritative;
    // this fails open (returns true) if the pre-check errors so a lookup hiccup
    // never blocks a legitimate buyer. Assumes the caller already required auth.
    const ensureBuyerProfileComplete = async (resume?: AddressGateResume): Promise<boolean> => {
        if (!user) return false;
        try {
            const supabase = createClient();
            const { data: profile } = await supabase
                .from('profiles')
                .select(BUYER_REQUIRED_PROFILE_FIELDS.join(','))
                .eq('id', user.id)
                .single<Record<string, string | null>>();
            const completeness = checkBuyerProfileComplete(profile);
            // Phone must be present AND a valid TH number — Flash can't deliver
            // to a junk value that clears the non-empty completeness check.
            if (!completeness.complete || !isValidThaiPhone(profile?.phone_number)) {
                if (resume) {
                    setIsCartOpen(false);
                    setAddressGate({
                        // Prefill whatever the buyer already saved (a junk
                        // phone prefills too, so they see what to fix).
                        initial: {
                            ...EMPTY_CHECKOUT_ADDRESS,
                            ...Object.fromEntries(
                                BUYER_REQUIRED_PROFILE_FIELDS.map((f) => [f, profile?.[f] ?? '']),
                            ),
                        },
                        resume,
                    });
                } else {
                    showToast(t('profile.incompleteBuyer'), 'error');
                    setIsCartOpen(false);
                    setSelectedListing(null);
                    setActiveTab('profile');
                }
                return false;
            }
            return true;
        } catch (err) {
            console.warn('[Checkout] Buyer profile pre-check failed:', err);
            return true;
        }
    };

    /**
     * `sellerId` checks out one seller's items from a mixed cart. A TH
     * PaymentIntent is a direct charge on exactly one connected account, so
     * /api/orders/checkout rejects a multi-seller cart with a 400 — this makes
     * that a choice the buyer makes in the cart rather than an error they meet
     * after committing. The other seller's items stay in the cart.
     */
    const handleCheckout = async (_shippingFee?: number, sellerId?: string) => {
        if (!(await ensureCanPurchase('cart', sellerId ? cart.filter((i) => i.sellerId === sellerId) : cart))) return;

        // Buyers must be authenticated — the /api/orders/checkout route requires
        // a real buyer profile id, and the modal would otherwise fail server-side
        // with a generic "missing required fields" message that's hard to debug.
        // The cart items ride along on the pending action because the per-user
        // cart hydration wipes the in-memory signed-out cart at sign-in.
        if (!requireAuth(t('authGate.purchase') || 'Sign in to complete your purchase', { type: 'checkout', items: cart, sellerId })) return;

        if (!(await ensureBuyerProfileComplete({ type: 'checkout', sellerId }))) return;

        setIsCartOpen(false);

        // Narrow to one seller when asked. Held in state rather than mutating
        // the cart: the buyer's other items must survive this purchase, and a
        // cancelled checkout has to leave the cart exactly as it was.
        const payingItems = sellerId ? cart.filter((i) => i.sellerId === sellerId) : cart;
        if (payingItems.length === 0) return;
        setCheckoutSellerId(sellerId ?? null);

        // Meta InitiateCheckout — fired only once the buyer clears the geo/auth/
        // profile gates and the payment modal actually opens.
        trackMetaEvent('InitiateCheckout', {
            value: payingItems.reduce((s, i) => s + i.price, 0) * (currency === 'THB' ? 1 : exchangeRate),
            currency,
            content_ids: payingItems.map(i => i.cardId || i.id).filter(Boolean),
            content_type: 'product',
            num_items: payingItems.length,
        });
        // GA4 begin_checkout fires inside PaymentModal, which Buy Now and
        // pay-an-offer open too (lib/commerceEvents.ts).
        setIsPaymentModalOpen(true);
    };

    // OBO pay-an-accepted-offer. Reuses the exact Buy-Now payment machinery:
    // the same Thailand-only geo gate, a single-item cart for the offer's
    // listing, and the shared PaymentModal — the only difference is that
    // acceptedOfferId is set, so PaymentModal forwards it to
    // /api/orders/checkout, which reads the discounted price from the offer
    // server-side (we never send the offer price from the client).
    const handlePayOffer = async ({ offer }: { offer: Offer }) => {
        if (offer.status !== 'accepted' || offer.viewerRole !== 'buyer') return;
        const listingCard = offer.listing?.card_data;
        if (!listingCard) {
            showToast(t('offer.payUnavailable') || 'This listing is no longer available.', 'error');
            return;
        }
        if (!(await ensureCanPurchase('pay_offer', [{
            id: offer.listing_id,
            cardId: listingCard.id,
            card: listingCard,
            price: offer.amount,
        }]))) return;
        if (!requireAuth(t('authGate.purchase') || 'Sign in to complete your purchase')) return;
        if (!(await ensureBuyerProfileComplete({ type: 'payOffer', offer }))) return;

        setCart([{
            id: offer.listing_id,
            cardId: listingCard.id,
            card: listingCard,
            // Display price only; the server charges offer.amount authoritatively.
            price: offer.amount,
            sellerId: offer.seller_id,
            sellerName: '',
            condition: (listingCard as any).condition || '',
        }]);
        setAcceptedOfferId(offer.id);
        setIsPaymentModalOpen(true);
    };

    // Consume a pay link (/pay/<offerId> -> /?payOffer=<id>). Waits for a real
    // session: the link is shared over LINE and routinely opened by someone not
    // signed in on that device, and dispatching before auth would fail the
    // buyer-profile gate for the wrong reason. One shot per id — cleared before
    // dispatch so a failed attempt does not loop.
    useEffect(() => {
        if (!payOfferId || !user || user.provider === 'guest') return;
        const id = payOfferId;
        let cancelled = false;
        void (async () => {
            try {
                const res = await fetch('/api/offers?state=active', { cache: 'no-store' });
                if (!res.ok) throw new Error('offers fetch failed');
                const data = await res.json();
                const list: Offer[] = Array.isArray(data?.offers) ? data.offers : (Array.isArray(data) ? data : []);
                const offer = list.find((o) => o.id === id);
                if (cancelled) return;
                setPayOfferId(null);
                if (!offer) {
                    // Paid, expired, withdrawn, or someone else's — the Offers
                    // panel is already open behind this and shows the truth.
                    showToast(t('offer.payUnavailable'), 'error');
                    return;
                }
                void handlePayOffer({ offer });
            } catch {
                if (!cancelled) setPayOfferId(null);
            }
        })();
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [payOfferId, user]);

    // Buy Now skips the cart and opens the payment modal directly, so it runs
    // the same geo, auth, and buyer-profile (address + phone) gates as cart
    // checkout itself. Callable two ways: from a ListingDetails "Buy Now" (no
    // arg — reads selectedListing so the post-sign-in resume can re-invoke it
    // while the listing modal is still open behind the auth gate), or from a
    // marketplace grid tile (listing passed in, so it survives the auth resume
    // even though no ListingDetails modal is open).
    const handleBuyNow = async (listingArg?: MarketplaceListing, quantity = 1) => {
        const listing = listingArg ?? selectedListing;
        if (!listing) return;
        if (!(await ensureCanPurchase('buy_now', Array.from({ length: Math.max(1, quantity) }, () => ({
            id: listing.id,
            cardId: listing.card_id,
            card: listing.card_data,
            price: listing.price,
            is_graded: listing.is_graded,
        }))))) return;
        if (!requireAuth(t('authGate.purchase') || 'Sign in to complete your purchase', { type: 'buyNow', listing: listingArg, quantity }, 'signup')) return;
        if (!(await ensureBuyerProfileComplete({ type: 'buyNow', listing, quantity }))) return;
        // One cart line per unit — each is its own listing row, so checkout's
        // per-row reservation is untouched (lib/listingSiblings.ts).
        const buyNowItems: CartItem[] = pickSiblingIds(listing, Math.max(1, quantity)).map((id) => ({
            id,
            cardId: listing.card_id,
            card: listing.card_data,
            price: listing.price, // Store base price for now
            sellerId: listing.seller_id,
            sellerName: listing.seller?.display_name || 'Unknown',
            condition: listing.condition
        }));

        // The shop's minimum order (lib/minOrder.ts). Buy Now pays for this
        // listing alone, so below the minimum it cannot go through. Put the
        // card in the cart instead and take the buyer to the seller's shop,
        // where adding more fixes it; the shop header shows how much is still
        // missing (SellerProfile) and the toast says why they moved. The
        // shortfall counts what the cart already holds from this shop, so a
        // second card from the same seller can complete the order. Fail-soft:
        // the server gate has the final word.
        const minOrders = await fetchSellerMinOrders(createClient(), [listing.seller_id]);
        const minOrder = minOrders[listing.seller_id] ?? 0;
        const buyNowIds = new Set(buyNowItems.map((i) => i.id));
        const alreadyInCart = cart
            .filter((i) => i.sellerId === listing.seller_id && !buyNowIds.has(i.id))
            .reduce((sum, i) => sum + i.price, 0);
        const shortfall = minOrderShortfall(alreadyInCart + buyNowItems.reduce((sum, i) => sum + i.price, 0), minOrder);
        if (shortfall > 0) {
            handleAddToCartMany(buyNowItems, { openCart: false });
            showToast(minOrderMessage(isThai, minOrder, shortfall), 'info');
            await openSellerShop(listing.seller_id, listing.seller);
            return;
        }

        setCart(buyNowItems);
        setSelectedListing(null);
        setIsPaymentModalOpen(true);
    };

    // Shipping details saved from the in-checkout sheet — re-dispatch the
    // purchase that hit the gate. The handler re-runs every gate from the top
    // (geo, auth, profile — the profile one now passes) and opens the payment
    // modal with a fresh shipping estimate against the just-saved address.
    const handleAddressGateSaved = () => {
        const gate = addressGate;
        setAddressGate(null);
        if (!gate) return;
        if (gate.resume.type === 'checkout') {
            void handleCheckout(undefined, gate.resume.sellerId);
        } else if (gate.resume.type === 'buyNow') {
            void handleBuyNow(gate.resume.listing, gate.resume.quantity);
        } else {
            void handlePayOffer({ offer: gate.resume.offer });
        }
    };

    // OBO "Make an offer" from a marketplace grid tile: open the offer modal for
    // the tapped listing. The grid only surfaces this button to a signed-in
    // buyer who isn't the seller, but guard auth anyway (a guest session slips
    // through the id check). The OfferModal POSTs to /api/offers, which is the
    // server-side authority on the min-floor / anti-abuse rules.
    const handleMakeOfferListing = (listing: MarketplaceListing) => {
        if (!requireAuth(t('authGate.offer') || 'Sign in to make an offer')) return;
        setOfferListing(listing);
    };

    // Resume the action that opened the auth gate once a real session lands.
    // Vault adds additionally wait for the post-sign-in collections load —
    // dispatching into a still-empty collections list would create a duplicate
    // "Main Vault" next to the one the signup trigger just made. The 10-minute
    // cap discards stale intents so a much-later organic sign-in can't replay
    // a forgotten tap.
    useEffect(() => {
        const pending = pendingAuthActionRef.current;
        if (!pending || !user || user.provider === 'guest') return;
        if (Date.now() - pending.at > 10 * 60_000) {
            pendingAuthActionRef.current = null;
            return;
        }
        if (pending.type === 'vault' && (collectionsLoading || customCollections.length === 0)) return;
        pendingAuthActionRef.current = null;
        setAuthGateMessage(null);
        if (pending.type === 'wishlist') {
            void handleToggleWishlist(pending.card);
        } else if (pending.type === 'vault') {
            void handleAddToCollection(pending.card, pending.collectionId);
        } else if (pending.type === 'checkout') {
            // The signed-out cart lived only in memory and the per-user cart
            // hydration effect just replaced it — merge the items back in
            // before re-running the checkout gates.
            setCart(prev => {
                const merged = [...prev];
                for (const item of pending.items) {
                    if (!merged.some(i => i.id === item.id)) merged.push(item);
                }
                return merged;
            });
            void handleCheckout(undefined, pending.sellerId);
        } else if (pending.type === 'buyNow') {
            void handleBuyNow(pending.listing, pending.quantity);
        }
        // Handlers are re-created every render and the pending ref is one-shot,
        // so only the wake-up-relevant deps are listed.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [user, collectionsLoading, customCollections]);

    // Open an offer's underlying card in the shared CardDetails overlay. It's a
    // sibling of <main> (z-50) while the Offers panel lives inside <main>'s own
    // stacking context, so the card paints on top and closing it (tap X or the
    // hardware back button) drops the user right back on the Offers list — no
    // panel teardown/rebuild needed. normalizeCard hardens the stored snapshot
    // (and backfills the id from card_id) so the detail view can't crash on a
    // sparse row.
    const handleViewOfferListing = (offer: Offer) => {
        const snapshot = offer.listing?.card_data;
        if (!snapshot) {
            showToast(t('offer.payUnavailable') || 'This listing is no longer available.', 'error');
            return;
        }
        setSelectedCard(normalizeCard(snapshot, offer.listing?.card_id));
    };

    // Post-payment cleanup. The order creation + Stripe charge already happened
    // inside PaymentModal; this just resets UI state and refreshes local data.
    // (Earlier versions of this handler re-POSTed to /api/orders/checkout — that
    // was leftover from before the modal owned that step, and would have
    // created duplicate orders on top of the ones the modal already inserted.)
    const handlePaymentSuccess = async (_details: {
        paymentMethod: string;
        paymentId: string;
        transferGroup?: string;
        orderId?: string;
        processing?: boolean;
    }) => {
        if (!user) return;

        setIsPaymentModalOpen(false);
        // Clear only what was actually paid for. A per-seller checkout out of a
        // mixed cart leaves the other seller's items exactly where the buyer
        // left them — emptying the whole cart here would silently discard cards
        // they never bought and never removed.
        setCart((prev) => (checkoutSellerId ? prev.filter((i) => i.sellerId !== checkoutSellerId) : []));
        setCheckoutSellerId(null);
        // An offer purchase clears that offer from the actionable count, so drop
        // the badge cache instead of letting it sit stale for its TTL.
        if (acceptedOfferId) notifyOffersChanged();
        setAcceptedOfferId(null);

        // Refresh local state aggressively to hide sold items and show new vault items
        fetchGlobalListings();
        refreshCollections();

        // Land on the order, not back on the marketplace. A buyer who has just
        // paid — especially by PromptPay, where the charge settles after they
        // leave the modal — needs to see status, a ship-by date and where
        // tracking will appear. Dropping them on the grid with a toast gave a
        // first-time buyer no evidence their money did anything.
        //
        // ?confirming=1 for the PromptPay case: the order is still
        // pending_payment for a few seconds while the webhook lands, and
        // "Awaiting payment" would read as failure to someone whose banking app
        // just said success.
        if (_details.orderId) {
            const q = _details.processing ? '?confirming=1' : '';
            // Full navigation, not a router push: /orders/<id> is a server page
            // outside this shell, and it must render with the session cookie.
            window.location.assign(`/orders/${_details.orderId}${q}`);
            return;
        }
        showToast(t('toast.paymentSuccess'), 'success');
    };

    const handleScanCard = async () => {
        setIsWebScannerOpen(true);
    };

    // Fall back to manual marketplace search when the scan flow can't resolve a
    // single card. Pre-fills the search bar with whatever hint we do have.
    const redirectScanToSearch = (term: string, toastMessage: string) => {
        showToast(toastMessage, 'error');
        setActiveTab('marketplace');
        setSearchRequest({ term, timestamp: Date.now() });
    };

    const handleWebLiveScanMatch = async (scanData: any) => {
        setIsWebScannerOpen(false);
        setIsAiLoading(true);
        try {
            console.log('[Scan] Received match from WebLiveScanner:', scanData);

            if (scanData?.scanId) {
                lastScanRef.current = {
                    scanId: scanData.scanId,
                    cardIds: Array.isArray(scanData?.matches) ? scanData.matches.map((c: Card) => c.id) : [],
                    at: Date.now(),
                };
            }

            // Fast path: the server already resolved pHash matches to full Card[].
            // Skip the metadata search entirely when we have direct hits.
            if (Array.isArray(scanData?.matches) && scanData.matches.length > 0) {
                console.log(`[Scan] pHash path: ${scanData.matches.length} candidates (top distance ${scanData.matchDistance})`);
                const phashMatches: Card[] = scanData.matches;
                if (phashMatches.length === 1 || (scanData.matchDistance ?? 99) <= 4) {
                    setSelectedCard(phashMatches[0]);
                } else {
                    setScanCandidates(phashMatches);
                }
                return;
            }

            if (!scanData || !scanData.primary?.name) {
                sendScanFeedback(scanData?.scanId, 'rejected');
                redirectScanToSearch('', t('scan.notIdentified'));
                return;
            }

            // Step 2: Search database for matches
            // Use setHint (Set Code) if available as it's more accurate than Set Name
            const setIdentifier = scanData.primary.setHint || scanData.primary.set;
            const detectedLanguage = scanData.primary.language;
            // Detected game scopes the fallback DB search to the right catalog slice.
            // Defaults to 'pokemon' so behaviour is unchanged when the game is unknown.
            const detectedGame = scanData.primary.game || 'pokemon';

            console.log(`[Scan] Searching DB for: ${scanData.primary.name} / ${setIdentifier} / #${scanData.primary.number} (game: ${detectedGame})`);
            if (detectedLanguage) console.log(`[Scan] Detected Language: ${detectedLanguage}`);

            let matches = await pokemonService.findCardByMetadata(
                scanData.primary.name,
                setIdentifier,
                scanData.primary.number,
                detectedLanguage,
                detectedGame
            );
            console.log(`[Scan] Metadata search returned ${matches.length} matches`);

            // Step 3: If no exact matches, try a broader name-only search
            if (matches.length === 0) {
                console.log('[Scan] No metadata match, trying name-only search...');
                matches = await pokemonService.searchCards(
                    scanData.primary.name,
                    false, // useAiResolution
                    detectedLanguage as 'en' | 'jp' | 'th', // Pass language hint to search
                    detectedGame // Scope to the detected game
                );
                console.log(`[Scan] Name search returned ${matches.length} matches`);
            }

            // Step 4: Handle results
            if (matches.length === 1) {
                setSelectedCard(matches[0]);
                maybePromptSellAfterScan(matches[0]);
            } else if (matches.length > 1) {
                setScanCandidates(matches);
            } else {
                // AI saw a card but the DB doesn't have it — drop the user into
                // manual search with the detected name pre-filled.
                sendScanFeedback(scanData?.scanId, 'rejected');
                redirectScanToSearch(
                    scanData.primary.name,
                    t('scan.notInDatabase').replace('{name}', scanData.primary.name)
                );
            }
        } catch (error: any) {
            // Check for user cancellation (Capacitor camera cancel or file input cancel)
            const msg = error?.message || String(error) || '';
            if (msg.includes('cancel') || msg.includes('Cancel') || msg.includes('dismissed') || error === 'No file selected') {
                // User cancelled — silently ignore
                console.log('[Scan] User cancelled camera');
            } else {
                console.error('[Scan] Error:', error);
                // The raw error stays in the console line above; the buyer gets a
                // sentence in their own language, not a stack-trace fragment.
                redirectScanToSearch('', t('scan.failed'));
            }
        } finally {
            setIsAiLoading(false);
        }
    };

    // Listing State (New)
    const [listingTarget, setListingTarget] = useState<{ colId: string, item: UserCollectionItem, card: Card } | null>(null);

    // A listing tap that hit the shipping-profile gate. Without this the user
    // was sent to the Profile tab and the card they were selling was simply
    // forgotten — they had to find it in the vault again and start over, which
    // is the same dead end the auth gate's pendingAuthActionRef exists to
    // prevent. Same shape and same 10-minute staleness cap, for the same
    // reason: a much-later profile edit must not resurrect a forgotten tap.
    const pendingListingRef = useRef<{ colId: string; item: UserCollectionItem; card: Card; at: number } | null>(null);

    // "Sell it for ~฿X?" after a scan confirm or a vault add. Holds the card
    // only; the vault item is resolved at tap time, because the collections
    // state has not settled when this is set.
    const [sellPrompt, setSellPrompt] = useState<Card | null>(null);

    /**
     * Queue the sell sheet for a card a scan just confirmed.
     *
     * Only for cards ALREADY in the vault. A scan of something new ends in a
     * vault add, and that path raises the sheet itself — firing here too would
     * show it twice for one scan. This covers the case a vault add can never
     * reach: scanning a card you already own, which is exactly what someone
     * does when they are working through a pile deciding what to sell.
     */
    const maybePromptSellAfterScan = (card: Card) => {
        if (suggestedSellPrice(card.marketPrice) <= 0) return;
        const owned = customCollections.some((c) =>
            c.items.some((i) => i.cardId === card.id && !i.isListing),
        );
        if (owned) setSellPrompt(card);
    };

    // Click-time gate on listing creation. We check the seller's shipping
    // fields before opening ListingForm so they don't fill out price /
    // condition / photos only to be rejected at submit. The same check is
    // mirrored in services/marketplaceService.createListing (real write
    // path) and /api/listings POST (defense in depth).
    const handleStartListing = async (colId: string, item: UserCollectionItem, card: Card) => {
        if (!requireAuth(t('authGate.list') || 'Sign in to list cards for sale')) return;
        if (!user) return; // type narrowing — requireAuth guarantees a signed-in user
        try {
            const supabase = createClient();
            const { data: profile, error } = await supabase
                .from('profiles')
                .select(SELLER_REQUIRED_PROFILE_FIELDS.join(','))
                .eq('id', user.id)
                .single<Record<string, string | boolean | null>>();
            if (error) throw error;
            const completeness = checkSellerProfileComplete(profile);
            if (!completeness.complete) {
                // Draft-first: missing ONLY the Stripe fields is no longer a
                // block — the form opens and the listing saves as a draft
                // that goes live when onboarding completes. Missing shipping
                // fields still block: Flash needs them and they're filled
                // in-app in seconds.
                if (!isStripeOnlyIncomplete(completeness.missing)) {
                    // Stash the card so finishing the profile drops the user
                    // back into the listing form for THIS card, instead of
                    // leaving them on Profile with nothing to show for it.
                    pendingListingRef.current = { colId, item, card, at: Date.now() };
                    showToast(t('profile.incompleteSeller'), 'error');
                    setActiveTab('profile');
                    return;
                }
            }
        } catch (err) {
            // Don't block listing on a transient profile-read failure —
            // marketplaceService.createListing will re-check on submit.
            console.warn('[Listing gate] Profile completeness check failed, falling through:', err);
        }
        pendingListingRef.current = null;
        setListingTarget({ colId, item, card });
        // The form renders inside the Vault tab, so a listing started from a
        // card detail or the post-scan sheet has to land there to be seen.
        setActiveTab('vault');
    };

    /**
     * Start listing a card the user owns, without the caller having to know
     * which collection it sits in. Used by the "Sell for ~฿X" strip and the
     * post-scan sheet, where all we have is the card.
     *
     * Prefers an unlisted copy: someone with two of a card who already listed
     * one wants to list the other, not to re-open the live listing.
     */
    const startListingForCard = async (card: Card): Promise<boolean> => {
        for (const col of customCollections) {
            const item = col.items.find((i) => i.cardId === card.id && !i.isListing);
            if (item) {
                await handleStartListing(col.id, item, card);
                return true;
            }
        }
        return false;
    };

    // Resume a listing that was interrupted by the profile-completion detour,
    // once the user leaves the Profile tab. Re-reads the profile rather than
    // trusting that they finished: if the fields are still missing they simply
    // did not complete it, and the pending intent is dropped rather than
    // bouncing them back to Profile in a loop.
    const prevTabForListingRef = useRef(activeTab);
    useEffect(() => {
        const leftProfile = prevTabForListingRef.current === 'profile' && activeTab !== 'profile';
        prevTabForListingRef.current = activeTab;
        const pending = pendingListingRef.current;
        if (!leftProfile || !pending || !user) return;
        if (Date.now() - pending.at > 10 * 60_000) {
            pendingListingRef.current = null;
            return;
        }
        let cancelled = false;
        (async () => {
            try {
                const supabase = createClient();
                const { data: profile } = await supabase
                    .from('profiles')
                    .select(SELLER_REQUIRED_PROFILE_FIELDS.join(','))
                    .eq('id', user.id)
                    .single<Record<string, string | boolean | null>>();
                const completeness = checkSellerProfileComplete(profile);
                if (cancelled) return;
                if (completeness.complete || isStripeOnlyIncomplete(completeness.missing)) {
                    pendingListingRef.current = null;
                    setListingTarget({ colId: pending.colId, item: pending.item, card: pending.card });
                    setActiveTab('vault');
                } else {
                    pendingListingRef.current = null;
                }
            } catch {
                pendingListingRef.current = null;
            }
        })();
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeTab, user]);

    // Global Active Listings state powered by Supabase
    const [activeListings, setActiveListings] = useState<MarketplaceListing[]>([]);

    const fetchGlobalListings = async () => {
        try {
            // Limit to 50 — used only for the Explore price overlay.
            // Marketplace manages its own server-side paginated fetch.
            const listings = await marketplaceService.getActiveListings({ limit: 50 });
            setActiveListings(listings);
        } catch (error) {
            console.error('Failed to fetch global listings:', error);
        }
    };

    // Initial fetch + Realtime subscription for live marketplace updates.
    // The realtime channel fires once per listing INSERT/UPDATE/DELETE; with
    // burst activity that's a refetch per row, which thrashes the network and
    // re-renders the whole overlay. Trailing-edge debounce coalesces a burst
    // into one refetch ~1.5s after the last event.
    useEffect(() => {
        fetchGlobalListings();

        const supabase = createClient();
        let refetchTimer: ReturnType<typeof setTimeout> | null = null;
        const scheduleRefetch = () => {
            if (refetchTimer) clearTimeout(refetchTimer);
            refetchTimer = setTimeout(() => {
                refetchTimer = null;
                fetchGlobalListings();
            }, 1500);
        };

        const channel = supabase
            .channel('listings-realtime')
            .on(
                'postgres_changes',
                { event: '*', schema: 'public', table: 'listings' },
                scheduleRefetch,
            )
            .subscribe();

        return () => {
            if (refetchTimer) clearTimeout(refetchTimer);
            supabase.removeChannel(channel);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Deep link from desktop card URLs: middleware redirects phones hitting
    // /card/<id> to /?card=<id>. Open that card's detail view, then strip the
    // param (preserving any other query params and the hash — OAuth callbacks
    // ride in the hash) so refresh doesn't re-trigger it.
    useEffect(() => {
        const params = new URLSearchParams(window.location.search);
        const cardId = params.get('card');
        if (!cardId) return;

        params.delete('card');
        const rest = params.toString();
        window.history.replaceState(
            null,
            '',
            `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`
        );

        (async () => {
            try {
                const supabase = createClient();
                const { data } = await supabase
                    .from('pokemon_cards')
                    .select('id, name, english_name, set_id, number, rarity, image_small, image_large, language, raw_data->tcgplayer, pokemon_sets(name, printed_total, total), market_values(condition, language, market_avg, currency, last_updated)')
                    .eq('id', cardId)
                    .maybeSingle();
                if (data) setSelectedCard(mapSupabaseCardToInternal(data));
            } catch (err) {
                // A bad/stale link should never break the app — land on the
                // marketplace as before.
                console.warn('[DeepLink] Could not open card', cardId, err);
            }
        })();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    /**
     * List several vault cards in one pass (see components/BulkListSheet.tsx).
     *
     * Sequential, not Promise.all: createListing re-reads the seller profile on
     * every call and a 50-wide burst would be 50 simultaneous profile reads
     * plus 50 inserts, which is how a bulk action turns into a rate limit.
     * Partial success is reported honestly rather than rolled back — a seller
     * who got 47 of 50 listed wants the 47.
     */
    const handleBulkListCards = async (
        rows: { colId: string; item: UserCollectionItem; card: Card; price: number }[],
        opts: { condition: CardCondition; useCatalogArt: boolean },
    ) => {
        let created = 0;
        let drafts = 0;
        let needPhotos = 0;
        for (const row of rows) {
            // Bulk listings carry no photos, so each row must be one the
            // catalog image may stand in for (lib/listingPhotoPolicy.ts). The
            // sheet filters these out; this is the write path, and until
            // 2026-10-21 it listed whatever the sheet handed it — 18 photo-less
            // Charizards at up to ฿220k in one tap. A graded vault copy is
            // skipped too: it needs slab photos, and listing it here would
            // publish it as a raw card.
            if (!opts.useCatalogArt || !catalogArtAllowed(row.price, opts.condition, row.item.isGraded)) {
                needPhotos++;
                continue;
            }
            try {
                const listing = await marketplaceService.createListing({
                    cardId: row.card.id,
                    cardData: row.card,
                    price: row.price,
                    condition: opts.condition,
                    // Catalog art means no uploaded photos; the tile falls back
                    // to card_data.images on its own.
                    acceptsOffers: false,
                });
                if (listing?.status === 'draft') drafts++;
                created++;
                await updateCollectionItem(row.colId, row.item.id, {
                    isListing: true,
                    listingPrice: row.price,
                    listingStatus: listing?.status === 'draft' ? 'draft' : listing?.status === 'paused' ? 'paused' : 'active',
                });
            } catch (error) {
                if (error instanceof ListingPhotosRequiredError) needPhotos++;
                console.error('[BulkList] failed for', row.card.id, error);
            }
        }
        await fetchGlobalListings();
        if (created === 0) {
            showToast(needPhotos > 0 ? t('listingPhotos.photosRequired') : t('paymentFlow.listingFailed'), 'error');
        } else if (drafts > 0) {
            showToast(`${created}/${rows.length} · ${t('paymentFlow.listingDraftSaved')}`, 'success');
        } else {
            showToast(`${created}/${rows.length} · ${t('paymentFlow.listingPublished')}`, 'success');
        }
    };

    const handlePublishListing = async (listingData: any) => {
        if (!listingTarget) return;
        const target = listingTarget;

        // 1. Create true database listing (may come back as a draft when
        //    Stripe onboarding isn't finished yet).
        //
        //    A failure here is THROWN back to ListingForm, which stays open
        //    and shows the reason inline with the price, condition and both
        //    photos intact. It used to be swallowed into a 3-second toast:
        //    the form then closed as if it had worked, the Vault switched to
        //    Active Listings where the card was missing, and the seller had
        //    to re-shoot both photos, which are camera-only (2026-11 audit).
        //    Desktop's handler has always rethrown.
        let created: Awaited<ReturnType<typeof marketplaceService.createListing>>;
        try {
            created = await marketplaceService.createListing({
                cardId: target.card.id,
                cardData: target.card,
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
        } catch (error) {
            if (error instanceof ProfileIncompleteError) {
                // Race against the click-time gate: profile became
                // incomplete between click and submit. Close the form,
                // route to Profile.
                setListingTarget(null);
                showToast(t('profile.incompleteSeller'), 'error');
                setActiveTab('profile');
                return;
            }
            if (error instanceof ListingPhotosRequiredError) {
                throw new Error(t('listingPhotos.photosRequired'));
            }
            console.error('Failed to publish listing:', error);
            throw new Error(t('paymentFlow.listingFailed'));
        }

        // The listing EXISTS from here on. Nothing below may report the publish
        // as failed: the form would stay open and a retry would list the card a
        // second time. A bookkeeping miss is logged and corrected on next load.
        const isDraft = created?.status === 'draft';
        // A listing created while the shop is paused comes back 'paused'
        // (the DB trigger holds it); the vault must not badge it as live.
        const isPaused = created?.status === 'paused';

        // 2. Refresh global marketplace listings
        await fetchGlobalListings();

        // 3. Update local collection item to reflect it is listed
        try {
            await updateCollectionItem(target.colId, target.item.id, {
                isListing: true,
                listingPrice: listingData.price,
                listingStatus: isDraft ? 'draft' : isPaused ? 'paused' : 'active',
                // condition: listingData.condition, (avoid overwriting base item stats if we only want the listing to hold them)
                // isGraded: listingData.is_graded,
            });
        } catch (error) {
            console.error('Listing published, but the vault item was not marked as listed:', error);
        }

        setListingTarget(null);
        if (isDraft) {
            showToast(
                t('paymentFlow.listingDraftSaved') ||
                    'Saved as a draft — finish your payout setup and it goes live automatically.',
                'success',
            );
        } else {
            showToast(t('paymentFlow.listingPublished') || 'Listing successfully published to the market!', 'success');
        }
    };

    // Quick price edit on an active listing — updates the existing listings
    // row in place (unlike the old "Edit Listing" flow, which re-ran the full
    // form and INSERTed a duplicate listing). Rethrows on failure so the
    // Vault keeps the inline editor open.
    const handleUpdateListingPrice = async (colId: string, item: UserCollectionItem, card: Card, price: number) => {
        try {
            const updated = await marketplaceService.updateListingPriceForCard(card.id, item.condition, price);
            if (!updated) {
                // Listing sold/cancelled while editing — re-derive Vault flags
                // so the stale card drops out of Active Listings.
                await refreshCollections();
                throw new Error('Listing no longer active');
            }

            // Explore's price overlay; the editor does not wait on it.
            void fetchGlobalListings();
            if (colId) {
                // listingPrice is derived from the listings table; merge locally
                // so the Vault reflects the new ask without a full reload.
                await updateCollectionItem(colId, item.id, { listingPrice: price });
            } else {
                // An item-less entry (see OrphanListing) has nothing local to
                // merge into; re-derive it from the DB.
                await refreshCollections();
            }
            showToast(t('vault.priceUpdated'), 'success');
        } catch (error) {
            console.error('Failed to update listing price:', error);
            // Raising a catalog-art listing to the photo threshold is refused
            // by the database; say so rather than "update failed".
            showToast(
                error instanceof ListingPhotosRequiredError ? t('listingPhotos.photosRequired') : t('vault.priceUpdateFailed'),
                'error',
            );
            throw error;
        }
    };

    // Copies on the market for one Vault listing entry (the Quantity control).
    // The rows themselves change (createListing's N-rows model), so the Vault
    // re-derives its entries from the DB afterwards instead of patching a count.
    const handleUpdateListingUnits = async (_colId: string, item: UserCollectionItem, card: Card, units: number) => {
        try {
            const result = await marketplaceService.setListingUnitsForCard(card.id, item.condition, units);
            if (result === null) {
                // Sold/cancelled while editing — re-derive so the stale entry drops out.
                await refreshCollections();
                throw new Error('Listing no longer active');
            }
            void fetchGlobalListings();
            await refreshCollections();
            showToast(t('vault.quantityUpdated'), 'success');
        } catch (error) {
            console.error('Failed to update listing quantity:', error);
            showToast(
                error instanceof ListingPhotosRequiredError ? t('listingPhotos.photosRequired') : t('vault.quantityUpdateFailed'),
                'error',
            );
            throw error;
        }
    };

    // Inverse of handlePublishListing. The Vault "Live on Market" flag is
    // derived from the DB `listings` table (see useUserCollections), so the
    // real removal is cancelling that listing — flipping a local flag alone
    // would reappear on the next reload.
    //
    // The entry leaves the screen the moment the seller confirms and the
    // cancel runs behind it (removeListedGroup puts the entry back if the
    // cancel fails, then re-derives the Vault from the DB on its own). It used
    // to stay on screen, with nothing to say the tap had registered, until the
    // cancel, a marketplace refetch and a full vault reload had each finished
    // in turn: about eleven round trips on a phone.
    const handleRemoveListing = async (_colId: string, item: UserCollectionItem, card: Card) => {
        try {
            // No live listing matched (already removed/sold) resolves like a
            // removal: the entry was stale, and the reload confirms it.
            await removeListedGroup(
                item.listedGroupKey ?? `${item.cardId}|${item.condition}`,
                () => marketplaceService.cancelListingForCard(card.id, item.condition),
            );

            // Explore's price overlay. Not awaited: nothing here depends on it.
            void fetchGlobalListings();

            showToast(t('paymentFlow.listingRemoved') || 'Listing removed from the market.', 'success');
        } catch (error) {
            console.error('Failed to remove listing:', error);
            showToast(t('paymentFlow.listingRemoveFailed') || 'Failed to remove listing. Please try again.', 'error');
        }
    };

    // Global Back Button Handling
    // Tracks whether the Profile tab has a slide-in sub-panel open (Edit
    // Profile, Settings, Track Orders, etc.). A plain ref rather than React
    // state so updating it from Profile doesn't re-render this shell, and so
    // the back-button listener reads the current value without a stale closure.
    const profilePanelOpenRef = useRef(false);

    // State Refs for Back Button Listener (Prevents stale closures)
    const stateRef = useRef({
        isPaymentModalOpen,
        isCartOpen,
        selectedCard,
        selectedListing,
        buylistCard,
        activeTab,
        // True while the Marketplace is showing BECAUSE the user picked it in
        // the Shop chooser — the state the back button must step out of.
        marketplaceFromChooser: hasShopHub && shopChooserDismissed,
    });

    // Update refs whenever state changes
    useEffect(() => {
        stateRef.current = {
            isPaymentModalOpen,
            isCartOpen,
            selectedCard,
            selectedListing,
            buylistCard,
            activeTab,
            marketplaceFromChooser: hasShopHub && shopChooserDismissed,
        };
    }, [isPaymentModalOpen, isCartOpen, selectedCard, selectedListing, buylistCard, activeTab, hasShopHub, shopChooserDismissed]);

    // Global Back Button Handling & Deep Links
    useEffect(() => {
        let backListener: any;
        let appUrlListener: any;

        const setupListeners = async () => {
            const { App } = await import('@capacitor/app');

            // 1. Back Button
            backListener = await App.addListener('backButton', () => {
                const state = stateRef.current;

                // Layer 0: an open chat (a body-portaled overlay) closes first.
                // dispatchEvent returns false when ChatOverlay consumed it.
                if (!window.dispatchEvent(new CustomEvent(CHAT_BACK_EVENT, { cancelable: true }))) return;

                // Layer 1: Modals & Overlays
                if (state.isPaymentModalOpen) {
                    setIsPaymentModalOpen(false);
                    return;
                }
                if (state.isCartOpen) {
                    setIsCartOpen(false);
                    return;
                }
                if (state.selectedCard) {
                    setSelectedCard(null);
                    return;
                }
                if (state.selectedListing) {
                    setSelectedListing(null);
                    return;
                }
                if (state.buylistCard) {
                    setBuylistCard(null);
                    return;
                }

                // Layer 1.5: Profile sub-panels. When a slide-in panel is open
                // (Edit Profile, Settings, Track Orders, etc.) close it instead
                // of falling through to the tab-switch fallback below, which
                // would otherwise drop the user on the Explore (card database)
                // screen. Profile listens for this event to close its panel.
                if (profilePanelOpenRef.current) {
                    window.dispatchEvent(new Event('profile-panel-back'));
                    return;
                }

                // Layer 2: Vault internal navigation. Vault owns its sub-view
                // stack (folders → collections/sets → card overlay), so offer
                // it the press as a cancelable event: it preventDefault()s
                // when it stepped back internally, and leaves the event
                // untouched at its root so the tab fallback below runs.
                // (dispatchEvent returns false when the event was canceled.)
                if (state.activeTab === 'vault') {
                    const unconsumed = window.dispatchEvent(new CustomEvent('vault-back', { cancelable: true }));
                    if (!unconsumed) return;
                }

                // Layer 2.5: Shop chooser. The Marketplace opened from the
                // Live-vs-Marketplace fork is one step deep, so back returns to
                // that fork rather than dropping the user on Explore. Delegated
                // to history (popstate owns the restore) so the entry pushed on
                // the way in is consumed too — direct restore only when the
                // push never happened.
                // Layer 2.4: a shop page goes back to wherever it was opened from.
                if (state.activeTab === 'seller_profile') {
                    setActiveTab(sellerReturnTabRef.current);
                    return;
                }

                if (state.activeTab === 'marketplace' && state.marketplaceFromChooser) {
                    if (shopHistoryRef.current) {
                        window.history.back();
                    } else {
                        setShopChooserDismissed(false);
                    }
                    return;
                }

                // Layer 3: Navigation History / Root
                if (state.activeTab !== 'explore') {
                    setActiveTab('explore');
                } else {
                    App.minimizeApp();
                }
            });

            // 2. Deep Links (Custom Scheme Auth)
            appUrlListener = await App.addListener('appUrlOpen', async (data) => {
                // Path only: the query and fragment of an auth link carry
                // one-time tokens, which must not reach the device log.
                console.log('[DeepLink] App opened with URL:', data.url.split(/[?#]/)[0]);

                try {
                    const { Browser } = await import('@capacitor/browser');
                    await Browser.close();
                } catch (e) {
                    console.error('Browser close ignored or failed', e);
                }

                // Email-verification App Link. Android intercepts ALL
                // cardstreet.app URLs, so the /auth/confirm link from the
                // Supabase email templates opens the app instead of a browser
                // tab. A deep-link open IS the user's click (mail scanners
                // fetch URLs but never fire Android intents), so verify
                // immediately rather than showing the web page's button.
                //
                // Except when someone is already signed in. Any app or page
                // can fire this link at us, and redeeming it would replace
                // the current account with whichever one the link belongs to
                // (lib/authLinkGuard.ts). In that case hand over to the web
                // page, where the swap takes a deliberate press on a screen
                // that says so.
                try {
                    const appLink = new URL(data.url);
                    if (appLink.pathname === '/auth/confirm' && isOwnHttpsLink(appLink)) {
                        const tokenHash = appLink.searchParams.get('token_hash');
                        const otpType = appLink.searchParams.get('type') || 'email';
                        if (tokenHash) {
                            const supabase = createClient();
                            const { data: { session: currentSession } } = await supabase.auth.getSession();
                            if (currentSession) {
                                window.location.href = `/auth/confirm${appLink.search}`;
                                return;
                            }
                            const { error: verifyErr } = await supabase.auth.verifyOtp({
                                type: otpType as 'email' | 'signup' | 'recovery' | 'invite' | 'magiclink' | 'email_change',
                                token_hash: tokenHash,
                            });
                            if (verifyErr) {
                                console.error('[DeepLink] Email verification failed:', verifyErr);
                                showToast(t('toast.authLinkUsed'), 'error');
                            } else if (otpType === 'recovery') {
                                window.location.href = '/reset-password';
                            } else {
                                // Session is set; onAuthStateChange updates the UI.
                                showToast(t('toast.emailConfirmed'), 'success');
                            }
                            return;
                        }
                    }
                } catch { /* not a parseable URL — fall through */ }

                // Live-breaks App Link. Android intercepts ALL cardstreet.app
                // URLs, so scanning the table-cam QR (or tapping a shared show
                // link) opens the home shell and would drop the path. Navigate
                // the WebView to the real /live/* page, KEEPING the fragment —
                // the table-cam LiveKit token rides the #hash and must survive
                // (it never leaves the device; fragments aren't sent to servers).
                try {
                    const appLink = new URL(data.url);
                    if (appLink.protocol.startsWith('http') && appLink.pathname.startsWith('/live/')) {
                        // The table cam is included: the WebView CAN grant
                        // getUserMedia (the binary carries CAMERA), and the cam
                        // page itself falls back to a browser handoff if capture
                        // ever fails — so a scan stays in-app instead of bouncing.
                        window.location.href = appLink.pathname + appLink.search + appLink.hash;
                        return;
                    }
                } catch { /* not a parseable URL — fall through */ }

                // Card page App Link (cardstreet.app/card/<id>): the wishlist
                // alert email's button and any shared card link. Android
                // intercepts all cardstreet.app URLs, so the tap opened the app
                // here and, with no branch, dropped the path: the user landed
                // wherever the shell last sat (the Vault, after a wishlist
                // alert) with no card open. The web middleware turns /card/<id>
                // into the ?card= deep link for phones; do the same here, so
                // the mount-time handler fetches the card and opens its detail
                // view with the listings.
                try {
                    const appLink = new URL(data.url);
                    const cardMatch = appLink.pathname.match(/^\/(?:en\/|th\/)?card\/([^/]+)\/?$/i);
                    if (appLink.protocol.startsWith('http') && cardMatch) {
                        window.location.href = `/?card=${encodeURIComponent(decodeURIComponent(cardMatch[1]))}`;
                        return;
                    }
                } catch { /* not a parseable URL — fall through */ }

                // Public web pages (the breaker landing, FAQ, policies, game
                // landings, the trade QR target). Same problem as /live/ above:
                // Android intercepts ALL cardstreet.app URLs, so a shared link
                // opens the app, and with no branch here the path is dropped and
                // the user silently lands on home. Navigate the WebView to the
                // real page — the allowlist in lib/nativeWebPaths.ts is what
                // keeps this from stranding anyone on a non-page.
                try {
                    const appLink = new URL(data.url);
                    if (appLink.protocol.startsWith('http') && isNativeWebPath(appLink.pathname)) {
                        window.location.href = appLink.pathname + appLink.search + appLink.hash;
                        return;
                    }
                } catch { /* not a parseable URL — fall through */ }

                // Accepted-offer pay link (cardstreet.app/pay/<offerId>) — the
                // "Pay now" button in the offer-accepted email and the link
                // sellers share on LINE. Android opens the app here instead of
                // running the /pay route's redirect, so with no branch the path
                // was dropped and the buyer landed on home. Feed the same pay
                // flow the web landing uses for /?payOffer=<id>.
                try {
                    const appLink = new URL(data.url);
                    const payMatch = appLink.pathname.match(/^\/pay\/([0-9a-f-]{36})\/?$/i);
                    if (appLink.protocol.startsWith('http') && payMatch) {
                        setPayOfferId(payMatch[1]);
                        setActiveTab('profile');
                        try { sessionStorage.setItem('cs_open_offers', '1'); } catch { /* opens Profile root instead */ }
                        return;
                    }
                } catch { /* not a parseable URL — fall through */ }

                // Offer-email CTA App Link (cardstreet.app/?view=offers). Android
                // intercepts all cardstreet.app URLs, so tapping the email button
                // opens the app here. A deep-link open IS the user's tap, so
                // navigate straight into the Offers panel (same flag Profile reads
                // on mount as the web /?view=offers landing).
                try {
                    const appLink = new URL(data.url);
                    if (appLink.searchParams.get('view') === 'offers') {
                        try { sessionStorage.setItem('cs_open_offers', '1'); } catch { /* opens Profile root instead */ }
                        setActiveTab('profile');
                        return;
                    }
                    // First-listing activation email CTA (cardstreet.app/
                    // ?view=vault): straight into the Vault.
                    if (appLink.searchParams.get('view') === 'vault') {
                        setActiveTab('vault');
                        return;
                    }
                    // Chat email CTA (cardstreet.app/?tab=messages&thread=<id>):
                    // the App Link skips the web ?tab= landing, so hand the
                    // thread to Profile here. Flag for a Profile that mounts on
                    // the tab switch, event for one that is already mounted.
                    if (appLink.searchParams.get('tab') === 'messages') {
                        const chatThread = appLink.searchParams.get('thread');
                        try {
                            sessionStorage.setItem('cs_open_messages', '1');
                            if (chatThread) sessionStorage.setItem('cs_open_chat_thread', chatThread);
                        } catch { /* opens Profile root instead */ }
                        setActiveTab('profile');
                        window.dispatchEvent(new CustomEvent('cs-open-chat', { cancelable: true }));
                        return;
                    }
                } catch { /* not a parseable URL — fall through */ }

                // Order link App Link (cardstreet.app/orders/<id>) — the "View
                // your order" CTA in the first-sale, sold, label-ready and buyer
                // emails. Android intercepts all cardstreet.app URLs, so the tap
                // opened the app HERE and, with no branch, dropped the path:
                // sellers landed on home with no route to their label. Hand the
                // id to Profile, which resolves which side of the order this
                // user is on and opens Pending Shipments (seller, with the
                // Print Shipping Label button) or Track Orders (buyer). Flag
                // for a Profile that mounts on the tab switch, event for one
                // that is already mounted.
                try {
                    const appLink = new URL(data.url);
                    const orderMatch = appLink.pathname.match(/^\/(?:en\/|th\/)?orders\/([0-9a-f-]{36})\/?$/i);
                    if (appLink.protocol.startsWith('http') && orderMatch) {
                        try { sessionStorage.setItem('cs_focus_order', orderMatch[1]); } catch { /* opens Profile root instead */ }
                        setActiveTab('profile');
                        window.dispatchEvent(new CustomEvent('cs-open-order', { detail: orderMatch[1] }));
                        return;
                    }
                } catch { /* not a parseable URL — fall through */ }

                // Setup-nudge email CTA App Link (cardstreet.app/?stripe_connect=
                // refresh|complete). Android intercepts all cardstreet.app URLs,
                // so the email tap opens the app HERE — the web landing branch
                // never runs and no StripeConnectSection is mounted to hear an
                // event. Stash the resume intent for Profile (opens the payouts
                // panel) and StripeConnectSection (acts on the resume) to pick
                // up on mount, then switch tabs. https only — the cardstreet://
                // bounce from Stripe's own return flow is handled below.
                try {
                    const appLink = new URL(data.url);
                    const stripeConnect = appLink.searchParams.get('stripe_connect');
                    if (
                        appLink.protocol.startsWith('http') &&
                        (stripeConnect === 'refresh' || stripeConnect === 'complete')
                    ) {
                        try {
                            sessionStorage.setItem('cs_open_payouts', '1');
                            sessionStorage.setItem('cs_stripe_connect_resume', stripeConnect);
                        } catch { /* opens Profile root instead */ }
                        setActiveTab('profile');
                        return;
                    }
                } catch { /* not a parseable URL — fall through */ }

                // Handle native HTTP App Links and Custom Schemes
                if (data.url.includes('cardstreet://') || data.url.includes('/mobile-redirect')) {
                    // Parse URL parameters
                    // Capacitor URL might look like: cardstreet://login-callback#access_token=...&refresh_token=... (Implicit)
                    // Or if using PKCE flow with redirect: cardstreet://login-callback?code=...

                    try {
                        const url = new URL(data.url);

                        // Stripe Connect return bounce: /mobile-redirect →
                        // cardstreet://login-callback?stripe_connect=complete|refresh.
                        // No auth code involved — just notify the seller payouts
                        // panel to refresh its status (or resume an expired
                        // onboarding link). Handled before the auth parsing below.
                        const stripeConnect = url.searchParams.get('stripe_connect');
                        if (stripeConnect) {
                            console.log('[DeepLink] Stripe Connect return:', stripeConnect);
                            // Cold-start safety: if the app process died while
                            // the seller was in Stripe's browser flow, nothing
                            // is mounted to hear the event. Stash the same
                            // mount-time flags the email-CTA branch above uses;
                            // a still-mounted StripeConnectSection handles the
                            // event instead and clears the resume flag.
                            try {
                                sessionStorage.setItem('cs_open_payouts', '1');
                                sessionStorage.setItem('cs_stripe_connect_resume', stripeConnect);
                            } catch { /* event path only */ }
                            setActiveTab('profile');
                            window.dispatchEvent(
                                new CustomEvent('stripe-connect-return', { detail: stripeConnect })
                            );
                            return;
                        }

                        const code = url.searchParams.get('code');
                        const error = url.searchParams.get('error');
                        const errorDescription = url.searchParams.get('error_description');

                        if (error) {
                            console.error('[DeepLink] Auth Error:', error, errorDescription);
                            showToast(`${t('toast.authFailed')}: ${errorDescription || error}`, 'error');
                            return;
                        }

                        if (code) {
                            console.log('[DeepLink] Auth Code found, exchanging...');
                            const supabase = createClient();
                            const { data: sessionData, error: sessionError } = await supabase.auth.exchangeCodeForSession(code);

                            if (sessionError) {
                                console.error('[DeepLink] Exchange Failed:', sessionError);
                                showToast(`${t('toast.loginFailed')}: ${sessionError.message}`, 'error');
                            } else {
                                console.log('[DeepLink] Exchange Success for user:', sessionData?.user?.id);
                                // Session is set, UI will update via onAuthStateChange
                                showToast(t('toast.signedIn'), 'success');

                                // Native OAuth never touches /api/auth/callback: handleOAuthLogin
                                // sends Capacitor builds to /mobile-redirect, which bounces to the
                                // cardstreet:// deep link and lands here, so the exchange happens in
                                // the WebView. The signup instrumentation on that route therefore
                                // could not see the dominant signup path, and had to be repeated here.
                                //
                                // Age of created_at is the new-account test, as on the web route —
                                // last_sign_in_at is frozen at signup for most accounts.
                                try {
                                    const newUser = sessionData?.user;
                                    const createdAt = newUser?.created_at;
                                    const isNewAccount = createdAt
                                        ? Date.now() - new Date(createdAt).getTime() < 60_000
                                        : false;
                                    if (newUser && isNewAccount) {
                                        trackSignUp(signUpMethodFromProvider(newUser.app_metadata?.provider));
                                        const attribution = readAttributionCookie();
                                        // The user updating their OWN profile row, which the
                                        // "Users can update own profile" RLS policy permits — no
                                        // service-role round trip needed from the client.
                                        // Guarded on null so a later sign-in cannot restamp
                                        // first touch into last touch. A missing cookie records
                                        // the miss rather than nothing, matching the web callback.
                                        const { error: attrErr } = await supabase
                                            .from('profiles')
                                            .update({
                                                signup_attribution: attribution
                                                    ? withWriter(attribution, 'native')
                                                    : unknownAttribution('callback_nocookie', '/'),
                                            })
                                            .eq('id', newUser.id)
                                            .is('signup_attribution', null);
                                        if (attrErr) console.error('[DeepLink] attribution write failed:', attrErr.message);
                                    }
                                } catch (e) {
                                    // Analytics must never break a sign-in.
                                    console.error('[DeepLink] signup instrumentation failed:', e);
                                }
                            }
                        } else {
                            // Check for hash fragments (Implicit flow fallback)
                            if (data.url.includes('#')) {
                                const hash = data.url.split('#')[1];
                                const params = new URLSearchParams(hash);
                                const accessToken = params.get('access_token');
                                if (accessToken) {
                                    console.log('[DeepLink] Access Token found in hash (Implicit Flow)');
                                    const supabase = createClient();
                                    // A link carrying ready-made tokens must never
                                    // replace a signed-in account with a different
                                    // one (lib/authLinkGuard.ts). The same account
                                    // refreshing itself is fine; so is signing in
                                    // from signed-out.
                                    const { data: { session: currentSession } } = await supabase.auth.getSession();
                                    if (currentSession && currentSession.user.id !== jwtSubject(accessToken)) {
                                        console.warn('[DeepLink] Refused a token link for a different account');
                                        showToast(t('toast.signedInElsewhere'), 'error');
                                        return;
                                    }
                                    const { error: setSessionError } = await supabase.auth.setSession({
                                        access_token: accessToken,
                                        refresh_token: params.get('refresh_token') || '',
                                    });
                                    if (setSessionError) {
                                        console.error('[DeepLink] SetSession Failed:', setSessionError);
                                        showToast(`${t('toast.loginFailed')}: ${setSessionError.message}`, 'error');
                                    } else {
                                        showToast(t('toast.signedIn'), 'success');
                                    }
                                }
                            }
                        }
                    } catch (err) {
                        console.error('[DeepLink] Error parsing URL:', err);
                    }
                }
            });
        };
        setupListeners();

        // Check for Auth Errors (Web Redirect Fallback)
        const params = new URLSearchParams(window.location.search);
        const error = params.get('error');
        if (error === 'auth_failed') {
            const details = params.get('details');
            console.error("Auth Failed Redirect Detected:", details);
            showToast(`${t('toast.authFailed')}: ${details || t('toast.unknownError')}`, 'error');

            // Clean up URL
            const newUrl = window.location.protocol + "//" + window.location.host + window.location.pathname;
            window.history.replaceState({ path: newUrl }, '', newUrl);
        }

        return () => {
            if (backListener) backListener.remove();
            if (appUrlListener) appUrlListener.remove();
        };
    }, []); // Empty dependency array - relies on refs!

    return (
        <div className="bg-brand-darker h-[100dvh] w-full flex justify-center selection:bg-brand-cyan/30 overflow-hidden text-slate-200 font-sans"
            style={{
                paddingTop: 'var(--sat, env(safe-area-inset-top, 0px))',
                paddingBottom: 'var(--sab, env(safe-area-inset-bottom, 0px))',
                paddingLeft: 'env(safe-area-inset-left, 0px)',
                paddingRight: 'env(safe-area-inset-right, 0px)'
            }}>

            {/* Failed email-verification links land here with a #error hash
                that would otherwise be silently ignored. */}
            <AuthLinkErrorNotice />
            {/* Phone visitors arriving from a social link are offered the app
                (store picked by device); never shown inside the native shell. */}
            <GetAppPrompt />
            {/* Fires the GA4 sign_up event for OAuth accounts (see the
                cs_new_account marker set in /api/auth/callback). */}
            <SignupTracker />

            {/* Forced partner activation — blocks the app until a provisioned
                partner sets their real email, phone, and password. */}
            {user && partnerSetup && (
                <PartnerFinishSetup
                    shopName={partnerSetup.shopName}
                    onComplete={() => {
                        setPartnerSetup(null);
                        setUser(prev => (prev ? { ...prev, isPartner: true } : prev));
                    }}
                />
            )}

            {isWebScannerOpen && (
                <WebLiveScanner
                    onClose={() => setIsWebScannerOpen(false)}
                    onMatch={handleWebLiveScanMatch}
                    languageHint={settings.language === 'TH' ? 'th' : 'en'}
                    onScanFailed={(reason) => {
                        setIsWebScannerOpen(false);
                        const msg = reason === 'timeout'
                            ? t('scan.timeout')
                            : reason === 'network'
                                ? t('scan.network')
                                : t('scan.notIdentified');
                        redirectScanToSearch('', msg);
                    }}
                />
            )}

            <div className="w-full max-w-[480px] bg-brand-darker h-full flex flex-col relative border-x border-white/5 shadow-2xl overflow-hidden">

                {/* Background Gradients for depth (Now safely pushed below status bar) */}
                <div className="absolute top-[-10%] left-[-20%] w-[200px] h-[200px] bg-brand-cyan/10 rounded-full blur-[80px] pointer-events-none"></div>
                <div className="absolute bottom-[-10%] right-[-20%] w-[200px] h-[200px] bg-brand-red/10 rounded-full blur-[80px] pointer-events-none"></div>

                <main className="flex-1 flex flex-col z-10 w-full h-full relative overflow-hidden">
                    {/* Header */}
                    <header
                        className="w-full px-6 py-3 flex justify-between items-center z-50 shrink-0 bg-brand-darker border-b border-white/5"
                    >
                        <div className="flex items-center">
                            {/* Cardstreet Logo */}
                            <button
                                onClick={() => setActiveTab('marketplace')}
                                className="relative w-[54px] h-[54px] flex-shrink-0 hover:scale-105 transition-transform"
                            >
                                <Image
                                    src="/logo.png"
                                    alt="Cardstreet"
                                    width={54}
                                    height={54}
                                    priority
                                    className="w-full h-full object-contain"
                                />
                            </button>
                        </div>

                        <div className="flex gap-2">
                            <button
                                onClick={() => setIsCartOpen(true)}
                                className="w-9 h-9 flex items-center justify-center rounded-xl bg-white/5 hover:bg-white/10 relative transition-all"
                            >
                                <i className="fa-solid fa-cart-shopping text-slate-400"></i>
                                {cart.length > 0 && (
                                    <span className="absolute -top-1 -right-1 w-4 h-4 bg-brand-red text-white text-[9px] font-black rounded-full flex items-center justify-center border border-brand-darker">
                                        {cart.length}
                                    </span>
                                )}
                            </button>

                            <LanguagePicker currentLanguage={language} onLanguageChange={(newLang) => updateLanguage(newLang)} />
                            {rewardsSummary && (
                                <RewardsChip
                                    coins={rewardsSummary.coins}
                                    level={rewardsSummary.level}
                                    unclaimed={!rewardsSummary.checkinClaimedToday}
                                    onClick={() => { setIsRewardsOpen(true); void refreshRewards(); }}
                                    label={t('rewards.title')}
                                />
                            )}
                        </div>
                    </header>

                    {/* Stalled Stripe onboarding: one tap back into payout setup.
                        The copy is the change that matters — it used to read as a
                        blocker, and draft-first listings mean it never was one.
                        Same wording as the desktop banner via lib/sellerState.ts. */}
                    {payoutSetupStalled && activeTab !== 'profile' && (
                        <div className="w-full px-6 py-2.5 bg-amber-400/10 border-b border-amber-400/20 flex items-center gap-2 z-40 shrink-0">
                            <button onClick={openPayoutSetup} className="flex-1 flex items-center gap-2.5 text-left min-w-0">
                                <i className="fa-solid fa-circle-exclamation text-amber-400 text-sm shrink-0"></i>
                                <span className="text-amber-200 text-xs font-bold leading-snug">
                                    {t(sellerStateCopy(shellSellerState).bodyKey)}
                                </span>
                                <i className="fa-solid fa-chevron-right text-amber-400/70 text-[10px] shrink-0 ml-auto"></i>
                            </button>
                            <button
                                onClick={dismissPayoutNudge}
                                aria-label={t('profile.payoutNudgeDismiss')}
                                className="p-1.5 -mr-1.5 text-amber-400/60 hover:text-amber-200 transition-colors shrink-0"
                            >
                                <i className="fa-solid fa-xmark text-sm"></i>
                            </button>
                        </div>
                    )}

                    {/* Verified but never listed: one tap into the Vault to list a first card */}
                    {showFirstListingPrompt && activeTab !== 'vault' && (
                        <div className="w-full px-6 py-2.5 bg-brand-cyan/10 border-b border-brand-cyan/20 flex items-center gap-2 z-40 shrink-0">
                            <button onClick={openFirstListing} className="flex-1 flex items-center gap-2.5 text-left min-w-0">
                                <i className="fa-solid fa-tag text-brand-cyan text-sm shrink-0"></i>
                                <span className="text-cyan-100 text-xs font-bold leading-snug">{t('profile.firstListingBanner')}</span>
                                <i className="fa-solid fa-chevron-right text-brand-cyan/70 text-[10px] shrink-0 ml-auto"></i>
                            </button>
                            <button
                                onClick={dismissFirstListingPrompt}
                                aria-label={t('profile.firstListingDismiss')}
                                className="p-1.5 -mr-1.5 text-brand-cyan/60 hover:text-cyan-100 transition-colors shrink-0"
                            >
                                <i className="fa-solid fa-xmark text-sm"></i>
                            </button>
                        </div>
                    )}

                    {/* Marketplace and Explore scroll their own panes and pad them
                        to clear the tab bar, so no bottom padding here: any left a
                        dead strip between the last row and the nav. */}
                    <div className={`flex-1 w-full ${activeTab === 'marketplace' || activeTab === 'explore' ? 'overflow-hidden flex flex-col px-6' : 'overflow-y-auto scrollbar-hide px-6 pb-40'}`}>
                        {/* Home Tab Removed - Default is Marketplace */}
                        {activeTab === 'explore' && (
                            <Explore
                                onSelectCard={setSelectedCard}
                                onSelectShop={(shop) => { void openSellerShop(shop.id, shop); }}
                                searchRequest={searchRequest}
                                localListings={activeListings}
                                currency={currency}
                                exchangeRate={exchangeRate}
                                onAddToCollection={handleAddToCollection}
                                signedIn={!!user && user.provider !== 'guest'}
                                onRequireAuth={() => { requireAuth(t('authGate.requestCard')); }}
                            />
                        )}
                        {activeTab === 'marketplace' && showShopChooser && (
                            <ShopHub
                                onMarketplace={enterMarketplace}
                                // Full navigations, like the Live pill below: these
                                // sections are their own routes, and coming back
                                // remounts the shell on the hub.
                                onAuctions={() => { window.location.assign('/auctions'); }}
                                onLive={() => { window.location.assign('/live'); }}
                                onPacks={() => { window.location.assign('/packs'); }}
                            />
                        )}
                        {activeTab === 'marketplace' && !showShopChooser && (
                            <Marketplace
                                initialGame={marketGameFilter}
                                // Only behind the beta grant, so the Live
                                // section never appears for users who cannot
                                // reach live shows.
                                onLive={hasLiveBeta('live_streams') && !isEntryPointHidden('live_streams') ? () => { window.location.assign('/live'); } : undefined}
                                // The header back button only exists when there is
                                // a hub to return to.
                                onBack={hasShopHub ? returnToShopHub : undefined}
                                onSelectCard={setSelectedCard}
                                onSelectListing={setSelectedListing}
                                onSelectShop={(shop) => { void openSellerShop(shop.id, shop); }}
                                onSellerClick={(seller) => {
                                    setViewingSeller({
                                        id: seller.id || 'mock-id',
                                        name: seller.display_name,
                                        email: seller.email || 'seller@example.com',
                                        avatar: seller.avatar_url,
                                        provider: 'google',
                                        rating: parseFloat(seller.rating) || 0,
                                        reviewCount: seller.review_count || 0,
                                        isPartner: !!(seller.partner_joined_at || seller.role === 'partner'),
                                        badges: seller.badges || []
                                    });
                                    setActiveTab('seller_profile');
                                }}
                                onBuyNow={handleBuyNow}
                                onMakeOffer={handleMakeOfferListing}
                                currentUserId={user && user.provider !== 'guest' ? user.id : null}
                                onRequireAuth={() => { requireAuth(t('authGate.watch')); }}
                                listings={activeListings}
                                currency={currency}
                                exchangeRate={exchangeRate}
                            />
                        )}
                        {activeTab === 'seller_profile' && viewingSeller && (
                            <SellerProfile
                                seller={viewingSeller}
                                listings={viewingSellerListings}
                                reviews={viewingSellerReviews}
                                onBack={() => setActiveTab(sellerReturnTabRef.current)}
                                onSelectListing={setSelectedListing}
                                onAddToCart={handleAddToCart}
                                cartTotalForShop={cartTotalForViewingSeller}
                                onOpenCart={() => setIsCartOpen(true)}
                                currency={currency}
                                exchangeRate={exchangeRate}
                                viewerId={user && user.provider !== 'guest' ? user.id : null}
                                onRequireAuth={(message) => { requireAuth(message); }}
                            />
                        )}
                        {activeTab === 'add' && (
                            <AddCard
                                onScanClick={handleScanCard}
                                onSelectCard={setSelectedCard}
                                isScanning={isAiLoading}
                                signedIn={!!user && user.provider !== 'guest'}
                                onRequireAuth={() => { requireAuth(t('authGate.requestCard')); }}
                            />
                        )}
                        {activeTab === 'vault' && (
                            <Vault
                                repriceCardId={repriceCardId}
                                onBulkListCards={handleBulkListCards}
                                customCollections={customCollections}
                                wishlist={wishlist}
                                onUpdateCollections={(updatedCollections) => {
                                    // This is a legacy prop - Vault uses it for direct collection manipulation
                                    // For now, we'll handle updates through the hook methods instead
                                    console.warn('onUpdateCollections called - consider refactoring Vault to use hook methods directly');
                                }}
                                onRemoveFromCollection={removeCardFromCollection}
                                onToggleWishlist={handleToggleWishlist}
                                onAddToCollection={handleAddToCollection}
                                onListCard={handleStartListing}
                                onRemoveListing={handleRemoveListing}
                                onUpdateListingPrice={handleUpdateListingPrice}
                                onUpdateListingUnits={handleUpdateListingUnits}
                                orphanListings={orphanListings}
                                listingTarget={listingTarget}
                                onCancelListing={() => setListingTarget(null)}
                                onPublishListing={handlePublishListing}
                                activeListings={activeListings}
                                totalValue={displayValue}
                                currencySymbol={currencySymbol}
                                currency={currency}
                                exchangeRate={exchangeRate}
                            />
                        )}
                        {activeTab === 'profile' && (
                            <Profile
                                user={user}
                                rewardsFrame={rewardsSummary?.equippedFrame ?? null}
                                onPanelStateChange={(open) => { profilePanelOpenRef.current = open; }}
                                onDisplayNameChange={(name) => {
                                    const trimmed = name.trim();
                                    if (trimmed) setUser(prev => (prev ? { ...prev, name: trimmed } : prev));
                                }}
                                onNavigatePartner={() => setActiveTab('partner')}
                                onOpenSeller={(sellerId, hint) => { void openSellerShop(sellerId, hint); }}
                                onPayOffer={handlePayOffer}
                                onViewListing={handleViewOfferListing}
                                // Watching list rows: a live listing opens its
                                // sheet, a sold one opens the card (other copies).
                                onOpenListing={setSelectedListing}
                                onOpenCard={setSelectedCard}
                                onGuestLogin={() => {
                                    setUser({
                                        id: 'guest',
                                        name: 'Guest Director',
                                        email: 'guest@cardstreet.app',
                                        avatar: 'https://api.dicebear.com/7.x/avataaars/svg?seed=guest',
                                        provider: 'guest'
                                    });
                                }}
                            />
                        )}
                        {activeTab === 'partner' && (
                            user?.isPartner ? (
                                <PartnerPortal user={user} />
                            ) : (
                                <PartnerRequest onApply={() => {
                                    if (user) {
                                        setUser({
                                            ...user,
                                            isPartner: true,
                                            partnerStats: {
                                                totalDownloads: 324,
                                                level: 2,
                                                currentFee: 4.5,
                                                totalEarnings: 15400,
                                                referralCode: `CS-${user.name.toUpperCase().slice(0, 3)}`
                                            }
                                        });
                                    } else {
                                        requireAuth(t('authGate.partner') || 'Sign in to apply as a partner');
                                    }
                                }} />
                            )
                        )}
                    </div>
                </main>

                <nav className="absolute bottom-0 left-0 w-full bg-brand-darker/90 backdrop-blur-xl border-t border-white/5 px-6 pt-2 pb-2 flex justify-between items-end z-40 animate-slideUp">
                    {/* 1. SHOP (Marketplace) */}
                    <button onClick={handleShopTab} className={`flex flex-col items-center gap-1.5 flex-1 min-w-0 transition-all group p-2 ${activeTab === 'marketplace' ? '-translate-y-2' : ''}`}>
                        <i className={`fa-solid fa-shop text-xl transition-colors ${activeTab === 'marketplace' ? 'text-brand-purple drop-shadow-[0_0_10px_rgba(168,85,247,0.5)]' : 'text-slate-600 group-hover:text-slate-400'}`}></i>
                        <span className={`max-w-full truncate text-[9px] font-black uppercase tracking-widest transition-opacity ${activeTab === 'marketplace' ? 'opacity-100 text-white' : 'opacity-0'}`}>{t('nav.shop')}</span>
                    </button>

                    {/* 2. EXPLORE */}
                    <button onClick={() => setActiveTab('explore')} className={`flex flex-col items-center gap-1.5 flex-1 min-w-0 transition-all group p-2 ${activeTab === 'explore' ? '-translate-y-2' : ''}`}>
                        <i className={`fa-solid fa-magnifying-glass text-xl transition-colors ${activeTab === 'explore' ? 'text-brand-red drop-shadow-[0_0_10px_rgba(244,63,94,0.5)]' : 'text-slate-600 group-hover:text-slate-400'}`}></i>
                        <span className={`max-w-full truncate text-[9px] font-black uppercase tracking-widest transition-opacity ${activeTab === 'explore' ? 'opacity-100 text-white' : 'opacity-0'}`}>{t('nav.explore')}</span>
                    </button>

                    {/* 3. SCAN (Center) */}
                    <div className="relative -top-6">
                        <button onClick={() => setActiveTab('add')} className="flex items-center justify-center bg-white text-brand-darker w-16 h-16 rounded-full border-[6px] border-brand-darker z-50 active:scale-95 transition-all shadow-xl shadow-white/10 group">
                            <div className="absolute inset-0 rounded-full bg-gradient-to-tr from-brand-cyan via-brand-red to-brand-green opacity-20 group-hover:opacity-100 transition-opacity"></div>
                            {isAiLoading ? (
                                <div className="animate-spin h-6 w-6 border-3 border-brand-darker/20 border-t-brand-darker rounded-full relative z-10"></div>
                            ) : (
                                <i className="fa-solid fa-camera text-2xl relative z-10"></i>
                            )}
                        </button>
                        <div className="absolute -bottom-6 left-1/2 -translate-x-1/2 w-full text-center">
                            <span className={`text-[9px] font-black uppercase tracking-widest transition-opacity ${activeTab === 'add' ? 'opacity-100 text-white' : 'opacity-0'}`}>{t('nav.scan')}</span>
                        </div>
                    </div>

                    {/* 4. VAULT */}
                    <button onClick={() => setActiveTab('vault')} className={`flex flex-col items-center gap-1.5 flex-1 min-w-0 transition-all group p-2 ${activeTab === 'vault' ? '-translate-y-2' : ''}`}>
                        <i className={`fa-solid fa-vault text-xl transition-colors ${activeTab === 'vault' ? 'text-brand-green drop-shadow-[0_0_10px_rgba(132,204,22,0.5)]' : 'text-slate-600 group-hover:text-slate-400'}`}></i>
                        <span className={`max-w-full truncate text-[9px] font-black uppercase tracking-widest transition-opacity ${activeTab === 'vault' ? 'opacity-100 text-white' : 'opacity-0'}`}>{t('nav.vault')}</span>
                    </button>

                    {/* 5. PROFILE */}
                    <button onClick={() => setActiveTab('profile')} className={`flex flex-col items-center gap-1.5 flex-1 min-w-0 transition-all group p-2 ${activeTab === 'profile' ? '-translate-y-2' : ''}`}>
                        <span className="relative">
                            <i className={`fa-solid fa-user-astronaut text-xl transition-colors ${activeTab === 'profile' ? 'text-yellow-400 drop-shadow-[0_0_10px_rgba(250,204,21,0.5)]' : 'text-slate-600 group-hover:text-slate-400'}`}></i>
                            {/* Offers needing action (mostly: accepted, awaiting your payment),
                                unread chats and sales waiting for a label. Each inbox is two or
                                three taps deep, so this is the only thing a user who missed the
                                push or email will ever see. */}
                            {profileBadge > 0 && (
                                <span className="absolute -top-1.5 -right-2 min-w-[16px] h-4 px-1 rounded-full bg-brand-cyan text-brand-darker text-[9px] font-black flex items-center justify-center shadow-lg shadow-brand-cyan/30">
                                    {profileBadge}
                                </span>
                            )}
                        </span>
                        <span className={`max-w-full truncate text-[9px] font-black uppercase tracking-widest transition-opacity ${activeTab === 'profile' ? 'opacity-100 text-white' : 'opacity-0'}`}>{t('nav.profile')}</span>
                    </button>
                </nav>

                {scanCandidates.length > 0 && <ScanCandidateModal candidates={scanCandidates} onSelect={(card) => { sendScanFeedback(lastScanRef.current?.scanId, 'confirmed', card.id); setSelectedCard(card); setScanCandidates([]); maybePromptSellAfterScan(card); }} onCancel={() => { sendScanFeedback(lastScanRef.current?.scanId, 'rejected'); setScanCandidates([]); }} />}
                {selectedCard && (
                    <CardDetails
                        card={selectedCard}
                        isWishlisted={!!wishlist.find(c => c.id === selectedCard.id)}
                        showSignInPrompt={!user || user.provider === 'guest'}
                        onClose={() => setSelectedCard(null)}
                        onToggleWishlist={handleToggleWishlist}
                        onAddToCollection={(card) => { handleAddToCollection(card); setSelectedCard(null); }}
                        onShopNow={() => {
                            setActiveTab('marketplace');
                            setSearchRequest({ term: selectedCard.name, timestamp: Date.now() });
                            setSelectedCard(null);
                        }}
                        onAddToBuylist={() => {
                            setBuylistCard(selectedCard);
                            setSelectedCard(null);
                        }}
                        listings={activeListings}
                        onSellCard={(card) => {
                            setSelectedCard(null);
                            void (async () => {
                                // Already in their vault: straight into the
                                // listing form. Not yet: add it first, which is
                                // a prerequisite for listing anyway, and the
                                // vault-add path then offers the sell sheet.
                                const started = await startListingForCard(card);
                                if (!started) await handleAddToCollection(card);
                            })();
                        }}
                        onAddToCart={(item) => handleAddToCart(item)}
                        currency={currency}
                        exchangeRate={exchangeRate}
                    />
                )}

                {/* "Sell it for ~฿X?" — only with no card detail open, so it
                    never stacks on top of one. Both triggers (vault add, scan
                    confirm) close the detail first. */}
                {sellPrompt && !selectedCard && (
                    <SellPromptSheet
                        card={sellPrompt}
                        suggested={suggestedSellPrice(sellPrompt.marketPrice)}
                        onDismiss={() => setSellPrompt(null)}
                        onList={() => {
                            const card = sellPrompt;
                            setSellPrompt(null);
                            void startListingForCard(card);
                        }}
                    />
                )}

                {selectedListing && (
                    <ListingDetails
                        listing={selectedListing}
                        onClose={() => setSelectedListing(null)}
                        onRequireAuth={() => { requireAuth(t('authGate.watch')); }}
                        onBuyNow={(quantity) => handleBuyNow(undefined, quantity)}
                        onAddToCart={(quantity) => {
                            const ids = pickSiblingIds(selectedListing, quantity, cart.map((i) => i.id));
                            handleAddToCartMany(ids.map((id) => ({
                                id,
                                cardId: selectedListing.card_id,
                                card: selectedListing.card_data,
                                price: selectedListing.price,
                                sellerId: selectedListing.seller_id,
                                sellerName: selectedListing.seller?.display_name || 'Unknown',
                                condition: selectedListing.condition
                            })));
                            setSelectedListing(null);
                        }}
                        onSellerClick={(seller) => {
                            setViewingSeller({
                                id: seller.id || 'mock-id',
                                name: seller.display_name,
                                email: seller.email || 'seller@example.com',
                                avatar: seller.avatar_url,
                                provider: 'google',
                                rating: parseFloat(seller.rating) || 0,
                                reviewCount: seller.review_count || 0,
                                isPartner: !!(seller.partner_joined_at || seller.role === 'partner'),
                                badges: seller.badges || []
                            });
                            setSelectedListing(null); // Close modal
                            setActiveTab('seller_profile');
                        }}
                        currency={currency}
                        exchangeRate={exchangeRate}
                        currentUserId={user?.id ?? null}
                        onOfferSubmitted={() => showToast(t('offer.submitted') || 'Offer sent to the seller.', 'success')}
                    />
                )}

                {offerListing && (
                    <OfferModal
                        listingId={offerListing.id}
                        listingPrice={offerListing.price}
                        cardName={offerListing.card_data.name}
                        onClose={() => setOfferListing(null)}
                        onSubmitted={() => showToast(t('offer.submitted') || 'Offer sent to the seller.', 'success')}
                    />
                )}

                {buylistCard && (
                    <BuylistRequest
                        card={buylistCard}
                        onClose={() => setBuylistCard(null)}
                        currency={currency}
                        exchangeRate={exchangeRate}
                    />
                )}

                <CartDrawer
                    isOpen={isCartOpen}
                    onClose={() => setIsCartOpen(false)}
                    cart={cart}
                    onRemoveItem={handleRemoveFromCart}
                    onCheckout={handleCheckout}
                    onBrowseSeller={(sellerId, sellerName) => { void openSellerShop(sellerId, { display_name: sellerName }); }}
                    currencySymbol={currencySymbol}
                    exchangeRate={exchangeRate}
                />

                <AuthModal
                    isOpen={authGateMessage !== null}
                    contextMessage={authGateMessage ?? undefined}
                    initialMode={authGateMode}
                    onClose={() => {
                        setAuthGateMessage(null);
                        // Distinguish cancel from post-sign-in close: the email
                        // flow closes the modal itself right after signing in,
                        // before user state has updated — so only a close with
                        // no session abandons the pending action.
                        void createClient().auth.getSession().then(({ data: { session } }) => {
                            if (!session) pendingAuthActionRef.current = null;
                        });
                    }}
                />

                <PurchaseRegionModal
                    isOpen={isRegionBlockOpen}
                    onClose={() => setIsRegionBlockOpen(false)}
                />

                <CheckoutAddressSheet
                    isOpen={!!addressGate}
                    initialValues={addressGate?.initial ?? EMPTY_CHECKOUT_ADDRESS}
                    onClose={() => setAddressGate(null)}
                    onSaved={handleAddressGateSaved}
                />

                <PaymentModal
                    isOpen={isPaymentModalOpen}
                    onClose={() => { setIsPaymentModalOpen(false); setAcceptedOfferId(null); setCheckoutSellerId(null); }}
                    amount={checkoutItems.reduce((s, i) => s + i.price, 0)}
                    currency={currency}
                    exchangeRate={exchangeRate}
                    items={checkoutItems}
                    apiEndpoint="/api/checkout"
                    extraData={{ buyerId: user?.id }}
                    buyerEmail={user?.email}
                    acceptedOfferId={acceptedOfferId ?? undefined}
                    onPaymentSuccess={handlePaymentSuccess}
                    onPaymentFailed={(err) => showToast(`${t('paymentFlow.paymentFailed') || 'Payment failed'}: ${err}`, 'error')}
                />

                <RewardsHub
                    open={isRewardsOpen}
                    onClose={() => setIsRewardsOpen(false)}
                    summary={rewardsSummary}
                    refresh={refreshRewards}
                />
            </div>
        </div>
    );
}
