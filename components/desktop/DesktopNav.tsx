'use client'

import React, { useEffect, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import Image from 'next/image';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import AuthModal from '@/components/AuthModal';
import { useDesktopCart } from '@/components/desktop/DesktopCartContext';
import { useTranslation } from '@/lib/hooks/useTranslation';
import { CONSUMER_PRO_ENABLED } from '@/lib/entitlements';
import { useBetaFeatures } from '@/lib/hooks/useBetaFeatures';
import { isEntryPointHidden } from '@/lib/betaFeatures';
import RewardsChip from '@/components/rewards/RewardsChip';
import AvatarFrame from '@/components/rewards/AvatarFrame';
import { useRewardsSummary } from '@/lib/hooks/useRewardsSummary';
import { useUserSettings } from '@/lib/contexts/UserSettingsContext';
import { pokemonService } from '@/services/pokemonService';
import { preloadSearchDictionary } from '@/lib/search/dictionary';
import { trackSearch } from '@/lib/searchEvents';
import { sealedProductToCard } from '@/lib/sealedProduct';
import { getThumbnailUrl } from '@/lib/imageUtils';
import { getGame } from '@/lib/games';
import { searchShops, type ShopSearchResult } from '@/lib/shopSearch';
import { fetchPublicSellers, type PublicSeller } from '@/lib/publicProfiles';
import DesktopChatHost from '@/components/desktop/DesktopChatHost';
import { useChatUnread } from '@/lib/hooks/useChatUnread';
import { CHAT_OPEN_EVENT } from '@/lib/chat';
import { useCardRequest } from '@/lib/hooks/useCardRequest';
import { Card } from '@/types';

// Loaded on first use: the nav is on every desktop page and the request form
// (game and language pickers, the "did you mean" lookup) is rarely opened.
const RequestCardModal = dynamic(() => import('@/components/RequestCardModal'), { ssr: false });

/**
 * The nav's own path, stripped back to the bare route so it can be compared
 * against the unprefixed hrefs in the link table.
 *
 * Rendered paths live under /desktop/* via middleware rewrite, but client-side
 * navigation keeps the clean URL in usePathname, and the English variant keeps
 * its /en prefix in the browser — so all three shapes have to normalize to the
 * same thing or the active-link highlight silently dies on /en.
 */
function normalizePath(pathname: string | null): string {
    return (pathname ?? '/').replace(/^\/desktop/, '').replace(/^\/en(?=\/|$)/, '') || '/';
}

export default function DesktopNav({ pathPrefix = '' }: {
    // '' on the Thai canonical, '/en' under the English prefix. Resolved by the
    // desktop layout (a server component) and passed down as a plain string,
    // because lib/i18nRouting imports next/headers.
    pathPrefix?: string;
}) {
    const router = useRouter();
    const pathname = usePathname();
    const { t, language } = useTranslation();
    // Live Breaks beta: the nav item renders only with the 'live_streams'
    // grant, and the account menu's studio entry only with 'live_broadcast'
    // (both fail closed — invisible to everyone else, matching the /live
    // pages' no-hint posture).
    const { hasBeta } = useBetaFeatures();
    const { updateLanguage } = useUserSettings();
    // Auth state comes from the cart provider — one shared subscription for
    // the whole desktop shell instead of one per component (multiple
    // concurrent getUser() calls were contending on the gotrue auth lock).
    const { items: cartItems, openCart, user, authChecked } = useDesktopCart();
    // Collector Pass chip. Shares one cached summary fetch with the hub host in
    // the desktop layout; null (hidden) when signed out or the flag is off.
    const { summary: rewards } = useRewardsSummary(!!user);
    const [query, setQuery] = useState('');
    const [authOpen, setAuthOpen] = useState(false);
    // Why the sign-in wall is up, when a gated action opened it (the plain
    // Sign in button gives no reason).
    const [authReason, setAuthReason] = useState<string | undefined>(undefined);
    // "Can't find your card?" in the search dropdown. Desktop had no way to
    // ask for a missing card at all: the form lived only in the app's Scan tab.
    const cardRequest = useCardRequest({
        signedIn: authChecked ? !!user : undefined,
        onRequireAuth: () => { setAuthReason(t('authGate.requestCard')); setAuthOpen(true); },
    });
    const [menuOpen, setMenuOpen] = useState(false);
    // Compact-viewport nav drawer. The desktop link row, language toggle and
    // account cluster collapse into this below lg (the pages under /desktop/*
    // are served to phones too — see middleware.ts).
    const [mobileNavOpen, setMobileNavOpen] = useState(false);
    const [results, setResults] = useState<Card[]>([]);
    // Shops whose seller name matches, listed above the cards. Only shops with
    // a username: the seller page is addressed by it.
    const [shopResults, setShopResults] = useState<ShopSearchResult[]>([]);
    // The signed-in user's own public row: the shop name and uploaded avatar
    // (auth metadata only carries the Google name and photo) and the username
    // their shop page is addressed by, for "View my profile".
    const [ownProfile, setOwnProfile] = useState<PublicSeller | null>(null);
    const chatUnread = useChatUnread(!!user);
    const openMessages = () => window.dispatchEvent(new CustomEvent(CHAT_OPEN_EVENT));
    useEffect(() => {
        if (!user?.id) { setOwnProfile(null); return; }
        let cancelled = false;
        void fetchPublicSellers(createClient(), [user.id]).then((map) => {
            if (!cancelled) setOwnProfile(map.get(user.id) ?? null);
        });
        return () => { cancelled = true; };
    }, [user?.id]);
    // The query `results` were found for. The dropdown keeps showing the last
    // results while the next search runs, so the live input is not it.
    const resultsQueryRef = useRef('');
    const [searching, setSearching] = useState(false);
    const [searchOpen, setSearchOpen] = useState(false);
    const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    // Latest search wins: each keystroke bumps the id and aborts the request
    // still in flight, so a slow earlier query (a typo pass, a cold dictionary
    // load) can never replace the dropdown under a newer one.
    const searchReqIdRef = useRef(0);

    // Full-catalog search (not just marketplace listings): debounce the query
    // and hit the same client-side catalog search the sell/explore flows use,
    // across every enabled game and language — no game picker, typing a name
    // is enough. Deliberately ignores the UI language: search is universal, so
    // an English-UI user can find Thai/Japanese prints (and vice versa) via
    // cross-language name matching.
    //
    // Singles and sealed products are searched together: "booster box" or an
    // ETB name has to resolve here, not just under the catalog's sealed tab.
    // Sealed rows ride the same Card shape via sealedProductToCard, so one
    // result list renders both, and /card/[id] resolves sealed ids too (see
    // lib/desktopCardData.ts).
    useEffect(() => {
        const q = query.trim();
        const reqId = ++searchReqIdRef.current;
        if (debounceRef.current) clearTimeout(debounceRef.current);
        if (q.length < 2) {
            setResults([]);
            setShopResults([]);
            resultsQueryRef.current = '';
            setSearchOpen(false);
            setSearching(false);
            return;
        }
        setSearching(true);
        setSearchOpen(true);
        // Aborted by the cleanup below: on the next keystroke, and on unmount.
        const controller = new AbortController();
        debounceRef.current = setTimeout(async () => {
            try {
                // Independent catalogs — one failing must not blank the other.
                const [cards, sealed, shops] = await Promise.all([
                    pokemonService.searchCards(q, false, undefined, 'all', { signal: controller.signal }).catch(() => [] as Card[]),
                    pokemonService.fetchSealedProducts({ game: 'all', q }).catch(() => []),
                    searchShops(q, controller.signal),
                ]);
                if (reqId !== searchReqIdRef.current) return;
                setShopResults(shops.filter((s) => !!s.username).slice(0, 3));
                // Reserve room for sealed rather than letting 8 singles crowd
                // them out — a box search is often the whole intent.
                const sealedCards = sealed.slice(0, 3).map(sealedProductToCard);
                setResults([...cards.slice(0, sealedCards.length ? 6 : 8), ...sealedCards]);
                resultsQueryRef.current = q;
            } catch {
                if (reqId !== searchReqIdRef.current) return;
                setResults([]);
                setShopResults([]);
                resultsQueryRef.current = q;
            } finally {
                if (reqId === searchReqIdRef.current) setSearching(false);
            }
        }, 250);
        return () => {
            if (debounceRef.current) clearTimeout(debounceRef.current);
            controller.abort();
        };
    }, [query]);

    const goToCard = (id: string) => {
        // GA4 `search` on a pick, not per keystroke: the term is the query the
        // picked row was found for.
        trackSearch({ term: resultsQueryRef.current || query, resultsCount: results.length, surface: 'desktop_nav' });
        setSearchOpen(false);
        setQuery('');
        setResults([]);
        router.push(`${pathPrefix}/card/${id}`);
    };

    const goToShop = (username: string) => {
        setSearchOpen(false);
        setQuery('');
        setResults([]);
        setShopResults([]);
        router.push(`${pathPrefix}/seller/${encodeURIComponent(username)}`);
    };

    // Marketplace listings search (the /?q= mode) — dropdown rows deep-link to
    // catalog cards; Enter and the dropdown footer search live listings.
    const goToListings = () => {
        const q = query.trim();
        if (q.length < 2) return;
        // No `search` event here: the /?q= page this opens sends it
        // (desktop_marketplace), with the listings count the user actually
        // sees. Sending one here too counted every Enter search twice.
        setSearchOpen(false);
        setQuery('');
        setResults([]);
        router.push(`${pathPrefix}/?q=${encodeURIComponent(q)}`);
    };

    const handleSearch = (e: React.FormEvent) => {
        e.preventDefault();
        goToListings();
    };

    // The typed text stays in the box: it is what the form opens with, and
    // what the user comes back to if they close the form.
    const requestMissingCard = () => {
        setSearchOpen(false);
        cardRequest.open(query.trim());
    };

    const handleSignOut = async () => {
        setMenuOpen(false);
        await createClient().auth.signOut();
    };

    // The /en tree had ZERO inbound internal links from anywhere on the site:
    // this control was a <button>, so hreflang was the only signal pointing at it,
    // and hreflang is a hint about a page a crawler already found, not a way to
    // find one. It is an <a href> now, and the click actually navigates to the
    // other locale's URL so the address bar, the canonical and the UI language
    // stay in agreement instead of the language flipping underneath a Thai URL.
    //
    // Derived from the pathname so it stays correct even where pathPrefix is not
    // passed. usePathname() reports the browser URL and is typed nullable, and
    // middleware rewrites /en to the bare route — so normalise once, then tolerate
    // either form.
    const currentPath = pathname || '/';
    const isEnPath = pathPrefix === '/en' || currentPath === '/en' || currentPath.startsWith('/en/');
    const barePath = currentPath.startsWith('/en/') ? currentPath.slice(3) : currentPath === '/en' ? '/' : currentPath;
    const otherLocaleHref = isEnPath ? barePath : `/en${barePath === '/' ? '' : barePath}`;

    const toggleLanguage = async (e?: React.MouseEvent) => {
        e?.preventDefault();
        const next = language === 'TH' ? 'EN' : 'TH';
        await updateLanguage(next);
        // Navigating (rather than router.refresh()) means the server pages re-read
        // the locale from the URL prefix, which is also what drives the canonical.
        router.push(otherLocaleHref);
    };

    const displayName =
        ownProfile?.display_name ||
        (user?.user_metadata?.display_name as string) ||
        (user?.user_metadata?.name as string) ||
        user?.email ||
        '';
    const avatarUrl = ownProfile?.avatar_url || (user?.user_metadata?.avatar_url as string | undefined);
    // Without a username there is no shop page yet; Edit profile is where one is set.
    const ownProfileHref = ownProfile?.username
        ? `${pathPrefix}/seller/${encodeURIComponent(ownProfile.username)}`
        : `${pathPrefix}/settings?tab=profile`;

    return (
        // Padded by the top safe-area inset on the header itself, not the page:
        // the header is sticky, so padding anywhere else would scroll away and
        // leave it under the Android status bar again (the native app opens
        // shared wishlists and other real URLs in this shell, drawing under the
        // status bar; the root layout sets --sat for it). 0 on the web.
        <header className="sticky top-0 z-50 border-b border-white/5 bg-brand-darker/90 backdrop-blur" style={{ paddingTop: 'var(--sat)' }}>
            <div className="max-w-screen-2xl mx-auto px-4 md:px-8 h-16 flex items-center gap-3 md:gap-8">
                {/* prefetch={false} on every link in this header, as in the footer.
                    Both sit on every page, no route here is static and none has
                    a loading.tsx, so a prefetch is a server run that answers
                    with about 200 bytes of route tree and nothing a click can
                    reuse. Measured 2026-11-28: 22 such runs per card page, and
                    one per link each time an account menu opened. */}
                <Link href={pathPrefix || '/'} prefetch={false} className="flex items-center gap-3 shrink-0">
                    <Image src="/logo.png" alt="Cardstreet" width={40} height={40} priority className="object-contain" />
                    <span className="hidden sm:block text-lg font-black text-white tracking-tight">Cardstreet</span>
                </Link>

                <div className="flex-1 max-w-xl relative">
                    {searchOpen && (
                        <div className="fixed inset-0 z-40" onClick={() => setSearchOpen(false)}></div>
                    )}
                    <form onSubmit={handleSearch} className="relative z-50">
                        <i className="fa-solid fa-magnifying-glass absolute left-4 top-1/2 -translate-y-1/2 text-slate-500 text-sm"></i>
                        <input
                            type="search"
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            onFocus={() => {
                                // Start the name-dictionary download now, so the
                                // first query doesn't wait on it.
                                preloadSearchDictionary();
                                if (results.length > 0 || shopResults.length > 0) setSearchOpen(true);
                            }}
                            placeholder={t('desktop.searchPlaceholder')}
                            className="w-full bg-white/5 border border-white/10 rounded-xl py-2 pl-11 pr-4 text-sm text-white placeholder:text-slate-500 outline-none focus:border-brand-cyan/50 transition-colors"
                        />
                    </form>

                    {searchOpen && (
                        <div className="absolute z-50 left-0 right-0 top-full mt-2 bg-brand-dark border border-white/10 rounded-xl shadow-2xl shadow-black/50 overflow-hidden max-h-[70vh] overflow-y-auto">
                            {searching && results.length === 0 && shopResults.length === 0 ? (
                                <div className="px-4 py-6 text-center text-sm text-slate-500">
                                    <i className="fa-solid fa-circle-notch fa-spin mr-2"></i>
                                    {language === 'TH' ? 'กำลังค้นหา…' : 'Searching…'}
                                </div>
                            ) : results.length === 0 && shopResults.length === 0 ? (
                                <div className="px-4 py-6 text-center text-sm text-slate-500">
                                    {language === 'TH' ? 'ไม่พบผลลัพธ์' : 'No results found'}
                                </div>
                            ) : (
                                <>
                                {shopResults.length > 0 && (
                                    <div className={results.length > 0 ? 'border-b border-white/5' : ''}>
                                        <p className="px-4 pt-3 pb-1 text-[10px] font-black text-slate-500 uppercase tracking-widest">{t('shopSearch.title')}</p>
                                        {shopResults.map((shop) => (
                                            <button
                                                key={shop.id}
                                                onClick={() => goToShop(shop.username as string)}
                                                className="w-full flex items-center gap-3 px-3 py-2.5 hover:bg-white/5 transition-colors text-left"
                                            >
                                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                                <img
                                                    src={shop.avatar_url || `https://api.dicebear.com/7.x/avataaars/svg?seed=${shop.id}`}
                                                    alt=""
                                                    className="w-9 h-9 rounded-full object-cover bg-brand-darker border border-white/10 shrink-0"
                                                />
                                                <span className="min-w-0">
                                                    <span className="flex items-center gap-1.5 text-sm font-bold text-white truncate">
                                                        <span className="truncate">{shop.display_name || shop.username}</span>
                                                        {shop.is_verified_shop && <i className="fa-solid fa-circle-check text-brand-cyan text-[11px] shrink-0"></i>}
                                                    </span>
                                                    <span className="block text-[11px] text-slate-500 truncate">
                                                        {shop.paused ? t('shopSearch.paused') : t('shopSearch.listings').replace('{n}', shop.listing_count.toLocaleString())}
                                                    </span>
                                                </span>
                                            </button>
                                        ))}
                                    </div>
                                )}
                                {results.map((card) => {
                                    const thumb = getThumbnailUrl(card.images?.small || card.imageUrl);
                                    // thaiName holds the ENGLISH name of a JA/TH
                                    // print (historical naming). Showing it is what
                                    // makes a コイキング row readable to someone who
                                    // typed "magikarp".
                                    const englishName = card.thaiName && card.thaiName !== card.name ? card.thaiName : '';
                                    return (
                                        <button
                                            key={card.id}
                                            onClick={() => goToCard(card.id)}
                                            className="w-full flex items-center gap-3 px-3 py-2.5 hover:bg-white/5 transition-colors text-left"
                                        >
                                            <span className="w-9 h-12 rounded bg-brand-darker overflow-hidden shrink-0 border border-white/10">
                                                {thumb && (
                                                    // Sealed packshots are product renders on their own
                                                    // background — contain them instead of cropping.
                                                    // eslint-disable-next-line @next/next/no-img-element
                                                    <img src={thumb} alt="" loading="lazy" className={`w-full h-full ${card.isSealed ? 'object-contain' : 'object-cover'}`} />
                                                )}
                                            </span>
                                            <span className="min-w-0">
                                                {/* With the extra line, name and English name
                                                    tighten their leading so the three lines
                                                    (18 + 13 + 16.5px) still fit inside the 48px
                                                    thumbnail and the row height doesn't change. */}
                                                <span className={`block text-sm font-bold text-white truncate ${englishName ? 'leading-[18px]' : ''}`}>{card.name}</span>
                                                {englishName && (
                                                    <span className="block text-[11px] leading-[13px] text-slate-400 truncate">{englishName}</span>
                                                )}
                                                <span className="block text-[11px] text-slate-500 font-bold uppercase tracking-wide truncate">
                                                    {card.game && card.game !== 'pokemon' ? `${getGame(card.game).shortName} · ` : ''}
                                                    {card.set}
                                                    {/* Sealed rows carry a placeholder number ('—') — don't print it as "#—". */}
                                                    {!card.isSealed && card.number ? ` · #${card.number}` : ''}
                                                </span>
                                            </span>
                                        </button>
                                    );
                                })}
                                </>
                            )}
                            {query.trim().length >= 2 && (
                                // Stuck to the bottom of the scrolling list:
                                // on a laptop-height window eight results fill
                                // the 70vh box, and both ways onward sat below
                                // its fold.
                                <div className="sticky bottom-0 bg-brand-dark">
                                    <button
                                        onClick={goToListings}
                                        className="w-full flex items-center gap-2.5 px-4 py-3 text-sm font-bold text-brand-cyan hover:bg-white/5 border-t border-white/5 transition-colors text-left"
                                    >
                                        <i className="fa-solid fa-store text-xs"></i>
                                        <span className="truncate">
                                            {t('desktop.searchListingsFor')} &ldquo;{query.trim()}&rdquo;
                                        </span>
                                    </button>
                                    {/* Under results as well as under "No
                                        results": search returns its nearest
                                        matches for almost any text, so a card
                                        the catalog lacks still fills this list. */}
                                    <button
                                        onClick={requestMissingCard}
                                        className="w-full flex items-center gap-2.5 px-4 py-3 text-sm font-bold text-slate-400 hover:bg-white/5 border-t border-white/5 transition-colors text-left"
                                    >
                                        <i className="fa-solid fa-circle-plus text-xs text-brand-cyan"></i>
                                        {/* Wraps, never truncates: cut short in a
                                            narrow box, the words lost are the action. */}
                                        <span className="min-w-0">
                                            {t('cardRequest.cantFind')} <span className="text-brand-cyan whitespace-nowrap">{t('cardRequest.requestIt')}</span>
                                        </span>
                                    </button>
                                </div>
                            )}
                        </div>
                    )}
                </div>

                <nav className="hidden lg:flex items-center gap-6 text-sm font-bold ml-auto shrink-0">
                    {([
                        ['/', t('desktop.navMarketplace')],
                        ...(hasBeta('live_streams') && !isEntryPointHidden('live_streams') ? [['/live', t('desktop.navLive')]] : []),
                        // Timed auction house: GRANT_ONLY, so this entry exists
                        // for explicitly granted accounts alone.
                        ...(hasBeta('auctions') ? [['/auctions', t('auction.entryButton') || 'Auctions']] : []),
                        ['/sets', t('desktop.navSets')],
                        ['/sell', t('desktop.navSell')],
                        ['/orders', t('desktop.navOrders')],
                        ...(CONSUMER_PRO_ENABLED ? [['/premium', t('desktop.navPro')]] : []),
                    ] as [string, string][]).map(([href, label]) => {
                        const current = normalizePath(pathname);
                        const active = current === href;
                        return (
                            <Link
                                key={href}
                                href={`${pathPrefix}${href}`} prefetch={false}
                                className={`transition-colors ${active ? 'text-brand-cyan' : 'text-white hover:text-brand-cyan'}`}
                            >
                                {label}
                            </Link>
                        );
                    })}
                </nav>

                <a
                    href={otherLocaleHref}
                    onClick={toggleLanguage}
                    hrefLang={language === 'TH' ? 'en' : 'th'}
                    className="hidden lg:flex shrink-0 w-10 h-10 items-center justify-center rounded-xl bg-white/5 hover:bg-white/10 transition-colors group"
                    title={language === 'TH' ? 'Switch to English' : 'เปลี่ยนเป็นภาษาไทย'}
                    aria-label={language === 'TH' ? 'Switch to English' : 'Switch to Thai'}
                >
                    <span className="text-[11px] font-black text-slate-300 group-hover:text-white transition-colors">
                        {language}
                    </span>
                </a>

                {rewards && (
                    <div className="shrink-0">
                        <RewardsChip
                            coins={rewards.coins}
                            level={rewards.level}
                            unclaimed={!rewards.checkinClaimedToday}
                            onClick={() => window.dispatchEvent(new Event('cs:openRewards'))}
                            label={t('rewards.title') || 'Rewards'}
                        />
                    </div>
                )}

                <button
                    onClick={openCart}
                    className="relative shrink-0 w-10 h-10 flex items-center justify-center rounded-xl bg-white/5 hover:bg-white/10 transition-colors"
                    aria-label={`Cart, ${cartItems.length} item${cartItems.length === 1 ? '' : 's'}`}
                >
                    <i className="fa-solid fa-cart-shopping text-slate-400"></i>
                    {cartItems.length > 0 && (
                        <span className="absolute -top-1 -right-1 min-w-4 h-4 px-1 bg-brand-red text-white text-[9px] font-black rounded-full flex items-center justify-center border border-brand-darker">
                            {cartItems.length}
                        </span>
                    )}
                </button>

                {user ? (
                    <div className="relative shrink-0 hidden lg:block">
                        <button
                            onClick={() => setMenuOpen((open) => !open)}
                            className="flex items-center gap-2.5 bg-white/5 hover:bg-white/10 rounded-xl pl-1.5 pr-3 py-1.5 transition-colors"
                        >
                            {/* Worn Collector Pass frame at nav scale: 2px ring, no glow. */}
                            <AvatarFrame frame={rewards?.equippedFrame} size={28} ringWidth={2} gap={1} noGlow className="text-[11px] font-black text-white">
                                {avatarUrl ? (
                                    // eslint-disable-next-line @next/next/no-img-element
                                    <img src={avatarUrl} alt="" className="w-full h-full object-cover" />
                                ) : (
                                    displayName.charAt(0).toUpperCase()
                                )}
                            </AvatarFrame>
                            <span className="text-sm font-bold text-white max-w-[140px] truncate">{displayName}</span>
                            {chatUnread.unread > 0 && (
                                <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-brand-cyan text-brand-darker text-[10px] font-black flex items-center justify-center" aria-label={`${chatUnread.unread} unread`}>
                                    {chatUnread.unread}
                                </span>
                            )}
                            <i className="fa-solid fa-chevron-down text-[10px] text-slate-500"></i>
                        </button>

                        {menuOpen && (
                            <>
                                <div className="fixed inset-0 z-40" onClick={() => setMenuOpen(false)}></div>
                                <div className="absolute right-0 top-full mt-2 w-56 bg-brand-dark border border-white/10 rounded-xl shadow-2xl shadow-black/50 overflow-hidden z-50">
                                    <Link
                                        href={ownProfileHref} prefetch={false}
                                        onClick={() => setMenuOpen(false)}
                                        className="block px-4 py-3 text-sm text-slate-300 hover:bg-white/5 transition-colors"
                                    >
                                        <i className="fa-solid fa-store mr-2.5 text-slate-500 w-4 text-center"></i>
                                        {t('desktop.viewProfile')}
                                    </Link>
                                    {chatUnread.available && (
                                        <button
                                            onClick={() => { setMenuOpen(false); openMessages(); }}
                                            className="w-full flex items-center px-4 py-3 text-sm text-slate-300 hover:bg-white/5 transition-colors text-left"
                                        >
                                            <i className="fa-solid fa-comment-dots mr-2.5 text-slate-500 w-4 text-center"></i>
                                            <span className="flex-1">{t('chat.title')}</span>
                                            {chatUnread.unread > 0 && (
                                                <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-brand-cyan text-brand-darker text-[10px] font-black flex items-center justify-center">
                                                    {chatUnread.unread}
                                                </span>
                                            )}
                                        </button>
                                    )}
                                    <Link
                                        href={`${pathPrefix}/collection`} prefetch={false}
                                        onClick={() => setMenuOpen(false)}
                                        className="block px-4 py-3 text-sm text-slate-300 hover:bg-white/5 transition-colors"
                                    >
                                        <i className="fa-solid fa-vault mr-2.5 text-slate-500 w-4 text-center"></i>
                                        {t('desktop.navCollection')}
                                    </Link>
                                    <Link
                                        href={`${pathPrefix}/collection?tab=watching`} prefetch={false}
                                        onClick={() => setMenuOpen(false)}
                                        className="block px-4 py-3 text-sm text-slate-300 hover:bg-white/5 transition-colors"
                                    >
                                        <i className="fa-regular fa-eye mr-2.5 text-slate-500 w-4 text-center"></i>
                                        {t('desktop.navWatching')}
                                    </Link>
                                    {/* Stripe payout account (the mobile Seller Dashboard's card). */}
                                    <Link
                                        href={`${pathPrefix}/settings?tab=payouts`} prefetch={false}
                                        onClick={() => setMenuOpen(false)}
                                        className="block px-4 py-3 text-sm text-slate-300 hover:bg-white/5 transition-colors"
                                    >
                                        <i className="fa-solid fa-wallet mr-2.5 text-slate-500 w-4 text-center"></i>
                                        {t('desktop.settings.sellerPayouts')}
                                    </Link>
                                    {/* Certified breakers only — the feed itself carries no broadcaster entry points. */}
                                    {hasBeta('live_broadcast') && (
                                        <Link
                                            href={`${pathPrefix}/live/studio`} prefetch={false}
                                            onClick={() => setMenuOpen(false)}
                                            className="block px-4 py-3 text-sm text-slate-300 hover:bg-white/5 transition-colors"
                                        >
                                            <i className="fa-solid fa-tower-broadcast mr-2.5 text-slate-500 w-4 text-center"></i>
                                            {t('live.myShows.menuTitle')}
                                        </Link>
                                    )}
                                    <Link
                                        href={`${pathPrefix}/settings?tab=profile`} prefetch={false}
                                        onClick={() => setMenuOpen(false)}
                                        className="block px-4 py-3 text-sm text-slate-300 hover:bg-white/5 transition-colors"
                                    >
                                        <i className="fa-solid fa-user-pen mr-2.5 text-slate-500 w-4 text-center"></i>
                                        {t('desktop.editProfile')}
                                    </Link>
                                    <Link
                                        href={`${pathPrefix}/settings?tab=preferences`} prefetch={false}
                                        onClick={() => setMenuOpen(false)}
                                        className="block px-4 py-3 text-sm text-slate-300 hover:bg-white/5 transition-colors"
                                    >
                                        <i className="fa-solid fa-gear mr-2.5 text-slate-500 w-4 text-center"></i>
                                        {t('desktop.settings.title')}
                                    </Link>
                                    {/* Not locale-prefixed, and a plain anchor: this leaves the
                                        desktop experience entirely and needs a full request so
                                        middleware can set the cs_view cookie. Same call as the
                                        footer's copy of this link. */}
                                    <a
                                        href="/?view=mobile"
                                        className="block px-4 py-3 text-sm text-slate-300 hover:bg-white/5 transition-colors border-t border-white/5"
                                    >
                                        <i className="fa-solid fa-mobile-screen mr-2.5 text-slate-500 w-4 text-center"></i>
                                        {t('desktop.switchToMobile')}
                                    </a>
                                    <button
                                        onClick={handleSignOut}
                                        className="w-full text-left px-4 py-3 text-sm text-slate-300 hover:bg-white/5 transition-colors border-t border-white/5"
                                    >
                                        <i className="fa-solid fa-arrow-right-from-bracket mr-2.5 text-slate-500 w-4 text-center"></i>
                                        {t('desktop.signOut')}
                                    </button>
                                </div>
                            </>
                        )}
                    </div>
                ) : (
                    <button
                        onClick={() => setAuthOpen(true)}
                        className="hidden lg:block shrink-0 bg-brand-cyan hover:bg-cyan-400 text-brand-darker text-sm font-black px-5 py-2 rounded-xl transition-colors"
                    >
                        {t('desktop.signIn')}
                    </button>
                )}

                <button
                    onClick={() => setMobileNavOpen((open) => !open)}
                    className="lg:hidden shrink-0 w-10 h-10 flex items-center justify-center rounded-xl bg-white/5 hover:bg-white/10 transition-colors"
                    aria-label={mobileNavOpen ? 'Close menu' : 'Open menu'}
                    aria-expanded={mobileNavOpen}
                >
                    <i className={`fa-solid ${mobileNavOpen ? 'fa-xmark' : 'fa-bars'} text-slate-300`}></i>
                </button>
            </div>

            {mobileNavOpen && (
                <div className="lg:hidden border-t border-white/5 bg-brand-darker/95 backdrop-blur">
                    <nav className="max-w-screen-2xl mx-auto px-4 py-3 flex flex-col text-sm font-bold">
                        {([
                            ['/', t('desktop.navMarketplace')],
                            ...(hasBeta('live_streams') && !isEntryPointHidden('live_streams') ? [['/live', t('desktop.navLive')]] : []),
                            ...(hasBeta('auctions') ? [['/auctions', t('auction.entryButton') || 'Auctions']] : []),
                            ['/sets', t('desktop.navSets')],
                            ['/sell', t('desktop.navSell')],
                            ['/orders', t('desktop.navOrders')],
                            ...(CONSUMER_PRO_ENABLED ? [['/premium', t('desktop.navPro')]] : []),
                        ] as [string, string][]).map(([href, label]) => {
                            const current = normalizePath(pathname);
                            const active = current === href;
                            return (
                                <Link
                                    key={href}
                                    href={`${pathPrefix}${href}`} prefetch={false}
                                    onClick={() => setMobileNavOpen(false)}
                                    className={`py-2.5 transition-colors ${active ? 'text-brand-cyan' : 'text-white hover:text-brand-cyan'}`}
                                >
                                    {label}
                                </Link>
                            );
                        })}
                        {user && (
                            <Link
                                href={ownProfileHref} prefetch={false}
                                onClick={() => setMobileNavOpen(false)}
                                className="py-2.5 text-white hover:text-brand-cyan transition-colors"
                            >
                                {t('desktop.viewProfile')}
                            </Link>
                        )}
                        {user && chatUnread.available && (
                            <button
                                onClick={() => { setMobileNavOpen(false); openMessages(); }}
                                className="py-2.5 text-left text-white hover:text-brand-cyan transition-colors flex items-center gap-2"
                            >
                                {t('chat.title')}
                                {chatUnread.unread > 0 && (
                                    <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-brand-cyan text-brand-darker text-[10px] font-black flex items-center justify-center">
                                        {chatUnread.unread}
                                    </span>
                                )}
                            </button>
                        )}
                        {user && (
                            <Link
                                href={`${pathPrefix}/collection`} prefetch={false}
                                onClick={() => setMobileNavOpen(false)}
                                className="py-2.5 text-white hover:text-brand-cyan transition-colors"
                            >
                                {t('desktop.navCollection')}
                            </Link>
                        )}
                        {user && (
                            <Link
                                href={`${pathPrefix}/collection?tab=watching`} prefetch={false}
                                onClick={() => setMobileNavOpen(false)}
                                className="py-2.5 text-white hover:text-brand-cyan transition-colors"
                            >
                                {t('desktop.navWatching')}
                            </Link>
                        )}
                        {user && (
                            <Link
                                href={`${pathPrefix}/settings?tab=payouts`} prefetch={false}
                                onClick={() => setMobileNavOpen(false)}
                                className="py-2.5 text-white hover:text-brand-cyan transition-colors"
                            >
                                {t('desktop.settings.sellerPayouts')}
                            </Link>
                        )}
                        {user && hasBeta('live_broadcast') && (
                            <Link
                                href={`${pathPrefix}/live/studio`} prefetch={false}
                                onClick={() => setMobileNavOpen(false)}
                                className="py-2.5 text-white hover:text-brand-cyan transition-colors"
                            >
                                {t('live.myShows.menuTitle')}
                            </Link>
                        )}
                        <div className="flex items-center gap-3 pt-3 mt-1 border-t border-white/5">
                            <a
                                href={otherLocaleHref}
                                onClick={(e) => { setMobileNavOpen(false); toggleLanguage(e); }}
                                hrefLang={language === 'TH' ? 'en' : 'th'}
                                className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-[11px] font-black text-slate-300 transition-colors"
                            >
                                {language === 'TH' ? 'EN' : 'ไทย'}
                            </a>
                            {user ? (
                                <button
                                    onClick={() => { setMobileNavOpen(false); handleSignOut(); }}
                                    className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-slate-300 transition-colors"
                                >
                                    {t('desktop.signOut')}
                                </button>
                            ) : (
                                <button
                                    onClick={() => { setMobileNavOpen(false); setAuthOpen(true); }}
                                    className="px-4 py-2 rounded-xl bg-brand-cyan hover:bg-cyan-400 text-brand-darker font-black transition-colors"
                                >
                                    {t('desktop.signIn')}
                                </button>
                            )}
                        </div>
                    </nav>
                </div>
            )}

            <AuthModal
                isOpen={authOpen}
                onClose={() => { setAuthOpen(false); setAuthReason(undefined); }}
                contextMessage={authReason}
            />
            {cardRequest.isOpen && (
                <RequestCardModal
                    isOpen
                    onClose={cardRequest.close}
                    initialQuery={cardRequest.query}
                    onFoundCard={(card) => router.push(`${pathPrefix}/card/${card.id}`)}
                />
            )}
            <DesktopChatHost pathPrefix={pathPrefix} />
        </header>
    );
}
