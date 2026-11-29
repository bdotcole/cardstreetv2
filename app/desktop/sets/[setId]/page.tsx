import { jsonLdScript } from '@/lib/jsonLd';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import { getSetPageData, type SetRow } from '@/lib/setPageData';
import { buildAlternates, localePrefix, localizedUrl, requestPathLocale, BASE_URL } from '@/lib/i18nRouting';
import { getSetLogoUrl } from '@/lib/imageUtils';
import { GAMES, getGameLabel, thaiCardNoun } from '@/lib/games';
import { getSetIntro } from '@/lib/setLanding';
import { setTitleName, withEnglishLanguage, withThaiLanguage } from '@/lib/setCodes';
import { SET_LANGUAGE_LABELS } from '@/lib/setGroups';
import { buildSetSummary } from '@/lib/setSummary';
import DesktopSetCards from '@/components/desktop/DesktopSetCards';
import DesktopSetSwitcher from '@/components/desktop/DesktopSetSwitcher';
import LandingCtaRow from '@/components/desktop/LandingCtaRow';
import type { Card } from '@/types';

async function resolveLang(): Promise<'EN' | 'TH'> {
    return (await headers()).get('x-cs-lang') === 'EN' ? 'EN' : 'TH';
}

// Localized game names come from lib/games.ts. The Thai forms matter: the TH
// title reads "การ์ด<game>", so an English label there produced mixed-script
// titles like "การ์ดPokémon".
function gameLabel(game: string, lang: 'EN' | 'TH'): string {
    return getGameLabel(game, lang === 'EN' ? 'en' : 'th');
}


export async function generateMetadata({ params }: { params: Promise<{ setId: string }> }): Promise<Metadata> {
    const { setId } = await params;
    const { set, cards } = await getSetPageData(setId);
    if (!set) return { title: 'Set not found | Cardstreet', robots: { index: false, follow: false } };

    const lang = await resolveLang();
    const count = cards.length || set.printed_total || set.total || 0;
    const game = gameLabel(set.game, lang);
    // Code + language keep twin sets (OP-01 in English and Japanese, MA6 and M6a)
    // from sharing a title. Sets with neither — English Pokemon, MTG, Lorcana,
    // Riftbound — render exactly as before.
    const named = setTitleName(set);
    const title =
        lang === 'EN'
            ? `${named} — ${withEnglishLanguage(game, set.language)} Cards & Prices | Cardstreet`
            : `${named} — ${withThaiLanguage(thaiCardNoun(set.game), set.language)} เช็คราคาและรายการขาย | Cardstreet`;
    const description =
        lang === 'EN'
            ? `Browse all ${count} ${named} ${withEnglishLanguage(game, set.language)} cards with live market prices and listings from verified sellers. Buy and sell on Cardstreet with nationwide shipping in Thailand.`
            : `เลือกชมการ์ด ${named} (${withThaiLanguage(game, set.language)}) ทั้งหมด ${count} ใบ พร้อมราคาตลาดเรียลไทม์และรายการขายจากผู้ขายที่ยืนยันแล้ว ซื้อขายบน Cardstreet จัดส่งทั่วไทย`;

    const ogImage = set.logo_url ? getSetLogoUrl(set.logo_url, 600, 85) : undefined;

    const pathLocale = await requestPathLocale();
    return {
        metadataBase: new URL(BASE_URL),
        title,
        description,
        alternates: buildAlternates(`/sets/${setId}`, pathLocale),
        openGraph: {
            title,
            description,
            type: 'website',
            siteName: 'Cardstreet',
            url: localizedUrl(`/sets/${setId}`, pathLocale),
            images: ogImage ? [{ url: ogImage }] : undefined,
        },
    };
}

// schema.org ItemList — declares the set's cards (and their URLs) so search and
// AI answer engines see this as a structured collection. Capped to keep the
// payload bounded; the full set is linked as crawlable HTML below regardless.
function buildItemListJsonLd(set: SetRow, cards: Card[], lang: 'EN' | 'TH', pathLocale: 'th' | 'en') {
    const items = cards.slice(0, 100).map((c, i) => ({
        '@type': 'ListItem',
        position: i + 1,
        // Must follow the URL variant being served — the /en page previously
        // listed 210 Thai card URLs in its structured data.
        url: localizedUrl(`/card/${c.id}`, pathLocale),
        name: c.name,
    }));
    return {
        '@context': 'https://schema.org',
        '@type': 'ItemList',
        // This read `GAME_LABEL[set.game]` — the whole {en, th} object — so every
        // set page shipped "<set> — [object Object]" in its structured data.
        name: `${set.name} — ${gameLabel(set.game, lang)}`,
        inLanguage: lang === 'EN' ? 'en-TH' : 'th-TH',
        numberOfItems: cards.length,
        itemListElement: items,
    };
}

