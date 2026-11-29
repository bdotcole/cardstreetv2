'use client';

import Link from 'next/link';
import { useTranslation } from '@/lib/hooks/useTranslation';
import { PLAY_STORE_URL, IOS_APP_STORE_URL } from '@/lib/appLinks';

// Game landing pages (see middleware GAME_LANDING_PATHS). Sitewide footer links
// are the primary internal-link path search engines use to discover them.
//
// Every <Link> in this footer carries prefetch={false}. The footer is on every
// page, and each of its 17 links started a server run the moment it scrolled
// into view: no route here is static and none has a loading.tsx, so that run
// answers with about 200 bytes of route tree and nothing a click can reuse
// (measured 2026-11-28). The rendered <a href> is unchanged, so crawlers follow
// these exactly as before.
const GAME_LINKS: { href: string; en: string; th: string }[] = [
    { href: '/pokemon', en: 'Pokémon TCG', th: 'การ์ดโปเกมอน' },
    { href: '/one-piece', en: 'One Piece', th: 'การ์ดวันพีช' },
    { href: '/yugioh', en: 'Yu-Gi-Oh!', th: 'การ์ดยูกิ' },
    { href: '/mtg', en: 'Magic: The Gathering', th: 'การ์ด MTG' },
    { href: '/lorcana', en: 'Disney Lorcana', th: 'การ์ด Lorcana' },
    { href: '/riftbound', en: 'Riftbound', th: 'การ์ด Riftbound' },
];

export default function DesktopFooter({ pathPrefix = '' }: {
    // '' on the Thai canonical, '/en' under the English prefix. Resolved by the
    // desktop layout (a server component) and passed down as a plain string,
    // because lib/i18nRouting imports next/headers.
    pathPrefix?: string;
}) {
    const { t, language } = useTranslation();
    return (
        <footer className="border-t border-white/5 mt-16">
            <div className="max-w-screen-2xl mx-auto px-4 md:px-8 py-8 flex flex-col gap-6 text-xs text-slate-500">
                <nav className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2" aria-label={language === 'TH' ? 'เกมการ์ด' : 'Card games'}>
                    {GAME_LINKS.map(({ href, en, th }) => (
                        <Link key={href} href={`${pathPrefix}${href}`} prefetch={false} className="hover:text-slate-300 transition-colors">
                            {language === 'TH' ? th : en}
                        </Link>
                    ))}
                    <Link href={`${pathPrefix}/sets`} prefetch={false} className="hover:text-slate-300 transition-colors">{t('desktop.navSets')}</Link>
                </nav>
                {/* Commercial + seller-acquisition links, sitewide.
                    Measured 2026-09-01: /sell-cards had THREE inbound internal links and none
                    from the homepage, and the seller shops holding the entire active inventory
                    had ZERO links from any content page. With 222 active listings against
                    117,322 card pages, supply is the binding constraint — so a seller-intent
                    click is worth more than a buyer-intent one, and these belong on every page
                    rather than on three. */}
                <nav className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2" aria-label={language === 'TH' ? 'ซื้อขายการ์ด' : 'Buy and sell'}>
                    <Link href={`${pathPrefix}/prices`} prefetch={false} className="hover:text-slate-300 transition-colors">{language === 'TH' ? 'เช็คราคาการ์ด' : 'Check card prices'}</Link>
                    <Link href={`${pathPrefix}/graded`} prefetch={false} className="hover:text-slate-300 transition-colors">{language === 'TH' ? 'ราคาการ์ดเกรด' : 'Graded card prices'}</Link>
                    <Link href={`${pathPrefix}/shops`} prefetch={false} className="hover:text-slate-300 transition-colors">{language === 'TH' ? 'ร้านขายการ์ด' : 'Card shops'}</Link>
                    <Link href={`${pathPrefix}/sell-cards`} prefetch={false} className="hover:text-slate-300 transition-colors">{language === 'TH' ? 'ขายการ์ดของคุณ' : 'Sell your cards'}</Link>
                    <Link href={`${pathPrefix}/guides`} prefetch={false} className="hover:text-slate-300 transition-colors">{language === 'TH' ? 'คู่มือและบทความ' : 'Guides'}</Link>
                </nav>
                {/* App-store links. Sitewide because the public content pages
                    (card / set / seller / game landings) are where search drops
                    people, and until now none of them offered the app at all —
                    the only download paths were the /download QR and a partner
                    referral link, neither of which an organic visitor ever sees. */}
                <nav
                    className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2"
                    aria-label={language === 'TH' ? 'ดาวน์โหลดแอป' : 'Get the app'}
                >
                    <span className="font-bold text-slate-400">
                        {language === 'TH' ? 'โหลดแอป Cardstreet' : 'Get the Cardstreet app'}
                    </span>
                    <a href={PLAY_STORE_URL} target="_blank" rel="noopener noreferrer" className="hover:text-slate-300 transition-colors">
                        <i className="fa-brands fa-google-play mr-1.5"></i>Google Play
                    </a>
                    <a href={IOS_APP_STORE_URL} target="_blank" rel="noopener noreferrer" className="hover:text-slate-300 transition-colors">
                        <i className="fa-brands fa-apple mr-1.5"></i>App Store
                    </a>
                </nav>
                <div className="flex flex-col md:flex-row items-center justify-between gap-4">
                    <p>© {new Date().getFullYear()} Cardstreet TCG</p>
                    <nav className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2">
                        <Link href={`${pathPrefix}/faq`} prefetch={false} className="hover:text-slate-300 transition-colors">{t('desktop.footerFaq')}</Link>
                        <Link href={`${pathPrefix}/help`} prefetch={false} className="hover:text-slate-300 transition-colors">{t('desktop.footerHelp')}</Link>
                        <Link href={`${pathPrefix}/contact`} prefetch={false} className="hover:text-slate-300 transition-colors">{t('desktop.footerContact')}</Link>
                        <Link href={`${pathPrefix}/terms`} prefetch={false} className="hover:text-slate-300 transition-colors">{t('desktop.footerTerms')}</Link>
                        <Link href={`${pathPrefix}/privacy`} prefetch={false} className="hover:text-slate-300 transition-colors">{t('desktop.footerPrivacy')}</Link>
                        {/* Plain anchor on purpose: the ?view= switch needs a full request so
                            middleware can set the cs_view cookie and re-route. nofollow because
                            that re-route is a redirect on every page of the site -- crawlers
                            should not spend budget rediscovering it sitewide.
                            Deliberately NOT locale-prefixed: this leaves the desktop experience
                            entirely, and it is nofollow, so it is not part of the /en crawl path. */}
                        <a href="/?view=mobile" rel="nofollow" className="hover:text-slate-300 transition-colors">{t('desktop.switchToMobile')}</a>
                    </nav>
                </div>
            </div>
        </footer>
    );
}
