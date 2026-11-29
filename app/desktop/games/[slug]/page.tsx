import { jsonLdScript } from '@/lib/jsonLd';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import { getGameLanding, GAME_LANDINGS } from '@/lib/gameLanding';
import { getGuidesForGame } from '@/lib/guides';
import { getLandingSections } from '@/lib/gameLandingSections';
import { getGame, thaiCardNoun } from '@/lib/games';
import { getAllSets, type SetRow } from '@/lib/setPageData';
import { buildAlternates, localePrefix, localizedUrl, requestPathLocale, BASE_URL, DEFAULT_OG_IMAGE } from '@/lib/i18nRouting';
import { getSetLogoUrl } from '@/lib/imageUtils';
import { getLandingPrices } from '@/lib/gameLandingPrices';
import LandingCtaRow from '@/components/desktop/LandingCtaRow';
import LandingPriceSearch from '@/components/desktop/LandingPriceSearch';
import LandingPriceTable from '@/components/desktop/LandingPriceTable';

// Per-game landing pages (/pokemon, /one-piece, /yugioh, /mtg, /lorcana,
// /riftbound — middleware rewrites those clean URLs here for every device).
// These are the pages that target each game's Thai head terms (การ์ดโปเกมอน,
// การ์ดวันพีช, ...), so everything a crawler needs — copy, set links, FAQ,
// structured data — is server-rendered.

const SETS_SHOWN = 12;

async function resolveLang(): Promise<'EN' | 'TH'> {
    return (await headers()).get('x-cs-lang') === 'EN' ? 'EN' : 'TH';
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
    const { slug } = await params;
    const landing = getGameLanding(slug);
    if (!landing) return { title: 'Not found | Cardstreet', robots: { index: false, follow: false } };

    // Metadata follows the URL variant, never the cs_lang cookie. The bare path
    // IS the Thai canonical, so an English-cookie visitor there must still get
    // the Thai title and description — otherwise title/description and the
    // canonical + og:url below (which already use pathLocale) disagree on the
    // same URL. Same rule as /faq. The visible body stays cookie-driven.
    const pathLocale = await requestPathLocale();
    const lang = pathLocale === 'en' ? 'en' : 'th';
    return {
        metadataBase: new URL(BASE_URL),
        title: landing.title[lang],
        description: landing.description[lang],
        alternates: buildAlternates(`/${landing.slug}`, pathLocale),
        openGraph: {
            images: DEFAULT_OG_IMAGE,
            title: landing.title[lang],
            description: landing.description[lang],
            type: 'website',
            siteName: 'Cardstreet',
            url: localizedUrl(`/${landing.slug}`, pathLocale),
        },
    };
}

function buildJsonLd(
    landing: NonNullable<ReturnType<typeof getGameLanding>>,
    gameName: string,
    sets: SetRow[],
    pathLocale: 'th' | 'en',
) {
    const isThai = pathLocale === 'th';
    const url = localizedUrl(`/${landing.slug}`, pathLocale);
    return {
        '@context': 'https://schema.org',
        '@graph': [
            {
                '@type': 'BreadcrumbList',
                itemListElement: [
                    { '@type': 'ListItem', position: 1, name: 'Cardstreet', item: BASE_URL },
                    { '@type': 'ListItem', position: 2, name: gameName, item: url },
                ],
            },
            {
                '@type': 'CollectionPage',
                name: isThai ? landing.h1.th : landing.h1.en,
                url,
                inLanguage: isThai ? 'th-TH' : 'en-TH',
                isPartOf: { '@id': `${BASE_URL}/#website` },
                mainEntity: {
                    '@type': 'ItemList',
                    itemListElement: sets.map((s, i) => ({
                        '@type': 'ListItem',
                        position: i + 1,
                        name: s.name,
                        url: localizedUrl(`/sets/${s.id}`, pathLocale),
                    })),
                },
            },
            {
                // Locale-matched, like /faq's FAQPage: answer engines quote
                // structured data verbatim, so a Thai canonical page that emits
                // English Q&A gets quoted in English to Thai searchers.
                '@type': 'FAQPage',
                inLanguage: isThai ? 'th-TH' : 'en-TH',
                mainEntity: landing.faqs.map((f) => ({
                    '@type': 'Question',
                    name: isThai ? f.q.th : f.q.en,
                    acceptedAnswer: { '@type': 'Answer', text: isThai ? f.a.th : f.a.en },
                })),
            },
        ],
    };
}

