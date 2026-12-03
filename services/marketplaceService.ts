import { createClient } from '@/lib/supabase/client';
import { authCheckUnavailable } from '@/lib/supabase/authCheck';
import { Card } from '@/types';
import { normalizeCard } from '@/lib/utils/normalizeCard';
import { loadSearchDictionary, type SearchDictionary } from '@/lib/search/dictionary';
import { analyzeQuery, resolveForFilter, resolveLoose } from '@/lib/search/resolve';
import { buildNamePredicate, LISTING_COLUMNS } from '@/lib/search/postgrestSearch';
import { clipQuery } from '@/lib/search/normalize';
import { markFailedResult } from '@/lib/search/failedResult';
import { DEAL_BADGE_MAX_RATIO } from '@/lib/listingDisplay';
import {
    SELLER_REQUIRED_PROFILE_FIELDS,
    checkSellerProfileComplete,
    isStripeOnlyIncomplete,
    isListingSellerNotReadyDbError,
    PROFILE_INCOMPLETE_TOAST,
    PROFILE_INCOMPLETE_ERROR_CODE,
} from '@/lib/profileValidation';
import { attachSellers } from '@/lib/publicProfiles';
import { attachSellersCached } from '@/lib/sellerCache';
import { attachWatchCounts, fetchWatchCounts } from '@/lib/listingWatches';
import { createMarketplaceFeed } from '@/lib/marketplaceFeed';
import { MAX_LISTING_UNITS } from '@/lib/listingSiblings';
import type { ShopAddOnQuery } from '@/lib/shopAddOns';
import { trackEngagement } from '@/lib/engagementEvents';
import {
    ListingPhotosRequiredError,
    isListingPhotosDbError,
    listingPhotosSatisfied,
} from '@/lib/listingPhotoPolicy';

/**
 * Thrown when a seller tries to create a listing while their profile is
 * missing required shipping fields. Callers can match on `.code` to
 * distinguish this from generic Supabase errors and surface a redirect.
 */
export class ProfileIncompleteError extends Error {
    readonly code = PROFILE_INCOMPLETE_ERROR_CODE;
    readonly missing: string[];
    constructor(missing: string[]) {
        super(PROFILE_INCOMPLETE_TOAST);
        this.name = 'ProfileIncompleteError';
        this.missing = missing;
    }
}

// After a price save: drain the price-drop alert queue the DB trigger fills
// (20261015b_listing_price_drops.sql). Fire-and-forget — the save is already
// done, and the sweep catches anything a lost ping missed on the next one.
function pingPriceDropSweep(): void {
    if (typeof fetch === 'undefined') return;
    void fetch('/api/alerts/listing-price-drop', { method: 'POST', credentials: 'include' }).catch(() => { /* best-effort */ });
}

// Coerce a raw listing row's `card_data` JSONB into a fully-populated Card so
// downstream rendering can never crash on a null `set` / `number` / `marketPrice`.
function normalizeListing<T extends { card_id: string; card_data: any }>(row: T): T {
    return { ...row, card_data: normalizeCard(row.card_data, row.card_id) };
}

// Shape returned from profiles table join (Supabase column names, not UserProfile)
export interface SellerProfile {
    id: string;
    username?: string;
    display_name?: string;
    avatar_url?: string;
    partner_tier?: string;
    // Canonical partner signal is partner_joined_at (partner_tier defaults to
    // 'bronze' for everyone, so it can't distinguish partners).
    // `role` is legacy: populated only by own-profile/admin reads, never by the
    // public_profiles view (which omits it so admin identity isn't enumerable).
    // Cross-user reads use `is_official` for the owner-account chip instead.
    role?: string | null;
    is_official?: boolean;
    partner_joined_at?: string | null;
    rating?: number | string;
    review_count?: number | null;
}


export interface MarketplaceListing {
    id: string;
    seller_id: string;
    card_id: string;
    card_data: Card;
    price: number;
    condition: string;
    is_graded: boolean;
    grading_company?: string;
    grade?: number;
    image_front_url?: string;
    image_back_url?: string;
    accepts_offers?: boolean;
    // 'draft': created before Stripe onboarding finished. Owner-only (RLS
    // hides it from everyone else) and auto-published when details_submitted
    // flips true. Never surfaces on any buyer-facing query, which all filter
    // status = 'active'.
    // 'paused': the seller paused their whole shop (Profile > Seller Account).
    // Same owner-only visibility as a draft; restored to 'active' on reopen.
    status: 'active' | 'sold' | 'cancelled' | 'draft' | 'paused';
    created_at: string;
    sold_at?: string;
    updated_at: string;
    seller?: SellerProfile;
    // Set by lib/listingSiblings.ts:groupSiblingListings on a representative row:
    // how many identical copies (same seller/card/condition/price) are live, and
    // their listing ids. Absent on rows that were never grouped.
    units?: number;
    siblingIds?: string[];
    // People watching this listing (lib/listingWatches.ts:attachWatchCounts).
    // Absent when the counts could not be read; the tile then shows no number.
    watch_count?: number;
}

export type ListingSort = 'newest' | 'price_asc' | 'price_desc' | 'best_deals';

/** Raw (ungraded) cards only, or graded cards only. Absent = both. */
export type ListingGrading = 'raw' | 'graded';

/**
 * Singles vs sealed product. Sealed is a different purchase with different
 * expectations (no condition, no grading, a box not a card), and mixing the two
 * in one grid made the sealed catalog invisible — measured 2026-09-06, exactly
 * 1 of 222 active listings is sealed.
 */
export type ListingKind = 'all' | 'singles' | 'sealed';

