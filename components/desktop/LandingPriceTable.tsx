import Link from 'next/link';
import { formatTHB } from '@/lib/currency';
import { getThumbnailUrl } from '@/lib/imageUtils';
import type { LandingPriceBlock } from '@/lib/gameLandingPrices';

/**
 * The price list on a game landing: one block per language, the highest-priced
 * cards of that language's newest set, each row a link to the card page.
 *
 * Server component on purpose. The prices and the card links have to be in the
 * HTML a crawler reads; see lib/gameLandingPrices.ts for why the page needs
 * them at all. A real <table>, because a list of cards and their prices is one.
 */

const LANGUAGE_LABEL: Record<string, { th: string; en: string }> = {
    th: { th: 'การ์ดภาษาไทย', en: 'Thai cards' },
    ja: { th: 'การ์ดภาษาญี่ปุ่น', en: 'Japanese cards' },
    en: { th: 'การ์ดภาษาอังกฤษ', en: 'English cards' },
};

function formatDay(iso: string, isThai: boolean): string | null {
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) return null;
    // Gregorian year in Thai too: the Buddhist-era default (2569) reads as a
    // different date to anyone comparing it with a price site abroad.
    return new Intl.DateTimeFormat(isThai ? 'th-TH-u-ca-gregory' : 'en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'Asia/Bangkok',
    }).format(at);
}

export default function LandingPriceTable({
    blocks,
    lang,
    prefix = '',
    title,
    settleDays = 0,
}: {
    blocks: LandingPriceBlock[];
    lang: 'EN' | 'TH';
    prefix?: string;
    title: string;
    /** Days a set waits before it is listed (LandingPriceOptions.settleDays); the intro line says so. */
    settleDays?: number;
}) {
    if (blocks.length === 0) return null;
    const isThai = lang === 'TH';
    // With a wait the list is not "the newest set", and a collector who knows a
    // newer one is out would read that as a mistake.
    const whichSet = settleDays > 0
        ? (isThai
            ? `การ์ดราคาสูงสุดจากชุดล่าสุดของแต่ละภาษาที่วางขายมาแล้วอย่างน้อย ${settleDays} วัน เพราะราคาของชุดที่เพิ่งออกยังไม่นิ่ง`
            : `The highest-priced cards from the latest set in each language that has been on sale for at least ${settleDays} days; a brand-new set's prices have not settled yet.`)
        : (isThai
            ? 'การ์ดราคาสูงสุดจากชุดล่าสุดของแต่ละภาษา'
            : 'The highest-priced cards from the newest set in each language.');

    let newest: string | null = null;
    for (const b of blocks) if (b.updatedAt && (!newest || b.updatedAt > newest)) newest = b.updatedAt;
    const updated = newest ? formatDay(newest, isThai) : null;

    return (
        <section className="mt-10" aria-labelledby="landing-prices-title">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <h2 id="landing-prices-title" className="text-xl font-black text-white">{title}</h2>
                {updated && (
                    <p className="text-xs font-bold text-slate-500">
                        {isThai ? `อัปเดตราคาล่าสุด ${updated}` : `Prices updated ${updated}`}
                    </p>
                )}
            </div>
            <p className="mt-1 mb-4 max-w-3xl text-sm text-slate-400 leading-relaxed">
                {whichSet}{' '}
                {isThai
                    ? 'ราคาตลาดเป็นเงินบาท แตะที่การ์ดเพื่อดูกราฟราคาและรายการที่ประกาศขาย'
                    : 'Market prices in Thai baht; open a card for its price history and live listings.'}
            </p>

            <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4">
                {blocks.map((block) => {
                    const label = LANGUAGE_LABEL[block.language];
                    return (
                        <div key={block.setId} className="rounded-2xl border border-white/10 bg-slate-800/40 overflow-hidden">
                            <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-white/5">
                                <div className="min-w-0">
                                    <h3 className="text-sm font-black text-white truncate">{block.setName}</h3>
                                    {label && (
                                        <p className="text-[11px] font-bold text-slate-500">{isThai ? label.th : label.en}</p>
                                    )}
                                </div>
                                <Link
                                    href={`${prefix}/sets/${block.setId}`}
                                    prefetch={false}
                                    className="shrink-0 text-xs font-bold text-brand-cyan hover:text-cyan-300 transition-colors"
                                >
                                    {isThai ? 'ดูทั้งชุด →' : 'Whole set →'}
                                </Link>
                            </div>
                            <table className="w-full">
                                <caption className="sr-only">
                                    {isThai ? `ราคาการ์ดชุด ${block.setName}` : `${block.setName} card prices`}
                                </caption>
                                <thead className="sr-only">
                                    <tr>
                                        <th scope="col">{isThai ? 'การ์ด' : 'Card'}</th>
                                        <th scope="col">{isThai ? 'ราคาตลาด' : 'Market price'}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {block.rows.map((row) => {
                                        const thumb = row.imageSmall ? getThumbnailUrl(row.imageSmall) : '';
                                        const detail = [row.number ? `#${row.number}` : '', row.rarity].filter(Boolean).join(' · ');
                                        return (
                                            <tr key={row.id} className="border-t border-white/5 first:border-t-0">
                                                <th scope="row" className="p-0 text-left font-normal">
                                                    <Link
                                                        href={`${prefix}/card/${row.id}`}
                                                        prefetch={false}
                                                        className="flex items-center gap-3 pl-4 pr-2 py-2 hover:bg-white/5 transition-colors"
                                                    >
                                                        <span className="w-9 h-12 shrink-0 rounded overflow-hidden bg-brand-darker border border-white/10">
                                                            {thumb && (
                                                                // eslint-disable-next-line @next/next/no-img-element
                                                                <img src={thumb} alt="" loading="lazy" width={36} height={48} className="w-full h-full object-cover" />
                                                            )}
                                                        </span>
                                                        <span className="min-w-0">
                                                            <span className="block text-sm font-bold text-white truncate">{row.name}</span>
                                                            {row.englishName && (
                                                                <span className="block text-[11px] text-slate-400 truncate">{row.englishName}</span>
                                                            )}
                                                            {detail && (
                                                                <span className="block text-[11px] font-bold text-slate-500 truncate">{detail}</span>
                                                            )}
                                                        </span>
                                                    </Link>
                                                </th>
                                                <td className="pl-2 pr-4 py-2 text-right text-sm font-black text-brand-cyan whitespace-nowrap align-middle">
                                                    {formatTHB(row.marketPrice)}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    );
                })}
            </div>
        </section>
    );
}
