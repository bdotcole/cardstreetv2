-- listings: what a seller's browser may write, and nothing after the sale.
--
-- THE HOLES (2026-11 audit). The listings policies date from the first schema:
--   INSERT  WITH CHECK (auth.uid() = seller_id)
--   UPDATE  USING      (auth.uid() = seller_id)      -- no column limit, no WITH CHECK
--   DELETE  USING      (auth.uid() = seller_id)
-- and the client roles hold table-level INSERT / UPDATE / DELETE. Every other
-- rule lived in the app (services/marketplaceService.ts, the listing form), so
-- a signed-in seller could, with the public key and their own session:
--
--   1. Rewrite a SOLD listing. An order stores no copy of the item: the order
--      page, the emails, the admin order view and a dispute all read the card,
--      condition, grade and photos through orders.listing_id. card_data,
--      condition and the photo URLs could be changed after payment, and the
--      row could be deleted (orders.listing_id is ON DELETE SET NULL, so the
--      order then shows nothing at all).
--   2. Put a sold or reserved listing back on the market
--      (update status = 'active'), so one card could be bought twice.
--   3. Insert a listing as 'active' without finishing Stripe onboarding, or
--      flip a draft to 'active' by hand. The "identified seller" gate
--      (lib/profileValidation.ts) only ran in the browser.
--   4. Insert a row already 'sold' or 'removed', or with created_at / sold_at
--      of their choosing.
--
-- Measured read-only on 2026-11-30 before this ran: no sold listing had been
-- edited after its sale, no order had lost its listing, no listing had two
-- open orders, and no listing on the market belonged to a seller without
-- Stripe details. The holes were open, not used.
--
-- THE FIX has three layers, each small:
--   A. Column grants (the profiles pattern, 20261115): the client roles lose
--      table-level INSERT / UPDATE / DELETE and get back only the columns the
--      app writes with a user session. card_id, card_data, condition, grade
--      and the photo URLs are write-once for a seller; created_at, sold_at,
--      deal_ratio and stale_nudged_at are never theirs.
--   B. A trigger for what a grant cannot say: nothing changes on a sold row,
--      the only status move a seller makes is taking a listing off the market,
--      and a row enters the market only for a seller who finished Stripe.
--   C. No client delete. The app never deletes a listing (it cancels), so the
--      policy goes.
--
-- WHO IS AFFECTED: only direct writes by the `authenticated` / `anon` roles
-- (the browser, and /api/listings, which inserts with the user's session). NOT
-- affected: the service role (checkout, refunds, fulfilment, draft publish,
-- moderation, auctions, bulk import, every cron), the SQL Editor, and
-- SECURITY DEFINER functions such as set_shop_paused(), which run as their
-- owner.
--
-- THE ALLOWLIST is every listings column the app writes with a user session
-- (audited 2026-11-30):
--   INSERT  services/marketplaceService.ts createListing, setListingUnits
--           app/api/listings/route.ts POST
--             seller_id, card_id, card_data, price, condition, is_graded,
--             grading_company, grade, image_front_url, image_back_url,
--             accepts_offers, status
--   UPDATE  services/marketplaceService.ts (reprice, cancel, lower quantity)
--             price, status
-- If you add a user-session write to another column, grant it below in the
-- same change, or the write fails with "permission denied for table listings".
--
-- NOT ENFORCED HERE, on purpose: the 20 baht minimum asking price
-- (lib/pricingFloors.ts). It is a rule of the listing form only, and on
-- 2026-11-30 222 live listings from 6 sellers sat under it (74 at 5 baht),
-- reached by repricing after the listing was made. Shops have a minimum order
-- now (lib/minOrder.ts), which is what protects an order's economics. Whether
-- the database should hold a per-listing floor is a product decision, not a
-- patch.
--
-- Idempotent. To undo:
--   GRANT INSERT, UPDATE, DELETE ON TABLE public.listings TO authenticated;
--   DROP TRIGGER IF EXISTS trg_block_listing_tampering ON public.listings;
--   CREATE POLICY "Sellers can delete own listings" ON public.listings
--     FOR DELETE USING ((SELECT auth.uid()) = seller_id);

-- ============================================================================
-- A. Column grants
-- ============================================================================
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.listings FROM anon, authenticated;

DO $$
DECLARE
  v_insert text;
  v_update text;
  v_insert_count int;
  v_update_count int;
BEGIN
  SELECT string_agg(quote_ident(column_name::text), ', ' ORDER BY column_name::text), count(*)
    INTO v_insert, v_insert_count
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'listings'
    AND column_name::text = ANY (ARRAY[
      'seller_id', 'card_id', 'card_data', 'price', 'condition',
      'is_graded', 'grading_company', 'grade',
      'image_front_url', 'image_back_url', 'accepts_offers', 'status'
    ]);

  SELECT string_agg(quote_ident(column_name::text), ', ' ORDER BY column_name::text), count(*)
    INTO v_update, v_update_count
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'listings'
    AND column_name::text = ANY (ARRAY['price', 'status']);

  -- A missing column here would leave sellers unable to list at all, so the
  -- whole script stops (and rolls back) instead of granting a partial set.
  IF v_insert_count <> 12 OR v_update_count <> 2 THEN
    RAISE EXCEPTION 'listings: expected seller-writable columns were not found (insert %, update %); nothing was changed',
      v_insert_count, v_update_count;
  END IF;

  EXECUTE format('GRANT INSERT (%s) ON TABLE public.listings TO authenticated', v_insert);
  EXECUTE format('GRANT UPDATE (%s) ON TABLE public.listings TO authenticated', v_update);
END $$;

-- ============================================================================
-- B. The trigger
-- ============================================================================
-- Deliberately not SECURITY DEFINER: current_user has to be the caller's role,
-- which is how server code and set_shop_paused() pass and a browser does not
-- (same test as trg_block_removed_listing_reactivation). The profile read
-- therefore runs as the seller, who can read their own row; a seller id that
-- is not the caller's reads nothing and is refused here, before the INSERT
-- policy would refuse it anyway. Since 20261115 a seller cannot write their
-- own stripe_* columns, so the row it reads is one only the server wrote.
--
-- The Stripe test mirrors isFieldPresent() for the two SELLER_CONNECT fields
-- in lib/profileValidation.ts. Change the two together.
--
-- The name sorts first among the BEFORE triggers on listings (they fire in
-- name order), so a refused write gets this reason and not a later trigger's.
CREATE OR REPLACE FUNCTION public.trg_block_listing_tampering()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
    v_seller_ready boolean;
BEGIN
    IF current_user NOT IN ('authenticated', 'anon') THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        -- 'sold' is also the checkout reservation, so this covers a listing
        -- from the moment a buyer starts paying.
        IF OLD.status = 'sold' THEN
            RAISE EXCEPTION 'LISTING_SOLD_LOCKED: this listing has been sold and can no longer be changed'
                USING ERRCODE = 'P0001',
                      HINT = 'Contact support if something about the sale needs correcting.';
        END IF;

        -- A seller takes a listing off the market; everything else that moves
        -- a status is the server's (checkout, refunds, draft publish, shop
        -- pause, moderation). A row leaving 'removed' is left to
        -- trg_block_removed_listing_reactivation, which has its own message.
        IF NEW.status IS DISTINCT FROM OLD.status
           AND OLD.status <> 'removed'
           AND NOT (OLD.status IN ('active', 'draft', 'paused') AND NEW.status = 'cancelled') THEN
            RAISE EXCEPTION 'LISTING_STATUS_LOCKED: a listing can only be taken off the market from here'
                USING ERRCODE = 'P0001',
                      HINT = 'Create a new listing to sell the card again.';
        END IF;
    ELSE
        IF NEW.status IS NULL OR NEW.status NOT IN ('active', 'draft', 'paused') THEN
            RAISE EXCEPTION 'LISTING_STATUS_LOCKED: a new listing starts as active or draft'
                USING ERRCODE = 'P0001';
        END IF;

        -- 'paused' counts as on the market: reopening the shop turns it into
        -- 'active' without passing through here again.
        IF NEW.status IN ('active', 'paused') THEN
            SELECT COALESCE(btrim(p.stripe_account_id), '') <> '' AND p.stripe_details_submitted IS TRUE
              INTO v_seller_ready
            FROM public.profiles p
            WHERE p.id = NEW.seller_id;

            IF v_seller_ready IS NOT TRUE THEN
                RAISE EXCEPTION 'LISTING_SELLER_NOT_READY: finish Stripe payout setup before putting a listing on the market'
                    USING ERRCODE = 'P0001',
                          HINT = 'Save the listing as a draft; it is published when Stripe onboarding is complete.';
            END IF;
        END IF;
    END IF;

    -- The ceiling every app path already applies (zod in /api/listings, the
    -- price editors). The floor is price > 0, the table's own CHECK.
    IF NEW.price > 10000000 AND (TG_OP = 'INSERT' OR NEW.price IS DISTINCT FROM OLD.price) THEN
        RAISE EXCEPTION 'LISTING_PRICE_OUT_OF_RANGE: the asking price is above the 10,000,000 baht limit'
            USING ERRCODE = 'P0001';
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_block_listing_tampering ON public.listings;
CREATE TRIGGER trg_block_listing_tampering
    BEFORE INSERT OR UPDATE ON public.listings
    FOR EACH ROW EXECUTE FUNCTION public.trg_block_listing_tampering();