export interface ListingFilters {
    search?: string;
    language?: string;
    game?: string;
    kind?: ListingKind;
    minPrice?: number;
    maxPrice?: number;
    // Grading filters, singles only (a sealed product is never graded). A
    // company or a minimum grade implies 'graded' on its own.
    grading?: ListingGrading;
    gradingCompany?: string;
    /** Grade floor, inclusive: 9 shows 9, 9.5 and 10. */
    minGrade?: number;
    /** listings.condition of a raw single. Singles only, like grading. */
    condition?: string;
    /** Set name as snapshotted on the listing, in any case. */
    setName?: string;
    /** Rarity spellings to keep, in any case (snapshots spell one tier several ways). Singles only. */
    rarities?: string[];
    /** Rarity spellings to leave out, in any case. Singles only. */
    excludeRarities?: string[];
    /** Only listings priced far enough under market to carry a deal badge. */
    dealsOnly?: boolean;
    acceptsOffers?: boolean;
    sort?: ListingSort;
    limit?: number;
    offset?: number;
}

export interface FacetValue {
    /** The value as it is spelled on the listings. */
    value: string;
    count: number;
}

export interface ListingFacets {
    sets: FacetValue[];
    rarities: FacetValue[];
}

type ListingScope = Pick<ListingFilters, 'language' | 'game' | 'kind'>;

/** PostgREST's page cap; a longer range silently returns this many rows. */
const FACET_PAGE_SIZE = 1000;
const FACET_MAX_PAGES = 5;

// ILIKE with no wildcard is a case-insensitive equals, once the value's own
// LIKE metacharacters are escaped.
const exactILike = (value: string) => value.replace(/[\\%_]/g, '\\$&');

interface ScopeableQuery {
    in(column: string, values: string[]): ScopeableQuery;
    eq(column: string, value: string): ScopeableQuery;
    or(filters: string): ScopeableQuery;
}

/**
 * Which listings a browse covers: language, game, singles or sealed. Takes and
 * returns the same builder; the narrow view inside keeps the compiler out of
 * supabase-js's select-string types, which it gives up on when asked to prove
 * a builder fits a generic bound (TS2589).
 */
function applyListingScope<Q>(base: Q, { language, game, kind = 'all' }: ListingScope): Q {
    let query = base as unknown as ScopeableQuery;

    // Server-side language filter. Japanese singles snapshot as 'ja'
    // while sealed products snapshot as 'jp' (see cardMapper) — match
    // both so a Japanese filter doesn't silently drop singles.
    if (language && language !== 'all') {
        if (language === 'ja' || language === 'jp') {
            query = query.in('card_data->>language', ['ja', 'jp']);
        } else {
            query = query.eq('card_data->>language', language);
        }
    }

    // Server-side game filter. Legacy listings predate multi-game support
    // and have no game in card_data, so treat them as Pokemon.
    if (game && game !== 'all') {
        if (game === 'pokemon') {
            query = query.or('card_data->>game.eq.pokemon,card_data->>game.is.null');
        } else {
            query = query.eq('card_data->>game', game);
        }
    }

    // Singles vs sealed. The key is ABSENT on almost every listing
    // rather than false — 221 of 222 active rows carry no isSealed
    // at all (they predate sealed selling) — so singles must accept
    // null as well as false, exactly like the legacy game filter
    // above. Testing `.neq('...isSealed','true')` would silently
    // drop all 221, which is the entire marketplace.
    if (kind === 'sealed') {
        query = query.eq('card_data->>isSealed', 'true');
    } else if (kind === 'singles') {
        query = query.or('card_data->>isSealed.is.null,card_data->>isSealed.eq.false');
    }

    return query as unknown as Q;
}