export default async function DesktopSetPage({ params }: { params: Promise<{ setId: string }> }) {
    const { setId } = await params;
    const { set, cards, neighbors } = await getSetPageData(setId);
    if (!set) notFound();

    const lang = await resolveLang();
    const game = gameLabel(set.game, lang);
    // The crumbs between "Sets" and this set open the browser on this set's
    // own shelf (/sets?game=...&lang=...), so "up" from a Thai One Piece set is
    // the Thai One Piece sets and not the top of the whole catalog. The
    // language crumb only exists where a game has more than one.
    const languageLabel = GAMES.find((g) => g.id === set.game && g.languages.length > 1)
        ? SET_LANGUAGE_LABELS[set.language]?.[lang === 'EN' ? 'en' : 'th']
        : undefined;
    const logo = set.logo_url ? getSetLogoUrl(set.logo_url, 300, 85) : null;
    const intro = getSetIntro(setId);
    const summary = buildSetSummary(set, cards, lang);
    // Internal links follow the URL variant, not the cookie language: on
    // /en/sets/<id> the breadcrumbs and the card grid must stay inside /en.
    const pathLocale = await requestPathLocale();
    const prefix = localePrefix(pathLocale);

    return (
        <div>
            <script
                type="application/ld+json"
                dangerouslySetInnerHTML={{ __html: jsonLdScript(buildItemListJsonLd(set, cards, lang, pathLocale)) }}
            />

            <nav className="text-sm text-slate-500">
                <Link href={prefix || '/'} prefetch={false} className="hover:text-slate-300 transition-colors">{lang === 'EN' ? 'Marketplace' : 'มาร์เก็ตเพลส'}</Link>
                <span className="mx-2">›</span>
                <Link href={`${prefix}/sets`} prefetch={false} className="hover:text-slate-300 transition-colors">{lang === 'EN' ? 'Sets' : 'ชุดการ์ด'}</Link>
                <span className="mx-2">›</span>
                <Link href={`${prefix}/sets?game=${set.game}`} prefetch={false} className="hover:text-slate-300 transition-colors">{game}</Link>
                <span className="mx-2">›</span>
                {languageLabel && (
                    <>
                        <Link href={`${prefix}/sets?game=${set.game}&lang=${set.language}`} prefetch={false} className="hover:text-slate-300 transition-colors">{languageLabel}</Link>
                        <span className="mx-2">›</span>
                    </>
                )}
                <span className="text-slate-300">{set.name}</span>
            </nav>

            <header className="flex flex-wrap items-center justify-between gap-x-8 gap-y-4 mt-6">
                <div className="flex min-w-0 items-center gap-5">
                    {logo && (
                        <div className="relative w-28 h-16 shrink-0">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={logo} alt={set.name} className="w-full h-full object-contain object-left" />
                        </div>
                    )}
                    <div className="min-w-0">
                        <h1 className="text-2xl font-black text-white">{set.name}</h1>
                        <p className="text-sm text-slate-400 mt-1">
                            {game}
                            {` · ${cards.length} ${lang === 'EN' ? 'cards' : 'ใบ'}`}
                            {set.release_date ? ` · ${new Date(set.release_date).getFullYear()}` : ''}
                        </p>
                    </div>
                </div>
                <DesktopSetSwitcher
                    set={{ id: set.id, name: set.name, game: set.game, language: set.language }}
                    newer={neighbors.newer}
                    older={neighbors.older}
                    pathPrefix={prefix}
                />
            </header>

            {intro && (
                <p className="text-sm text-slate-400 leading-relaxed mt-6 max-w-3xl">
                    {lang === 'EN' ? intro.en : intro.th}
                </p>
            )}

            {summary && (
                <p className="text-sm text-slate-500 leading-relaxed mt-3 max-w-3xl">
                    {summary}
                </p>
            )}

            {cards.length === 0 ? (
                <p className="text-slate-500 text-sm mt-10">{lang === 'EN' ? 'No cards found for this set.' : 'ไม่พบการ์ดในชุดนี้'}</p>
            ) : (
                <DesktopSetCards cards={cards} pathPrefix={prefix} />
            )}

            {/* Below the grid here, not above it: a set page's job is the card
                list, and a reader who scrolls the whole set is the one worth
                asking. The game landings put the same row after the intro,
                where the shape of the page is different. */}
            <LandingCtaRow
                lang={lang}
                prefix={prefix}
                gameId={set.game}
                browseLabel={{
                    en: `Browse ${gameLabel(set.game, 'EN')} listings`,
                    th: `ดู${thaiCardNoun(set.game)}ที่ประกาศขาย`,
                }}
            />
        </div>
    );
}
