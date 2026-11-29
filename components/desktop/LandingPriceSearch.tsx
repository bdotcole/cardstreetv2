'use client';

import { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { pokemonService } from '@/services/pokemonService';
import { formatTHB } from '@/lib/currency';
import { getThumbnailUrl } from '@/lib/imageUtils';
import { flushSettledSearch, trackSettledSearch } from '@/lib/searchEvents';
import type { Card } from '@/types';

/**
 * The price check at the top of a game landing: type a card name, read its
 * market price in the list that appears, tap through to the card page.
 *
 * WHY it exists. People reach /pokemon by searching "check Pokémon card
 * prices", and the page had no box to type a card into. The only search was the
 * site header's, which on a phone sits behind the menu button, and its results
 * show no price. Here the price is on the row, so most visitors have their
 * answer before leaving the page.
 *
 * Same catalog search as the header (services/pokemonService.searchCards:
 * typo-tolerant, Thai / English / Japanese names), scoped to this page's game.
 * Results are inline rather than a dropdown, so nothing floats over the page on
 * a phone and the keyboard never covers a menu.
 */

const MAX_RESULTS = 8;
const DEBOUNCE_MS = 250;

export default function LandingPriceSearch({
    lang,
    prefix = '',
    gameId,
    heading,
    hint,
    placeholder,
    examples = [],
}: {
    lang: 'EN' | 'TH';
    prefix?: string;
    gameId: string;
    heading: string;
    /** The line under the heading; the default names the three Pokémon catalog languages. */
    hint?: string;
    placeholder: string;
    /** Card names offered as one-tap searches. */
    examples?: string[];
}) {
    const isThai = lang === 'TH';
    const headingId = useId();
    const inputRef = useRef<HTMLInputElement>(null);
    const [query, setQuery] = useState('');
    const [results, setResults] = useState<Card[]>([]);
    const [searching, setSearching] = useState(false);
    // The query `results` were found for. The list keeps showing the last
    // results while the next search runs, so the live input is not it.
    const [resultsFor, setResultsFor] = useState('');
    // Latest search wins: a slow earlier query (a typo pass, a cold dictionary
    // load) must never replace the list under a newer one.
    const reqIdRef = useRef(0);

    useEffect(() => {
        const q = query.trim();
        const reqId = ++reqIdRef.current;
        if (q.length < 2) {
            setResults([]);
            setResultsFor('');
            setSearching(false);
            return;
        }
        setSearching(true);
        const controller = new AbortController();
        const timer = setTimeout(async () => {
            let cards: Card[] = [];
            try {
                cards = await pokemonService.searchCards(q, false, undefined, gameId, { signal: controller.signal });
            } catch {
                // A failed search reads as "nothing found"; the header search
                // and the set browser are still on the page.
            }
            if (reqId !== reqIdRef.current) return;
            setResults(cards.slice(0, MAX_RESULTS));
            setResultsFor(q);
            setSearching(false);
            trackSettledSearch({ term: q, resultsCount: cards.length, surface: 'game_landing' });
        }, DEBOUNCE_MS);
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [query, gameId]);

    const showEmpty = !searching && resultsFor.length >= 2 && results.length === 0;

    return (
        <section className="mt-6 max-w-3xl" aria-labelledby={headingId}>
            <h2 id={headingId} className="text-xl font-black text-white">{heading}</h2>
            <p className="mt-1 text-sm text-slate-400 leading-relaxed">
                {hint
                    || (isThai
                        ? 'พิมพ์ชื่อการ์ดเป็นภาษาไทย อังกฤษ หรือญี่ปุ่น แล้วดูราคาตลาดเป็นเงินบาทได้ทันที'
                        : 'Type a card name in Thai, English or Japanese to see its market price in Thai baht.')}
            </p>

            {/* Enter has nowhere better to go than the list already on screen,
                so it only puts the phone keyboard away. */}
            <form
                role="search"
                className="relative mt-3"
                onSubmit={(e) => {
                    e.preventDefault();
                    inputRef.current?.blur();
                }}
            >
                <i className="fa-solid fa-magnifying-glass absolute left-4 top-1/2 -translate-y-1/2 text-slate-500 pointer-events-none"></i>
                <input
                    ref={inputRef}
                    type="search"
                    name="q"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={placeholder}
                    aria-label={heading}
                    autoComplete="off"
                    autoCorrect="off"
                    spellCheck={false}
                    enterKeyHint="search"
                    // 16px: a smaller font makes iOS zoom the page on focus.
                    className="w-full rounded-2xl border border-white/10 bg-white/5 py-3.5 pl-12 pr-4 text-base text-white placeholder:text-slate-500 outline-none focus:border-brand-cyan/60 focus:bg-white/[0.07] transition-colors"
                />
            </form>

            {examples.length > 0 && (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold text-slate-500">{isThai ? 'ลองค้นหา' : 'Try'}</span>
                    {examples.map((name) => (
                        <button
                            key={name}
                            type="button"
                            onClick={() => setQuery(name)}
                            className="rounded-full border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-bold text-slate-300 hover:bg-white/10 transition-colors"
                        >
                            {name}
                        </button>
                    ))}
                </div>
            )}

            <div aria-live="polite">
                {searching && results.length === 0 && (
                    <p className="mt-4 text-sm text-slate-500">{isThai ? 'กำลังค้นหา...' : 'Searching...'}</p>
                )}

                {results.length > 0 && (
                    <ul className={`mt-4 divide-y divide-white/5 overflow-hidden rounded-2xl border border-white/10 bg-slate-800/40 ${searching ? 'opacity-60' : ''}`}>
                        {results.map((card) => {
                            // The mapper fills a missing image with a Pokémon card
                            // back, the wrong picture for a One Piece card; an
                            // empty frame is what the price list shows too.
                            const art = card.images?.small || card.imageUrl || '';
                            const thumb = /\/placeholder\.png$/.test(art) ? '' : getThumbnailUrl(art);
                            // thaiName holds the ENGLISH name of a Thai or Japanese
                            // print (historical naming); it is what makes a
                            // コイキング row readable to someone who typed "magikarp".
                            const englishName = card.thaiName && card.thaiName !== card.name ? card.thaiName : '';
                            return (
                                <li key={card.id}>
                                    <Link
                                        href={`${prefix}/card/${card.id}`}
                                        prefetch={false}
                                        // Send the pending search event before the page changes.
                                        onClick={() => flushSettledSearch('game_landing')}
                                        className="flex items-center gap-3 px-3 py-2.5 hover:bg-white/5 transition-colors"
                                    >
                                        <span className="h-12 w-9 shrink-0 overflow-hidden rounded border border-white/10 bg-brand-darker">
                                            {thumb && (
                                                // eslint-disable-next-line @next/next/no-img-element
                                                <img src={thumb} alt="" loading="lazy" width={36} height={48} className="h-full w-full object-cover" />
                                            )}
                                        </span>
                                        <span className="min-w-0 flex-1">
                                            <span className="block truncate text-sm font-bold text-white">{card.name}</span>
                                            {englishName && (
                                                <span className="block truncate text-[11px] text-slate-400">{englishName}</span>
                                            )}
                                            <span className="block truncate text-[11px] font-bold text-slate-500">
                                                {card.set}
                                                {card.number ? ` · #${card.number}` : ''}
                                            </span>
                                        </span>
                                        <span className="shrink-0 text-right">
                                            {card.marketPrice > 0 ? (
                                                <span className="block text-sm font-black text-brand-cyan">{formatTHB(card.marketPrice)}</span>
                                            ) : (
                                                <span className="block text-[11px] font-bold text-slate-500">
                                                    {isThai ? 'ยังไม่มีราคา' : 'No price yet'}
                                                </span>
                                            )}
                                        </span>
                                    </Link>
                                </li>
                            );
                        })}
                    </ul>
                )}

                {showEmpty && (
                    <p className="mt-4 text-sm text-slate-400">
                        {isThai
                            ? `ไม่พบการ์ดที่ตรงกับ “${resultsFor}” ลองพิมพ์ชื่อภาษาอังกฤษ หรือชื่อให้สั้นลง`
                            : `No card matches “${resultsFor}”. Try the English name, or a shorter one.`}
                    </p>
                )}
            </div>
        </section>
    );
}
