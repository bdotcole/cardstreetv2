import { jsonLdScript } from '@/lib/jsonLd';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound, permanentRedirect } from 'next/navigation';
import DesktopCardDetail from '@/components/desktop/DesktopCardDetail';
import { getCardPageData, getSetSiblings } from '@/lib/desktopCardData';
import { resolveCardAlias } from '@/lib/cardAliases';
import { buildAlternates, localePrefix, localizedUrl, requestPathLocale, BASE_URL } from '@/lib/i18nRouting';
import { getOptimizedImageUrl } from '@/lib/imageUtils';
import { getGame } from '@/lib/games';
import { isCardPageIndexable } from '@/lib/cardIndexing';
import type { Card, SiblingCard } from '@/types';
import type { MarketplaceListing } from '@/services/marketplaceService';

// Locale is resolved by middleware and passed via the x-cs-lang header (Thai is
// canonical). Reading headers() also opts this route into per-request dynamic
// rendering, so each locale gets its own correct HTML rather than a shared
// cached copy.
async function resolveLang(): Promise<'EN' | 'TH'> {
    return (await headers()).get('x-cs-lang') === 'EN' ? 'EN' : 'TH';
}

function setLine(card: Card): string {
    // Sealed products carry a placeholder collector number ('—'); printing it
    // put a bare "#—" in the <title> and OG tags of every sealed page.
    const number = card.number && !card.isSealed ? `#${card.number}` : '';
    return [setName(card), number, card.rarity].filter(Boolean).join(' ');
}

/** Some catalog rows carry trailing whitespace in the set name. */
function setName(card: Card): string {
    return (card.set || '').trim();
}

function lowestPrice(card: Card, listings: MarketplaceListing[]): number {
    if (listings.length) return Math.min(...listings.map((l) => l.price));
    return card.marketPrice || 0;
}

function thb(amount: number): string {
    return `฿${Math.round(amount).toLocaleString('en-US')}`;
}

/**
 * Two priced cards from the SAME set, used to give an unpriced card page
 * something concrete to say.
 *
 * Offset by the card's own id rather than always taking the top of the list:
 * getSetSiblings hands every card in a set the same twelve tiles, so citing
 * siblings[0] and [1] everywhere would print one identical sentence across the
 * whole set - the templated-text problem this summary exists to avoid.
 *
 * Same-NAME siblings are excluded even though getSetSiblings has already
 * excluded this id: 297 of the ~5.7k unpriced Thai cards share a name with a
 * priced row in their own set (a second printing at a different number), and
 * citing one would read "this card has no price, but other cards like <itself>
 * cost X".
 */
function priceReference(cardId: string, cardName: string, siblings: SiblingCard[]): SiblingCard[] {
    const priced = siblings.filter(
        (s) => !s.fromOtherSet && (s.marketPrice || 0) > 0 && s.name !== cardName,
    );
    if (priced.length < 2) return priced;
    let h = 0;
    for (let i = 0; i < cardId.length; i++) h = (h * 31 + cardId.charCodeAt(i)) >>> 0;
    const start = h % priced.length;
    return [priced[start], priced[(start + 1) % priced.length]];
}

/**
 * One or two sentences of real prose for the card page, which otherwise ships
 * a heading and a price panel with no indexable sentence on it.
 *
 * Deliberately built from THIS card's own facts (name, set, number, rarity,
 * market price, live listing count and floor) rather than a fixed sentence
 * templated across ~86k pages — identical boilerplate at that scale reads as
 * thin content, which both Bing and Semrush already flag on this domain.
 *
 * Prices are a server-render snapshot; the panel below stays live.
 */