COMMENT ON FUNCTION public.trg_block_listing_tampering() IS
    'For the end-user roles (authenticated/anon) only: refuses any change to a sold listing (LISTING_SOLD_LOCKED), any status move except live -> cancelled and any insert not active/draft/paused (LISTING_STATUS_LOCKED), an on-market insert by a seller who has not finished Stripe onboarding (LISTING_SELLER_NOT_READY), and a price above 10,000,000 (LISTING_PRICE_OUT_OF_RANGE). The service role, SECURITY DEFINER functions and the SQL editor pass.';

-- ============================================================================
-- C. No client delete
-- ============================================================================
DROP POLICY IF EXISTS "Sellers can delete own listings" ON public.listings;

NOTIFY pgrst, 'reload schema';

-- ============================================================================
-- D. Seller photos are write-once
-- ============================================================================
-- The listing form uploads each photo once under a timestamped name and never
-- replaces or removes one, yet the owner of an object in `listing-images`
-- could overwrite or delete it, which swaps or erases the photos of a sold
-- listing without touching the listings row. On 2026-11-30 none of the 2,481
-- objects in the bucket had ever been updated. The two policies are matched by
-- what they say, not only by name, because the names are generic.
--
-- storage.objects belongs to supabase_storage_admin. If this role may not drop
-- its policies, the rest of the script still stands: the notice says so, the
-- result check below reads 2 instead of 0, and the two policies are removed in
-- the dashboard instead (Storage > Policies > listing-images).
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT policyname
    FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename = 'objects'
      AND cmd IN ('UPDATE', 'DELETE')
      AND COALESCE(qual, '') LIKE '%listing-images%'
  LOOP
    EXECUTE format('DROP POLICY %I ON storage.objects', pol.policyname);
  END LOOP;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'listing-images: could not drop the overwrite/delete policies (%). Remove them in the dashboard.', SQLERRM;
