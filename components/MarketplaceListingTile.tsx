import React from 'react';
import Image from 'next/image';
import { CURRENCY_SYMBOLS } from '@/constants';
import { getThumbnailUrl, shouldSkipNextOptimization, CARD_BLUR_DATA_URL } from '@/lib/imageUtils';
import { useTranslation } from '@/lib/hooks/useTranslation';
import ShippingNote from '@/components/ShippingNote';
import { showShippingNoteOnTile } from '@/lib/shippingDisplay';
import type { MarketplaceListing } from '@/services/marketplaceService';
import { getSellerTrust } from '@/lib/sellerTrust';
import { getDealPercent } from '@/lib/listingDisplay';
import { listingUnits } from '@/lib/listingSiblings';
import SnipeBadge, { isSnipeListing } from '@/components/SnipeBadge';
import GradedSlabFrame from '@/components/GradedSlabFrame';
import ListingWatchBadge from '@/components/ListingWatchBadge';

// OBO offers are behind a single build-time flag; when off, every tile shows
// "Buy Now" regardless of a listing's accepts_offers value.
const OFFERS_ENABLED = process.env.NEXT_PUBLIC_ENABLE_OFFERS === '1';

interface MarketplaceListingTileProps {
  listing: MarketplaceListing;
  /** One of the first tiles on screen: its image is fetched at once, not lazily. */
  eager: boolean;
  /** The 3-column grid, where the price rides the art. */
  compact: boolean;
  currency: string;
  exchangeRate: number;
  /** Signed-in buyer id (null for guests): gates "Make Offer". */
  currentUserId: string | null;
  onOpen: (listing: MarketplaceListing) => void;
  onSellerClick: (seller: NonNullable<MarketplaceListing['seller']>) => void;
  onBuyNow: (listing: MarketplaceListing) => void;
  onMakeOffer: (listing: MarketplaceListing) => void;
  onRequireAuth: () => void;
}

/**
 * One tile of the app's marketplace grid.
 *
 * Memoised, and the grid hands it stable callbacks: the grid's own state
 * (a key typed in the search box, a sort pill, the loading flag) changes
 * several times a second while it is in use, and before 2026-12-03 every one
 * of those redrew every tile on screen. A tile now redraws when its listing
 * does.
 */
