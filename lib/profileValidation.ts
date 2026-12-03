/**
 * Single source of truth for the profile fields a seller must fill in
 * before they can list a card.
 *
 * Why this exists: lib/fulfillOrder.ts hands seller address fields to
 * Flash Express verbatim (provinceName / cityName / districtName /
 * postalCode / detailAddress / phone). When any of these is missing,
 * fulfillment substitutes Bangkok placeholders — which Flash's region
 * validation rejects, leaving the order stuck in 'paid' with a manual-
 * handling fallback. Blocking listing creation up front is the simplest
 * way to keep sellers in a fulfillable state.
 *
 * `sub_district` is intentionally not required — Flash accepts the
 * `district` value in its place (see fulfillOrder.ts:135).
 *
 * Stripe gate — submit, don't wait: a seller must have COMPLETED Stripe
 * onboarding (`stripe_details_submitted` — they've submitted their ID, bank
 * account, DOB, selfie, ToS) before they can list. This protects buyers: every
 * lister is an identified, accountable seller. We gate on details_submitted
 * rather than `stripe_charges_enabled` so a seller can list the moment they
 * finish the form, without waiting on Stripe's async review. The stricter
 * "can actually receive money?" check (charges_enabled) is enforced separately
 * at purchase time, so a buyer is never charged against a seller Stripe hasn't
 * yet activated. See SELLER_UNVERIFIED_* below, app/api/orders/checkout/route.ts,
 * and app/api/checkout/route.ts.
 *
 * MIRRORED in the database, which is the authority for the Stripe half:
 * trg_block_listing_tampering
 * (supabase/migrations/20261130_listings_client_write_lock.sql) refuses a
 * browser insert of an on-market listing unless stripe_account_id is set and
 * stripe_details_submitted is true, raising LISTING_SELLER_NOT_READY. The
 * checks here run first so a seller gets the draft path and a clear message;
 * change the Stripe fields here and in that trigger together. The shipping
 * fields are checked here only.
 */

// ── Shipping fields that both sellers and buyers need ──
const SHIPPING_REQUIRED_FIELDS = [
    'address',
    'district',
    'state',
    'province',
    'postcode',
    'phone_number',
] as const;

// ── Stripe Connect fields a seller needs, on top of shipping. ──
// To LIST, the seller must have an account AND have completed onboarding
// (stripe_details_submitted) — i.e. submitted their ID + bank. This keeps
// every lister identified for buyer protection. We deliberately require
// details_submitted (form finished) rather than stripe_charges_enabled
// (Stripe finished reviewing) so sellers aren't blocked while Stripe's
// async verification runs; the charges_enabled bar is enforced at purchase.
const SELLER_CONNECT_REQUIRED_FIELDS = [
    'stripe_account_id',
    'stripe_details_submitted',
] as const;

export const SELLER_REQUIRED_PROFILE_FIELDS = [
    ...SHIPPING_REQUIRED_FIELDS,
    ...SELLER_CONNECT_REQUIRED_FIELDS,
] as const;

export type SellerRequiredField = (typeof SELLER_REQUIRED_PROFILE_FIELDS)[number];

/**
 * Draft-first listings: a seller whose ONLY missing fields are the Stripe
 * ones may create listings as status='draft' — they publish automatically
 * the moment onboarding completes (details_submitted). Shipping fields stay
 * a hard block regardless: Flash Express needs them at fulfillment, and
 * they're filled in-app in seconds, unlike Stripe's KYC.
 */
export function isStripeOnlyIncomplete(missing: readonly SellerRequiredField[]): boolean {
    return (
        missing.length > 0 &&
        missing.every((f) =>
            (SELLER_CONNECT_REQUIRED_FIELDS as readonly string[]).includes(f),
        )
    );
}

export const SELLER_PROFILE_FIELD_LABELS: Record<SellerRequiredField, string> = {
    address: 'Street address',
    district: 'District',
    state: 'City',
    province: 'Province',
    postcode: 'Postcode',
    phone_number: 'Phone number',
    stripe_account_id: 'Stripe payout account',
    stripe_details_submitted: 'Stripe onboarding (ID & bank)',
};

export type SellerProfileSubset = Partial<
    Record<SellerRequiredField, string | boolean | null | undefined>
>;

export interface ProfileCompletenessResult {
    complete: boolean;
    missing: SellerRequiredField[];
    /** Human-readable, comma-separated list of the missing field labels. */
    missingLabel: string;
}

