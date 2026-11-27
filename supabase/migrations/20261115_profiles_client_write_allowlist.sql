-- profiles: signed-in users may write only the columns they own.
--
-- THE HOLE (2026-11 audit). The "Users can update own profile" policy is
-- USING (auth.uid() = id) with no column limit, and the only brake was the
-- protect_privileged_profile_columns trigger, a DENYLIST of eight columns
-- (20260714_reassert_write_side_rls.sql). Every privileged column added since
-- was writable by its owner straight from the browser with the public key:
--
--   beta_features                       -> self-grant auctions / live broadcast
--                                          (the app-wide push + email blast)
--   banned_at, chat_banned_until        -> lift your own ban or chat suspension
--   stripe_account_id, stripe_*_enabled,
--   stripe_details_submitted            -> pass the "seller can be charged" gates
--                                          without KYC, or point at another
--                                          seller's account
--   stripe_customer_id_th,
--   live_default_payment_method         -> the off-session live-auction charge
--   partner_onboarding_complete,
--   unshipped_cancel_count, ...
--
-- A denylist loses this race every time a column is added. So flip it: revoke
-- table-level INSERT/UPDATE from the client roles and grant back only the
-- columns the app writes as the signed-in user. A column added later is not
-- client-writable until someone grants it here on purpose.
--
-- WHO IS AFFECTED: only direct writes by the `authenticated` / `anon` roles
-- (the browser, and server routes using the user's session). NOT affected:
-- the service role (every admin route, webhook and cron), the SQL Editor, and
-- SECURITY DEFINER functions such as set_shop_paused(), which run as their
-- owner. The existing trigger stays as a second layer.
--
-- THE ALLOWLIST is every profiles column the app writes with a user session
-- (audited 2026-11-15):
--   UPDATE  app/api/profile/route.ts PATCH   display_name, phone_number, bio,
--                                            address, sub_district, district,
--                                            state, province, postcode,
--                                            username, username_updated_at
--           components/Profile.tsx,
--           components/desktop/DesktopSettings.tsx   avatar_url
--           components/MobileHome.tsx (native sign-up)   signup_attribution
--   INSERT  lib/utils/ensureUserProfile.ts   id, display_name, avatar_url
-- If you add a user-session write to another column, grant it below in the
-- same change, or the write fails with "permission denied for table profiles".
--
-- Columns are matched against the live table, so a column this database does
-- not have yet is skipped instead of failing the whole script.
--
-- Idempotent. To undo:
--   GRANT INSERT, UPDATE ON TABLE public.profiles TO authenticated;

REVOKE INSERT, UPDATE ON TABLE public.profiles FROM anon, authenticated;

DO $$
DECLARE
  v_update text;
  v_insert text;
BEGIN
  SELECT string_agg(quote_ident(column_name::text), ', ' ORDER BY column_name::text)
    INTO v_update
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'profiles'
    AND column_name::text = ANY (ARRAY[
      'display_name', 'avatar_url', 'bio', 'phone_number',
      'address', 'sub_district', 'district', 'state', 'province', 'postcode',
      'username', 'username_updated_at',
      'signup_attribution'
    ]);

  SELECT string_agg(quote_ident(column_name::text), ', ' ORDER BY column_name::text)
    INTO v_insert
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'profiles'
    AND column_name::text = ANY (ARRAY['id', 'display_name', 'avatar_url']);

  IF v_update IS NULL OR v_insert IS NULL THEN
    RAISE EXCEPTION 'profiles: expected user-editable columns were not found; nothing was changed';
  END IF;

  EXECUTE format('GRANT UPDATE (%s) ON TABLE public.profiles TO authenticated', v_update);
  EXECUTE format('GRANT INSERT (%s) ON TABLE public.profiles TO authenticated', v_insert);
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Shop names are plain text.
-- display_name is shown to every visitor and is written into the pages'
-- structured data. A name containing "</script>" closed that block and ran as
-- markup on cardstreet.app (stored XSS, fixed in code by lib/jsonLd.ts). This
-- strips angle brackets and control characters on every write, whichever path
-- it takes: the API route, a direct client write, or handle_new_user copying a
-- provider's full_name. It rewrites, never raises, so it cannot block a
-- sign-up or a profile save. Existing rows are left as they are (the code fix
-- already makes them inert); they are cleaned the next time the name is saved.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.sanitize_profile_display_name()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF NEW.display_name IS NOT NULL THEN
    NEW.display_name := btrim(regexp_replace(NEW.display_name, '[<>[:cntrl:]]', '', 'g'));
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS sanitize_profile_display_name ON public.profiles;
CREATE TRIGGER sanitize_profile_display_name
  BEFORE INSERT OR UPDATE OF display_name ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.sanitize_profile_display_name();

NOTIFY pgrst, 'reload schema';

-- Result check. Exactly the allowlisted columns should read true: thirteen in
-- the first column, three (id, display_name, avatar_url) in the second. If
-- beta_features or any stripe_* column still reads true, the table-level
-- grant came from a different role and the REVOKE above did not reach it.
SELECT c.column_name::text AS column_name,
       has_column_privilege('authenticated', 'public.profiles', c.column_name::text, 'UPDATE') AS signed_in_user_can_update,
       has_column_privilege('authenticated', 'public.profiles', c.column_name::text, 'INSERT') AS signed_in_user_can_insert
FROM information_schema.columns c
WHERE c.table_schema = 'public'
  AND c.table_name = 'profiles'
ORDER BY 2 DESC, 3 DESC, 1;