function buildCardSummary(
    card: Card,
    listings: MarketplaceListing[],
    lang: 'EN' | 'TH',
    siblings: SiblingCard[] = [],
): string {
    const market = card.marketPrice && card.marketPrice > 0 ? thb(card.marketPrice) : null;
    const count = listings.length;
    const floor = count ? thb(Math.min(...listings.map((l) => l.price))) : null;

    const set = setName(card);

    if (lang === 'EN') {
        // Rarity trails the noun rather than modifying it ("a AR card" vs "an AR
        // card") — rarity codes are letter salad and no a/an rule handles them all.
        const what = [
            card.name,
            card.isSealed ? ' is a sealed product' : ' is a trading card',
            set ? ` from ${set}` : '',
            !card.isSealed && card.number ? ` (#${card.number})` : '',
            !card.isSealed && card.rarity ? `, rarity ${card.rarity}` : '',
            '.',
        ].join('');

        let state: string;
        if (market && count) {
            state = ` The current market price is ${market}, and ${count} ${count === 1 ? 'listing starts' : 'listings start'} at ${floor} from verified sellers with nationwide delivery in Thailand.`;
        } else if (market) {
            state = ` The current market price is ${market}. No one has it listed right now — add it to your wishlist to be alerted when a seller does.`;
        } else if (count) {
            state = ` ${count} ${count === 1 ? 'listing starts' : 'listings start'} at ${floor} from verified sellers with nationwide delivery in Thailand.`;
        } else {
            // No catalog price and nothing listed. The Thai catalog has ~5.5k
            // cards in this state (no English twin the pricing rule can derive
            // from), so this branch is load-bearing, not an edge case.
            const ref = priceReference(card.id, card.name, siblings);
            state = ref.length
                ? ` No market price is on file for it yet. Other cards from ${set || 'the same set'} do have one - ${ref.map((r) => `${r.name} at ${thb(r.marketPrice || 0)}`).join(' and ')} - and you can be alerted the moment a seller lists this card.`
                : ' Track its market price and get alerted when a seller lists one on Cardstreet.';
        }
        return what + state;
    }

    const what = [
        card.name,
        ' เป็น',
        card.isSealed ? 'สินค้าซีล' : 'การ์ด',
        !card.isSealed && card.rarity ? `ระดับ ${card.rarity}` : '',
        set ? ` จากชุด ${set}` : '',
        !card.isSealed && card.number ? ` หมายเลข ${card.number}` : '',
    ].join('');

    let state: string;
    if (market && count) {
        state = ` ราคาตลาดล่าสุดอยู่ที่ ${market} ขณะนี้มี ${count} รายการขายบน Cardstreet เริ่มต้นที่ ${floor} จากผู้ขายที่ยืนยันตัวตนแล้ว จัดส่งทั่วไทย`;
    } else if (market) {
        state = ` ราคาตลาดล่าสุดอยู่ที่ ${market} ขณะนี้ยังไม่มีผู้ขายลงการ์ดใบนี้ กดถูกใจไว้เพื่อรับแจ้งเตือนเมื่อมีรายการขายใหม่`;
    } else if (count) {
        state = ` ขณะนี้มี ${count} รายการขายบน Cardstreet เริ่มต้นที่ ${floor} จากผู้ขายที่ยืนยันตัวตนแล้ว จัดส่งทั่วไทย`;
    } else {
        const ref = priceReference(card.id, card.name, siblings);
        state = ref.length
            ? ` ยังไม่มีราคาตลาดอ้างอิงสำหรับใบนี้ แต่การ์ดใบอื่นในชุด${set ? ` ${set}` : 'เดียวกัน'} มีราคาแล้ว เช่น ${ref.map((r) => `${r.name} ${thb(r.marketPrice || 0)}`).join(' และ ')} กดติดตามไว้เพื่อรับแจ้งเตือนทันทีที่มีผู้ขายลงการ์ดใบนี้`
            : ' เช็คราคาตลาดและรับแจ้งเตือนเมื่อมีผู้ขายลงการ์ดใบนี้ได้บน Cardstreet';
    }
    return what + state;
}

