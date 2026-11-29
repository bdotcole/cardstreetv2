'use client'

import React, { useEffect, useState } from 'react';
import type { MarketplaceListing } from '@/services/marketplaceService';
import { loadShopAddOnCandidates, pickShopAddOns } from '@/lib/shopAddOns';
import { trackShopAddOnPicked, trackShopAddOnsShown } from '@/lib/commerceEvents';
import { conditionBadgeLabel } from '@/lib/listingDisplay';
import { getThumbnailUrl } from '@/lib/imageUtils';
import { useTranslation } from '@/lib/hooks/useTranslation';

interface ShopAddOnsProps {
    sellerId: string;
    /** THB still missing from this shop. Renders nothing at 0. */
    shortfall: number;
    /** The shop's minimum order in THB, named in the heading. */
    minOrder: number;
    /** Listing ids already in the cart, from any shop. */
    inCartIds: string[];
    /** Put this listing in the cart. The cart fires its own add_to_cart. */
    onAdd: (listing: MarketplaceListing) => void;
    /** THB to the price text the surrounding cart shows. */
    formatPrice: (thb: number) => string;
    className?: string;
}

/**
 * "Add from this shop": while a cart is under a shop's minimum, a few of that
 * shop's cards, each added with one tap, so the buyer reaches the minimum
 * without leaving the cart. The rules for which cards, and the numbers behind
 * the feature, are in lib/shopAddOns.ts.
 *
 * One component for both carts: the web drawer (DesktopCartDrawer, one shop
 * per cart) and the app's drawer (CartDrawer, one strip per shop under its
 * minimum). Mount it only while the cart is open; it fetches on mount.
 *
 * The rows are asked for again whenever the shop, the amount missing or the
 * cart changes, and what is on screen stays until the new answer lands. The
 * pick is made on every render from the rows in hand, so a card just added
 * leaves at once instead of waiting for that answer.
 */
export default function ShopAddOns({
    sellerId,
    shortfall,
    minOrder,
    inCartIds,
    onAdd,
    formatPrice,
    className = '',
}: ShopAddOnsProps) {
    const { t } = useTranslation();
    const cartKey = inCartIds.join(',');
    const [pool, setPool] = useState<{ sellerId: string; rows: MarketplaceListing[] } | null>(null);

    useEffect(() => {
        if (!sellerId || shortfall <= 0) return;
        let cancelled = false;
        void (async () => {
            try {
                // Imported on demand: the web drawer is in the layout of every
                // catalog page, and most visits never get a cart under a
                // minimum.
                const { marketplaceService } = await import('@/services/marketplaceService');
                const rows = await loadShopAddOnCandidates(
                    (query) => marketplaceService.getShopAddOnRows(query),
                    sellerId,
                    shortfall,
                    cartKey ? cartKey.split(',') : [],
                );
                if (!cancelled) setPool({ sellerId, rows });
            } catch {
                // Nothing to offer. The cart's own link to the shop is still there.
            }
        })();
        return () => { cancelled = true; };
    }, [sellerId, shortfall, cartKey]);

    const addOns = shortfall > 0 && pool?.sellerId === sellerId
        ? pickShopAddOns(pool.rows, shortfall, inCartIds)
        : [];

    const shownKey = addOns.map((l) => l.id).join(',');
    useEffect(() => {
        if (!shownKey) return;
        trackShopAddOnsShown(addOns.map(toEventItem));
        // Keyed on the ids shown: `addOns` is a new array on every render.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [shownKey]);

    if (addOns.length === 0) return null;

    return (
        <div className={className}>
            {/* The minimum is always THB, as in the cart's own minimum
                message, whatever currency the prices are shown in. */}
            <p className="text-[10px] font-black uppercase tracking-widest text-amber-300/90 mb-2">
                {t('cart.addFromShop').replace('{min}', `฿${minOrder.toLocaleString()}`)}
            </p>
            <div className="space-y-2">
                {addOns.map((listing) => (
                    // Dashed, so a suggestion does not read as a line already
                    // in the cart.
                    <div key={listing.id} className="flex items-center gap-3 rounded-xl border border-dashed border-white/15 p-2.5">
                        <span className="w-10 h-14 rounded-md bg-brand-darker overflow-hidden shrink-0 border border-white/10">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img
                                src={getThumbnailUrl(listing.card_data.images?.small || listing.card_data.imageUrl)}
                                alt=""
                                loading="lazy"
                                decoding="async"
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
                        <span className="text-sm font-black text-brand-cyan shrink-0">{formatPrice(listing.price)}</span>
                        <button
                            type="button"
                            onClick={() => {
                                trackShopAddOnPicked(toEventItem(listing));
                                onAdd(listing);
                            }}
                            aria-label={`${t('desktop.card.addToCart')}: ${listing.card_data.name}`}
                            className="w-9 h-9 rounded-lg bg-brand-cyan hover:bg-cyan-400 text-brand-darker transition-colors active:scale-95 shrink-0"
                        >
                            <i className="fa-solid fa-plus text-xs" aria-hidden="true"></i>
                        </button>
                    </div>
                ))}
            </div>
        </div>
    );
}

/** The fields lib/commerceEvents.ts reads off a cart item, from a listing row. */
function toEventItem(listing: MarketplaceListing) {
    return {
        id: listing.id,
        cardId: listing.card_id,
        price: listing.price,
        sellerId: listing.seller_id,
        card: listing.card_data,
        is_graded: listing.is_graded,
    };
}
