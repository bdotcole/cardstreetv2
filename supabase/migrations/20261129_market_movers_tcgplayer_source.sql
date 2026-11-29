-- Market movers learn a third price source, 'tcgplayer'.
--
-- From 2026-11-29 the ungraded price of English One Piece cards is written by
-- app/api/cron/tcgplayer-prices, and its chart points carry source = 'tcgplayer'
-- (lib/tcgplayerPrices.ts says why). compute_market_movers only read
-- 'pricecharting' and 'catalog' points, so without this those cards drop out of
-- the movers list: nothing wrong is shown, they are just never listed.
--
-- The rule that a series only counts against itself is unchanged, and it is what
-- keeps the switch itself off the list: a card whose price went from
-- PriceCharting's $119 to TCGplayer's $0.35 has changed vendor, not moved.
--
-- TWO STEPS, RUN SEPARATELY (CREATE INDEX CONCURRENTLY cannot run inside a
-- transaction, and the SQL Editor wraps a multi-statement run in one). Both are
-- safe to re-run.
--
-- STEP 1, on its own. The function below reads through a partial index whose
-- predicate must name the same source list, so the 2026-10-08 index (two
-- sources) cannot serve it; without this one each lookup walks a card's whole
-- history again and the function does not finish (Sentry CARDSTREET-4Q).

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_price_snapshots_movers_v2
  ON public.price_snapshots (subject_id, language, source, captured_on)
  INCLUDE (market_thb)
  WHERE condition = 'Market' AND source IN ('pricecharting', 'catalog', 'tcgplayer');

-- STEP 2, after step 1 has finished.

CREATE OR REPLACE FUNCTION public.compute_market_movers(
  p_days       INTEGER DEFAULT 7,
  p_min_thb    NUMERIC DEFAULT 50,
  p_min_volume INTEGER DEFAULT 3,
  p_max_rise   NUMERIC DEFAULT 400,
  p_max_drop   NUMERIC DEFAULT 80
)
RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  n INTEGER;
BEGIN
  DELETE FROM public.market_movers WHERE window_days = p_days;

  WITH recent AS (
    SELECT DISTINCT ON (ps.subject_id, ps.language, ps.source)
           ps.subject_id, ps.language, ps.source,
           ps.market_thb AS new_thb, ps.captured_on AS new_on
      FROM public.price_snapshots ps
     WHERE ps.captured_on > current_date - p_days
       AND ps.condition = 'Market'
       AND ps.is_sealed = false
       AND ps.source IN ('pricecharting', 'catalog', 'tcgplayer')
     ORDER BY ps.subject_id, ps.language, ps.source, ps.captured_on DESC
  ),
  paired AS (
    SELECT r.*, b.market_thb AS old_thb, b.captured_on AS old_on
      FROM recent r
      CROSS JOIN LATERAL (
        SELECT ps.market_thb, ps.captured_on
          FROM public.price_snapshots ps
         WHERE ps.subject_id = r.subject_id
           AND ps.language = r.language
           AND ps.condition = 'Market'
           AND ps.source = r.source
           -- Redundant with r.source, but it lets idx_price_snapshots_movers_v2 match.
           AND ps.source IN ('pricecharting', 'catalog', 'tcgplayer')
           AND ps.captured_on <= current_date - p_days
         ORDER BY ps.captured_on DESC
         LIMIT 1
      ) b
  ),
  ranked AS (
    -- A card can carry several series; keep one. TCGplayer first: where it
    -- writes, the PriceCharting series has stopped.
    SELECT DISTINCT ON (p.subject_id, p.language) p.*
      FROM paired p
     ORDER BY p.subject_id, p.language, (p.source = 'tcgplayer') DESC, (p.source = 'pricecharting') DESC
  )
  INSERT INTO public.market_movers
    (window_days, subject_id, language, game, source, old_thb, new_thb, change_pct, old_on, new_on, computed_at)
  SELECT p_days, r.subject_id, r.language, pc.game, r.source, r.old_thb, r.new_thb,
         ROUND((r.new_thb - r.old_thb) / r.old_thb * 100, 1), r.old_on, r.new_on, now()
    FROM ranked r
    JOIN public.pokemon_cards pc ON pc.id = r.subject_id
    LEFT JOIN public.market_values mv
      ON mv.card_id = r.subject_id
     AND mv.condition = 'Raw_NM'
     AND mv.language = CASE r.language WHEN 'ja' THEN 'jp' ELSE r.language END
   WHERE r.old_thb > 0
     AND r.new_thb <> r.old_thb
     AND LEAST(r.old_thb, r.new_thb) >= p_min_thb
     AND (r.new_thb - r.old_thb) / r.old_thb * 100 BETWEEN -p_max_drop AND p_max_rise
     -- The sales-volume floor is PriceCharting's; TCGplayer's feed carries no count.
     AND (r.source <> 'pricecharting'
          OR (mv.source_prices->>'sales_volume') IS NULL
          OR (mv.source_prices->>'sales_volume')::NUMERIC >= p_min_volume);

  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;

-- Optional, once step 2 is in and the next morning's movers run has succeeded:
-- the two-source index is no longer read by anything.
--   DROP INDEX CONCURRENTLY IF EXISTS public.idx_price_snapshots_movers;