export async function generateMetadata({ params }: { params: Promise<{ cardId: string }> }): Promise<Metadata> {
    const { cardId } = await params;
    const { card, listings } = await getCardPageData(cardId);
    if (!card) {
        return { title: 'Card not found | Cardstreet', robots: { index: false, follow: false } };
    }

    const lang = await resolveLang();
    const line = setLine(card);
    const low = lowestPrice(card, listings);
    const priceTxt = low > 0 ? thb(low) : '';
    // Thai leads with ราคา: price-check is the intent that actually converts here
    // ("เช็คราคาการ์ดโปเกม่อน" is the site's best-ranking query), and branching by
    // locale also stops the bare and /en variants emitting one identical title.
    //
    // BUT only when there is a price to show. ~5.5k Thai cards have no market
    // value and no listing - the 60%-of-English pricing rule cannot derive one
    // without a confident English twin - and a title reading "ราคา <card>" over a
    // page with no price is a promise the page breaks. Those fall back to การ์ด,
    // which still carries the noun Thai buyers search on.
    const hasPrice = low > 0;
    const title =
        lang === 'EN'
            ? `${card.name}${line ? ` — ${line}` : ''} | Cardstreet`
            : `${hasPrice ? 'ราคา' : 'การ์ด'} ${card.name}${line ? ` — ${line}` : ''} | Cardstreet`;
    // The trailing claim follows the same rule: "live market prices" / "ราคาตลาด
    // เรียลไทม์" is true of the site but not of a card that has none, and the
    // description is what the searcher reads before deciding to click.
    const description =
        lang === 'EN'
            ? hasPrice
                ? `Buy ${card.name}${setName(card) ? ` from ${setName(card)}` : ''} on Cardstreet starting at ${priceTxt}. Live market prices, verified sellers, and nationwide shipping in Thailand.`
                : `${card.name}${setName(card) ? ` from ${setName(card)}` : ''} on Cardstreet. See what else in the set is worth, and get alerted when a verified seller lists this card.`
            : hasPrice
              ? `ซื้อ ${card.name}${setName(card) ? ` ชุด ${setName(card)}` : ''} บน Cardstreet เริ่มต้น ${priceTxt} ราคาตลาดเรียลไทม์ ผู้ขายที่ยืนยันแล้ว จัดส่งทั่วไทย`
              : `${card.name}${setName(card) ? ` ชุด ${setName(card)}` : ''} บน Cardstreet ดูราคาการ์ดใบอื่นในชุดเดียวกัน และรับแจ้งเตือนเมื่อมีผู้ขายที่ยืนยันตัวตนแล้วลงการ์ดใบนี้`;

    const ogImage = getOptimizedImageUrl(card.images?.large || card.imageUrl || card.images?.small, 600, 85);

    const pathLocale = await requestPathLocale();
    // Only pages a searcher can use are offered to search engines; the rule and
    // the measurement behind it live in lib/cardIndexing.ts, which the cards
    // sitemap reads too. The rest stay live for people and keep passing their
    // links (noindex, follow). They carry no canonical or hreflang, like every
    // other noindexed route here: annotating a noindexed page is a conflicting
    // signal.
    //
    // The card mapper never leaves the image empty: an imageless catalog row
    // gets a placeholder URL, which is not art.
    const art = card.images?.small || card.images?.large || card.imageUrl || '';
    const indexable = isCardPageIndexable({
        game: card.game,
        hasImage: Boolean(art) && !/\/placeholder\.png$/.test(art),
        marketPrice: card.marketPrice || 0,
        activeListings: listings.length,
    });
    return {
        metadataBase: new URL(BASE_URL),
        title,
        description,
        ...(indexable
            ? { alternates: buildAlternates(`/card/${cardId}`, pathLocale) }
            : { robots: { index: false, follow: true } }),
        openGraph: {
            title,
            description,
            type: 'website',
            siteName: 'Cardstreet',
            url: localizedUrl(`/card/${cardId}`, pathLocale),
            images: ogImage ? [{ url: ogImage }] : undefined,
        },
    };
}

// Merchant-listing fields GSC flags as missing when absent from offers.
// Shipping is Flash Express within Thailand and, since 2026-09-27, is inside
// every listing price: the buyer pays the offer price and no shipping line, so
// the declared rate is 0. Handling (seller dispatch, 1-2 days) and transit
// (1-3 days nationwide) are Flash's real windows.
// Cardstreet has no change-of-mind returns; damaged / not-as-described cases
// are mediated refunds under buyer protection, which is dispute resolution,
// not a merchant return policy — so returns are declared not permitted.
const OFFER_SHIPPING_DETAILS = {
    '@type': 'OfferShippingDetails',
    shippingRate: { '@type': 'MonetaryAmount', value: 0, currency: 'THB' },
    shippingDestination: { '@type': 'DefinedRegion', addressCountry: 'TH' },
    deliveryTime: {
        '@type': 'ShippingDeliveryTime',
        handlingTime: { '@type': 'QuantitativeValue', minValue: 1, maxValue: 2, unitCode: 'DAY' },
        transitTime: { '@type': 'QuantitativeValue', minValue: 1, maxValue: 3, unitCode: 'DAY' },
    },
};
const OFFER_RETURN_POLICY = {
    '@type': 'MerchantReturnPolicy',
    applicableCountry: 'TH',
    returnPolicyCategory: 'https://schema.org/MerchantReturnNotPermitted',
};

