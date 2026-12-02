/**
 * When may a listing use the catalog image instead of the seller's own photos?
 *
 * Two photos per card is the right rule for a 2,000-baht chase card: the buyer
 * is paying for condition, and only a real photo shows it. It is the wrong rule
 * for a 40-baht common, where the photography costs more effort than the card
 * is worth — and that is most of a collection. A seller with 60 bulk cards to
 * move faced 120 photographs, which is why they moved none of them.
 *
 * The threshold is a judgement, not a derivation: it covers the long tail of
 * commons and cheap playables and nothing a buyer would think twice about.
 * It started at ฿300 and was cut to ฿100 on 2026-09-21 — the founder's call:
 * above pocket money, buyers should see the actual card. Raise it only with
 * evidence from dispute rates.
 *
 * Condition is the second gate. Catalog art shows a mint card, so it can only
 * stand in for a card the seller is describing as near-mint — using it for a
 * played card would be a picture that contradicts the listing.
 *
 * Sealed products never qualify. A packshot proves nothing about the box in
 * the seller's hands (reseals, dents, missing shrink, region), and sealed is
 * where the money is — a 20-copy booster-box listing on a stock render was
 * exactly the case that got the loophole closed.
 *
 * Graded cards never qualify either. The slab IS the product: the label, the
 * grade and the cert number are what the buyer is paying for, and the catalog
 * image shows none of them. Price does not matter here — a "PSA 10" at ฿20
 * on catalog art (2026-11-04, two listings by one seller) is a raw common
 * wearing a grade nobody can check, which is the raw-as-graded fraud pattern
 * at the price where the old rule looked away.
 *
 * Pure module: the listing form, the bulk lister, the write paths
 * (marketplaceService.createListing, /api/listings, the collection importer)
 * and the draft publisher all read it. The database enforces the same rule
 * in supabase/migrations/20261021_listing_photos_required.sql (graded gate:
 * 20261104_graded_listing_photos_required.sql) — until it did, the rule lived
 * in the form alone, and the bulk lister published 18 photo-less Charizards
 * worth ฿357k in one tap (2026-10-21). Change the two together.
 *
 * HOW a photo may arrive (2026-12-02; founder reopened the camera-only rule).
 * Until then a phone could only shoot with the camera, "so the photo proves the
 * seller holds the card", while a computer took any image file: the rule bound
 * honest sellers on phones and nobody with a laptop, and a seller whose camera
 * shot would not attach had nowhere to go. Now, on every device:
 *   - a seller may shoot the card or upload a file (a flatbed scan, a saved photo);
 *   - how each photo arrived is recorded, and a live shot carries a "Taken in
 *     the app" mark buyers can see, so the live shot still earns something;
 *   - a file that copies the catalog image or another shop's listing photo is
 *     refused (lib/listingPhotoPrint.ts, POST /api/listings/photo-check);
 *   - a seller with no record listing an expensive card must still shoot it
 *     live (`uploadAllowed` below). That is the case the old rule was for, and
 *     it now holds on a computer too, where it never did.
 * "camera" is what the form reports, not something a server can verify. The mark
 * is a signal, not a guarantee; the copy check does not depend on it.
 */

import { CardCondition } from '@/types';

/**
 * From this asking price upward, real photos are required. Strictly below it,
 * catalog art may stand in for a near-mint single.
 */
export const PHOTOS_REQUIRED_FROM_THB = 100;

/**
 * May the catalog image stand in for the seller's photos? Only for a raw
 * (ungraded) near-mint single strictly under the threshold. `isGraded` is the
 * listing's graded flag; a slab always needs photos of the slab.
 */
export function catalogArtAllowed(
    price: number | null | undefined,
    condition: string,
    isGraded: boolean | null | undefined = false,
): boolean {
    if (isGraded) return false;
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return false;
    if (price >= PHOTOS_REQUIRED_FROM_THB) return false;
    if (condition === CardCondition.Sealed) return false;
    return condition === CardCondition.NM;
}

/** How a listing photo reached us: shot in the listing form, or picked as a file. */
export type ListingPhotoSource = 'camera' | 'upload';

/**
 * A seller with fewer delivered sales than this is "without a record" for the
 * live-shot rule. Both numbers are the founder's to set; these are the defaults
 * proposed on 2026-12-02.
 */
export const UPLOADS_UNLOCK_AT_DELIVERED_SALES = 3;

/** From this asking price upward, a seller without a record must shoot live. */
export const LIVE_SHOT_REQUIRED_FROM_THB = 3000;

/**
 * May this seller attach an uploaded file (rather than a live shot) to a listing
 * at this price? Always, unless they have no record AND the card is expensive:
 * a day-old account listing a ฿220,000 Charizard with pictures saved from the
 * internet is the fraud the photo rule exists for (2026-10-21).
 *
 * `price` may be NaN while the seller has not typed one; that reads as allowed,
 * and the form asks again at submit with the real number. An auction's final
 * price is unknown, so the form passes Infinity for one.
 */
export function uploadAllowed(price: number | null | undefined, deliveredSales: number | null | undefined): boolean {
    const sales = typeof deliveredSales === 'number' && Number.isFinite(deliveredSales) ? deliveredSales : 0;
    if (sales >= UPLOADS_UNLOCK_AT_DELIVERED_SALES) return true;
    if (typeof price !== 'number' || Number.isNaN(price)) return true;
    return price < LIVE_SHOT_REQUIRED_FROM_THB;
}

/**
 * A photo the seller took: the listing form uploads to the `listing-images`
 * bucket and stores its public URL. A catalog image or an off-site link
 * written into the column is not a photo of the item in hand, so it does not
 * count — the database applies the same test.
 */
export function isSellerPhotoUrl(url: unknown): url is string {
    return typeof url === 'string' && /\/storage\/v1\/object\/public\/listing-images\//.test(url);
}

/**
 * Does this listing carry the photos the policy asks of it? Catalog art where
 * it is allowed; otherwise the seller's own front photo, plus the back for a
 * single card (a sealed product shows one side; a slab shows both).
 */
export function listingPhotosSatisfied(row: {
    price: number | null | undefined;
    condition: string;
    is_graded?: boolean | null;
    image_front_url?: string | null;
    image_back_url?: string | null;
}): boolean {
    if (catalogArtAllowed(row.price, row.condition, row.is_graded)) return true;
    if (!isSellerPhotoUrl(row.image_front_url)) return false;
    if (row.condition === CardCondition.Sealed) return true;
    return isSellerPhotoUrl(row.image_back_url);
}

/**
 * The database raises this token in its message when a write would put a
 * photo-less listing on the market; the same token names the API error code.
 */
export const LISTING_PHOTOS_REQUIRED_CODE = 'LISTING_PHOTOS_REQUIRED';

export class ListingPhotosRequiredError extends Error {
    readonly code = LISTING_PHOTOS_REQUIRED_CODE;
    constructor(
        message = `Photos of the actual item are required at ฿${PHOTOS_REQUIRED_FROM_THB} and above, below near-mint, for graded cards, or for sealed products.`,
    ) {
        super(message);
        this.name = 'ListingPhotosRequiredError';
    }
}

/** True for the PostgREST error the enforcement trigger produces. */
export function isListingPhotosDbError(error: unknown): boolean {
    const message = (error as { message?: unknown } | null | undefined)?.message;
    return typeof message === 'string' && message.includes(LISTING_PHOTOS_REQUIRED_CODE);
}