END $$;

-- ============================================================================
-- Result check
-- ============================================================================
-- Expected: insert_columns = the twelve listed above, update_columns =
-- price, status; the three table-level lines false; trigger_installed true;
-- delete_policies 0; photo_overwrite_policies 0.
SELECT 'insert_columns' AS check, string_agg(c.column_name::text, ', ' ORDER BY c.column_name::text) AS value
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'listings'
    AND has_column_privilege('authenticated', 'public.listings', c.column_name::text, 'INSERT')
UNION ALL
SELECT 'update_columns', string_agg(c.column_name::text, ', ' ORDER BY c.column_name::text)
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'listings'
    AND has_column_privilege('authenticated', 'public.listings', c.column_name::text, 'UPDATE')
UNION ALL
SELECT 'table_level_insert', has_table_privilege('authenticated', 'public.listings', 'INSERT')::text
UNION ALL
SELECT 'table_level_update', has_table_privilege('authenticated', 'public.listings', 'UPDATE')::text
UNION ALL
SELECT 'table_level_delete', has_table_privilege('authenticated', 'public.listings', 'DELETE')::text
UNION ALL
SELECT 'anon_any_write', (has_any_column_privilege('anon', 'public.listings', 'INSERT')
                          OR has_any_column_privilege('anon', 'public.listings', 'UPDATE')
                          OR has_table_privilege('anon', 'public.listings', 'DELETE'))::text
UNION ALL
SELECT 'trigger_installed', EXISTS (
         SELECT 1 FROM pg_trigger
         WHERE tgrelid = 'public.listings'::regclass AND tgname = 'trg_block_listing_tampering' AND NOT tgisinternal)::text
UNION ALL
SELECT 'delete_policies', count(*)::text
  FROM pg_policies WHERE schemaname = 'public' AND tablename = 'listings' AND cmd = 'DELETE'
UNION ALL
SELECT 'photo_overwrite_policies', count(*)::text
  FROM pg_policies
  WHERE schemaname = 'storage' AND tablename = 'objects'
    AND cmd IN ('UPDATE', 'DELETE') AND COALESCE(qual, '') LIKE '%listing-images%';