export const marketplaceService = {
    /**
     * Fetch active listings with optional server-side filters.
     * Only fetches fields that are actually rendered — never profiles(*).
     *
     * `watchCounts: false` leaves `watch_count` unset and skips its request,
     * for a caller that draws the tiles first and adds the counts when they
     * arrive (the app's grid, through `marketplaceFeed` below).
     */
    async getActiveListings(
        filters: ListingFilters = {},
        options: { watchCounts?: boolean } = {},
    ): Promise<MarketplaceListing[]> {
        const supabase = createClient();
        const {
            search,
            language,
            game,
            kind = 'all',
            minPrice,
            maxPrice,
            grading,
            gradingCompany,
            minGrade,
            condition,
            setName,
            rarities,
            excludeRarities,
            dealsOnly,
            acceptsOffers,
            sort = 'newest',
            limit = 50,
            offset = 0,
        } = filters;

        try {
            // Smart name matching: the same listing can be found as Magikarp,
            // コイキング, คอยคิง or Koiking. The first pass uses exact dictionary
            // names only (never a typo guess): a marketplace filter that shows
            // another Pokémon next to real matches reads as broken. The
            // dictionary load is raced against a timeout inside
            // loadSearchDictionary; without it the filter is the plain literal
            // match it always was. A non-Pokémon game filter can't match a
            // species arm, so it skips the download entirely.
            // Clipped like the resolver's input, so the literal leg searches
            // the same text the resolver read.
            const term = clipQuery(search).trim();
            const speciesScope = !game || game === 'all' || game === 'pokemon';
            let dict: SearchDictionary | null = term && speciesScope ? await loadSearchDictionary() : null;
            let filterRes = dict ? resolveForFilter(dict, term) : null;
            // null = nothing searchable left (e.g. only punctuation): no name
            // filter at all, exactly like the old sanitizer returning ''.
            let namePredicate = term
                ? buildNamePredicate({ literal: term, resolution: filterRes, cols: LISTING_COLUMNS })
                : null;

            const buildQuery = (sortKey: ListingSort, predicate: string | null, from = offset, to = offset + limit - 1) => {
                let query = supabase
                    .from('listings')
                    .select(`
                        id,
                        seller_id,
                        card_id,
                        card_data,
                        price,
                        condition,
                        is_graded,
                        grading_company,
                        grade,
                        image_front_url,
                        image_back_url,
                        accepts_offers,
                        status,
                        created_at,
                        updated_at
                    `)
                    .eq('status', 'active');

                // Server-side search inside the JSONB snapshot. LISTING_COLUMNS
                // matches the secondary name too: a Japanese card snapshots its
                // printed Japanese name, with the English one in thaiName, so
                // an English query would otherwise miss every JA listing.
                if (predicate) {
                    query = query.or(predicate);
                }

                query = applyListingScope(query, { language, game, kind });

                // Server-side price range
                if (minPrice !== undefined && minPrice > 0) {
                    query = query.gte('price', minPrice);
                }
                if (maxPrice !== undefined && maxPrice < 100000) {
                    query = query.lte('price', maxPrice);
                }

                // Grading. Ignored for sealed, which is never graded: a
                // "graded" filter left on while switching to the Sealed
                // section would otherwise empty it. is_graded is nullable on
                // legacy rows, so "raw" accepts null like the singles test.
                if (kind !== 'sealed') {
                    const wantsGraded = grading === 'graded' || !!gradingCompany || (minGrade !== undefined && minGrade > 0);
                    if (grading === 'raw') {
                        query = query.or('is_graded.is.null,is_graded.eq.false');
                    } else if (wantsGraded) {
                        query = query.eq('is_graded', true);
                        if (gradingCompany) query = query.eq('grading_company', gradingCompany);
                        if (minGrade !== undefined && minGrade > 0) query = query.gte('grade', minGrade);
                    }

                    // Also singles only: sealed is stored as condition 'Sealed'
                    // and rarity 'Sealed', so these would empty that section.
                    if (condition) query = query.eq('condition', condition);
                    if (rarities?.length) {
                        query = query.or(rarities
                            .map((r) => `card_data->>rarity.ilike."${exactILike(r).replace(/["\\]/g, '\\$&')}"`)
                            .join(','));
                    }
                    for (const r of excludeRarities ?? []) {
                        query = query.not('card_data->>rarity', 'ilike', exactILike(r));
                    }
                }

                if (setName) query = query.ilike('card_data->>set', exactILike(setName));
                if (dealsOnly) query = query.lte('deal_ratio', DEAL_BADGE_MAX_RATIO);
                if (acceptsOffers) query = query.eq('accepts_offers', true);

                // Server-side sort
                switch (sortKey) {
                    case 'price_asc':
                        query = query.order('price', { ascending: true });
                        break;
                    case 'price_desc':
                        query = query.order('price', { ascending: false });
                        break;
                    case 'best_deals':
                        // deal_ratio = price / market snapshot (generated column,
                        // 20260702_listing_deal_ratio.sql). Lowest ratio = deepest
                        // discount; listings with no market price sort last.
                        query = query
                            .order('deal_ratio', { ascending: true, nullsFirst: false })
                            .order('created_at', { ascending: false });
                        break;
                    default:
                        query = query.order('created_at', { ascending: false });
                }
                // Ties are the rule here, not the exception: hundreds of cards
                // at ฿5, and a seller's copies of one card share a price, a deal
                // ratio and (inserted together) a created_at. Without a last
                // key Postgres may order them differently on each request, so
                // an offset page could repeat rows of the page before it and
                // skip others for good. The id makes every sort total.
                query = query.order('id', { ascending: true });

                // Pagination
                return query.range(from, to);
            };

            const fetchPage = async (predicate: string | null) => {
                let { data, error } = await buildQuery(sort, predicate);
                // If the deal_ratio migration hasn't been applied yet, degrade to
                // newest-first instead of an empty marketplace.
                if (error && sort === 'best_deals') {
                    console.warn('best_deals sort unavailable, falling back to newest:', error.message);
                    ({ data, error } = await buildQuery('newest', predicate));
                }
                if (error) throw error;
                return (data || []) as unknown as MarketplaceListing[];
            };

            let rows = await fetchPage(namePredicate);

            // The dictionary lost the 800 ms race (the first search of a
            // session on a slow link, or a /?q= link opened cold). An empty
            // literal answer is exactly where the names matter ("koiking",
            // คอยคิง), so wait a little longer for it, once, and search again.
            if (rows.length === 0 && namePredicate && speciesScope && !dict && offset === 0) {
                dict = await loadSearchDictionary(3000);
                if (dict) {
                    filterRes = resolveForFilter(dict, term);
                    if (filterRes.groups.length > 0) {
                        namePredicate = buildNamePredicate({ literal: term, resolution: filterRes, cols: LISTING_COLUMNS });
                        rows = await fetchPage(namePredicate);
                    }
                }
            }

            // Nothing listed under the exact names: try the typo / sound-alike
            // reading once ("charizrd", ปิกาชู), species arm only. Only when it
            // names a species the exact pass didn't, or the retry can only
            // repeat the same empty query.
            if (rows.length === 0 && dict && namePredicate) {
                const loose = resolveLoose(dict, analyzeQuery(term));
                const seen = new Set((filterRes?.groups ?? []).map((g) => g.group.idx));
                const loosePredicate = loose.groups.some((g) => !seen.has(g.group.idx))
                    ? buildNamePredicate({ literal: '', resolution: loose, cols: LISTING_COLUMNS })
                    : null;
                if (loosePredicate) {
                    // A later page that comes back empty is usually just the end
                    // of a non-empty exact result set; switching to the loose
                    // reading there would append a different search's rows to
                    // it. Page 1 decides which reading a search uses, and later
                    // pages follow it: loose only when the exact one has no rows
                    // at all.
                    let exactIsEmpty = offset === 0;
                    if (!exactIsEmpty) {
                        const { data: probe, error: probeErr } = await buildQuery('newest', namePredicate, 0, 0);
                        exactIsEmpty = !probeErr && (probe?.length ?? 0) === 0;
                    }
                    if (exactIsEmpty) rows = await fetchPage(loosePredicate);
                }
            }

            const listings = rows.map(normalizeListing);
            // Sellers and watcher counts are independent lookups; one round
            // trip for both. Sellers already read this session cost nothing
            // (lib/sellerCache.ts), so most pages wait on neither.
            const [withSellers] = await Promise.all([
                attachSellersCached(supabase, listings),
                options.watchCounts === false ? null : attachWatchCounts(supabase, listings),
            ]);
            return withSellers;
        } catch (error) {
            console.error('Error fetching active listings:', error);
            return markFailedResult([]);
        }
    },

    /**
     * The set names and rarities in stock for a browse, with listing counts,
     * for filter dropdowns that only offer what the grid can show. Raw spellings:
     * lib/listingFilters.ts folds them into options. Null when the read failed,
     * so a caller can tell that apart from a browse with nothing in stock.
     */
    async getListingFacets(scope: ListingScope): Promise<ListingFacets | null> {
        const supabase = createClient();
        const sets = new Map<string, number>();
        const rarities = new Map<string, number>();
        const add = (tally: Map<string, number>, value: unknown) => {
            if (typeof value === 'string' && value.trim()) tally.set(value, (tally.get(value) ?? 0) + 1);
        };
        try {
            for (let page = 0; page < FACET_MAX_PAGES; page++) {
                const from = page * FACET_PAGE_SIZE;
                const { data, error } = await applyListingScope(
                    supabase
                        .from('listings')
                        .select('set:card_data->>set, rarity:card_data->>rarity')
                        .eq('status', 'active'),
                    scope,
                )
                    .order('id', { ascending: true })
                    .range(from, from + FACET_PAGE_SIZE - 1);
                if (error) throw error;
                const rows = (data ?? []) as unknown as Array<{ set: unknown; rarity: unknown }>;
                for (const row of rows) {
                    add(sets, row.set);
                    add(rarities, row.rarity);
                }
                if (rows.length < FACET_PAGE_SIZE) break;
            }
            const toValues = (tally: Map<string, number>): FacetValue[] =>
                [...tally.entries()].map(([value, count]) => ({ value, count }));
            return { sets: toValues(sets), rarities: toValues(rarities) };
        } catch (error) {
            console.error('Error fetching listing facets:', error);
            return null;
        }
    },

    /**
     * Create a new listing for a card.
     */
    async createListing(params: {
        cardId: string;
        cardData: Card;
        price: number;
        condition: string;
        isGraded?: boolean;
        gradingCompany?: string;
        grade?: number;
        image_front_url?: string;
        image_back_url?: string;
        acceptsOffers?: boolean;
        /**
         * Copies to list. N identical ROWS, not a quantity column: checkout
         * reserves a listing by flipping its status, so one row per physical
         * card is what makes two buyers able to buy two copies at once. A
         * quantity column would need that reservation rewritten.
         */
        quantity?: number;
    }): Promise<MarketplaceListing | null> {
        const supabase = createClient();

        try {
            const { data: { user } } = await supabase.auth.getUser();
            if (!user) throw new Error('Must be signed in to create a listing');

            // Block listing creation if the seller's profile is missing the
            // shipping fields Flash Express needs. Without this, fulfillment
            // falls back to Bangkok placeholders and Flash rejects the
            // shipment as a region mismatch. The UI also pre-checks at
            // click-time, but this is the real write path and the last line
            // of defense.
            const { data: sellerProfile, error: profileErr } = await supabase
                .from('profiles')
                .select(SELLER_REQUIRED_PROFILE_FIELDS.join(','))
                .eq('id', user.id)
                .single<Record<string, string | boolean | null>>();
            if (profileErr) throw profileErr;
            const completeness = checkSellerProfileComplete(sellerProfile);
            // Draft-first: shipping fields stay a hard block (Flash needs
            // them), but a seller who is ONLY missing Stripe onboarding may
            // save the listing as a draft — it auto-publishes when
            // details_submitted flips true (connect status refresh + the
            // account.updated webhook both flip drafts).
            let asDraft = false;
            if (!completeness.complete) {
                if (!isStripeOnlyIncomplete(completeness.missing)) {
                    throw new ProfileIncompleteError(completeness.missing);
                }
                asDraft = true;
            }

            // Normalize on write so card_data can never be stored with null
            // required fields, even if the caller passed a partial Card.
            const safeCard = normalizeCard(params.cardData, params.cardId);

            // The photo rule (lib/listingPhotoPolicy.ts): catalog art only for
            // a raw near-mint single under the threshold, the seller's own
            // photos otherwise (always for a graded card). The forms check it
            // before uploading; this is the write path, and the database
            // trigger behind it is the authority. The bulk lister once skipped
            // both and published 18 photo-less Charizards at up to ฿220k in
            // one tap (2026-10-21).
            if (!listingPhotosSatisfied({
                price: params.price,
                condition: params.condition,
                is_graded: params.isGraded,
                image_front_url: params.image_front_url,
                image_back_url: params.image_back_url,
            })) {
                throw new ListingPhotosRequiredError();
            }

            // Bounded: a slip in a quantity field must not mint hundreds of
            // listings. 20 is well past any realistic stack of one card.
            const copies = Math.min(20, Math.max(1, Math.round(params.quantity ?? 1)));
            const row = {
                seller_id: user.id,
                card_id: params.cardId,
                card_data: safeCard,
                price: params.price,
                condition: params.condition,
                is_graded: params.isGraded || false,
                grading_company: params.gradingCompany || null,
                grade: params.grade || null,
                image_front_url: params.image_front_url || null,
                image_back_url: params.image_back_url || null,
                accepts_offers: params.acceptsOffers ?? false,
                status: asDraft ? 'draft' : 'active',
            };

            // The caller only needs one representative row (toast + the vault
            // item's listed state), but it must be read from the FULL
            // representation: PostgREST ignores `limit` on an INSERT, so a
            // `.limit(1).single()` here 406'd (PGRST116) on every multi-copy
            // insert and rolled the whole thing back — "Failed to publish
            // listing" for any quantity above 1 (fixed 2026-09-16).
            const { data: inserted, error } = await supabase
                .from('listings')
                .insert(Array.from({ length: copies }, () => row))
                .select();
            const data = inserted?.[0] ?? null;

            if (error) {
                // Pre-migration fail-soft: until 20260730_draft_listings.sql
                // widens the status CHECK, a 'draft' insert violates it
                // (23514). Degrade to the old hard block so the seller gets
                // the familiar "finish Stripe first" path, not a raw error.
                if (
                    asDraft &&
                    (error.code === '23514' || /listings_status_check/i.test(error.message || ''))
                ) {
                    throw new ProfileIncompleteError(completeness.missing);
                }
                if (isListingPhotosDbError(error)) throw new ListingPhotosRequiredError();
                // The database's own Stripe gate (trg_block_listing_tampering)
                // disagreed with the profile read above. Same outcome as the
                // pre-check: send the seller to finish payout setup.
                if (isListingSellerNotReadyDbError(error)) {
                    throw new ProfileIncompleteError(['stripe_account_id', 'stripe_details_submitted']);
                }
                throw error;
            }
            if (!data) throw new Error('Listing insert returned no rows');

            // Only a real publish counts, not a draft: the listing_publish
            // reward trigger fires on status='active', so counting drafts here
            // would put GA and the ledger permanently out of step.
            if (!asDraft && data?.id) {
                trackEngagement('listing_publish', {
                    card_id: params.cardId,
                    price: Number(params.price) || 0,
                    condition: params.condition ?? '',
                });
            }

            // Wake the wishlist-alert fan-out. This insert runs in the browser,
            // so alerting needs a server round-trip -- strictly fire-and-forget:
            // a failed alert must never fail the listing. Drafts skip it:
            // wishlisters are alerted at publish time instead (see the
            // auto-publish hooks), never about an unbuyable listing.
            if (!asDraft && data?.id && typeof fetch !== 'undefined') {
                void fetch('/api/alerts/listing-created', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ listingId: data.id }),
                }).catch(() => { /* best-effort */ });
            }

            const [withSeller] = await attachSellers(supabase, [normalizeListing(data as MarketplaceListing)]);
            return withSeller;
        } catch (error) {
            console.error('Error creating listing:', error);
            throw error;
        }
    },

    /**
     * Fetch all active listings for one card, cheapest first. Used by the
     * desktop card detail page.
     */
    async getListingsForCard(cardId: string): Promise<MarketplaceListing[]> {
        const supabase = createClient();
        try {
            const { data, error } = await supabase
                .from('listings')
                .select(`
                    id,
                    seller_id,
                    card_id,
                    card_data,
                    price,
                    condition,
                    is_graded,
                    grading_company,
                    grade,
                    image_front_url,
                    image_back_url,
                    accepts_offers,
                    status,
                    created_at,
                    updated_at
                `)
                .eq('card_id', cardId)
                .eq('status', 'active')
                .order('price', { ascending: true });
            if (error) throw error;
            const listings = ((data || []) as unknown as MarketplaceListing[]).map(normalizeListing);
            const [withSellers] = await Promise.all([attachSellers(supabase, listings), attachWatchCounts(supabase, listings)]);
            return withSellers;
        } catch (error) {
            console.error('Error fetching listings for card:', error);
            return [];
        }
    },

    /**
     * Lightweight active-listing rows for a batch of catalog card ids. Powers
     * the Explore grid's "Buy from ฿…" overlay: the grid used to key off the
     * 50 newest listings sitewide, so any listing older than that window
     * silently lost its buy button even while still active. Chunked so each
     * PostgREST `in` filter stays well under URL-length limits.
     */
    async getActiveListingsForCards(cardIds: string[]): Promise<Array<{ id: string; card_id: string; price: number }>> {
        if (cardIds.length === 0) return [];
        const supabase = createClient();
        const CHUNK = 150;
        const chunks: string[][] = [];
        for (let i = 0; i < cardIds.length; i += CHUNK) chunks.push(cardIds.slice(i, i + CHUNK));
        try {
            const results = await Promise.all(chunks.map(chunk =>
                supabase
                    .from('listings')
                    .select('id, card_id, price')
                    .eq('status', 'active')
                    .in('card_id', chunk)
            ));
            const rows: Array<{ id: string; card_id: string; price: number }> = [];
            for (const r of results) {
                if (r.error) throw r.error;
                rows.push(...((r.data || []) as Array<{ id: string; card_id: string; price: number }>));
            }
            return rows;
        } catch (error) {
            console.error('Error fetching listings for cards:', error);
            return [];
        }
    },

    /**
     * Fetch one seller's active listings, newest first. Used by the mobile
     * seller profile's Shop tab (the desktop shop page has its own
     * server-side query in lib/sellerPageData.ts).
     */
    async getSellerListings(sellerId: string, limit = 100): Promise<MarketplaceListing[]> {
        const supabase = createClient();
        try {
            const { data, error } = await supabase
                .from('listings')
                .select(`
                    id,
                    seller_id,
                    card_id,
                    card_data,
                    price,
                    condition,
                    is_graded,
                    grading_company,
                    grade,
                    image_front_url,
                    image_back_url,
                    accepts_offers,
                    status,
                    created_at,
                    updated_at
                `)
                .eq('seller_id', sellerId)
                .eq('status', 'active')
                .order('created_at', { ascending: false })
                .limit(limit);
            if (error) throw error;
            const listings = ((data || []) as unknown as MarketplaceListing[]).map(normalizeListing);
            const [withSellers] = await Promise.all([attachSellers(supabase, listings), attachWatchCounts(supabase, listings)]);
            return withSellers;
        } catch (error) {
            console.error('Error fetching seller listings:', error);
            return [];
        }
    },

    /**
     * One shop's active listings in a price band, by price. For the cart's
     * "add from this shop" strip (lib/shopAddOns.ts), which shows a thumbnail,
     * a name and a price, so this is lean on purpose: no seller join and no
     * watch counts, which getSellerListings pays for on every row.
     */
    async getShopAddOnRows(query: ShopAddOnQuery): Promise<MarketplaceListing[]> {
        const supabase = createClient();
        try {
            let request = supabase
                .from('listings')
                .select('id, seller_id, card_id, card_data, price, condition, is_graded, grading_company, grade, status, created_at, updated_at')
                .eq('seller_id', query.sellerId)
                .eq('status', 'active');
            if (query.minPrice != null) request = request.gte('price', query.minPrice);
            if (query.belowPrice != null) request = request.lt('price', query.belowPrice);
            const { data, error } = await request
                .order('price', { ascending: query.ascending })
                .limit(query.limit);
            if (error) throw error;
            return ((data || []) as unknown as MarketplaceListing[]).map(normalizeListing);
        } catch (error) {
            // Fail soft: the strip stays empty and the cart keeps its
            // "Browse this shop" link.
            console.error('Error fetching shop add-ons:', error);
            return [];
        }
    },

    /**
     * Fetch the signed-in user's own live listings, newest first. Used by
     * the desktop Sell page.
     *
     * Null when the list could not be read (no connection, a failed query):
     * the caller keeps what it is showing. An empty array there would read as
     * "you have no listings" and blank the page. Signed out is an empty list.
     */
    async getMyListings(): Promise<MarketplaceListing[] | null> {
        const supabase = createClient();
        try {
            const { data: { user }, error: authError } = await supabase.auth.getUser();
            if (!user) return authCheckUnavailable(authError) ? null : [];

            const { data, error } = await supabase
                .from('listings')
                .select(`
                    id,
                    seller_id,
                    card_id,
                    card_data,
                    price,
                    condition,
                    is_graded,
                    grading_company,
                    grade,
                    image_front_url,
                    image_back_url,
                    status,
                    created_at,
                    updated_at
                `)
                .eq('seller_id', user.id)
                // Drafts are the seller's own pre-Stripe listings — they
                // belong on the "my listings" surface (with a Draft badge),
                // else the seller re-lists the card and duplicates it.
                .in('status', ['active', 'draft', 'paused'])
                .order('created_at', { ascending: false });
            if (error) throw error;
            const listings = ((data || []) as unknown as MarketplaceListing[]).map(normalizeListing);
            // Watcher counts on your own listings: the interest each card drew.
            const [withSellers] = await Promise.all([attachSellers(supabase, listings), attachWatchCounts(supabase, listings)]);
            return withSellers;
        } catch (error) {
            console.error('Error fetching my listings:', error);
            return null;
        }
    },

    /**
     * Update the asking price of an active listing. Returns false when the
     * listing is no longer active (sold/cancelled while the seller was
     * editing), so callers can reconcile stale UI instead of silently
     * "succeeding" on zero rows.
     */
    async updateListingPrice(listingId: string, price: number): Promise<boolean> {
        // Mirror the bounds enforced by /api/listings' zod schema.
        if (!Number.isFinite(price) || price <= 0 || price > 10_000_000) {
            throw new Error('Invalid listing price');
        }
        const supabase = createClient();
        try {
            const { data, error } = await supabase
                .from('listings')
                .update({ price })
                .eq('id', listingId)
                // Drafts are price-editable too — only sold/cancelled rows
                // report false so callers reconcile stale UI.
                .in('status', ['active', 'draft', 'paused'])
                .select('id');

            // Raising a catalog-art listing to the photo threshold is refused
            // by the database (trg_enforce_listing_photos); surface it typed
            // so the editor can say why instead of "update failed".
            if (error) throw isListingPhotosDbError(error) ? new ListingPhotosRequiredError() : error;
            const changed = (data?.length ?? 0) > 0;
            if (changed) pingPriceDropSweep();
            return changed;
        } catch (error) {
            console.error('Error updating listing price:', error);
            throw error;
        }
    },

    /**
     * Update the price of the signed-in user's active listing for a given
     * card. Same id-less matching as cancelListingForCard: the mobile Vault
     * only knows card_id (+ condition), not the listing id.
     *
     * Every copy at that condition moves together. createListing's `quantity`
     * inserts N sibling rows and the Vault shows them as one "N unit(s)"
     * entry, so repricing a single row would silently leave the other copies
     * at the old ask.
     */
    async updateListingPriceForCard(cardId: string, condition: string | undefined, price: number): Promise<boolean> {
        // Mirror the bounds enforced by /api/listings' zod schema.
        if (!Number.isFinite(price) || price <= 0 || price > 10_000_000) {
            throw new Error('Invalid listing price');
        }
        const supabase = createClient();
        try {
            const targets = await ownListingIdsForCard(supabase, cardId, condition);
            if (targets.length === 0) return false;

            const { data, error } = await supabase
                .from('listings')
                .update({ price })
                .in('id', targets)
                // Drafts are price-editable too — only sold/cancelled rows
                // report false so callers reconcile stale UI.
                .in('status', ['active', 'draft', 'paused'])
                .select('id');

            // Raising a catalog-art listing to the photo threshold is refused
            // by the database (trg_enforce_listing_photos); surface it typed
            // so the editor can say why instead of "update failed".
            if (error) throw isListingPhotosDbError(error) ? new ListingPhotosRequiredError() : error;
            const changed = (data?.length ?? 0) > 0;
            if (changed) pingPriceDropSweep();
            return changed;
        } catch (error) {
            console.error('Error updating listing price for card:', error);
            throw error;
        }
    },

    /**
     * Set how many copies of a card the signed-in seller has on the market,
     * keyed like updateListingPriceForCard (the mobile Vault knows card_id +
     * condition, not listing ids). Copies are rows (createListing's N-rows
     * model): raising the count clones the group's oldest live row (same
     * price, photos, grading and status), lowering it cancels the newest rows
     * first, so the representative the Vault hangs the entry on survives.
     * Never goes below one: taking the card off the market is Remove, not
     * quantity zero. Returns the live count after the change, or null when
     * nothing is live any more (sold or cancelled while editing).
     */
    async setListingUnitsForCard(cardId: string, condition: string | undefined, units: number): Promise<number | null> {
        const supabase = createClient();
        try {
            const rows = await ownListingRowsForCard(supabase, cardId, condition);
            if (rows.length === 0) return null;
            return await setListingUnits(supabase, rows, units);
        } catch (error) {
            console.error('Error updating listing quantity for card:', error);
            throw error;
        }
    },

    /**
     * setListingUnitsForCard for an explicit sibling group: the desktop Sell
     * page has listing ids from groupSiblingListings. Rows that are no longer
     * the caller's live listings are ignored.
     */
    async setListingUnitsByIds(ids: string[], units: number): Promise<number | null> {
        const supabase = createClient();
        try {
            const rows = await ownLiveRowsByIds(supabase, ids);
            if (rows.length === 0) return null;
            return await setListingUnits(supabase, rows, units);
        } catch (error) {
            console.error('Error updating listing quantity:', error);
            throw error;
        }
    },

    /**
     * Reprice a sibling group by id (desktop Sell page). Same contract as
     * updateListingPrice: false when none of the rows is live any more.
     */
    async updateListingPriceByIds(ids: string[], price: number): Promise<boolean> {
        if (!Number.isFinite(price) || price <= 0 || price > 10_000_000) {
            throw new Error('Invalid listing price');
        }
        if (ids.length === 0) return false;
        const supabase = createClient();
        try {
            const { data, error } = await supabase
                .from('listings')
                .update({ price })
                .in('id', ids)
                .in('status', LIVE_LISTING_STATUSES)
                .select('id');
            if (error) throw isListingPhotosDbError(error) ? new ListingPhotosRequiredError() : error;
            const changed = (data?.length ?? 0) > 0;
            if (changed) pingPriceDropSweep();
            return changed;
        } catch (error) {
            console.error('Error updating listing price by ids:', error);
            throw error;
        }
    },

    /**
     * Cancel every copy in a sibling group by id (desktop Sell page).
     */
    async cancelListingsByIds(ids: string[]): Promise<boolean> {
        if (ids.length === 0) return false;
        const supabase = createClient();
        try {
            const { error } = await supabase
                .from('listings')
                .update({ status: 'cancelled' })
                .in('id', ids)
                .in('status', LIVE_LISTING_STATUSES);
            if (error) throw error;
            return true;
        } catch (error) {
            console.error('Error cancelling listings:', error);
            return false;
        }
    },

    /**
     * Cancel a listing that is still the seller's to manage. Scoped to live
     * rows like every other cancel here: without the filter this reached a
     * sold listing too, which the database now refuses outright
     * (LISTING_SOLD_LOCKED, 20261130_listings_client_write_lock.sql).
     */
    async cancelListing(listingId: string): Promise<boolean> {
        const supabase = createClient();
        try {
            const { error } = await supabase
                .from('listings')
                .update({ status: 'cancelled' })
                .eq('id', listingId)
                .in('status', LIVE_LISTING_STATUSES);

            if (error) throw error;
            return true;
        } catch (error) {
            console.error('Error cancelling listing:', error);
            return false;
        }
    },

    /**
     * Cancel the signed-in user's active listing for a given card.
     *
     * The mobile Vault doesn't track the underlying listing id — it derives
     * the "Live on Market" flag by matching collection items to active
     * listings on card_id (+ condition), exactly as `useUserCollections`
     * does on load. So removal matches the same way: prefer an exact
     * condition match, otherwise cancel the first active listing for the card.
     * Every sibling copy at that condition is cancelled together (one Vault
     * entry, one "Remove"). Returns false when no active listing is found
     * (already removed/sold).
     */
    async cancelListingForCard(cardId: string, condition?: string): Promise<boolean> {
        const supabase = createClient();
        try {
            const targets = await ownListingIdsForCard(supabase, cardId, condition);
            if (targets.length === 0) return false;

            const { error } = await supabase
                .from('listings')
                .update({ status: 'cancelled' })
                .in('id', targets)
                .in('status', ['active', 'draft', 'paused']);

            if (error) throw error;
            return true;
        } catch (error) {
            console.error('Error cancelling listing for card:', error);
            throw error;
        }
    }
};

