import React, { useEffect, useState } from 'react';
import { UserProfile, Review } from '@/types';
import RatingStars from './RatingStars';
import ReviewList from './ReviewList';
import ReportModal from './ReportModal';
import { CURRENCY_SYMBOLS } from '@/constants';
import { useTranslation } from '@/lib/hooks/useTranslation';
import { getThumbnailUrl } from '@/lib/imageUtils';
import GradedSlabFrame from './GradedSlabFrame';
import ListingWatchBadge from './ListingWatchBadge';
import RankChip from './rewards/rankChip';
import AvatarFrame from './rewards/AvatarFrame';
import BadgePill from './rewards/BadgePill';
import { createClient } from '@/lib/supabase/client';
import { fetchPublicSellers, type PublicSeller } from '@/lib/publicProfiles';
import { FRAME_STYLES } from '@/lib/rewardTiers';
import { fetchSellerMinOrders, minOrderMessage, minOrderNote, minOrderShortfall } from '@/lib/minOrder';
import { useFollow } from '@/lib/hooks/useFollow';
import ChatOverlay from './chat/ChatOverlay';

interface SellerProfileProps {
    seller: UserProfile;
    listings: any[]; // Using existing listing structure
    reviews: Review[];
    onBack: () => void;
    onSelectListing: (listing: any) => void;
    onAddToCart?: (item: any) => void;
    /** THB already in the buyer's cart from this shop, so the minimum-order
     *  notice can say how much is still missing and update as cards go in. */
    cartTotalForShop?: number;
    /** Opens the cart once the shop minimum is met. */
    onOpenCart?: () => void;
    currency?: string;
    exchangeRate?: number;
    /** Signed-in viewer (null for signed out or guest): drives Follow, and hides it on your own shop. */
    viewerId?: string | null;
    /** Opens the shell's sign-in wall (with this message) when a signed-out viewer taps Follow or Message. */
    onRequireAuth?: (message: string) => void;
}