// schema.org Product — eligible for rich results and quotable by AI answer
// engines. Offers come from active listings (an AggregateOffer) or fall back to
// the catalog market value. Returns null when there is no price signal at all:
// a Product with no offers/review/aggregateRating is a critical GSC error, so
// those pages ship no Product block rather than a broken one.
function buildProductJsonLd(card: Card, listings: MarketplaceListing[], pathLocale: 'th' | 'en'): Record<string, unknown> | null {
    if (!listings.length && !(card.marketPrice > 0)) return null;

    const image = getOptimizedImageUrl(card.images?.large || card.imageUrl || card.images?.small, 600, 85);
    const line = setLine(card);
    const jsonLd: Record<string, unknown> = {
        '@context': 'https://schema.org',
        '@type': 'Product',
        name: card.name,
        sku: card.id,
        // Follows the URL variant being served so the /en page's Product node
        // does not point at the Thai canonical.
        url: localizedUrl(`/card/${card.id}`, pathLocale),
        description: `${card.name} trading card${line ? ` (${line})` : ''}. Buy and sell on Cardstreet with live market prices, verified sellers, and nationwide delivery in Thailand.`,
        category: 'Trading Card',
        ...(image ? { image: [image] } : {}),
        brand: { '@type': 'Brand', name: getGame(card.game).name },
    };
    if (listings.length) {
        const prices = listings.map((l) => l.price);
        jsonLd.offers = {
            '@type': 'AggregateOffer',
            priceCurrency: 'THB',
            lowPrice: Math.min(...prices),
            highPrice: Math.max(...prices),
            offerCount: listings.length,
            availability: 'https://schema.org/InStock',
            shippingDetails: OFFER_SHIPPING_DETAILS,
            hasMerchantReturnPolicy: OFFER_RETURN_POLICY,
        };
    } else {
        jsonLd.offers = {
            '@type': 'Offer',
            priceCurrency: 'THB',
            price: Math.round(card.marketPrice),
            availability: 'https://schema.org/OutOfStock',
            shippingDetails: OFFER_SHIPPING_DETAILS,
            hasMerchantReturnPolicy: OFFER_RETURN_POLICY,
        };
    }
    return jsonLd;
}

export default async function DesktopCardPage({ params }: { params: Promise<{ cardId: string }> }) {
    const { cardId } = await params;
    const { card, listings, setId, shopMinimums } = await getCardPageData(cardId);
    if (!card) {
        // Catalog dedupes and re-keys left Google holding ids that moved rather
        // than vanished (see lib/cardAliasCandidates.ts). Send those to the live
        // page with a permanent redirect - on the URL variant the request came in
        // on, so /en stays /en - and only 404 when nothing claims the id.
        const canonical = await resolveCardAlias(cardId);
        if (canonical) permanentRedirect(`${localePrefix(await requestPathLocale())}/card/${canonical}`);
        notFound();
    }

    const pathLocale = await requestPathLocale();
    const productJsonLd = buildProductJsonLd(card, listings, pathLocale);
    // Server-rendered so the sibling links are in the initial HTML and crawlable.
    // Sealed products have no set_id and get an empty list, which renders nothing.
    // Fetched BEFORE the summary, which cites them when the card has no price.
    const siblings = await getSetSiblings(setId, cardId);
    const summary = buildCardSummary(card, listings, await resolveLang(), siblings);

    return (
        <>
            {productJsonLd && (
                <script
                    type="application/ld+json"
                    dangerouslySetInnerHTML={{ __html: jsonLdScript(productJsonLd) }}
                />
            )}
            <DesktopCardDetail
                cardId={cardId}
                initialCard={card}
                initialListings={listings}
                shopMinimums={shopMinimums}
                setId={setId}
                summary={summary}
                siblings={siblings}
                pathPrefix={localePrefix(pathLocale)}
            />
        </>
    );
}
