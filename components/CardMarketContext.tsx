'use client';

import React, { useEffect, useState } from 'react';
import { useTranslation } from '@/lib/hooks/useTranslation';
import { saleConditionLabel, type MarketContext, type PriceSource } from '@/lib/marketContext';

// Where a card's market price comes from and what it has sold for on Cardstreet
// (lib/marketContext.ts says why). One fetch per card per minute, shared by every
// surface that asks: the card page, the listing page and the reprice editor.

const CACHE_MS = 60_000;
const inflight = new Map<string, { at: number; promise: Promise<MarketContext | null> }>();

export function fetchMarketContext(cardId: string, excludeSeller?: string | null): Promise<MarketContext | null> {
  const key = `${cardId}|${excludeSeller || ''}`;
  const hit = inflight.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.promise;
  const qs = excludeSeller ? `?excludeSeller=${encodeURIComponent(excludeSeller)}` : '';
  const promise = fetch(`/api/cards/${encodeURIComponent(cardId)}/market-context${qs}`)
    .then((r) => (r.ok ? (r.json() as Promise<MarketContext>) : null))
    .catch(() => null);
  inflight.set(key, { at: Date.now(), promise });
  return promise;
}

/** null while loading, on an error, or when `cardId` is empty. */
export function useCardMarketContext(
  cardId: string | null | undefined,
  opts: { excludeSeller?: string | null; enabled?: boolean } = {},
): MarketContext | null {
  const { excludeSeller = null, enabled = true } = opts;
  const [context, setContext] = useState<MarketContext | null>(null);
  useEffect(() => {
    setContext(null);
    if (!cardId || !enabled) return;
    let cancelled = false;
    fetchMarketContext(cardId, excludeSeller).then((c) => { if (!cancelled) setContext(c); });
    return () => { cancelled = true; };
  }, [cardId, excludeSeller, enabled]);
  return context;
}

/** The one-line origin of the price, or null when there is nothing worth saying. */
export function priceSourceText(t: (key: string) => string, source: PriceSource | null | undefined): string | null {
  if (!source) return null;
  switch (source.kind) {
    case 'sales':
      if (source.saleCount <= 0) return t('marketContext.fromSalesUnknown');
      return source.saleCount === 1
        ? t('marketContext.fromOneSale')
        : t('marketContext.fromSales').replace('{count}', String(source.saleCount));
    case 'estimate_en':
      return t('marketContext.estimateEn');
    case 'estimate_ja':
      return t('marketContext.estimateJa');
    case 'estimate':
      return t('marketContext.estimate');
    default:
      return null;
  }
}

function saleDate(iso: string, isThai: boolean): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(isThai ? 'th-TH' : 'en-GB', {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: '2-digit' }),
  });
}

interface CardMarketContextProps {
  cardId: string;
  /** Sealed products price from their own table; the panel has nothing for them. */
  hidden?: boolean;
  panelClassName?: string;
  titleClassName?: string;
  formatPrice?: (thb: number) => string;
}

/**
 * "Recent sales on Cardstreet" with the origin of the market price under it.
 * Renders nothing until there is something to show: a card priced by an outside
 * guide that has never sold here gets no panel at all.
 */
const CardMarketContext: React.FC<CardMarketContextProps> = ({
  cardId,
  hidden = false,
  panelClassName = 'bg-slate-800/50 rounded-2xl border border-white/5 p-4',
  titleClassName = 'text-[9px] text-slate-500 font-bold uppercase tracking-widest mb-2',
  formatPrice,
}) => {
  const { t, isThai } = useTranslation();
  const context = useCardMarketContext(cardId, { enabled: !hidden });
  if (hidden || !context) return null;

  const sourceLine = priceSourceText(t, context.priceSource);
  const sales = context.recentSales;
  if (!sourceLine && sales.length === 0) return null;

  const price = formatPrice ?? ((thb: number) => `฿${thb < 1 ? thb.toFixed(2) : Math.round(thb).toLocaleString()}`);

  return (
    <div className={panelClassName} data-testid="card-market-context">
      <p className={titleClassName}>{t('marketContext.recentSalesTitle')}</p>
      {sales.length > 0 ? (
        <ul className="divide-y divide-white/5">
          {sales.map((s, i) => (
            <li key={`${s.soldAt}-${i}`} className="flex items-baseline justify-between gap-3 py-1.5">
              <span className="text-sm font-black text-white tabular-nums">{price(s.priceThb)}</span>
              <span className="min-w-0 flex-1 truncate text-[11px] text-slate-400">{saleConditionLabel(s.condition)}</span>
              <span className="shrink-0 text-[11px] text-slate-500 tabular-nums">{saleDate(s.soldAt, isThai)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[11px] text-slate-400">{t('marketContext.noSalesYet')}</p>
      )}
      {sourceLine && <p className="mt-2 text-[11px] leading-snug text-slate-500">{sourceLine}</p>}
    </div>
  );
};

export default CardMarketContext;
