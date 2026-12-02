-- Thai card prices: the English/Japanese match until a card has three sales in the
-- app, then the app's own sales. (apply_thai_price_rule, replacing the 2026-09-21b
-- body; same signature, so this is a plain CREATE OR REPLACE.)
--
-- THE RULE, as the founder stated it on 2026-12-02:
--   under three sales   60% of the confident English twin (or of the Japanese twin
--                       when the English figure is more than 5x it), as before
--   three sales or more the average of the card's most recent ten sales here
--
-- WHAT CHANGES
-- ------------
-- 1. One sale no longer sets a market price. Since 2026-09-07 a single sale at or
--    above the formula price took over at once, and only sales BELOW it needed
--    three. On 2026-12-02 that had 61 cards priced from sales, 49 of them from one
--    sale, 8 at double the formula or more. Rehearsed read-only the same day: 57 of
--    the 61 go back to the formula (median 97 -> 63 baht, 6 of them halve; the
--    largest is MA6-175-th, 450 -> 218) and 6 cards are priced from sales
--    (MATL-020-th, MATK-013-th, MATK-016-th, MA1-055, MA6-165-th, MA3-210), all at
--    the price they show today.
--
-- 2. A real sale under 20 baht counts. The floor (market_value_sale_floor_thb) was
--    written to keep staff seed sales, listed from 1 baht, from becoming a price,
--    on the assumption that only staff sell that low. That stopped being true: on
--    2026-12-02 four ordinary sellers had 157 active listings under 20 baht (one
--    shop, 140) and four such sales since October. With the floor, a 7-baht
--    uncommon could sell a hundred times and never leave the formula. Staff sales
--    are now left out by WHO SOLD, not by price.
--    Scope: this function only. recompute_internal_price (English, Japanese, other
--    games, Thai cards with no twin) and recompute_thai_sealed_price keep the price
--    floor; 24 of the 185 recorded sales fall to them.
--
-- Unchanged: the 60% ratio, the confidence gate, the Japanese-twin band, the
-- language guard, admin pins (never overwritten), the placeholder cleanup, and the
-- return columns. `from_sale_above` is always 0 from now on and
-- `from_sales_avg_below` counts the cards priced from three or more sales; the
-- names are kept so nothing that reads them has to change in the same deploy.
-- New rows carry source_prices.method = 'th_sales_avg'.
--
-- Run it, then run the function once (last statement) to apply the rule today
-- rather than at the 03:45 UTC cron. Safe to re-run.

-- A sale by a staff account is a seed listing, not a market price.
CREATE OR REPLACE FUNCTION public.market_value_sale_is_staff(p_order_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public.orders o
      JOIN public.profiles p ON p.id = o.seller_id
     WHERE o.id = p_order_id
       AND p.role = 'admin'
  );
$function$;