const MarketplaceListingTile: React.FC<MarketplaceListingTileProps> = ({
  listing,
  eager,
  compact,
  currency,
  exchangeRate,
  currentUserId,
  onOpen,
  onSellerClick,
  onBuyNow,
  onMakeOffer,
  onRequireAuth,
}) => {
  const { t } = useTranslation();
  const dealPct = getDealPercent(listing.price, listing.card_data.marketPrice);
  const thumbUrl = getThumbnailUrl(listing.card_data.images?.small || listing.card_data.imageUrl);
  // Graded listings render inside the slab frame; its label bar already
  // shows "PSA 10", so the condition badge is dropped and the deal
  // badge drops below the label.
  const slabbed = !!listing.is_graded && !!listing.grading_company;
  // 3-column tiles are image-first: the price rides the bottom edge
  // of the art and the details strip keeps only what has no other
  // home. With six rows of chrome under a ~110px-wide thumbnail the
  // strip was as tall as the card itself.
  //
  // Show "Make Offer" only on offer-accepting listings, and only to a
  // signed-in buyer who isn't the seller. Everyone else (incl. guests
  // and the flag-off case) gets "Buy Now".
  const showMakeOffer =
    OFFERS_ENABLED &&
    listing.accepts_offers === true &&
    !!currentUserId &&
    currentUserId !== listing.seller_id;
  const formatPrice = (thb: number) => {
    const v = thb * exchangeRate;
    return `${CURRENCY_SYMBOLS[currency] || currency}${v < 1 ? v.toFixed(2) : Math.round(v).toLocaleString()}`;
  };
  return (
    <div
      onClick={() => onOpen(listing)}
      className="bg-slate-800/50 border border-white/5 hover:border-brand-cyan/30 rounded-xl overflow-hidden flex flex-col group active:scale-[0.98] transition-all cursor-pointer"
    >
      {/* Card Image — fixed aspect to prevent CLS. The extra wrapper
          lets the snipe badge hang past the image's overflow-hidden
          edge, straddling the image/details boundary. */}
      <div className="relative">
        <div className="relative aspect-[3/4] bg-brand-darker overflow-hidden">
          <GradedSlabFrame company={slabbed ? listing.grading_company : null} grade={listing.grade}>
            <Image
              src={thumbUrl}
              alt={listing.card_data.name || 'Card'}
              fill
              sizes={compact ? '(max-width: 768px) 30vw, 133px' : '(max-width: 768px) 45vw, 200px'}
              loading={eager ? 'eager' : 'lazy'}
              placeholder="blur"
              blurDataURL={CARD_BLUR_DATA_URL}
              unoptimized={shouldSkipNextOptimization(thumbUrl)}
              className={listing.card_data.isSealed ? 'object-contain p-2' : slabbed ? 'object-contain' : 'object-cover'}
            />
          </GradedSlabFrame>
          {dealPct !== null && (
            <span className={`absolute left-1.5 bg-brand-green text-brand-darker text-[9px] font-black px-1.5 py-0.5 rounded-md shadow-lg shadow-black/40 ${slabbed ? 'top-11' : 'top-1.5'}`}>
              -{dealPct}%
            </span>
          )}
          {/* Watchers, where the condition badge used to be: how
              many people have their eye on this card is the nudge;
              the condition still reads on the listing sheet. Below
              the slab label on graded tiles, like the deal badge. */}
          <ListingWatchBadge
            listing={listing}
            onRequireAuth={onRequireAuth}
            className={`absolute right-0 z-10 ${slabbed ? 'top-9' : 'top-0'}`}
          />

          {/* Compact price strip over the card's text box (never its
              artwork). Pointer events pass through so the tap still
              opens the listing. */}
          {compact && (
            <div className="absolute inset-x-0 bottom-0 z-10 px-1.5 pb-1.5 pt-7 bg-gradient-to-t from-black/90 via-black/60 to-transparent pointer-events-none">
              <div className="flex items-baseline gap-1 min-w-0">
                <span className="text-[13px] font-black text-brand-cyan leading-none whitespace-nowrap">
                  {formatPrice(listing.price)}
                </span>
                {dealPct !== null && (
                  <span className="text-[8px] text-slate-400 font-bold line-through truncate">
                    {formatPrice(listing.card_data.marketPrice)}
                  </span>
                )}
                {listingUnits(listing) > 1 && (
                  <span
                    title={t('cart.available').replace('{n}', String(listingUnits(listing)))}
                    className="ml-auto text-[8px] font-black px-1 py-px rounded bg-white/15 text-white whitespace-nowrap"
                  >
                    ×{listingUnits(listing)}
                  </span>
                )}
              </div>
              {showShippingNoteOnTile(listing.price) && (
                <ShippingNote variant="short" tone="light" className="block leading-none mt-1" />
              )}
            </div>
          )}
        </div>
        {!compact && listingUnits(listing) > 1 && (
          <span
            title={t('cart.available').replace('{n}', String(listingUnits(listing)))}
            className="absolute bottom-1.5 left-1.5 z-10 text-[9px] font-black px-1.5 py-0.5 rounded-md bg-black/60 text-white border border-white/10 backdrop-blur-sm"
          >
            ×{listingUnits(listing)}
          </span>
        )}
        {isSnipeListing(listing.price) && (
          <SnipeBadge className="absolute -bottom-3 right-1.5 z-10 h-12 w-auto" />
        )}
      </div>

      {/* Card Details */}
      <div className={`${compact ? 'p-1.5' : 'p-2'} flex flex-col flex-1 min-w-0`}>
        <h3 className={`text-white font-bold truncate ${compact ? 'text-[11px] leading-tight' : 'text-xs'}`}>{listing.card_data.name}</h3>
        <p className={`text-slate-500 font-bold uppercase tracking-wide truncate mt-0.5 ${compact ? 'text-[8px] leading-tight' : 'text-[9px]'}`}>{listing.card_data.set}</p>

        {/* Comfortable grid only: the compact grid shows these on the art */}
        {!compact && (
          <>
            {/* Price — asking price with the market price struck through beside it */}
            <div className="flex items-baseline gap-1.5 mt-auto pt-1.5 min-w-0">
              <p className="text-base font-black text-brand-cyan leading-none whitespace-nowrap">
                {formatPrice(listing.price)}
              </p>
              {dealPct !== null && (
                <p className="text-[9px] text-slate-500 font-bold line-through truncate">
                  {formatPrice(listing.card_data.marketPrice)}
                </p>
              )}
            </div>
            {/* Cheap cards only: below ฿200 the shipping is a large share
                of the total and finding it at the payment screen is a
                bait. Above that it is noise on a tile. */}
            {showShippingNoteOnTile(listing.price) && (
              <ShippingNote variant="short" className="block mt-0.5" />
            )}
          </>
        )}

        {/* Seller */}
        <div
          onClick={(e) => { e.stopPropagation(); if (listing.seller) onSellerClick(listing.seller); }}
          className={`flex items-center gap-1 cursor-pointer hover:bg-white/5 rounded-md p-0.5 -m-0.5 transition-colors ${compact ? 'mt-auto pt-1' : 'mt-1.5'}`}
        >
          <div className={`${compact ? 'w-3 h-3' : 'w-3.5 h-3.5'} rounded-full bg-slate-700 overflow-hidden flex-shrink-0`}>
            {listing.seller?.avatar_url && (
              <img
                src={listing.seller.avatar_url}
                alt=""
                width={14}
                height={14}
                loading="lazy"
                decoding="async"
                className="w-full h-full object-cover"
              />
            )}
          </div>
          <span className="text-[9px] text-slate-400 font-bold truncate">{listing.seller?.display_name || 'Unknown Seller'}</span>
          {(() => {
            const trust = getSellerTrust(listing.seller);
            if (trust.kind === 'partner')
              return <i className="fa-solid fa-circle-check text-[8px] text-brand-cyan flex-shrink-0" title={t('seller.officialPartner')}></i>;
            if (trust.kind === 'new')
              return null;
            return <span className="text-[8px] text-yellow-500 whitespace-nowrap flex-shrink-0">★ {trust.rating.toFixed(1)}</span>;
          })()}
        </div>

        {/* Primary action: Make Offer (OBO) or Buy Now (straight to payment) */}
        {showMakeOffer ? (
          <button
            onClick={(e) => { e.stopPropagation(); onMakeOffer(listing); }}
            className={`${compact ? 'mt-1.5 h-7 text-[9px]' : 'mt-2 h-8 text-[10px]'} w-full rounded-lg bg-brand-cyan/10 border border-brand-cyan/40 text-brand-cyan hover:bg-brand-cyan/20 font-black uppercase tracking-wider flex items-center justify-center gap-1.5 active:scale-95 transition-all`}
            aria-label={`Make an offer on ${listing.card_data.name}`}
          >
            {!compact && <i className="fa-solid fa-hand-holding-dollar"></i>}
            {t('offer.makeOffer')}
          </button>
        ) : (
          <button
            onClick={(e) => { e.stopPropagation(); onBuyNow(listing); }}
            className={`${compact ? 'mt-1.5 h-7 text-[9px]' : 'mt-2 h-8 text-[10px]'} w-full rounded-lg bg-brand-green text-brand-darker hover:bg-brand-green/90 font-black uppercase tracking-wider flex items-center justify-center gap-1.5 shadow-lg shadow-brand-green/20 active:scale-95 transition-all`}
            aria-label={`Buy ${listing.card_data.name} now`}
          >
            {!compact && <i className="fa-solid fa-bolt"></i>}
            {t('marketplace.buyNow')}
          </button>
        )}
      </div>
    </div>
  );
};

export default React.memo(MarketplaceListingTile);
