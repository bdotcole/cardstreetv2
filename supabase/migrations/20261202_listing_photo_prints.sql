-- Listing photos: how each one arrived, and a fingerprint to catch copies.
--
-- From 2026-12-02 a seller may upload an image file on any device, not only shoot
-- with the camera (lib/listingPhotoPolicy.ts says why). Two things make that safe
-- to allow, and both live in this table:
--
--   source  how the photo reached us: 'camera' (shot in the listing form),
--           'upload' (a file), 'unknown' (photos older than this table, filled
--           in by the hash-listing-photos cron), 'catalog' (the catalog image of
--           the card, kept here so it is fingerprinted once, not on every check).
--   print   48 x 64 grey levels of the picture (lib/listingPhotoPrint.ts). A new
--           photo within 6 levels of another shop's photo of the same card, or
--           of the catalog image, is the same file and is refused.
--
-- Keyed by the photo's public URL: a seller listing five copies reuses one file
-- across five listing rows (157 URLs were shared that way on 2026-12-02, none
-- across sellers), so the URL is the photo and the listing is not.
--
-- RLS on, no policies: read and written only by the service-role routes
-- (POST /api/listings/photo-check, GET /api/listings/photo-source, the cron).
-- Everything that reads it fails soft until this has run: photos are accepted
-- unchecked and no "Taken in the app" mark is shown.
--
-- Safe to re-run.

CREATE TABLE IF NOT EXISTS public.listing_photo_prints (
    url        text PRIMARY KEY,
    -- NULL for a catalog image.
    seller_id  uuid REFERENCES public.profiles(id) ON DELETE CASCADE,
    card_id    text NOT NULL,
    side       text NOT NULL DEFAULT 'front' CHECK (side IN ('front', 'back', 'catalog')),
    source     text NOT NULL DEFAULT 'unknown' CHECK (source IN ('camera', 'upload', 'unknown', 'catalog')),
    print      bytea NOT NULL CHECK (octet_length(print) = 3072),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS listing_photo_prints_card_idx ON public.listing_photo_prints (card_id);
CREATE INDEX IF NOT EXISTS listing_photo_prints_seller_idx ON public.listing_photo_prints (seller_id);

ALTER TABLE public.listing_photo_prints ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.listing_photo_prints FROM anon, authenticated;
GRANT ALL ON public.listing_photo_prints TO service_role;