/**
 * The app grid's pages, kept for a short while (lib/marketplaceFeed.ts): a
 * sort the buyer has already seen, or that was read ahead of the tap, is
 * answered from memory. Rows come without watcher counts; the page's
 * `watchCounts` brings them a moment later.
 */
export const marketplaceFeed = createMarketplaceFeed({
    loadRows: (filters) => marketplaceService.getActiveListings(filters, { watchCounts: false }),
    loadWatchCounts: (listingIds) => fetchWatchCounts(createClient(), listingIds),
});

/** Statuses under which a listing is the seller's to manage (not sold or cancelled). */
const LIVE_LISTING_STATUSES = ['active', 'draft', 'paused'] as const;

/**
 * Ids of the signed-in seller's live (active/draft) listings for a card:
 * every row at `condition` when any exist there, else every row sharing the
 * condition of the oldest live row (the pre-quantity fallback, widened to
 * its siblings). Throws when signed out.
 */
async function ownListingIdsForCard(
    supabase: ReturnType<typeof createClient>,
    cardId: string,
    condition: string | undefined,
): Promise<string[]> {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) throw new Error('Must be signed in to manage a listing');

    const { data: listings, error } = await supabase
        .from('listings')
        .select('id, condition')
        .eq('seller_id', user.id)
        .eq('card_id', cardId)
        .in('status', LIVE_LISTING_STATUSES)
        .order('created_at', { ascending: true });
    if (error) throw error;
    return sameConditionGroup(listings ?? [], condition).map(l => l.id);
}

