'use client'

import React, { useCallback, useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { getThumbnailUrl } from '@/lib/imageUtils';
import {
    BUYER_REQUIRED_PROFILE_FIELDS,
    checkBuyerProfileComplete,
    BuyerRequiredField,
} from '@/lib/profileValidation';
import { useToast } from '@/lib/contexts/ToastContext';
import { useTranslation } from '@/lib/hooks/useTranslation';
import AuthModal from '@/components/AuthModal';
import PurchaseRegionModal from '@/components/PurchaseRegionModal';
import ThaiAddressFields from '@/components/ThaiAddressFields';
import { useDesktopCart } from '@/components/desktop/DesktopCartContext';
import { formatTHB, listingToCartItem } from '@/components/desktop/DesktopMarketplace';
import type { CartItem } from '@/types';
import type { MarketplaceListing } from '@/services/marketplaceService';
import { usePurchaseRegion, ensurePurchaseRegion } from '@/lib/hooks/usePurchaseRegion';
import { trackPurchaseRegionBlocked, trackShopAddOnPicked, trackShopAddOnsShown } from '@/lib/commerceEvents';
import { isValidThaiPhone } from '@/lib/utils/phone';
import { fetchSellerMinOrders, minOrderShortfall, minOrderMessage } from '@/lib/minOrder';
import { fetchPublicSellers } from '@/lib/publicProfiles';
import { loadShopAddOnCandidates, pickShopAddOns } from '@/lib/shopAddOns';
import { conditionBadgeLabel } from '@/lib/listingDisplay';

// Stripe Elements only loads when checkout actually opens — same lazy-load
// the mobile shell uses.
const PaymentModal = dynamic(() => import('@/components/PaymentModal'), { ssr: false });

type Phase = 'cart' | 'address' | 'payment';

const EMPTY_ADDRESS: Record<BuyerRequiredField, string> = {
    address: '',
    district: '',
    state: '',
    province: '',
    postcode: '',
    phone_number: '',
};

// Localized field labels, reusing the Settings form's keys so the two address
// forms always read identically (Thai address hierarchy: district = tambon,
// state = amphoe — see DesktopSettings).
const ADDRESS_FIELD_LABEL_KEYS: Record<BuyerRequiredField, string> = {
    address: 'desktop.settings.streetPlaceholder',
    district: 'desktop.settings.districtPlaceholder',
    state: 'desktop.settings.statePlaceholder',
    province: 'desktop.settings.provincePlaceholder',
    postcode: 'desktop.settings.postalPlaceholder',
    phone_number: 'desktop.settings.phone',
};

// A note left when a signed-out buyer taps "Sign in to checkout", so the cart
// reopens when they come back signed in. Per tab, and only honoured briefly.
const CART_RESUME_KEY = 'cs_cart_resume';
const CART_RESUME_MAX_AGE_MS = 30 * 60 * 1000;

export default function DesktopCartDrawer() {
    const router = useRouter();
    const { showToast } = useToast();
    const { t, isThai } = useTranslation();
    const {
        user, items, isOpen, addItem, removeItem, clear, openCart, closeCart,
        acceptedOfferId, pendingOfferCheckout, clearPendingOfferCheckout,
    } = useDesktopCart();

    const [phase, setPhase] = useState<Phase>('cart');
    const [authOpen, setAuthOpen] = useState(false);
    const [checkingProfile, setCheckingProfile] = useState(false);
    const [addressForm, setAddressForm] = useState(EMPTY_ADDRESS);
    const [savingAddress, setSavingAddress] = useState(false);
    // Purchases are Thailand-only for now; warm the geo lookup and show a popup
    // when a non-TH buyer tries to check out. Warmed once there is something
    // to buy: this drawer is in the layout of every catalog page, and looking
    // the country up for a visitor with an empty cart was a server call per
    // page view. beginCheckout still awaits the lookup itself.
    usePurchaseRegion(items.length > 0);
    const [regionBlocked, setRegionBlocked] = useState(false);

    const subtotal = items.reduce((sum, i) => sum + i.price, 0);

    // Shop minimum orders (lib/minOrder.ts). Checkout refuses a cart below a
    // shop's minimum, so the drawer says how much is missing while the buyer
    // can still add to it. Keyed on seller ids so removing a card does not
    // refetch. An accepted offer is exempt, exactly as on the server.
    // Fail-soft: no answer means nothing is blocked here and the server gate
    // decides.
    const sellerKey = [...new Set(items.map((i) => i.sellerId).filter(Boolean))].sort().join(',');
    const [minOrders, setMinOrders] = useState<Record<string, number>>({});
    useEffect(() => {
        if (!isOpen || !sellerKey) {
            setMinOrders({});
            return;
        }
        let cancelled = false;
        void fetchSellerMinOrders(createClient(), sellerKey.split(',')).then((found) => {
            if (!cancelled) setMinOrders(found);
        });
        return () => { cancelled = true; };
    }, [isOpen, sellerKey]);
    const minOrderBlock = (() => {
        if (acceptedOfferId) return null;
        const totals = new Map<string, number>();
        for (const item of items) totals.set(item.sellerId, (totals.get(item.sellerId) ?? 0) + item.price);
        for (const [sellerId, total] of totals) {
            const min = minOrders[sellerId] ?? 0;
            const shortfall = minOrderShortfall(total, min);
            if (shortfall > 0) return { sellerId, min, shortfall };
        }
        return null;
    })();

    // "Add from this shop" (lib/shopAddOns.ts): while the cart is under a
    // shop's minimum, a few of that shop's cards are offered right here, so
    // the buyer can reach the minimum in one tap instead of leaving for the
    // shop page. Fetched for the shop and the amount still missing, so it is
    // asked again after an add or a remove, and what is on screen stays until
    // the new answer lands. The service is imported on demand: this drawer is
    // in the layout of every catalog page and most visits never get here.
    const blockSellerId = minOrderBlock?.sellerId ?? null;
    const blockShortfall = minOrderBlock?.shortfall ?? 0;
    const cartIdKey = items.map((i) => i.id).join(',');
    const [addOnPool, setAddOnPool] = useState<{ sellerId: string; rows: MarketplaceListing[] } | null>(null);
    useEffect(() => {
        if (!isOpen || !blockSellerId || blockShortfall <= 0) return;
        let cancelled = false;
        void (async () => {
            try {
                const { marketplaceService } = await import('@/services/marketplaceService');
                const rows = await loadShopAddOnCandidates(
                    (query) => marketplaceService.getShopAddOnRows(query),
                    blockSellerId,
                    blockShortfall,
                    cartIdKey ? cartIdKey.split(',') : [],
                );
                if (!cancelled) setAddOnPool({ sellerId: blockSellerId, rows });
            } catch {
                // Nothing to offer; the "Browse this shop" link is still there.
            }
        })();
        return () => { cancelled = true; };
    }, [isOpen, blockSellerId, blockShortfall, cartIdKey]);
    // Picked on every render from the rows in hand, so a card just added
    // leaves the strip at once instead of waiting for the refetch.
    const addOns = minOrderBlock && addOnPool?.sellerId === minOrderBlock.sellerId
        ? pickShopAddOns(addOnPool.rows, minOrderBlock.shortfall, items.map((i) => i.id))
        : [];
    const addOnKey = addOns.map((l) => l.id).join(',');
    useEffect(() => {
        if (!isOpen || !addOnKey) return;
        trackShopAddOnsShown(addOns.map((l) => ({ ...listingToCartItem(l), is_graded: l.is_graded })));
        // Keyed on the ids shown: `addOns` is a new array on every render.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, addOnKey]);
    const addAddOn = (listing: MarketplaceListing) => {
        // These rows are fetched without the seller join; the cart line they
        // sit beside already carries the shop's name.
        const sellerName = items.find((i) => i.sellerId === listing.seller_id)?.sellerName || '';
        const item: CartItem = { ...listingToCartItem(listing), sellerName };
        trackShopAddOnPicked(item);
        addItem(item);
    };

    // Below a shop's minimum the fix is in that shop: take the buyer to the
    // seller's page (its header shows the live shortfall) instead of leaving
    // them on a disabled button. The seller page is keyed by username, which
    // the cart line does not carry, so one public_profiles read resolves it.
    const browseShop = useCallback(async (sellerId: string) => {
        const seller = (await fetchPublicSellers(createClient(), [sellerId])).get(sellerId);
        if (!seller?.username) return;
        closeCart();
        router.push(`/seller/${seller.username}`);
    }, [closeCart, router]);

    // Identical copies (sibling listings, lib/listingSiblings.ts) read as one
    // line with a count; each keeps its own listing id underneath.
    const lines = (() => {
        const map = new Map<string, { item: CartItem; ids: string[] }>();
        for (const item of items) {
            const key = `${item.cardId}|${item.price}|${item.condition}`;
            const line = map.get(key);
            if (line) line.ids.push(item.id);
            else map.set(key, { item, ids: [item.id] });
        }
        return [...map.values()];
    })();

    const close = () => {
        setPhase('cart');
        closeCart();
    };

    // Back from the sign-in wall (see beginCheckout): reopen the cart once the
    // buyer is signed in and their cart has loaded. Waits for items because the
    // anonymous cart is adopted a tick after the user appears; the note is only
    // consumed when it is acted on, and ignored once stale.
    useEffect(() => {
        if (!user || items.length === 0) return;
        let noted = 0;
        try {
            noted = Number(sessionStorage.getItem(CART_RESUME_KEY) || 0);
            if (noted) sessionStorage.removeItem(CART_RESUME_KEY);
        } catch { /* private mode */ }
        if (noted && Date.now() - noted < CART_RESUME_MAX_AGE_MS) openCart();
    }, [user, items.length, openCart]);

    // Mirror of the mobile pre-check: confirm the buyer's shipping profile is
    // complete before mounting Stripe. /api/orders/checkout re-enforces this
    // server-side; the desktop difference is we collect the address inline
    // instead of bouncing to a profile screen.
    const beginCheckout = useCallback(async () => {
        if (items.length === 0) return;
        // Geo gate: limit purchases to Thailand for now (shipping isn't
        // configured elsewhere). Re-enforced server-side in /api/orders/checkout.
        // This is the single desktop path into the payment phase, so the
        // OBO pay-an-accepted-offer flow routes through it too.
        const region = await ensurePurchaseRegion();
        if (!region.purchaseAllowed) {
            trackPurchaseRegionBlocked({ country: region.country, entry: 'desktop_cart', items });
            setRegionBlocked(true);
            return;
        }
        if (!user) {
            // Google / Apple sign-in leaves the page and comes back to it
            // (lib/authReturn.ts) with this drawer closed. Leave a note so the
            // returning buyer finds their cart open, not an unchanged page.
            try { sessionStorage.setItem(CART_RESUME_KEY, String(Date.now())); } catch { /* private mode */ }
            setAuthOpen(true);
            return;
        }
        setCheckingProfile(true);
        try {
            const supabase = createClient();
            const { data: profile } = await supabase
                .from('profiles')
                .select(BUYER_REQUIRED_PROFILE_FIELDS.join(','))
                .eq('id', user.id)
                .single<Record<string, string | null>>();
            const completeness = checkBuyerProfileComplete(profile);
            // Also require a valid TH phone (not just non-empty) so a junk value
            // can't slip past to Flash — mirrors the /api/orders/checkout gate.
            if (completeness.complete && isValidThaiPhone(profile?.phone_number)) {
                // GA4 begin_checkout fires inside PaymentModal, so the
                // fail-open path below is counted too.
                setPhase('payment');
            } else {
                setAddressForm({
                    ...EMPTY_ADDRESS,
                    ...Object.fromEntries(
                        BUYER_REQUIRED_PROFILE_FIELDS.map((f) => [f, profile?.[f] ?? '']),
                    ),
                });
                setPhase('address');
            }
        } catch (err) {
            // Same fallthrough mobile uses: the server gate still enforces it.
            console.warn('[DesktopCart] Buyer profile pre-check failed:', err);
            setPhase('payment');
        } finally {
            setCheckingProfile(false);
        }
    }, [items.length, user]);

    // OBO: payOffer (context) loaded a single-item offer cart and requested an
    // immediate gated checkout. Run the same beginCheckout as the cart button so
    // the geo/profile gate applies identically. Consume the flag once so it
    // fires exactly once per pay tap.
    useEffect(() => {
        if (!pendingOfferCheckout) return;
        clearPendingOfferCheckout();
        // Buy Now on a card under its shop's minimum: the minimums above are
        // still loading when this fires, so ask directly. Below the minimum
        // the card stays in the cart and the buyer goes to the shop to add
        // more, with the reason in a toast; nothing is sent to the payment
        // sheet that /api/orders/checkout would refuse after the fact. An
        // accepted offer is exempt, as on the server.
        void (async () => {
            const sellerId = items[0]?.sellerId;
            if (!acceptedOfferId && sellerId) {
                const minOrders = await fetchSellerMinOrders(createClient(), [sellerId]);
                const min = minOrders[sellerId] ?? 0;
                const shortfall = minOrderShortfall(items.reduce((sum, i) => sum + i.price, 0), min);
                if (shortfall > 0) {
                    showToast(minOrderMessage(isThai, min, shortfall), 'info');
                    await browseShop(sellerId);
                    return;
                }
            }
            await beginCheckout();
        })();
    }, [pendingOfferCheckout, clearPendingOfferCheckout, beginCheckout, acceptedOfferId, items, browseShop, showToast, isThai]);

    const saveAddress = async (e: React.FormEvent) => {
        e.preventDefault();
        // The province/district/subdistrict pickers are CustomSelect, not native
        // <select> (their platform popup rendered unreadable in light mode), so
        // browser constraint validation no longer covers them — check the
        // required set here the way CheckoutAddressSheet does.
        const missing = BUYER_REQUIRED_PROFILE_FIELDS.filter((f) => !addressForm[f]?.trim());
        if (missing.length > 0) {
            showToast(t('desktop.cart.addressIncomplete'), 'error');
            return;
        }
        // Non-empty is not enough; enforce a dialable TH number here so the
        // buyer fixes it before we mount the payment step.
        if (!isValidThaiPhone(addressForm.phone_number)) {
            showToast(t('desktop.cart.invalidPhone'), 'error');
            return;
        }
        setSavingAddress(true);
        try {
            const res = await fetch('/api/profile', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(addressForm),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || t('desktop.cart.toastSaveFailed'));
            setPhase('payment');
        } catch (err: any) {
            showToast(err.message, 'error');
        } finally {
            setSavingAddress(false);
        }
    };

    const handlePaymentSuccess = (details: { orderId?: string; processing?: boolean }) => {
        clear();
        close();
        showToast(t('desktop.cart.toastPaymentReceived'), 'success');
        // The order itself, not the list — status, ship-by date and where
        // tracking will appear. ?confirming=1 covers the PromptPay window where
        // the row still reads pending_payment (see the mobile shell for the
        // full reasoning). Falls back to the list when no id came back.
        if (details?.orderId) {
            router.push(`/orders/${details.orderId}${details.processing ? '?confirming=1' : ''}`);
            return;
        }
        router.push('/orders');
    };

    return (
        <>
            {isOpen && (
                <div className="fixed inset-0 z-50">
                    <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={close}></div>

                    {/* Top inset for the Android app, where the WebView draws under the
                        status bar (see DesktopNav's header). 0 on the web. */}
                    <aside className="absolute right-0 top-0 h-full w-full max-w-[440px] bg-brand-darker border-l border-white/10 shadow-2xl flex flex-col" style={{ paddingTop: 'var(--sat)' }}>
                        <div className="flex items-center justify-between px-6 py-4 border-b border-white/5 shrink-0">
                            <h2 className="text-white font-black text-lg">
                                {phase === 'address' ? t('desktop.cart.shippingDetails') : t('desktop.cart.title')}
                                {phase === 'cart' && items.length > 0 && (
                                    <span className="text-slate-500 font-bold text-sm ml-2">({items.length})</span>
                                )}
                            </h2>
                            <button onClick={close} className="w-8 h-8 rounded-full bg-white/5 hover:bg-white/10 text-slate-400 transition-colors">
                                <i className="fa-solid fa-xmark"></i>
                            </button>
                        </div>

                        {phase === 'address' ? (
                            <form onSubmit={saveAddress} className="flex-1 overflow-y-auto px-6 py-5 space-y-4">
                                <p className="text-slate-400 text-xs">
                                    {t('desktop.cart.addressHint')}
                                </p>
                                {(['phone_number', 'address'] as BuyerRequiredField[]).map((field) => (
                                    <div key={field}>
                                        <label className="block text-[10px] font-black uppercase tracking-widest text-slate-500 mb-1.5">
                                            {t(ADDRESS_FIELD_LABEL_KEYS[field])}
                                        </label>
                                        <input
                                            type={field === 'phone_number' ? 'tel' : 'text'}
                                            required
                                            value={addressForm[field]}
                                            onChange={(e) => setAddressForm((prev) => ({ ...prev, [field]: e.target.value }))}
                                            className="w-full bg-white/5 border border-white/10 rounded-xl py-2.5 px-4 text-sm text-white placeholder:text-slate-600 outline-none focus:border-brand-cyan/50 transition-colors"
                                        />
                                    </div>
                                ))}
                                {/* Cascading canonical selects — free-text let a
                                    Bangkok buyer save khet/khwaeng swapped, which
                                    Flash rejects at waybill time. */}
                                <ThaiAddressFields
                                    required
                                    values={{
                                        province: addressForm.province,
                                        state: addressForm.state,
                                        district: addressForm.district,
                                        postcode: addressForm.postcode,
                                    }}
                                    onChange={(patch) => setAddressForm((prev) => ({ ...prev, ...patch }))}
                                    inputClassName="w-full bg-white/5 border border-white/10 rounded-xl py-2.5 px-4 text-sm text-white placeholder:text-slate-600 outline-none focus:border-brand-cyan/50 transition-colors"
                                    labelClassName="block text-[10px] font-black uppercase tracking-widest text-slate-500"
                                />
                                <div className="flex gap-3 pt-2">
                                    <button
                                        type="button"
                                        onClick={() => setPhase('cart')}
                                        className="flex-1 bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 text-sm font-bold py-3 rounded-xl transition-colors"
                                    >
                                        {t('desktop.cart.back')}
                                    </button>
                                    <button
                                        type="submit"
                                        disabled={savingAddress}
                                        className="flex-1 bg-brand-cyan hover:bg-cyan-400 text-brand-darker text-sm font-black py-3 rounded-xl transition-colors disabled:opacity-50"
                                    >
                                        {savingAddress ? t('desktop.cart.saving') : t('desktop.cart.saveContinue')}
                                    </button>
                                </div>
                            </form>
                        ) : items.length === 0 ? (
                            <div className="flex-1 flex flex-col items-center justify-center text-center px-8">
                                <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-white/5 mb-4">
                                    <i className="fa-solid fa-cart-shopping text-2xl text-slate-600"></i>
                                </div>
                                <p className="text-white font-bold text-sm uppercase tracking-widest mb-1">{t('desktop.cart.empty')}</p>
                                <p className="text-slate-500 text-sm">{t('desktop.cart.emptyDesc')}</p>
                            </div>
                        ) : (
                            <>
                                <div className="flex-1 overflow-y-auto px-6 py-4 space-y-2">
                                    {lines.map(({ item, ids }) => (
                                        <div key={ids[0]} className="flex items-center gap-3 bg-slate-800/40 border border-white/5 rounded-xl p-3">
                                            <span className="w-12 h-16 rounded-md bg-brand-darker overflow-hidden shrink-0 border border-white/10">
                                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                                <img
                                                    src={getThumbnailUrl(item.card.images?.small || item.card.imageUrl)}
                                                    alt=""
                                                    loading="lazy"
                                                    className={`w-full h-full ${item.card.isSealed ? 'object-contain' : 'object-cover'}`}
                                                />
                                            </span>
                                            <div className="flex-1 min-w-0">
                                                <p className="text-sm font-bold text-white truncate">{item.card.name}</p>
                                                <p className="text-[11px] text-slate-500 uppercase font-bold tracking-wide truncate">
                                                    {item.condition} · {item.sellerName}
                                                </p>
                                                {ids.length > 1 ? (
                                                    <div className="flex items-center gap-2 mt-0.5">
                                                        <p className="text-sm font-black text-brand-cyan">{formatTHB(item.price * ids.length)}</p>
                                                        <p className="text-[11px] text-slate-500 font-bold">{formatTHB(item.price)} × {ids.length}</p>
                                                        <button
                                                            onClick={() => removeItem(ids[ids.length - 1])}
                                                            aria-label={t('cart.removeOne')}
                                                            title={t('cart.removeOne')}
                                                            className="w-6 h-6 rounded-md bg-white/5 border border-white/10 text-slate-300 text-xs font-black hover:bg-white/10 transition-colors"
                                                        >
                                                            −
                                                        </button>
                                                    </div>
                                                ) : (
                                                    <p className="text-sm font-black text-brand-cyan mt-0.5">{formatTHB(item.price)}</p>
                                                )}
                                            </div>
                                            <button
                                                onClick={() => ids.forEach((id) => removeItem(id))}
                                                className="w-8 h-8 rounded-lg bg-white/5 hover:bg-brand-red/20 text-slate-500 hover:text-rose-300 transition-colors shrink-0"
                                                aria-label={`Remove ${item.card.name}`}
                                            >
                                                <i className="fa-solid fa-trash-can text-xs"></i>
                                            </button>
                                        </div>
                                    ))}

                                    {/* Add from this shop. In the scrolling
                                        list, not the footer, so it never
                                        squeezes the cart lines off a short
                                        phone; dashed so a suggestion does not
                                        read as something already in the cart. */}
                                    {minOrderBlock && addOns.length > 0 && (
                                        <div className="pt-3">
                                            <p className="text-[10px] font-black uppercase tracking-widest text-amber-300/90 mb-2">
                                                {t('desktop.cart.addFromShop').replace('{min}', formatTHB(minOrderBlock.min))}
                                            </p>
                                            <div className="space-y-2">
                                                {addOns.map((listing) => (
                                                    <div key={listing.id} className="flex items-center gap-3 rounded-xl border border-dashed border-white/15 p-2.5">
                                                        <span className="w-10 h-14 rounded-md bg-brand-darker overflow-hidden shrink-0 border border-white/10">
                                                            {/* eslint-disable-next-line @next/next/no-img-element */}
                                                            <img
                                                                src={getThumbnailUrl(listing.card_data.images?.small || listing.card_data.imageUrl)}
                                                                alt=""
                                                                loading="lazy"
                                                                className={`w-full h-full ${listing.card_data.isSealed ? 'object-contain' : 'object-cover'}`}
                                                            />
                                                        </span>
                                                        <div className="flex-1 min-w-0">
                                                            <p className="text-sm font-bold text-white truncate">{listing.card_data.name}</p>
                                                            <p className="text-[11px] text-slate-500 font-bold truncate">
                                                                {conditionBadgeLabel(listing)}
                                                                {listing.card_data.set ? ` · ${listing.card_data.set}` : ''}
                                                            </p>
                                                        </div>
                                                        <span className="text-sm font-black text-brand-cyan shrink-0">{formatTHB(listing.price)}</span>
                                                        <button
                                                            type="button"
                                                            onClick={() => addAddOn(listing)}
                                                            aria-label={`${t('desktop.card.addToCart')}: ${listing.card_data.name}`}
                                                            className="w-9 h-9 rounded-lg bg-brand-cyan hover:bg-cyan-400 text-brand-darker transition-colors shrink-0"
                                                        >
                                                            <i className="fa-solid fa-plus text-xs" aria-hidden="true"></i>
                                                        </button>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                </div>

                                <div className="border-t border-white/5 px-6 py-5 shrink-0">
                                    <div className="flex items-center justify-between mb-1">
                                        <span className="text-slate-400 text-xs font-bold uppercase tracking-widest">{t('desktop.cart.subtotal')}</span>
                                        <span className="text-xl font-black text-white">{formatTHB(subtotal)}</span>
                                    </div>
                                    <p className="text-[11px] text-slate-500 mb-4">{t('desktop.cart.shippingAtCheckout')}</p>
                                    {minOrderBlock && (
                                        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 mb-3">
                                            <p className="text-[11px] text-amber-300 font-bold leading-snug">
                                                {minOrderMessage(isThai, minOrderBlock.min, minOrderBlock.shortfall)}
                                            </p>
                                            <button
                                                onClick={() => { void browseShop(minOrderBlock.sellerId); }}
                                                className="mt-2 w-full bg-amber-400 hover:bg-amber-300 text-brand-darker text-xs font-black py-2.5 rounded-lg transition-colors"
                                            >
                                                {t('desktop.cart.browseShop')} →
                                            </button>
                                        </div>
                                    )}
                                    <button
                                        onClick={beginCheckout}
                                        disabled={checkingProfile || !!minOrderBlock}
                                        className="w-full bg-brand-cyan hover:bg-cyan-400 text-brand-darker text-sm font-black py-3.5 rounded-xl transition-colors disabled:opacity-50"
                                    >
                                        {checkingProfile ? t('desktop.cart.oneMoment') : user ? t('desktop.cart.checkout') : t('desktop.cart.signInToCheckout')}
                                    </button>
                                </div>
                            </>
                        )}
                    </aside>
                </div>
            )}

            {/* Sign-UP first: this wall only ever opens from checkout, and
                someone buying for the first time usually has no account yet.
                Matches the mobile Buy Now gate in components/MobileHome.tsx. */}
            <AuthModal isOpen={authOpen} onClose={() => setAuthOpen(false)} initialMode="signup" />

            <PurchaseRegionModal isOpen={regionBlocked} onClose={() => setRegionBlocked(false)} />

            <PaymentModal
                isOpen={phase === 'payment'}
                onClose={() => setPhase('cart')}
                amount={subtotal}
                currency="THB"
                items={items}
                apiEndpoint="/api/checkout"
                extraData={{ buyerId: user?.id }}
                buyerEmail={user?.email}
                // OBO: when an accepted offer is being paid, the server reads the
                // discounted price from the offer; the client never sends it.
                acceptedOfferId={acceptedOfferId ?? undefined}
                onPaymentSuccess={handlePaymentSuccess}
                onPaymentFailed={(err) => showToast(`${t('desktop.cart.toastPaymentFailed')}: ${err}`, 'error')}
            />
        </>
    );
}