REVOKE ALL ON FUNCTION public.market_value_sale_is_staff(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.market_value_sale_is_staff(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.apply_thai_price_rule(p_card_id text DEFAULT NULL::text, p_min_confidence numeric DEFAULT 0.98, p_ratio numeric DEFAULT 0.60, p_ja_band numeric DEFAULT 5)
 RETURNS TABLE(written integer, from_base integer, from_sale_above integer, from_sales_avg_below integer, placeholders_removed integer, from_ja_band integer)
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_thb_per_usd CONSTANT NUMERIC := 1 / 0.028;
  -- Sales a card needs before its own sales replace the formula.
  v_min_sales   CONSTANT INT := 3;
  -- Once it has them, the price is the average of this many most recent sales.
  v_window      CONSTANT INT := 10;
  v_written     INT := 0;
  v_base        INT := 0;
  v_avg         INT := 0;
  v_removed     INT := 0;
  v_jaband      INT := 0;
BEGIN
  PERFORM set_config('cardstreet.internal_write', 'on', true);

  DROP TABLE IF EXISTS tmp_thai_rule;
  CREATE TEMP TABLE tmp_thai_rule ON COMMIT DROP AS
  WITH mapped AS (
    SELECT DISTINCT ON (m.card_id_th) m.card_id_th, m.card_id_en
      FROM public.card_mappings m
      -- LANGUAGE GUARD: card_id_th must actually be a Thai row. After the
      -- 2026-09-01 JA/TH set relabel, 1,603 mappings point at Japanese cards, and
      -- the INSERT below hard-codes 'th'/'THB' — so without this the rule writes
      -- Thai prices onto Japanese cards.
      JOIN public.pokemon_cards tc ON tc.id = m.card_id_th AND tc.language = 'th'
     WHERE m.card_id_en IS NOT NULL
       AND m.confidence_score >= p_min_confidence
       AND (p_card_id IS NULL OR m.card_id_th = p_card_id)
     ORDER BY m.card_id_th, m.confidence_score DESC, m.verified DESC, m.updated_at DESC
  ),
  en_price AS (
    SELECT DISTINCT ON (mv.card_id) mv.card_id, mv.market_avg, mv.currency
      FROM public.market_values mv
     WHERE mv.card_id IN (SELECT card_id_en FROM mapped)
       AND mv.condition IN ('Raw_NM', 'Near Mint')
       AND mv.market_avg > 0
     ORDER BY mv.card_id, (mv.condition = 'Raw_NM') DESC, mv.last_updated DESC
  ),
  -- The Japanese twin of every Thai card: same set code without the `-th` suffix,
  -- same collector number (the Thai number may carry a "/total" tail; the Japanese
  -- one may too, so both are reduced to the bare number and zero-padded).
  ja_price AS (
    SELECT DISTINCT ON (j.set_id, LPAD(SPLIT_PART(j.number, '/', 1), 4, '0'))
           j.set_id                                        AS ja_set,
           LPAD(SPLIT_PART(j.number, '/', 1), 4, '0')      AS ja_num,
           j.id                                            AS ja_card_id,
           mv.market_avg
             * CASE WHEN mv.currency = 'USD' THEN v_thb_per_usd ELSE 1 END
             * p_ratio                                     AS ja_thb
      FROM public.pokemon_cards j
      JOIN public.market_values mv
        ON mv.card_id = j.id
       AND mv.language = 'jp'
       AND mv.condition = 'Raw_NM'
       AND mv.market_avg > 0
       AND mv.last_updated > NOW() - INTERVAL '30 days'
     WHERE j.language = 'ja'
     ORDER BY j.set_id, ja_num, mv.last_updated DESC
  ),
  base AS (
    SELECT md.card_id_th,
           md.card_id_en,
           ROUND((ep.market_avg
                  * CASE WHEN ep.currency = 'USD' THEN v_thb_per_usd ELSE 1 END
                  * p_ratio)::numeric, 2) AS en_thb,
           ROUND(jp.ja_thb::numeric, 2)   AS ja_thb,
           jp.ja_card_id
      FROM mapped md
      JOIN en_price ep ON ep.card_id = md.card_id_en
      JOIN public.pokemon_cards tc ON tc.id = md.card_id_th
      LEFT JOIN ja_price jp
        ON jp.ja_set = REGEXP_REPLACE(tc.set_id, '-th$', '')
       AND jp.ja_num = LPAD(SPLIT_PART(tc.number, '/', 1), 4, '0')
  ),
  -- THE BAND. Out of band on the HIGH side only -> the Japanese twin becomes the
  -- anchor. Everything else keeps the English anchor untouched.
  banded AS (
    SELECT b.card_id_th,
           b.card_id_en,
           b.en_thb,
           b.ja_thb,
           b.ja_card_id,
           (p_ja_band > 0 AND b.ja_thb IS NOT NULL AND b.ja_thb > 0
              AND b.en_thb > b.ja_thb * p_ja_band)       AS ja_band_hit,
           CASE WHEN p_ja_band > 0 AND b.ja_thb IS NOT NULL AND b.ja_thb > 0
                     AND b.en_thb > b.ja_thb * p_ja_band
                THEN b.ja_thb ELSE b.en_thb END          AS base_thb
      FROM base b
  ),
  -- Every ungraded near-mint sale of the card here, at any price, except a sale by
  -- a staff account (a seed listing). Refunded sales are already gone from the
  -- table (lib/orderRefunds.ts removes them).
  sales AS (
    SELECT s.card_id, s.sale_amount_thb, s.sold_at
      FROM public.market_value_sales s
     WHERE s.language = 'th'
       AND s.condition = 'Raw_NM'
       AND s.is_sealed = false
       AND s.sale_amount_thb > 0
       AND NOT public.market_value_sale_is_staff(s.order_id)
       AND s.card_id IN (SELECT card_id_th FROM banded)
  ),
  agg AS (
    SELECT b.card_id_th,
           b.card_id_en,
           b.base_thb,
           b.en_thb,
           b.ja_thb,
           b.ja_card_id,
           b.ja_band_hit,
           (SELECT COUNT(*) FROM sales s WHERE s.card_id = b.card_id_th)        AS sale_count,
           (SELECT MAX(s.sold_at) FROM sales s WHERE s.card_id = b.card_id_th)  AS last_sale_at,
           (SELECT AVG(x.sale_amount_thb)
              FROM (SELECT s.sale_amount_thb
                      FROM sales s
                     WHERE s.card_id = b.card_id_th
                     ORDER BY s.sold_at DESC
                     LIMIT v_window) x)                                         AS recent_avg
      FROM banded b
  )
  SELECT a.card_id_th,
         a.card_id_en,
         a.base_thb,
         a.en_thb,
         a.ja_thb,
         a.ja_card_id,
         a.ja_band_hit,
         a.sale_count,
         a.last_sale_at,
         CASE WHEN a.sale_count >= v_min_sales THEN 'th_sales_avg'
              WHEN a.ja_band_hit               THEN 'th_ja_band'
              ELSE                                  'th_en_ratio' END      AS method,
         CASE WHEN a.sale_count >= v_min_sales THEN ROUND(a.recent_avg::numeric, 2)
              ELSE                                  a.base_thb END         AS price_thb
    FROM agg a;

  DELETE FROM tmp_thai_rule t
   USING public.market_values mv
   WHERE mv.card_id = t.card_id_th
     AND mv.language = 'th'
     AND mv.condition = 'Raw_NM'
     AND mv.source = 'admin';

  INSERT INTO public.market_values
    (card_id, language, condition, market_avg, currency, source,
     source_links, source_prices, internal_sale_count, internal_last_sale_at,
     game, last_updated, last_priced_at)
  SELECT card_id_th, 'th', 'Raw_NM', price_thb, 'THB',
         CASE WHEN method IN ('th_en_ratio', 'th_ja_band') THEN 'api' ELSE 'cardstreet' END,
         CASE WHEN method = 'th_ja_band'
              THEN jsonb_build_array('Japanese twin ' || ja_card_id,
                                     'English twin ' || card_id_en || ' rejected by band')
              ELSE jsonb_build_array('English twin ' || card_id_en) END,
         jsonb_build_object(
           'method',           method,
           'ratio',            p_ratio,
           'base_thb',         base_thb,
           'en_card_id',       card_id_en,
           'en_thb',           en_thb,
           'ja_card_id',       ja_card_id,
           'ja_thb',           ja_thb,
           -- >1 means the English anchor sits above the Japanese twin. Logged even
           -- when the band does not fire, so the untouched low side stays visible.
           'ja_ratio',         CASE WHEN ja_thb > 0 THEN ROUND((en_thb / ja_thb)::numeric, 3) END,
           'ja_band',          p_ja_band,
           'min_confidence',   p_min_confidence,
           'min_sales',        v_min_sales,
           'sales_considered', sale_count
         ),
         sale_count, last_sale_at, 'pokemon', NOW(), NOW()
    FROM tmp_thai_rule
  ON CONFLICT (card_id, language, condition) DO UPDATE
    SET market_avg            = EXCLUDED.market_avg,
        currency              = 'THB',
        source                = EXCLUDED.source,
        source_links          = EXCLUDED.source_links,
        source_prices         = EXCLUDED.source_prices,
        internal_sale_count   = EXCLUDED.internal_sale_count,
        internal_last_sale_at = EXCLUDED.internal_last_sale_at,
        last_updated          = NOW(),
        last_priced_at        = NOW();
  GET DIAGNOSTICS v_written = ROW_COUNT;

  SELECT COUNT(*) FILTER (WHERE method = 'th_en_ratio'),
         COUNT(*) FILTER (WHERE method = 'th_sales_avg'),
         COUNT(*) FILTER (WHERE method = 'th_ja_band')
    INTO v_base, v_avg, v_jaband
    FROM tmp_thai_rule;

  DELETE FROM public.market_values mv
   WHERE mv.language = 'th'
     AND mv.condition = 'Raw_NM'
     AND mv.source = 'api'
     AND (p_card_id IS NULL OR mv.card_id = p_card_id)
     AND (mv.market_avg <= 10 OR mv.source_prices->>'method' = 'default_floor')
     AND NOT EXISTS (SELECT 1 FROM tmp_thai_rule t WHERE t.card_id_th = mv.card_id);
  GET DIAGNOSTICS v_removed = ROW_COUNT;

  PERFORM set_config('cardstreet.internal_write', 'off', true);

  -- from_sale_above: always 0 since 2026-12-02 (one sale no longer sets a price).
  RETURN QUERY SELECT v_written, v_base, 0, v_avg, v_removed, v_jaband;
END;
$function$;

-- Apply the rule now. One row: written, from_base (formula), from_sale_above (0),
-- from_sales_avg_below (cards priced from three or more sales), placeholders_removed,
-- from_ja_band. Expected on 2026-12-02: about 10,760 written, 6 from sales.
SELECT * FROM public.apply_thai_price_rule();