/**
 * The rows the card-keyed actions act on, out of a seller's live rows for
 * one card (oldest first): every row at `condition` when any exist there,
 * else every row sharing the oldest row's condition. useUserCollections
 * mirrors this rule to count and key the Vault's entries; change both.
 */
function sameConditionGroup<T extends { condition: string }>(rows: T[], condition: string | undefined): T[] {
    if (rows.length === 0) return [];
    const exact = rows.filter(l => l.condition === condition);
    const cond = exact.length ? condition : rows[0].condition;
    return rows.filter(l => l.condition === cond);
}

/** Everything setListingUnits needs to clone a row as another copy. */
interface OwnListingRow {
    id: string;
    seller_id: string;
    card_id: string;
    card_data: Card;
    price: number;
    condition: string;
    is_graded: boolean | null;
    grading_company: string | null;
    grade: number | null;
    image_front_url: string | null;
    image_back_url: string | null;
    accepts_offers: boolean | null;
    status: string;
    created_at: string;
}

const OWN_LISTING_ROW_COLUMNS =
    'id, seller_id, card_id, card_data, price, condition, is_graded, grading_company, grade, image_front_url, image_back_url, accepts_offers, status, created_at';

/** ownListingIdsForCard's rows in full, for cloning. */
async function ownListingRowsForCard(
    supabase: ReturnType<typeof createClient>,
    cardId: string,
    condition: string | undefined,
): Promise<OwnListingRow[]> {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) throw new Error('Must be signed in to manage a listing');

    const { data, error } = await supabase
        .from('listings')
        .select(OWN_LISTING_ROW_COLUMNS)
        .eq('seller_id', user.id)
        .eq('card_id', cardId)
        .in('status', LIVE_LISTING_STATUSES)
        .order('created_at', { ascending: true });
    if (error) throw error;
    return sameConditionGroup((data ?? []) as unknown as OwnListingRow[], condition);
}