function isFieldPresent(field: SellerRequiredField, value: unknown): boolean {
    // Nullable boolean (Supabase returns null for unset bools) — must be true.
    if (field === 'stripe_details_submitted') return value === true;
    // The account id is a non-empty string when set.
    if (field === 'stripe_account_id') {
        return typeof value === 'string' && value.trim().length > 0;
    }
    // Address / phone fields are strings.
    return typeof value === 'string' && value.trim().length > 0;
}

export function checkSellerProfileComplete(
    profile: SellerProfileSubset | null | undefined,
): ProfileCompletenessResult {
    const missing: SellerRequiredField[] = [];
    for (const field of SELLER_REQUIRED_PROFILE_FIELDS) {
        if (!isFieldPresent(field, profile?.[field])) {
            missing.push(field);
        }
    }
    return {
        complete: missing.length === 0,
        missing,
        missingLabel: missing.map((f) => SELLER_PROFILE_FIELD_LABELS[f]).join(', '),
    };
}

// ── Buyer side — shipping fields only (no Stripe Connect required). ──
export const BUYER_REQUIRED_PROFILE_FIELDS = SHIPPING_REQUIRED_FIELDS;
export type BuyerRequiredField = (typeof BUYER_REQUIRED_PROFILE_FIELDS)[number];

export const BUYER_PROFILE_FIELD_LABELS: Record<BuyerRequiredField, string> = {
    address: 'Street address',
    district: 'District',
    state: 'City',
    province: 'Province',
    postcode: 'Postcode',
    phone_number: 'Phone number',
};

export type BuyerProfileSubset = Partial<
    Record<BuyerRequiredField, string | null | undefined>
>;

export interface BuyerCompletenessResult {
    complete: boolean;
    missing: BuyerRequiredField[];
    missingLabel: string;
}

export function checkBuyerProfileComplete(
    profile: BuyerProfileSubset | null | undefined,
): BuyerCompletenessResult {
    const missing: BuyerRequiredField[] = [];
    for (const field of BUYER_REQUIRED_PROFILE_FIELDS) {
        const v = profile?.[field];
        if (typeof v !== 'string' || !v.trim()) {
            missing.push(field);
        }
    }
    return {
        complete: missing.length === 0,
        missing,
        missingLabel: missing.map((f) => BUYER_PROFILE_FIELD_LABELS[f]).join(', '),
    };
}

// ── Error codes the client routes on ──
export const PROFILE_INCOMPLETE_TOAST =
    'Add your shipping address and phone number in Profile, then connect Stripe payouts before listing a card.';
export const PROFILE_INCOMPLETE_ERROR_CODE = 'PROFILE_INCOMPLETE';

/**
 * True for the error the database raises when a seller who has not finished
 * Stripe onboarding inserts a listing as on the market
 * (trg_block_listing_tampering). The pre-checks above normally catch this
 * first, so reaching it means the profile changed between the check and the
 * write, or the write did not come through this code.
 */
export const LISTING_SELLER_NOT_READY_CODE = 'LISTING_SELLER_NOT_READY';
export function isListingSellerNotReadyDbError(error: unknown): boolean {
    const message = (error as { message?: unknown } | null | undefined)?.message;
    return typeof message === 'string' && message.includes(LISTING_SELLER_NOT_READY_CODE);
}

export const BUYER_PROFILE_INCOMPLETE_TOAST =
    'Add your shipping address and phone number in Profile before checking out.';
export const BUYER_PROFILE_INCOMPLETE_ERROR_CODE = 'BUYER_PROFILE_INCOMPLETE';

// ── Buyer-facing block: the seller listed before finishing Stripe identity
// verification (charges_enabled is still false), so on the TH direct-charge
// model there's no account that can receive the payment yet. Enforced on the
// buyer's checkout paths (not at listing time) so list-first sellers don't
// strand buyers in a failed charge.
export const SELLER_UNVERIFIED_ERROR_CODE = 'SELLER_UNVERIFIED';
export const SELLER_UNVERIFIED_TOAST =
    'This seller is still finishing payment setup and cannot accept orders yet. Please check back soon.';

// ── Buyer-facing block: the seller paused their shop (vacation mode). Their
// listings sit at status='paused' (see 20260925_seller_shop_pause.sql), so a
// cart that still holds one — added before the pause — fails the "active"
// check at checkout. This message replaces the generic "no longer available"
// so the buyer knows the card is coming back rather than gone.
export const SELLER_PAUSED_ERROR_CODE = 'SELLER_PAUSED';
export const SELLER_PAUSED_TOAST =
    "This seller's shop is paused right now. Their listings will be available again when the shop reopens.";