const SellerProfile: React.FC<SellerProfileProps> = ({ seller, listings, reviews, onBack, onSelectListing, onAddToCart, cartTotalForShop = 0, onOpenCart, currency = 'THB', exchangeRate = 1, viewerId = null, onRequireAuth }) => {
    const [activeTab, setActiveTab] = useState<'shop' | 'reviews' | 'about'>('shop');
    const [isReportModalOpen, setIsReportModalOpen] = useState(false);
    const [chatOpen, setChatOpen] = useState(false);
    const { t, isThai } = useTranslation();

    // Shop minimum order (lib/minOrder.ts). A buyer sent here from a refused
    // Buy Now or a blocked cart needs the target in front of them while they
    // browse, not only on the cart they just left. Fail-soft: no answer, no
    // notice, and the server gate still decides.
    const [minOrder, setMinOrder] = useState(0);
    useEffect(() => {
        if (!seller?.id) return;
        let cancelled = false;
        void fetchSellerMinOrders(createClient(), [seller.id]).then((found) => {
            if (!cancelled) setMinOrder(found[seller.id] ?? 0);
        });
        return () => { cancelled = true; };
    }, [seller?.id]);
    const minShortfall = minOrderShortfall(cartTotalForShop, minOrder);

    // Collector Pass display data (rank + showcased badges) — fetched here
    // rather than threaded through the listing embed so the page is correct
    // no matter which surface navigated to it. Fail-soft: no row, no chrome.
    const [publicSeller, setPublicSeller] = useState<PublicSeller | null>(null);
    // Vacation mode (20260925 migration): a paused shop has no active
    // listings, and an empty grid reads as a dead shop unless we say why.
    // Separate fail-soft select so a missing column can't break the page.
    const [shopPaused, setShopPaused] = useState(false);
    useEffect(() => {
        if (!seller?.id) return;
        let cancelled = false;
        const supabase = createClient();
        fetchPublicSellers(supabase, [seller.id]).then((map) => {
            if (!cancelled) setPublicSeller(map.get(seller.id) ?? null);
        });
        supabase
            .from('public_profiles')
            .select('shop_paused_at')
            .eq('id', seller.id)
            .maybeSingle()
            .then(({ data }) => {
                if (!cancelled) setShopPaused(!!(data as { shop_paused_at?: string | null } | null)?.shop_paused_at);
            }, () => { /* column may not exist yet */ });
        return () => { cancelled = true; };
    }, [seller?.id]);

    const badgeLabel = (key: string) => {
        const lk = `rewards.badge.${key}`;
        const v = t(lk);
        return v === lk ? key.replace(/_/g, ' ') : v;
    };
    const displayedBadges = publicSeller?.displayed_badges ?? seller.badges ?? [];
    const rewardLevel = publicSeller?.reward_level ?? null;
    const wornFrame = publicSeller?.equipped_frame && FRAME_STYLES[publicSeller.equipped_frame]
        ? publicSeller.equipped_frame
        : null;

    const currencySymbol = CURRENCY_SYMBOLS[currency] || currency;

    const isOwnShop = !!viewerId && viewerId === seller.id;
    const follow = useFollow(seller?.id, {
        sellerName: seller.name,
        viewerId,
        onRequireAuth: () => onRequireAuth?.(t('authGate.follow')),
    });

    // Stats. Only numbers we can actually back: the header used to show a
    // "Sales" count read from a field nothing ever set, so every shop, a
    // 4.9-rated one included, said "0 Sales" right beside its rating (2026-11
    // audit). A buyer cannot read another account's orders, so there is no
    // honest sales figure to show here yet; the shop's live listing count is.
    const rating = seller.rating || 0;
    const reviewCount = seller.reviewCount || 0;

    return (
        <div className="bg-brand-darker min-h-screen pb-32 animate-fadeIn relative">
            {/* Background */}
            <div className="absolute top-0 right-0 w-64 h-64 bg-brand-purple/10 rounded-full blur-[80px] pointer-events-none"></div>

            {/* Navbar */}
            <div className="pt-6 px-4 flex items-center gap-4 relative z-10">
                <button onClick={onBack} className="w-10 h-10 rounded-xl glass flex items-center justify-center text-slate-400 hover:text-white transition-colors">
                    <i className="fa-solid fa-arrow-left"></i>
                </button>
                <span className="text-[10px] font-black uppercase tracking-widest text-slate-500">{t('seller.profileTitle')}</span>
            </div>

            {/* Profile Header */}
            <div className="px-6 mt-6 text-center space-y-4 relative z-10">
                <div className="relative mx-auto w-24 h-24">
                    {/* Equipped Collector Pass frame replaces the default ring. */}
                    <AvatarFrame
                        frame={wornFrame}
                        size={96}
                        ringWidth={wornFrame ? undefined : 4}
                        gap={3}
                        fallbackRing="bg-gradient-to-br from-brand-cyan via-brand-purple to-brand-red animate-pulse-slow"
                    >
                        <img src={seller.avatar} className="w-full h-full object-cover" alt={seller.name} />
                    </AvatarFrame>
                </div>

                <div>
                    <h1 className="text-2xl font-black text-white italic skew-x-[-5deg] mb-1">{seller.name}</h1>
                    {(seller.isPartner || displayedBadges.length > 0 || rewardLevel != null) && (
                        <div className="flex items-center justify-center gap-2 mb-3 flex-wrap">
                            {rewardLevel != null && <RankChip level={rewardLevel} variant="page" />}
                            {seller.isPartner && (
                                <span className="px-2.5 py-0.5 rounded-full bg-brand-cyan/10 border border-brand-cyan/30 text-[9px] font-black text-brand-cyan uppercase tracking-wider flex items-center gap-1">
                                    <i className="fa-solid fa-circle-check"></i>
                                    {t('seller.officialPartner')}
                                </span>
                            )}
                            {displayedBadges.map(badge => (
                                <BadgePill key={badge} badge={badge} label={badgeLabel(badge)} />
                            ))}
                        </div>
                    )}

                    <div className="flex justify-center items-center gap-6">
                        <div className="text-center">
                            <p className="text-lg font-black text-white">{reviewCount > 0 ? Number(rating).toFixed(1) : '—'}</p>
                            <RatingStars rating={rating} />
                            <p className="text-[8px] font-bold text-slate-500 uppercase mt-1">{reviewCount} {t('seller.reviews')}</p>
                        </div>
                        <div className="w-[1px] h-8 bg-white/10"></div>
                        <div className="text-center">
                            {/* The shell loads at most 100 of a shop's listings
                                (marketplaceService.getSellerListings), so a full
                                page means "at least this many". */}
                            <p className="text-lg font-black text-white">{listings.length >= 100 ? '100+' : listings.length}</p>
                            <p className="text-[8px] font-bold text-slate-500 uppercase">{t('seller.listingsStat')}</p>
                        </div>
                        {follow.followers !== null && (
                            <>
                                <div className="w-[1px] h-8 bg-white/10"></div>
                                <div className="text-center">
                                    <p className="text-lg font-black text-white">{follow.followers.toLocaleString()}</p>
                                    <p className="text-[8px] font-bold text-slate-500 uppercase">{t('seller.followers')}</p>
                                </div>
                            </>
                        )}
                    </div>
                </div>

                {/* Action Buttons */}
                <div className="flex gap-2 justify-center">
                    {/* Following stays a button: tapping it unfollows, with a toast
                        either way. Hidden on your own shop. */}
                    {!isOwnShop && (
                        <button
                            onClick={() => { void follow.toggle(); }}
                            disabled={follow.busy}
                            aria-pressed={follow.isFollowing}
                            className={`h-10 px-6 rounded-xl font-black text-xs uppercase ${isThai ? 'tracking-normal' : 'tracking-widest'} flex items-center gap-2 active:scale-95 transition-all disabled:opacity-70 ${follow.isFollowing
                                ? 'glass border border-brand-cyan/40 text-brand-cyan'
                                : 'bg-white text-brand-darker hover:scale-105'}`}
                        >
                            {follow.isFollowing && <i className="fa-solid fa-check text-[11px]"></i>}
                            {t(follow.isFollowing ? 'seller.following' : 'seller.follow')}
                        </button>
                    )}
                    {!isOwnShop && (
                        <button
                            onClick={() => {
                                if (!viewerId) { onRequireAuth?.(t('authGate.chat')); return; }
                                setChatOpen(true);
                            }}
                            aria-label={t('chat.message')}
                            title={t('chat.message')}
                            className="h-10 w-10 glass rounded-xl flex items-center justify-center text-brand-cyan hover:bg-brand-cyan/10 transition-colors"
                        >
                            <i className="fa-regular fa-comment-dots"></i>
                        </button>
                    )}
                    <button 
                        onClick={() => setIsReportModalOpen(true)}
                        title="Report Seller"
                        className="h-10 w-10 glass rounded-xl flex items-center justify-center text-slate-400 hover:text-brand-red hover:bg-brand-red/10 transition-colors">
                        <i className="fa-solid fa-flag"></i>
                    </button>
                </div>

                {/* Shop minimum order. Three states: nothing from this shop in
                    the cart yet (standing note), below the minimum (how much is
                    still missing — this is where the buyer lands after a
                    refused Buy Now or a blocked cart), and met (straight to
                    checkout). Amounts are THB: the minimum is a THB rule. */}
                {minOrder > 0 && (
                    minShortfall > 0 && cartTotalForShop > 0 ? (
                        <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 px-5 py-4 text-left">
                            <p className="font-bold text-sm text-amber-300 leading-snug">
                                {minOrderMessage(isThai, minOrder, minShortfall)}
                            </p>
                            <p className="text-slate-400 text-xs mt-1">
                                {t('seller.inYourCart').replace('{amount}', cartTotalForShop.toLocaleString())}
                            </p>
                        </div>
                    ) : cartTotalForShop > 0 ? (
                        <div className="rounded-2xl border border-brand-green/30 bg-brand-green/10 px-5 py-4 flex items-center justify-between gap-3">
                            <div className="text-left min-w-0">
                                <p className="font-bold text-sm text-brand-green">{t('seller.minOrderMet')}</p>
                                <p className="text-slate-400 text-xs mt-0.5 truncate">
                                    {t('seller.inYourCart').replace('{amount}', cartTotalForShop.toLocaleString())}
                                </p>
                            </div>
                            {onOpenCart && (
                                <button
                                    onClick={onOpenCart}
                                    className="shrink-0 h-10 px-4 rounded-xl bg-brand-green text-brand-darker font-black text-[10px] uppercase tracking-widest active:scale-95 transition-all"
                                >
                                    {t('cart.checkout')}
                                </button>
                            )}
                        </div>
                    ) : (
                        <p className="text-xs text-amber-300/90 font-bold">{minOrderNote(isThai, minOrder)}</p>
                    )
                )}
            </div>

            {/* Tabs */}
            <div className="mt-8 border-b border-white/5 px-6 flex gap-6 overflow-x-auto scrollbar-hide">
                {['shop', 'reviews', 'about'].map(tab => (
                    <button
                        key={tab}
                        onClick={() => setActiveTab(tab as any)}
                        className={`pb-3 text-xs font-bold uppercase tracking-widest transition-colors relative ${activeTab === tab ? 'text-white' : 'text-slate-600 hover:text-slate-400'
                            }`}
                    >
                        {t(`seller.${tab}`)}
                        {activeTab === tab && <div className="absolute bottom-0 left-0 w-full h-[2px] bg-brand-cyan"></div>}
                    </button>
                ))}
            </div>

            {/* Content */}
            <div className="p-6 min-h-[300px]">
                {activeTab === 'shop' && shopPaused && (
                    <div className="mb-4 rounded-2xl border border-amber-500/30 bg-amber-500/10 px-5 py-4 text-center">
                        <p className="font-bold text-sm text-amber-300">{t('seller.shopPausedTitle')}</p>
                        <p className="text-slate-400 text-xs mt-0.5 leading-snug">{t('seller.shopPausedBody')}</p>
                    </div>
                )}
                {activeTab === 'shop' && (
                    listings.length === 0 ? (
                        !shopPaused && (
                            <div className="glass p-6 rounded-2xl border border-white/5 text-center text-sm text-slate-500">
                                {t('seller.noListings')}
                            </div>
                        )
                    ) : (
                    <div className="grid grid-cols-2 gap-3">
                        {listings.map(listing => {
                            const slabbed = !!listing.is_graded && !!listing.grading_company;
                            return (
                            <div key={listing.id} className="glass rounded-xl p-2 border border-white/5 group relative active:scale-95 transition-all">
                                <div className="aspect-[3/4] bg-brand-darker rounded-lg mb-2 relative overflow-hidden">
                                    <GradedSlabFrame company={slabbed ? listing.grading_company : null} grade={listing.grade}>
                                        <img src={getThumbnailUrl(listing.card_data.images?.small || listing.card_data.imageUrl)} loading="lazy" decoding="async" className={`w-full h-full ${listing.card_data.isSealed ? 'object-contain p-1' : slabbed ? 'object-contain' : 'object-cover'}`} />
                                    </GradedSlabFrame>
                                    {/* Watchers in place of the condition, as on the
                                        marketplace grid. z-10 lifts it over the tile's
                                        full-size overlay button. */}
                                    <ListingWatchBadge
                                        listing={listing}
                                        onRequireAuth={() => onRequireAuth?.(t('authGate.watch'))}
                                        className={`absolute right-0 z-10 ${slabbed ? 'top-9' : 'top-0'}`}
                                    />
                                </div>
                                <h4 className="text-[10px] font-bold text-white truncate">{listing.card_data.name}</h4>
                                <div className="flex items-center justify-between gap-1">
                                    <p className="text-brand-green font-black text-xs truncate">{currencySymbol}{(listing.price * exchangeRate) < 1 ? (listing.price * exchangeRate).toFixed(2) : Math.round(listing.price * exchangeRate).toLocaleString()}</p>
                                    {/* Sits above the full-tile overlay button (relative z-10) so it
                                        stays clickable; the overlay still handles taps elsewhere. */}
                                    <button
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            onAddToCart?.({
                                                id: listing.id,
                                                cardId: listing.card_id,
                                                card: listing.card_data,
                                                price: listing.price,
                                                sellerId: listing.seller_id,
                                                sellerName: seller.name || listing.seller?.display_name || 'Unknown',
                                                condition: listing.condition,
                                            });
                                        }}
                                        className="relative z-10 w-8 h-8 flex-shrink-0 rounded-full bg-white/5 hover:bg-brand-green hover:text-brand-darker text-brand-green flex items-center justify-center transition-all active:scale-90"
                                        aria-label={`Add ${listing.card_data.name} to cart`}
                                    >
                                        <i className="fa-solid fa-cart-plus text-xs"></i>
                                    </button>
                                </div>
                                <button
                                    onClick={() => onSelectListing(listing)}
                                    className="absolute inset-0 w-full h-full opacity-0"
                                ></button>
                            </div>
                            );
                        })}
                    </div>
                    )
                )}

                {activeTab === 'reviews' && (
                    reviews.length > 0 ? (
                        <ReviewList reviews={reviews} />
                    ) : (
                        <div className="glass p-6 rounded-2xl border border-white/5 text-center text-sm text-slate-500">
                            {t('seller.noReviews')}
                        </div>
                    )
                )}

                {activeTab === 'about' && (
                    <div className="glass p-6 rounded-2xl border border-white/5 space-y-4 text-center">
                        <i className="fa-solid fa-quote-left text-brand-cyan text-2xl opacity-50"></i>
                        <p className="text-sm text-slate-300 italic leading-relaxed">
                            {seller.bio || t('seller.defaultBio')}
                        </p>
                        {/* Shown only once the join year has loaded. The
                            "Avg ship time: N/A" row that sat under it is gone:
                            we do not measure it, and "N/A" on every shop read
                            as a shop with no track record. */}
                        {seller.joinedAt && (
                            <div className="pt-4 border-t border-white/5 flex flex-col gap-2">
                                <div className="flex justify-between text-xs">
                                    <span className="text-slate-500 font-bold uppercase">{t('seller.memberSince')}</span>
                                    <span className="text-white font-mono">{seller.joinedAt}</span>
                                </div>
                            </div>
                        )}
                    </div>
                )}
            </div>
            {chatOpen && viewerId && (
                <ChatOverlay
                    other={{ id: seller.id, username: null, display_name: seller.name, avatar_url: seller.avatar }}
                    viewerId={viewerId}
                    onClose={() => setChatOpen(false)}
                    // Already on this shop: "View shop" just closes the chat.
                    onViewShop={() => setChatOpen(false)}
                />
            )}
            <ReportModal 
                isOpen={isReportModalOpen} 
                onClose={() => setIsReportModalOpen(false)} 
                entityType="seller" 
                entityId={seller.id} 
                entityName={seller.name} 
            />
        </div>
    );
};

export default SellerProfile;