/** The caller's live rows among `ids`, oldest first. */
async function ownLiveRowsByIds(
    supabase: ReturnType<typeof createClient>,
    ids: string[],
): Promise<OwnListingRow[]> {
    if (ids.length === 0) return [];
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) throw new Error('Must be signed in to manage a listing');

    const { data, error } = await supabase
        .from('listings')
        .select(OWN_LISTING_ROW_COLUMNS)
        .eq('seller_id', user.id)
        .in('id', ids)
        .in('status', LIVE_LISTING_STATUSES)
        .order('created_at', { ascending: true });
    if (error) throw error;
    return (data ?? []) as unknown as OwnListingRow[];
}

/**
 * Bring a group of live rows (oldest first) to `units` copies. Extra copies
 * are clones of the oldest row; surplus copies are cancelled newest first.
 * The clone carries the template's photos, so the photo rule the database
 * enforces on insert (trg_enforce_listing_photos) passes exactly when the
 * original did. Wishlist alerts and the listing_publish event are not
 * re-fired: the card was already published, this is more of the same.
 */
async function setListingUnits(
    supabase: ReturnType<typeof createClient>,
    rows: OwnListingRow[],
    units: number,
): Promise<number> {
    if (!Number.isFinite(units)) throw new Error('Invalid listing quantity');
    const current = rows.length;
    const desired = Math.min(MAX_LISTING_UNITS, Math.max(1, Math.round(units)));
    if (desired === current) return current;

    if (desired > current) {
        const template = rows[0];
        const clone = {
            seller_id: template.seller_id,
            card_id: template.card_id,
            card_data: template.card_data,
            price: template.price,
            condition: template.condition,
            is_graded: template.is_graded ?? false,
            grading_company: template.grading_company,
            grade: template.grade,
            image_front_url: template.image_front_url,
            image_back_url: template.image_back_url,
            accepts_offers: template.accepts_offers ?? false,
            status: template.status,
        };
        const { data: inserted, error } = await supabase
            .from('listings')
            .insert(Array.from({ length: desired - current }, () => clone))
            .select('id');
        if (error) {
            if (isListingPhotosDbError(error)) throw new ListingPhotosRequiredError();
            // A copy of an on-market row is itself an on-market insert, so the
            // database's Stripe gate applies (a seller whose payout account was
            // reset can keep what is listed but not add to it).
            if (isListingSellerNotReadyDbError(error)) {
                throw new ProfileIncompleteError(['stripe_account_id', 'stripe_details_submitted']);
            }
            throw error;
        }
        return current + (inserted?.length ?? 0);
    }

    // Newest first, so the oldest row (the one the Vault keys on) is the
    // last to go.
    const newestFirst = [...rows].sort((a, b) =>
        a.created_at === b.created_at ? (a.id < b.id ? 1 : -1) : a.created_at < b.created_at ? 1 : -1,
    );
    const toCancel = newestFirst.slice(0, current - desired).map(r => r.id);
    const { data: cancelled, error } = await supabase
        .from('listings')
        .update({ status: 'cancelled' })
        .in('id', toCancel)
        .in('status', LIVE_LISTING_STATUSES)
        .select('id');
    if (error) throw error;
    return current - (cancelled?.length ?? 0);
}