export default async function GameLandingPage({ params }: { params: Promise<{ slug: string }> }) {
    const { slug } = await params;
    const landing = getGameLanding(slug);
    if (!landing) notFound();

    const lang = await resolveLang();
    const isThai = lang === 'TH';
    const l = isThai ? ('th' as const) : ('en' as const);
    // Structured data is a search-engine artifact, so it follows the URL variant
    // like the metadata does, not the visitor's cookie.
    const pathLocale = await requestPathLocale();
    // Internal links follow the URL variant too, so /en/<game> keeps the visitor
    // (and the crawler) inside the English tree instead of bouncing them to Thai.
    const prefix = localePrefix(pathLocale);
    const game = getGame(landing.gameId);

    // Guides for this game. The link surface matters as much as the copy:
    // a guide with no inbound link from the page that already ranks is a guide
    // nobody finds.
    const guides = getGuidesForGame(landing.gameId);

    // Prose sections. Every landing was 3 intro paragraphs + 6 FAQs and nothing
    // else, which capped the head-term pages at 4 h2s and left them thinner than
    // /graded. Chosen per game against that game's own guide coverage - see
    // lib/gameLandingSections.ts.
    const sections = getLandingSections(landing.gameId);

    // The set list and the price list are independent reads; the price list is
    // cached across requests and never throws (lib/gameLandingPrices.ts).
    const [allSets, priceBlocks] = await Promise.all([
        getAllSets(),
        landing.priceCheck
            ? getLandingPrices(landing.gameId, { settleDays: landing.priceCheck.settleDays })
            : Promise.resolve([]),
    ]);
    // Thai takes no space before ล่าสุด after Thai script ("การ์ดโปเกมอน"), but
    // needs one after a Latin game name ("การ์ด Disney Lorcana").
    const thaiNoun = thaiCardNoun(landing.gameId);
    const thaiNounGap = /[฀-๿]$/.test(thaiNoun) ? '' : ' ';
    const gameSets = allSets.filter((s) => s.game === landing.gameId);
    const newest = gameSets.slice(0, SETS_SHOWN);
    const cardCount = gameSets.reduce((sum, s) => sum + (s.total || s.printed_total || 0), 0);

    return (
        <>
            <script
                type="application/ld+json"
                dangerouslySetInnerHTML={{ __html: jsonLdScript(buildJsonLd(landing, game.name, newest, pathLocale)) }}
            />

            <nav className="text-xs text-slate-500 mb-6" aria-label="Breadcrumb">
                <Link href={prefix || '/'} className="hover:text-slate-300 transition-colors">Cardstreet</Link>
                <span className="mx-2">/</span>
                <span className="text-slate-300">{game.name}</span>
            </nav>

            <header className="mb-8">
                <h1 className="text-3xl md:text-4xl font-black text-white tracking-tight">{landing.h1[l]}</h1>
                {gameSets.length > 0 && (
                    <p className="mt-2 text-sm text-slate-400 font-bold">
                        {isThai
                            ? `${gameSets.length.toLocaleString()} ชุด · การ์ดกว่า ${cardCount.toLocaleString()} ใบในแคตตาล็อก`
                            : `${gameSets.length.toLocaleString()} sets · ${cardCount.toLocaleString()}+ cards in the catalog`}
                    </p>
                )}
            </header>

            {/* The price check and the price list come before the prose. /pokemon
                is reached by people searching for a card's price
                ("เช็คราคาการ์ดโปเกม่อน"), and until 2026-11-29 the page made them
                read three paragraphs and showed no price anywhere. On per game:
                see `priceCheck` in lib/gameLanding.ts. */}
            {landing.priceCheck && (
                <>
                    <LandingPriceSearch
                        lang={lang}
                        prefix={prefix}
                        gameId={landing.gameId}
                        heading={isThai ? `เช็คราคา${thaiNoun}` : `Check ${game.shortName} card prices`}
                        hint={landing.priceCheck.searchHint?.[l]}
                        placeholder={isThai ? 'พิมพ์ชื่อการ์ดที่ต้องการเช็คราคา' : 'Type the name of a card'}
                        examples={landing.priceCheck.examples[l]}
                    />

                    <LandingPriceTable
                        blocks={priceBlocks}
                        lang={lang}
                        prefix={prefix}
                        title={isThai ? `ราคา${thaiNoun}${thaiNounGap}ล่าสุด` : `Latest ${game.shortName} card prices`}
                        settleDays={landing.priceCheck.settleDays}
                    />
                </>
            )}

            <section className={`${landing.priceCheck ? 'mt-10 ' : ''}max-w-3xl space-y-4 text-sm md:text-base text-slate-300 leading-relaxed`}>
                {landing.intro[l].map((p) => (
                    <p key={p.slice(0, 24)}>{p}</p>
                ))}
            </section>

            {/* Above the fold-ish, right after the intro rather than only at the
                bottom: this is the page's highest-intent moment, and a reader who
                stops after the first section still gets an offer. */}
            <LandingCtaRow
                lang={lang}
                prefix={prefix}
                gameId={landing.gameId}
                browseLabel={{
                    en: `Browse ${game.name} listings`,
                    // thaiCardNoun, not a fresh Thai string: lib/games.ts is
                    // where Thai game names live, and duplicating them is how
                    // One Piece ended up spelled two ways across the site.
                    th: `ดู${thaiCardNoun(landing.gameId)}ที่ประกาศขาย`,
                }}
            />

            {sections.map((sec) => (
                <section key={sec.h2.en} className="mt-10 max-w-3xl">
                    <h2 className="text-xl font-black text-white mb-3">{sec.h2[l]}</h2>
                    <div className="space-y-3 text-sm md:text-base text-slate-300 leading-relaxed">
                        {sec.body[l].map((para) => (
                            <p key={para.slice(0, 24)}>{para}</p>
                        ))}
                    </div>
                </section>
            ))}

            {newest.length > 0 && (
                <section className="mt-12">
                    <div className="flex items-center justify-between gap-4 mb-4">
                        <h2 className="text-xl font-black text-white">
                            {isThai ? 'ชุดการ์ดล่าสุด' : 'Latest sets'}
                        </h2>
                        {/* Opens the set browser on this game's tab, not on the default one. */}
                        <Link href={`${prefix}/sets?game=${landing.gameId}`} className="text-xs font-bold text-brand-cyan hover:text-cyan-300 transition-colors">
                            {isThai ? 'ดูทุกชุด →' : 'Browse all sets →'}
                        </Link>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
                        {newest.map((s) => {
                            const logo = s.logo_url ? getSetLogoUrl(s.logo_url, 160, 80) : null;
                            return (
                                <Link
                                    key={`${s.id}-${s.language}`}
                                    href={`${prefix}/sets/${s.id}`} prefetch={false}
                                    className="flex items-center gap-3 bg-slate-800/40 border border-white/5 rounded-xl p-3 hover:border-brand-cyan/40 transition-colors"
                                >
                                    <span className="w-16 h-10 shrink-0 flex items-center justify-center">
                                        {logo ? (
                                            // eslint-disable-next-line @next/next/no-img-element
                                            <img src={logo} alt="" loading="lazy" className="max-w-full max-h-full object-contain" />
                                        ) : (
                                            <span className="text-[10px] font-black text-slate-600 uppercase">{s.id}</span>
                                        )}
                                    </span>
                                    <span className="min-w-0">
                                        <span className="block text-sm font-bold text-white truncate">{s.name}</span>
                                        <span className="block text-[11px] text-slate-500">
                                            {(s.total || s.printed_total || 0)} {isThai ? 'ใบ' : 'cards'}
                                            {s.language !== 'en' ? ` · ${s.language.toUpperCase()}` : ''}
                                        </span>
                                    </span>
                                </Link>
                            );
                        })}
                    </div>
                </section>
            )}

            {guides.length > 0 && (
                <section className="mt-12 max-w-3xl">
                    <div className="flex items-center justify-between gap-4 mb-4">
                        <h2 className="text-xl font-black text-white">
                            {isThai ? 'คู่มือและบทความ' : 'Guides'}
                        </h2>
                        <Link href={`${prefix}/guides`} className="text-xs font-bold text-brand-cyan hover:text-cyan-300 transition-colors">
                            {isThai ? 'ดูทั้งหมด →' : 'All guides →'}
                        </Link>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {guides.map((g) => (
                            <Link
                                key={g.slug}
                                href={`${prefix}/guides/${g.slug}`}
                                className="block rounded-xl border border-white/10 bg-white/[0.03] hover:border-brand-cyan/40 hover:bg-white/[0.06] transition-colors p-4"
                            >
                                <span className="block text-sm font-bold text-white">{g.h1[l]}</span>
                                <span className="block mt-1 text-xs text-slate-400 line-clamp-2">{g.description[l]}</span>
                            </Link>
                        ))}
                    </div>
                </section>
            )}

            <section className="mt-12 max-w-3xl">
                <h2 className="text-xl font-black text-white mb-4">
                    {isThai ? 'คำถามที่พบบ่อย' : 'Frequently asked questions'}
                </h2>
                <div className="space-y-2">
                    {landing.faqs.map((f) => (
                        <details key={f.q.en} className="group bg-slate-800/40 border border-white/5 rounded-xl">
                            <summary className="cursor-pointer list-none px-4 py-3 text-sm font-bold text-white flex items-center justify-between gap-3">
                                {f.q[l]}
                                <i className="fa-solid fa-chevron-down text-[10px] text-slate-500 group-open:rotate-180 transition-transform"></i>
                            </summary>
                            <p className="px-4 pb-4 text-sm text-slate-300 leading-relaxed">{f.a[l]}</p>
                        </details>
                    ))}
                </div>
            </section>

            <section className="mt-12">
                <h2 className="text-sm font-black text-slate-400 uppercase tracking-wide mb-3">
                    {isThai ? 'เกมการ์ดอื่น ๆ บน Cardstreet' : 'Other card games on Cardstreet'}
                </h2>
                <div className="flex flex-wrap gap-2">
                    {GAME_LANDINGS.filter((g) => g.slug !== landing.slug).map((g) => (
                        <Link
                            key={g.slug}
                            href={`${prefix}/${g.slug}`}
                            className="px-4 py-1.5 rounded-full text-xs font-bold bg-white/5 text-slate-300 hover:bg-white/10 border border-white/10 transition-colors"
                        >
                            {getGame(g.gameId).name}
                        </Link>
                    ))}
                </div>
            </section>
        </>
    );
}
