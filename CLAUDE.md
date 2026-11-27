# CardStreet TCG — developer notes

Marketplace for trading-card games (primarily Pokémon TCG), serving the Thai market with English, Thai, and Japanese card catalogs. Web + Android (via Capacitor). (A separate Expo/React Native companion app, `cardstreet-mobile/`, is **no longer used** as of 2026-07-16 — see the repo-layout note; don't spend effort keeping it in sync.)

## Stack

- **Next.js 15 (App Router) + React 19 + TypeScript 5.8**
- **Supabase (Postgres 15)** — auth, storage, DB. RLS on most tables.
- **Capacitor 8 (Android only)** — wraps the Next.js web app into a native shell.
- **Stripe Connect (Express)** — checkout + seller payouts. Dual-platform (US + TH); currently TH-only. **Flash Express** — Thailand shipping fulfillment.
- **Gemini SDK (`@google/genai`)** — card scanning, search-intent resolution, market insights.
- **Tailwind v4 + Framer Motion + Recharts**
- **Sentry (`@sentry/nextjs`)** for error tracking.

## Repo layout

- `app/` — Next.js routes. The mobile SPA shell (~1k lines) lives at `components/MobileHome.tsx`; `app/page.tsx` is a thin server wrapper around it that owns the homepage metadata (canonical + hreflang).
- `components/` — React components.
- `services/` — Module-style services (`pokemonService`, `scannerService`, `marketplaceService`, `geminiService`).
- `lib/` — Pure utilities, contexts, hooks, Supabase clients, the dHash util, the card mapper.
- `supabase/migrations/` — Timestamped SQL migrations (`YYYYMMDD_short_description.sql`).
- `scripts/` — One-off Node scripts. `.mjs` for ESM with raw fs + supabase-js; `.ts` for tsx-runnable.
- `cardstreet-mobile/` — **DEPRECATED / no longer used (as of 2026-07-16).** Formerly a separate Expo + React Native companion app that hit the same `/api` endpoints via `EXPO_PUBLIC_API_URL`. The app is retired; **ignore the "keep the mobile mapper in sync" and mobile-performance notes elsewhere in this doc — they no longer apply.** Directory kept for history only; don't add features to it or maintain parity with the web app.

## Supabase clients

- `lib/supabase/client.ts` — browser/client component use. Cookies via `@supabase/ssr`.
- `lib/supabase/server.ts` — server component / route use.
- `lib/supabase/admin.ts` — service-role. **Never expose to the browser** or import from a `'use client'` module.

Both the browser and server clients route their `fetch` through **`lib/supabase/sentryFetch.ts`**, which reports non-2xx Supabase responses to Sentry. It deliberately **skips `/auth/v1/*` responses with status 400/401/422** — those are GoTrue control flow (wrong password, expired/rotated refresh token, weak password at signup), not faults, and were flooding Sentry as fake "Supabase API Error" issues. Also skipped, each scoped narrowly: logout 403/404 (signing out a deleted user; auth-js ignores these itself), the consumed-email-link 403, GoTrue's per-address email cooldown 429 ("For security purposes, you can only request this after N seconds"), PostgREST 406 / Storage 404, and the optional fuzzy-search RPC's 404. Everything else still reports (other 403/404/429 incl. the project-wide email quota, all 5xx, and non-auth responses incl. PostgREST 401s). Network failures (a throw while the device says it is online) report as ONE warning-level issue per side (`fingerprint: supabase-network-failure`), not one per call site.

`instrumentation-client.ts` also installs **`lib/domMutationGuard.ts`** before hydration: `Node.prototype.removeChild/insertBefore` skip a node that something outside React (browser page translation, in-app browsers) has moved, instead of throwing NotFoundError and crashing the page to the error boundary. It reports one warning per page load (`area:dom-guard`, with a `translated` tag) so a bug of our own that trips it stays visible.

**A null user from `supabase.auth.getUser()` is not always "signed out".** auth-js does not throw when it cannot reach the auth server (no connection, 502/503/504): it returns `{ data: { user: null }, error }`, the same shape as a missing session. **`lib/supabase/authCheck.ts:authCheckUnavailable(error)`** tells the two apart, and `useUserCollections` / `useWishlist` keep what is on screen when it is true. Before 2026-11-16 they emptied the Vault instead, and that was not rare: auth-js fires `SIGNED_IN` (so the Vault reloads) every time the app returns to the foreground, the moment a phone's connection is least likely to be up. Code that clears state on a null user must check it first.

## Auth password policy

The Supabase Auth (GoTrue) password policy is enforced by the **dashboard** (Authentication → Policies) — that is the source of truth. Currently: **min 6 chars + one lowercase + one uppercase + one digit** (symbols not required), plus Supabase's breached-password (HaveIBeenPwned) check, which rejects common/leaked passwords like `Password1`.

**`lib/passwordPolicy.ts`** is a hand-maintained client-side mirror of the *structural* rules (`getUnmetPasswordRules` / `isPasswordStructurallyValid`) so signup/reset forms give inline feedback instead of a server-side 422. The breached-password check stays server-side; its message is surfaced inline when it fires. Requirement text is localized via the `passwordPolicy.*` keys in `lib/locales/{en,th}.json`. Consumers: `components/AuthModal.tsx`, `app/reset-password/page.tsx`, `components/PartnerFinishSetup.tsx`. **If you change the dashboard policy, update `lib/passwordPolicy.ts` and the `passwordPolicy.*` locale strings to match** — they don't auto-sync. (The separate Expo app's signup is not yet aligned.)

## Auth email links (confirmation / reset) — prefetch problem

Supabase email links are **one-time**; mail providers' link scanners GET them before the human clicks, consuming the token — GoTrue then redirects the click to `/#error=access_denied&error_code=otp_expired&...` (the error rides the URL *fragment*, invisible to `/api/auth/callback`, and survives its redirect to `/`). For signup links the scanner's GET still *confirms* the email, so "just sign in" usually works. Three defenses, all client-side:

- **`components/AuthLinkErrorNotice.tsx`** — mounted in both shells (`components/MobileHome.tsx`, `app/desktop/layout.tsx`); catches `#error=` hashes on landing, strips them, and shows a bilingual "link already used — try signing in" dialog with its own AuthModal (`authLinkError.*` locale keys).
- **`components/AuthModal.tsx`** — the post-signup verify screen has a **Resend email** button (60s cooldown, `supabase.auth.resend`), and a sign-in failing with "Email not confirmed" routes to that screen instead of dead-ending.
- **`app/auth/confirm/page.tsx`** — prefetch-proof landing: Supabase email templates should link `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email` (recovery: `&type=recovery`); the token is only redeemed when the user presses the button, so scanners can't consume it. Old-style `{{ .ConfirmationURL }}` links keep working in parallel. Android App Links intercept **all** cardstreet.app paths, so the `appUrlOpen` handler in `components/MobileHome.tsx` has a matching `/auth/confirm` branch that verifies immediately (a deep-link open is itself the user's click). **The dashboard email templates must be updated for this page to take effect** (Authentication → Email Templates).

## Card catalog

`pokemon_cards` holds all card data, keyed by `id` (e.g. `sv4pt5-234`). Pokémon rows by language (measured 2026-11-16):

| Language | Rows | pHashed |
|----------|------|---------|
| en | ~20.5k | ~100% |
| th | ~12.5k | 100% |
| ja | ~13.5k | ~94% (the rest have no image on any host) |

Each row may have `image_large`, `image_small`, and `raw_data` (full original API response). Use **`lib/cardMapper.ts:mapSupabaseCardToInternal`** to normalize into the in-app `Card` type — it handles TCGdex URL fixups (`.png` suffix), price-currency conversion, Thai set-name aliases, and image fallbacks. Don't reinvent this in new code; import it.

**Embedded TCGplayer prices come in two shapes** (the fallback when a card has no `market_values` row). The mapper's `tcgplayerMarketUsd` helper reads both — don't reintroduce a single-shape reader:
- **pokemontcg.io**: `raw_data.tcgplayer.prices.<printing>.{market,mid,low}`
- **TCGdex**: `raw_data.tcgplayer.<printing>.{marketPrice,midPrice,lowPrice}` (printing keys sit directly on `tcgplayer` alongside `unit`/`updated`)

TCGdex-sourced EN sets (e.g. me03, me04) rendered priceless for a while because only the first shape was read. The (retired) mobile mapper in `cardstreet-mobile/services/pokemonService.ts` had the same helper; syncing it is **no longer required** (the Expo app is deprecated — see the `cardstreet-mobile/` repo-layout note). To instead materialize TCGdex prices into `market_values` rows (needed for downstream Thai derivation), use `scripts/price-en-from-rawdata.mjs`.

## Market prices: PriceCharting only (from 2026-10)

PriceCharting (Legendary plan) is the single market-data vendor. JustTCG was cancelled at its ~2026-10-12 billing date; the JustTCG price history already in `price_snapshots` stays. The JustTCG client (`services/marketData`), its ingest scripts and the `batch-price-*` / `daily-market-update` edge functions were removed on 2026-10-24: a `source` of `justtcg` or a justtcg.com `source_links` entry is history, not a live path, and `marketplace_configs.justtcg_slug` is a legacy column nothing reads.

- **Daily refresh:** `app/api/cron/pricecharting/route.ts` runs once per game (`?game=pokemon|yugioh|mtg|onepiece|lorcana|riftbound`, vercel.json entries spaced 20 minutes apart, plus catch-up runs for the big games: Pokemon and Yu-Gi-Oh at 09:00 and 15:00 UTC, Magic at 15:00). Each run downloads that game's bulk CSV (ONE request) and writes graded rows, the ungraded `Raw_NM` row from `loose-price`, and a `price_snapshots` change point whenever the Raw_NM price moves. Space CSV downloads out: PriceCharting returned a Cloudflare challenge after ~5 back-to-back downloads. Riftbound lives in the `other-tcg-cards` category; `riftbound-cards` returns the all-products fallback.
- **Matching:** `pricecharting_map` (card_id -> PriceCharting product id). PriceCharting's set names don't match ours, so `scripts/ingest/pricecharting-bridge.mjs` links cards by TCGplayer product id (`pokemon_cards.tcgplayer_id` <-> the CSV's `tcg-id` column), with number/name and per-set guards. Never overwrite an existing map row from the bridge.
- **Charts:** PriceCharting has no history API. Change points come from the pricecharting cron (vendor-priced cards) and `app/api/cron/price-snapshots/route.ts` (listed, sealed, Thai and sale-pinned cards).

## Card images (self-hosted)

Card art used to be hotlinked from third-party hosts (TCGdex, ygoprodeck, Scryfall, optcgapi, asia.pokemon-card, pokemontcg.io). When TCGdex went fully unreachable in June 2026, most English Pokémon art blanked. Card images are now **mirrored into our own Supabase storage** so the catalog never depends on an upstream host being up.

- **Storage:** the public `card-images` bucket. New cards use `card-images/<id>/{small,large}.webp` (two pre-sized WebP variants — small ~245w for grids, large ~734w for detail). The older AS-era Thai PDF scans predate this and live at `card-images/cards/<set>/<id>.webp` (single full-res file, small==large); both layouts coexist.
- **`pokemon_cards.image_small` / `image_large`** point at the mirrored objects. The originals stay recoverable from `raw_data`, so the repoint is reversible.
- **Serving:** `lib/imageUtils.ts` passes any `/card-images/` URL through **directly** (no render-endpoint rewrite, `shouldSkipNextOptimization` returns true). This is deliberate — Supabase bills image transformations *per origin image*, so routing ~76k cards through `/render/image/` would be a large recurring cost. Other buckets (`listing-images` seller photos, `jp-set-logos`) keep the render path. **Never point card art through the render endpoint.**
- **Bulk backfill:** `scripts/ingest/mirror-card-images.mjs` (resumable id-cursor pagination, bounded concurrency, idempotent — skips rows already on `supabase.co`, re-encodes via `sharp`). Re-run anytime to sweep stragglers.
- **Staying mirrored:** `app/api/cron/mirror-images/route.ts` is a **monthly Vercel cron** (`vercel.json`, 04:00 UTC on the 1st, `CRON_SECRET` auth, `nodejs` runtime for `sharp`) that mirrors any newly-ingested cards still on a third-party host and re-syncs active-listing `card_data` snapshots. Bounded by a wall-clock budget; overflow is caught next run.
- **Listings carry an image snapshot.** Marketplace tiles render `listing.card_data.images`, not the live catalog. New listings snapshot the (mirrored) catalog URL at creation; pre-mirror listings were backfilled by `scripts/repoint-listing-images.mjs` and the monthly cron keeps them synced.

Coverage is not total: ~2.2k Japanese vintage cards have no image on any host (nothing to mirror), and a handful of promo rows have corrupt upstream URLs. These render imageless regardless of mirroring.

### Seller photos are always JPEG

`components/ListingForm.tsx` is the only place that uploads to the `listing-images` bucket (desktop Sell and the auction form both use it). Every photo it takes or picks goes through **`lib/listingPhoto.ts:normalizeListingPhoto`** before preview and upload: decoded on the device (the browser's own decoder first; HEIC/HEIF that the browser refuses falls back to libheif WASM, `libheif-js`, loaded only when such a file turns up), re-encoded as JPEG at most 2048px on the long side, EXIF stripped. A format nothing can decode (RAW) throws `UnsupportedPhotoError` and the form asks for a JPEG. The preview is the very blob that is uploaded. **Why:** supabase-js ignores the `contentType` option for a Blob body, so the object takes the blob's own type under our `.jpg` name; on 2026-11-07 two back photos went up as HEIC, the Next.js image optimizer passed them through untransformed and no buyer's browser could decode them. `supabase/migrations/20261107_listing_images_mime_allowlist.sql` makes the bucket refuse anything but JPEG/PNG/WebP, so a second upload path that forgets the normalizer fails loudly instead of publishing a broken photo. The two listings were repaired by re-encoding the files and repointing `image_back_url`; the old HEIC objects are still in the bucket.

## Scanning pipeline (`/api/scan`)

> **The route must run `nodejs` runtime, not Edge.** `sharp` is a native module.

Tier order. Each tier falls through to the next on failure:

1. **Set code + number → deterministic DB lookup**. `extractCardMetadata` sends two images (full card + bottom-strip crop) to **Gemini 2.5 Flash** with a structured-output prompt asking for `name`, `setCode`, `cardNumber`, `language`, `rarity`. When both `setCode` and `cardNumber` parse cleanly, deterministic lookup `WHERE set_id ILIKE :setCode AND number IN (:n, :n/...) AND language = :lang`. A Thai card printing `MA3 087/198` maps 1:1 to a Thai-language row. The OCR'd set code is split on whitespace first to strip the regional suffix Thai cards print (`"SV8s T"` → `"SV8s"`).
2. **Name + language → pHash disambiguator**. When the set code is unreadable but Flash got the name and language right. Look up `WHERE (name ILIKE :n OR english_name ILIKE :n) AND language = :lang`, optionally narrowed by number, then rank candidates by pHash distance. Ships only when the best print is within 14 bits.
3. **Language + number → pHash disambiguator**. The safety net. Diagnostics on Thai cards show Flash hits **100% on language and 100% on card number** even when the set-code OCR misreads `"8s"` as `"bs"`/`"B5"`/etc. Language + number narrows the catalog to <20 candidates, then pHash picks the right one. Ships when the best print is within 18 bits.
4. **pHash search** — language-filtered when known, retries unfiltered if zero matches. Candidates merge the catalog hashes with the **learned photo-hash index** (`scan_learned_phashes` — dHashes of user photos confirmed via scan feedback; see below). Photo-to-photo matches beat photo-vs-catalog-art, and they cover cards with no catalog phash at all.
5. **OCR text + Gemini Flash** — full-card text path when the device sent native MLKit OCR text.
6. **Image + Gemini Flash** — final fallback.

There is deliberately **no paid-search fallback below Gemini.** The old tier 7 (Google Lens via SerpApi) was removed 2026-07-10: it fired only when Gemini threw, yet needed Gemini itself to parse the Lens titles — so during any Gemini outage it consumed a paid search per scan while structurally unable to succeed, and exhausted the 5k/mo plan with 185 users. Gemini calls now retry once on 429/5xx instead (`geminiWithRetry`). Don't reintroduce a paid API at the bottom of a fallthrough chain.

**Scan modes.** `ScanPayload.mode`: `'live'` (a frame from a continuous auto-capture loop — Expo app) runs tiers 1-4 only and returns an empty result on a miss for the next frame to retry; `'single'` (default; web/Capacitor single-shot) runs the full pipeline. The Expo loop escalates one frame to `'single'` after 5 live misses, then stops. Never let an auto-loop trigger the LLM fallbacks on every frame.

**Telemetry + feedback loop** (`supabase/migrations/20260710_scan_learning.sql`): every scan writes a `scan_events` row (tier that resolved it = `source`, OCR fields, photo dHash, candidates, latency, error) keyed by the `scanId` returned to clients. Clients post implicit verdicts to `/api/scan/feedback` — candidate pick / add-to-vault ⇒ `confirmed`, bail-to-search / "Try Again" ⇒ `rejected`. A confirm stores the photo's dHash → card in `scan_learned_phashes` (via `record_learned_phash`: ≤8 hashes/card, near-dupes bump instead of insert) **only when the confirmed card was among the scan's own candidates** — feedback can't inject arbitrary card ids. Everything fails soft if the migration isn't applied.

Tiers 1-3 share a single Flash call and a single dHash compute, **run in parallel** with `Promise.all`. Wall clock ≈ max of the two legs (~4-8s, bounded by Flash).

**Why Flash, not Pro**: Pro 2.5 mandates thinking tokens that count against the output budget. On multi-field structured outputs this regularly causes truncation or 30 KB degenerate strings (one diagnostic card spent 185 s producing `"sv8s T H sv8s T H sv8s T..."`). Flash has no thinking, ~2-3× faster, ~30× cheaper, and *more reliable* on this specific task — 10/10 vs 4/10 on a 10-card sample. The Flash set-OCR shortfall (5/10) is fully absorbed by tier 3.

**Why set code is the kingpin signal when it does parse**: a printed set ID is a deterministic language tag and narrows the catalog from 32k cards to typically 1-5. `MA3` only exists for `language='th'`. `swsh3` only for `'en'`. No classifier guessing.

When native OCR text already contains the set code or Thai/Japanese script (cheap regex check via `parseMetadataFromOcrText`), the Pro call is skipped entirely.

The user's app locale is **not** a filter at any tier — it's only a tiebreaker when pHash distances are tied across regional prints. Multi-language collectors get correct results regardless of their UI language.

Relevant files: `services/scannerService.ts`, `lib/phash.ts`, `lib/cardMapper.ts`, `app/api/scan/route.ts`.

## Debugging the scanner

**Measure before iterating.** The scanning pipeline went through four rebuilds before I built a diagnostic; three of those rebuilds were wrong because I was guessing at root causes. A 30-minute diagnostic harness would have prevented all of them.

The pattern is in `scripts/test-scan-thai.mjs` (intentionally untracked — local-only). It:

1. Pulls N random rows from `pokemon_cards` in a given language.
2. Downloads each card's `image_large`.
3. Runs them through the same `extractCardMetadata` prompt the production code uses.
4. Reports per-field accuracy (lang/set/num/name) and latency.

Use it whenever you're tempted to change the model, the prompt, the bottom-crop ratio, or the tier order. **Don't ship scanner changes without running it.**

Production logs the structured output as `[ScannerService] Flash extraction: { name, setCode, cardNumber, language, confidence }` on every scan — search Vercel logs for that line when a user reports a misidentification, and you'll see exactly what the model saw.

The pipeline is intentionally redundant (3 lookup tiers off the same Flash call) so individual field failures don't tank the result. Don't remove a tier without checking the diagnostic against it first.

## Continuous capture (`components/WebLiveScanner.tsx`)

The scanner detects the card's edges in real time and auto-fires the instant the detected card is sharp and settled. The detection loop runs at `ANALYSIS_FPS` on a small grayscale buffer sized to the **visible** video region (object-cover crop), so detected-box coords map cleanly back to video pixels (capture).

**The overlay never moves.** A stationary centered guide frame lights up cyan (border + corner brackets + scan line) while a card is being tracked, and reverts to a dashed hint frame otherwise. Detection coords drive only the *capture crop*, not the UI — an earlier version drew the detected box as a per-frame snapping highlight, and the re-snap jitter read as jarring (removed 2026-07-26). Don't reintroduce a moving detection overlay.

Per frame:

1. `sobel()` → directional gradients. `detectCardBox()` projects `|gx|` onto columns (left/right borders) and `|gy|` onto rows (top/bottom), takes the outermost strong-edge bins (above `EDGE_PEAK_FRAC` of the projection max, gated by `EDGE_GRADIENT_THRESHOLD`), then **validates** the box is card-shaped (aspect ≈ `CARD_ASPECT` within `ASPECT_TOLERANCE`) and sensibly sized (`MIN/MAX_CARD_AREA_FRAC`). Returns null otherwise.
2. A valid, fully-in-frame detection sets `cardDetected`, which lights the stationary guide frame and the "Locking in" pill.
3. **Fire** when the detected sub-region is sharp (`laplacianVariance` ≥ `SHARPNESS_MIN`, measured on a hi-res redraw of the card region) and the box has settled (corner movement < `BOX_STABILITY_PX`) for `STABLE_FRAMES_REQUIRED` frames. Capture uses the detected box (padded), mapped back to video pixels — a tighter crop than the fixed guide box.

On fire, a white flash + frozen still shows immediately (`frozenFrame`) so the grab reads as instant while the catalog match runs.

**Fallbacks (a detection miss must never strand the user):** if no box locks within `DETECT_TIMEOUT_MS` (2.5s — cluttered background, glare, low contrast), it degrades to the legacy center heuristic (whole-buffer Laplacian variance > 120 + mean-abs-diff < `STABILITY_DIFF_THRESHOLD` for 2 frames, capturing the centered `computeCardCrop`). The manual shutter button is also retained as an override (grabs the center crop).

If auto-capture fires too eagerly or never fires, the knobs are `EDGE_PEAK_FRAC` and `BOX_STABILITY_PX` first, then the aspect/area tolerances — all in the documented constants block at the top of the file.

## Payments + Stripe Connect

CardStreet is a marketplace built on **Stripe Connect with Express accounts**. The codebase supports two Stripe platforms under one organization but is currently running TH-only.

### Why two platforms

Stripe Thailand does **not permit platform-loss-liable Connect accounts** — the platform cannot be merchant of record (MOR) for charges; the seller must be. This rules out the "separate charges and transfers" pattern on TH (platform charges buyer, transfers to seller). Stripe US allows that pattern via the `recipient` service agreement for TH-country connected accounts. To support both, the code branches on `stripe_region`:

| Region | Model | Seller capabilities | MOR | Cart shape |
|---|---|---|---|---|
| `th` (active) | **Direct charges** (PaymentIntent created on the connected account) + `application_fee_amount` | `card_payments` + `transfers` | Seller | Single-seller only |
| `us` (dormant) | Separate charges and transfers + `recipient` agreement | `transfers` only | Platform | Multi-seller OK |

**Who bears the Stripe processing fee:** on TH this is a *direct charge*, so the seller (the connected account, as MOR) automatically bears Stripe's processing fee — it is debited from their balance at charge time. The platform's only take is `application_fee_amount` (the seller's tier fee), which arrives untouched by Stripe fees. The buyer pays item + shipping only; the Stripe fee is never added on top of the buyer's total. On the dormant US path the platform is MOR and bears the Stripe fee instead.

**Platform fee tiers** (the `application_fee_amount`, computed in `app/api/orders/checkout/route.ts`): non-partner sellers pay **9%**; partners pay a tiered rate starting at **5%** (level 1 / bronze) and descending to 2% (level 9). The ladder — downloads→level thresholds and level→fee — is the single source of truth in **`lib/partnerTiers.ts`**; checkout and `components/PartnerPortal.tsx` both import it, and the SQL functions in `supabase/migrations/20260701_partner_level_from_downloads.sql` mirror it. Change all three together.

**Partner tier is earned from downloads.** `profiles.total_downloads` (attributed installs/signups from the referral system) drives `partner_level`: a `BEFORE INSERT/UPDATE` trigger on `profiles` (`sync_partner_tier`) sets `partner_level = GREATEST(admin-set level, level-for-downloads)` and `partner_fee = fee-for-level`, so downloads auto-promote, an admin grant acts as a floor, and nobody is demoted below what they earned. Checkout also derives the fee from `max(partner_level, levelForDownloads(total_downloads))` directly, so the correct fee applies even before the trigger migration is run.

`profiles.stripe_region` and `orders.stripe_region` pin each entity to its platform — Express accounts can't move between platforms after creation, so the column is sticky.

### File map

- `lib/stripe.ts` — region-aware client factory. `getStripeForRegion('us'|'th')`, `isRegionConfigured`, `getWebhookSecretForRegion`, `defaultCurrencyForRegion`, `paymentMethodTypesForRegion`. Lazy-init so unset keys don't crash module load.
- `lib/stripeWebhook.ts` — shared webhook handler. Returns `410 Gone` if the region isn't configured; otherwise verifies the signature with the region's secret and dispatches on event type.
- `app/api/webhooks/stripe/route.ts` — US endpoint, thin shim over the shared handler.
- `app/api/webhooks/stripe/th/route.ts` — TH endpoint, same shim with `region='th'`.
- `app/api/stripe/connect/{start,status,dashboard}/route.ts` — onboarding + status routes, all region-aware. `start` self-heals stale `stripe_account_id` rows by creating a fresh account when Stripe returns `resource_missing`.
- `app/api/checkout/route.ts` — PaymentIntent creation. Region-branched: on TH the PaymentIntent is created **on the seller's connected account** (direct charge — `requestOptions.stripeAccount = seller.stripe_account_id`) with `application_fee_amount`; on US it's a plain platform charge.
- `app/api/orders/checkout/route.ts` — order creation. Enforces single-seller carts on TH and rejects mixed-region carts everywhere.
- `app/api/orders/finalize/route.ts` — client-side webhook fallback; verifies the PaymentIntent on the correct platform.
- `supabase/functions/release-funds/index.ts` — hourly payout cron. On TH it makes **no Stripe payout call** — the buyer's funds already settled into the seller's connected-account balance at charge time (direct charge), so the cron only marks the order `completed`, records a synthetic `direct_charge_${order.id}` id, and notifies the seller. On US it uses `stripe.transfers.create` to move money out of the platform's balance. (See the escrow caveat under Payouts.)
- `supabase/migrations/20260515_stripe_region_dual_platform.sql` — adds `stripe_region` + `preferred_currency` columns + backfill.

### Env vars

```
STRIPE_SECRET_KEY_TH         # sk_live_... or sk_test_...
STRIPE_WEBHOOK_SECRET_TH     # whsec_... from the TH webhook endpoint
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY   # TH publishable pk_...

# Only needed if/when the US platform comes back online:
# STRIPE_SECRET_KEY
# STRIPE_WEBHOOK_SECRET
```

Each platform's webhook URL must be set in its respective Stripe Dashboard:
- TH: `https://cardstreet.app/api/webhooks/stripe/th`
- US: `https://cardstreet.app/api/webhooks/stripe`

Subscribed events for both: `payment_intent.succeeded`, `payment_intent.payment_failed`, `account.updated`.

### Seller onboarding (TH path)

`app/api/stripe/connect/start/route.ts` creates connected accounts with:
- `country: 'TH'`, `business_type: 'individual'`
- Capabilities: `card_payments` + `transfers` (both required — `card_payments` makes the seller capable of being MOR; `transfers` lets the platform take an application fee) + `promptpay_payments` on TH
- **No payout schedule override** — the account uses Stripe's default automatic payout schedule. (The code does *not* set `settings.payouts.schedule.interval = 'manual'`; see the escrow caveat under Payouts.)
- Pre-filled `business_profile.{url, product_description, mcc=5945}` so individual sellers without a website don't get blocked on a required URL field in Stripe's hosted onboarding

**Self-heal**: if `accountLinks.create` (or any other Stripe call) returns `resource_missing` / `account_invalid` (stale account ID from a deleted account or rotated keys), the start route clears `stripe_account_id` + capability flags and creates a fresh account in the same request. No manual SQL cleanup needed for orphaned rows.

**Return URL hardening**: `return_url`/`refresh_url` default to `getAppBaseUrl()` (cardstreet.app), **not** the request host. Stripe's "Return to CardStreet" button then deep-links into the Capacitor app via Android App Links (autoVerify on `cardstreet.app` per `AndroidManifest.xml`). Client can override via `returnUrl`/`refreshUrl` in the body, validated against an allowlist (cardstreet.app, NEXT_PUBLIC_APP_URL host, localhost).

**Abandonment recovery** (TH KYC is a legal floor — the seller is MOR, so Stripe must fully verify them before `charges_enabled`; the lever is recovering abandoners, not shortening the form). Two nudges for sellers with `stripe_account_id` set but `stripe_details_submitted` false:
- `app/api/cron/stripe-setup-nudge/route.ts` — daily Vercel cron (02:00 UTC = 09:00 Bangkok), one-time bilingual "finish your payout setup" email via `lib/courier.ts:sendStripeSetupReminderEmail`. One email per seller ever, CAS-guarded on `profiles.stripe_setup_nudge_sent_at` (migration `20260704_stripe_setup_nudge.sql`), only after the account sat unchanged >24h. The CTA links `/?stripe_connect=refresh`, which the shell + `Profile` + `StripeConnectSection` already turn into an immediate resume of hosted onboarding.
- The mobile shell (`components/MobileHome.tsx`) shows a dismissible amber banner under the header for stalled sellers (cached flags via `/api/stripe/connect/status`); tapping it hands off to Profile's payouts panel via the `cs_open_payouts` sessionStorage flag. Desktop needs no equivalent — `/sell` already gates on Stripe status with a resume button.

### Charges (TH path)

`/api/checkout` creates the PaymentIntent **on the seller's connected account** (direct charge) by passing `requestOptions.stripeAccount = seller.stripe_account_id`. It does **not** set `transfer_data.destination` or `on_behalf_of` — those belong to the destination-charge model, which TH does not use. The PaymentIntent carries:
- `application_fee_amount: Σ orders.platform_fee` in satang (the platform's 9%/tiered cut)
- `automatic_payment_methods.enabled` so the client PaymentElement can offer card + PromptPay

Funds settle directly into the seller's Stripe balance. The Stripe processing fee comes off that balance (standard for direct charges — the connected account is MOR), so the seller bears it automatically; the platform receives the full `application_fee_amount`.

### Payouts

`release-funds` (Supabase Edge Function) finds orders where `status='delivered'`, `escrow_status='held'`, `funds_release_at <= NOW()`, `stripe_payout_id IS NULL`, and:

- TH: makes **no Stripe call**. With direct charges the buyer's money already sits in the seller's connected-account balance, and (since onboarding sets no manual payout schedule) Stripe pays it out on the account's default automatic schedule. The cron only marks the order `completed`, stamps a synthetic `direct_charge_${order.id}` id (keeps the `stripe_payout_id IS NULL` retry guard meaningful), and notifies the seller. The notification amount is the charge's `balance_transaction.net` (true deposit after Stripe's fee), not `total − platform_fee`.
- US: `stripe.transfers.create(...)` with idempotency key `payout_${order.id}` — moves money from the platform's balance to the seller's connected account, which then auto-pays-out on Stripe's default schedule.

> **Escrow caveat (known gap):** the surrounding language (`escrow_status='held'`, `funds_release_at`) implies funds are *held* by the platform until delivery + 48h, then released. That is true on the US path. On TH it is **not** — direct-charge funds reach the seller's balance at charge time and pay out on Stripe's automatic schedule regardless of delivery state. To make TH a real escrow, onboarding would need `settings.payouts.schedule.interval = 'manual'` and `release-funds` would need to call `stripe.payouts.create({...}, {stripeAccount: sellerId})` on release. Neither is in place today.

### Cart constraints

- **Mixed-region carts**: rejected at `/api/orders/checkout` with 400 (a PaymentIntent on platform A can't transfer to an account on platform B).
- **Multi-seller carts on TH**: rejected at `/api/orders/checkout` with 400 (a direct-charge PaymentIntent is created on exactly one connected account, so one seller per cart). Multi-seller-as-N-charges is a future improvement.
- Both checks fire BEFORE any DB writes or listing reservations, so a rejected cart leaves no side effects to roll back.

### Purchase region gating (Thailand-only)

Shipping (Flash Express) is only configured for Thailand, so **buying is restricted to TH** for now. Browsing, scanning, and collection management are open everywhere — only the purchase/checkout path is gated. The rest of the world is meant to use the collection side until shipping expands.

**Signal**: Vercel's `x-vercel-ip-country` header (ISO 3166-1 alpha-2), derived from the client IP — the same header used for referral attribution and `app/join/[slug]`. The single source of truth is **`lib/geo.ts`** (`getRequestCountry`, `isPurchaseAllowedFromCountry`). Don't re-read the header ad hoc; import the helper.

**Fail-open policy**: a purchase is allowed when the country is `TH` **or unknown** (header absent — local dev / unresolvable IP). We only hard-block a country we can positively see is not Thailand. Blocking unknowns would lock out legitimate Thai buyers on the rare un-geolocatable request, and Vercel reliably sets the header in production. This is geography (IP) based, so a Thai user travelling abroad is also blocked — consistent, since shipping is to a TH address regardless.

**Enforcement (authoritative, server-side)**:
- `app/api/orders/checkout/route.ts` rejects non-TH with `403 { code: 'GEO_RESTRICTED' }` right after auth, **before any DB writes / listing reservations** — a rejected request leaves no side effects.
- `app/api/checkout/route.ts` repeats the gate as defense in depth so a PaymentIntent can never be created out of region.

**UX (popup)**: `components/PurchaseRegionModal.tsx` — "available in Thailand only / coming soon to your country" (bilingual, `purchaseRegion.*` keys in `lib/locales/{en,th}.json`). It's shown by the client gate before the payment modal ever opens:
- `GET /api/geo` returns `{ country, purchaseAllowed }` (per-IP, `no-store`).
- `lib/hooks/usePurchaseRegion.ts` warms that lookup once per session (cached + deduped) and exposes `ensurePurchaseRegion()` for click handlers.
- Mobile `components/MobileHome.tsx`: a shared `ensureCanPurchase()` guard fronts both cart **Checkout** (`handleCheckout`) and listing **Buy Now** (`onBuyNow` — which skips the cart and opens the payment modal directly, so it needs its own gate).
- Desktop `components/desktop/DesktopCartDrawer.tsx`: gated in `beginCheckout`, the only path into the desktop payment phase.

The client gate is UX only and **fails open** (a `/api/geo` hiccup leaves `purchaseAllowed` true); the server gate has the final say. The popup's blocked state can't be reproduced in local dev, since the browser never sends `x-vercel-ip-country` — exercise `/api/geo` with a forced header to verify the logic.

## Parcels: the seller ships it, by Flash courier or from any counter

A checkout inserts one `orders` row per listing under one `transfer_group` (the payment). **Fulfilment no longer touches Flash Express**: `lib/fulfillOrder.ts` flips the orders to `paid`, moves the cards, and sends the buyer confirmation and the seller "sold" notification. The seller then answers **one question with two answers** on Pending Shipments (mobile `components/Profile.tsx`, tiles from `ShipChoices`) or the desktop "To ship" tab (`components/desktop/DesktopOrders.tsx`), all sheets in `components/ParcelHandoff.tsx`:

1. **Book a Flash courier** (`CourierSheet`, shows the profile address): `POST /api/orders/label/create` with `shipMethod: 'pickup'` mints the waybill and books the pickup in one request; the seller prints the label and waits at home.
2. **Send it myself** (`SendMyselfSheet`): the seller takes it to any counter (a Flash Express branch, Thailand Post, Kerry, J&T), pays there, and enters the carrier and the number from the receipt. The sheet shows the buyer's name, phone and address with a Copy button (`/api/profile/shipments` sends them while the parcel has not left). No label yet → `/api/orders/label/self-ship` (`shipSelf`); an unused label already exists → `/api/orders/label/handoff` (`handOffParcel`). The number is required in the UI unless the carrier is "by hand".

**There is no "print our label and drop it at a branch" option any more (2026-11-16).** Counters refused our API labels (Flash Home shops, phone-screen QR codes, branches that could not scan them): of 17 such parcels since 2026-10-01 five arrived, four were cancelled (three by buyers tired of waiting) and eight sat unscanned, while 20 of 21 parcels with a booked courier moved. A counter that makes its own label always takes the parcel. The same day the 24h safety-net cron `recover-unshipped-orders` was deleted: it minted exactly that kind of courier-less label for sellers who had not acted, and of its 8 labels one parcel arrived. Ship reminders (24/48/72h) do the chasing; a seller who never acts is a cancel, not a label. Labels made before 2026-11-16 with `pickup_status = 'dropoff'` show "No courier is booked" with the same two choices. The sold, label-ready, pickup-cancelled and ship-reminder emails (`lib/courier.ts`) say the same two things and never "take it to a branch".

- `mintParcel`: one Flash waybill for a set of the seller's unlabelled orders from ONE buyer. One checkout, or several combined: when the buyer has other unlabelled checkouts with this seller the card shows an **"Also send this buyer's other N orders in the same parcel"** checkbox (off by default), and both answers then cover all of them. Shipment, label PDF (uploaded to `public-assets/shipping-labels/`, also emailed as an attachment), `shipping_labels` rows, `paid → label_generated`, label email. The app only ever mints with `shipMethod: 'pickup'` now; `'dropoff'` (`pickup_status = 'dropoff'`) is what the label GET route's recovery mint (`lib/flashRecovery.ts`) and a request with no `shipMethod` get. Every label used to book a pickup silently before 2026-10, and Flash cancelled 6 of 7 of them (courier found nobody home or nothing packed), which is why the courier sheet says plainly that someone must be home with the parcel packed.
- `bookPickup` (`POST /api/orders/label/pickup`): books a courier for an unscanned parcel that already has its label. Flash never pushes a pickup cancellation, so a parcel whose booking still reads `scheduled` may book again once that booking is older than `PICKUP_REBOOK_AFTER_MS` (6h, `lib/orderGroups.ts`); the parcel card shows "Courier didn't come? Book again" on the same rule.
- **Cancelled pickups are detected, not reported.** Flash cancelled 9 of the 10 pickups booked since 2026-10-04 (courier assigned, nobody home / nothing packed) and the row stayed `scheduled`. `app/api/cron/reconcile-pickups` (hourly, :30) reads Flash's own ticket list (`listPickupTickets` = read-only `POST /open/v1/notifications`, one request per Bangkok day since the earliest open booking) and decides per parcel in `lib/pickupTickets.ts`: tickets match by `shipping_labels.pickup_id` (the `ticketPickupId` that `requestPickup` returns) **or** by seller phone + postcode created after the booking, because Flash re-dispatches a cancelled booking under a NEW ticket id and the original drops out of the list. The newest matching ticket decides: state 4 = cancelled flips the rows to `pickup_status = 'cancelled'` (migration `20261016_pickup_cancelled.sql` adds `pickup_cancelled_at` / `pickup_cancelled_notified_at`) and sends the seller one push + email per booking (`sendPickupCancelledNotification`: book again, or send it yourself from any counter; deep-links to the order); any other state is live and a re-dispatched id is stored. The parcel card shows "Courier cancelled" with Book again immediately (`isPickupCancelled`; `pickupBookedAt` is null for cancelled rows, so `bookPickup` skips the 6h wait). A failed Flash fetch aborts the run before any parcel is judged. `scripts/diag-pickup-tickets.ts` prints the same decisions read-only (`--production` to sign with the live account).
- `attachToParcel`: puts unlabelled orders on a waybill of the same buyer that Flash has not scanned yet (order `label_generated`, label row still `created`): the **Add to parcel TH…** button. No new waybill, nothing cancelled; the seller adds the cards to the envelope still on their desk.
- Both **claim** the orders first by plain-inserting a `PENDING` `shipping_labels` row per order: the UNIQUE `order_id` makes a concurrent second click fail with `IN_PROGRESS` instead of minting a second waybill (Flash does not dedupe on `outTradeNo`). A claim older than two minutes is a crashed attempt and is taken over. A Flash region error becomes a `MANUAL` placeholder + Sentry page, as before; any other Flash error releases the claim so the seller just retries.
- `shipSelf` (`POST /api/orders/label/self-ship`): **Send it myself** before any label exists. Same claim as mintParcel (a plain insert on the UNIQUE `order_id`), rows carry the `SELF` placeholder plus the handoff columns, orders move `paid → shipped`, the buyer gets the shipped notification naming the carrier, and the number is registered at 17TRACK (`lib/externalTracking.ts`, `app/api/webhooks/track17`) so delivery arrives on its own. Never store a foreign number in `shipping_labels.tracking_number`: anything there that is not `MANUAL`/`N/A`/`PENDING`/`SELF` is treated as a Flash waybill.
- `handOffParcel` (`POST /api/orders/label/handoff`, body `{ orderIds, carrier, trackingNumber? }`): **Send it myself** on a parcel that already has an unused label (a cancelled or missed courier, a pre-2026-11-16 drop-off label, a `MANUAL` placeholder). An order leaves `label_generated` only on a Flash scan of OUR waybill, so a parcel handed to Flash staff who key it in as a walk-in (printer-less sellers; the counter prints a new number), sent with another courier, or delivered by hand froze forever: ship reminders nagged the seller, the 72h founder alert fired, and the buyer could not confirm receipt (order fe7a1567, 2026-10-16; three parcels weeks old on 2026-11-01). The **Send it myself** button sits in the note under every unscanned parcel (beside Book a courier / Book again) and under the MANUAL notice, and the courier sheet offers it too ("No printer, or won't be home?"); it opens `SendMyselfSheet` with `labelled` set, which adds that the counter prints its own label. Server rule, mirrored by `isHandoffable` in `lib/orderGroups.ts`: the caller's orders at `label_generated`, one buyer, label row a real waybill or `MANUAL` (not `PENDING`), label status still `created` / `awaiting_manual` (no Flash scan) and `handed_off_at` null. The rows already exist, so the claim is a CAS on them rather than mintParcel's insert: the update touches only rows still unscanned and not handed off, so a double tap or a Flash scan landing in between matches zero rows and gets 409. Claimed rows get `status='picked_up'`, `pickup_status='manual'` and `handoff_carrier` / `handoff_tracking_number` / `handed_off_at` (migration `20261016_shipping_label_handoff.sql`, applied 2026-10; the code fails soft without the columns), the orders move to `shipped` (CAS) and the buyer gets the shipped notification naming that carrier. `reconcile-shipments` and `reconcile-pickups` skip rows with `handed_off_at`, `ship-reminders` keys on status, and the Flash webhook still advances a late scan but sends no second "shipped" push for a handed-off label. The seller card then shows "Shipped via {carrier} · {number}" (`HandoffSummary`) with no Book again / Add to parcel / Print label. Buyer side: `/api/orders/complete` accepts `label_generated` once a label row exists, and the three buyer surfaces show "Shipped via {carrier}" plus a quieter "Already have it? Confirm receipt". A stuck order is looked up and closed from `/admin/orders`.
- `lib/flashRecovery.ts` (the label GET route's mint for a `label_generated` order whose label row went missing) is a thin wrapper over `mintParcel`. Nothing else mints without the seller pressing Book a Flash courier.

**A seller who cannot send a card cancels it themselves (2026-11-22).** Sellers cross-list on Facebook groups and other shops, so a card sometimes sells elsewhere before it sells here; others cannot find the card or find it damaged. Until this date a paid order could be cancelled only by the buyer asking after 7 days (a support ticket), the 8-day cron, or an admin, so of the 53 checkouts paid since 2026-10-01 seven were cancelled after payment, all for a seller who did not ship, and six of those buyers waited 4 to 30 days (the seventh seller wrote to us and it was done by hand). Now a quiet **Can't send this order?** link sits last on the same parcel card as the ship choices (mobile `components/Profile.tsx`, desktop `components/desktop/DesktopOrders.tsx`, and the order page, which routes to that card) and opens `CantSendSheet` (`components/ParcelHandoff.tsx`): the seller ticks the cards they cannot send (one card: nothing to tick), picks a reason (`SELLER_CANCEL_REASONS` in `lib/orderDisputes.ts`), sees the refund and what it costs them, and confirms. `POST /api/orders/seller-cancel` (`{ orderIds, reason }`) runs `lib/orderRefunds.ts:refundAndCancelOrders` with source `seller_cancel`, once per checkout: the buyer is refunded in full at once from the seller's Stripe balance with our fee returned (Stripe keeps its processing fee, which the seller bears), the order is `cancelled` with `cancel_reason = 'seller_cancelled'`, the listing is taken down, the buyer's collection row and the internal-pricing sale are removed, both sides are notified, and `order_refunds` records `source = 'seller_cancel'` with the reason in `note`. It works per card: a seller missing one card of five cancels that one and ships the other four. The rule is `canSellerCancel` (same file, mirrored by both surfaces): the caller's own order, nothing shipped (`isUnshippedOrder`), no `PENDING` label claim in flight, not a live-break spot, not an auction win (those two go to support). The sheet then stays open as the receipt and asks whether any other card in the shop is already gone (desktop links `/sell`). A seller cancel bumps `profiles.unshipped_cancel_count` like the cron's refunds do; **nothing is enforced on that count yet**, and the Terms carry no seller cancellation rule. The sold email and push, and the ship reminders (push from the overdue stage on), name the link. No migration: `orders.cancel_reason` and `order_refunds.source` are free text. There is no test runner; the route and the refund code were checked offline against a fake database and a fake Stripe (ownership, partial checkouts, vouchers, every refusal) before shipping, and a change to either should be checked the same way.

**A cancelled order takes its Flash waybill and courier with it (2026-11-27).** On 2026-11-26 a seller booked a Flash courier for five cards and cancelled all five 55 seconds later: the buyer was refunded, and the waybill (TH47139DHQBN4I) and the courier stayed booked at Flash for a parcel that no longer existed. Nothing in the refund path had ever told Flash; eight waybills of cancelled orders were open there by then. `lib/parcelCancel.ts:cancelDeadWaybills` now runs as the last step of `refundAndCancelOrders`, for every source. The rule: a waybill is dead when Flash has not scanned it (label `status` still `created`), the seller has not handed it off, and **every** order on it is cancelled. A dead waybill is cancelled at Flash (`cancelOrder`), and its courier booking too (`cancelPickup`, `POST /open/v1/notify/{id}/cancel` with `shipping_labels.pickup_id`) unless the seller has another unscanned parcel waiting for a courier, since Flash may answer two bookings from one address with one ticket. The label rows then read `status = 'cancelled'` and `pickup_status = 'cancelled'`, which also makes a second call a no-op. It runs after the money, the orders and both notices, each Flash call is cut off after 6 seconds (the Flash client has no timeout of its own), and a refusal is a Sentry warning (`handler: parcelCancel`, with the waybill), never a failed refund. **A waybill with any order still to ship is left exactly as it is**: a parcel can hold several checkouts, and a seller can cancel one card and send the rest. The cancelled card keeps its label row, and `attachToParcel` / `bookPickup` read the parcel as the orders still shipping (`stillShipping` in `lib/parcels.ts`); before this, one cancelled card made **Book again** and **Add to parcel** answer "Flash has already collected this parcel" for the cards left in the envelope. Already right and unchanged: `reconcile-pickups` loads only `label_generated` orders, `reconcile-shipments` only in-flight ones, ship reminders key on the order status, the Flash webhook cannot move a cancelled order (it is off the status ladder), and `/api/profile/shipments` leaves cancelled orders out. Checked offline against a fake database, a fake Flash and a fake Stripe (whole checkout, one card of several, a combined parcel, a scanned parcel, a handed-off one, `MANUAL` / `SELF` / `PENDING`, Flash refusing, Flash not answering), with the old code as a control. **The two Flash calls have never run against Flash itself**: `cancelOrder` had no caller before this and `cancelPickup` is written from Flash's docs, so read the first real one in the logs. The eight older waybills were left as they were.

**Seller surfaces group by waybill, not checkout**: `groupByParcel` in `lib/orderGroups.ts` (falls back to `transfer_group` while no real waybill exists; `MANUAL`/`N/A`/`PENDING` are not waybills). A parcel holding several checkouts shows a "{n} orders in this parcel" badge, a pack-together hint, and each checkout's cards under an "Order n" caption. `isAwaitingLabel` / `isUnscannedParcel` / `parcelsByBuyer` drive the three buttons and mirror the server rules. `/api/profile/shipments` attaches `buyer.display_name` so parcels for the same person are obvious. Buyer surfaces still group by `transfer_group` (one review per purchase); the buyer's confirmation carries no tracking number any more, the number appears on their order card once the seller creates the label, and the "shipped" push still fires at the first Flash scan. The Flash webhook, reconcile cron and label route already key on the waybill, so a combined parcel advances every order under it; Flash re-weighs at the depot, so a parcel's declared weight only needs to be a fair estimate.

The Sold, Label ready, Shipped and Order confirmed notifications are sent inline from `lib/courier.ts` (the `*NotificationContent` builders, verified via undeliverable test sends + Courier's rendered-output API). The four Legacy Designer templates in the Courier dashboard are unused and cannot be edited through the API. Order pushes deep-link to the order card where the two ship choices are (the order page's **Ship this order** button goes there too).

## pHash backfill

`scripts/backfill-phashes.mjs` populates `pokemon_cards.phash` for every row with a usable image URL.

- Concurrent (default 8), idempotent, resumable.
- **Paginates by `id` cursor**, not `OFFSET`. Rows whose phash gets updated drop out of the `phash IS NULL` filter, so OFFSET would silently skip them; pure `LIMIT` without a cursor loops forever on skip-no-url rows.
- Re-run is safe: already-hashed rows are excluded by the filter.

Failures (~400) are cards with broken `image_large` URLs (mostly XY-era promos). Skips (~2.4k) are cards with no image URL in any field. Both classes need upstream catalog fixes, not script fixes.

## Thai `english_name` backfill

Thai (`language='th'`) rows store the Thai card name in `name` and often leave `english_name` null, which hurts English search of Thai cards. `scripts/backfill-thai-english-name.mjs` fills `english_name` from the **Japanese twin** — matched on the same `set_id` + `number`. This is the **only safe source**: Thai reprints a Japanese set 1:1 with identical numbering, so `ja <set>/<n>` is the same card, but the **English twin renumbers**, so an EN number-match would mislabel cards. The `set_bridge` (`scripts/build_set_bridge.ts`) maps Thai→EN for *pricing only* — never use it for names. Dry-run by default, `--commit` to write, idempotent (only fills empty rows), reversible per set.

Coverage is limited to sets whose JA twin is in-catalog under the same code (filled 461 rows across S12/S12a/S9/S9a/SVK). The ~4k rows on "orphan" sets (S8b, S11, S10\*, SC\*, SVM, SVT\*, SVA\*, MAA\*, promos M-P/S-P) have no in-catalog JA twin and need a JA-name→EN-name dictionary instead.

**The 1:1-numbering premise is not universal.** A TH and a JA product can share a set code yet be different, renumbered lineups — `SVK` (JA rows = Deck Build BOX Stella Miracle) mislabeled 22/27 filled rows this way (Mew ex stored as "Radiant Charizard"; repaired 2026-07-03 by pHash-matching each TH row against the JA catalog). The script now **pHash-verifies every pair** (a Thai reprint keeps the same artwork): pairs over 14 bits apart are skipped, and a set where >30% of hashed pairs mismatch is skipped wholesale. The gate is 14, not 20, because **item/trainer cards share near-identical layouts and false-match in the 14–20 band** (SVK's Rare Candy passed as "Nest Ball" at ≤20).

**Shared set codes across languages:** `pokemon_sets.id` is a single-col PK, so a code can only carry one language's set row. When a TH and a JA product genuinely share a code with *different* lineups, the Thai product gets its own suffixed set id — precedent: `SVK-th` (เด็คบิลด์บ็อกซ์ สเตลลาร์มิราเคิล, split 2026-07-03; the 50 Thai cards' `set_id` moved to `SVK-th`, card ids unchanged). The scanner needs no changes for this: tier-1's second matcher leg (`set_id ILIKE '<code>%'` + language filter) resolves a printed "SVK" on a Thai card to `SVK-th`.

## Japanese Sun & Moon era (`scripts/ingest/jp-sun-moon-sets.mjs`)

The Japanese catalog had no set released between 2007 and 2020, so no Japanese Tag Team card existed (a search for "blastoise and piplup" found the English and Thai prints only). On 2026-11-16 the Sun & Moon boosters went in: **35 sets, 3,139 cards** (`SM1S` to `SM12a`, with the "+" sets as `SM1p` to `SM5p`), under series `Sun & Moon` with English set names, as on the Japanese Sword & Shield and Scarlet & Violet shelves. Three steps, `build` and `names` read-only, `commit` insert-only (`SUPABASE_SECRET_KEY` in the environment); `logos` and `fill-names` top up rows already inserted.

What the run established, for the eras still missing (ADV, DP, LEGEND, BW, XY, XY BREAK and Sword & Shield S1 to S4a):

- **A missing `image` field on TCGdex is not missing art.** Its `ja` card objects carry no `image` for this era, yet `assets.tcgdex.net/ja/SM/<SET>/<localId>/high.webp` answers 200 (slowly: 15 s an image). Limitless' full-size file (`.../tpc/<SET>/<SET>_<n>_R_JP.png`, 736px, n unpadded) is sharper and fast, so it is tried first. Probe the asset path before calling a set imageless.
- **The rainbow and gold secrets have art nowhere** (TCGdex, Limitless, and the official pokemon-card.com search, which does not list them at all): 254 of the 3,139 rows are imageless.
- **`english_name` comes from the print twin, never from a picture alone.** Limitless' page for a Japanese card lists its "Int. Prints" (Cosmic Eclipse #192); the name is read from our own English row at that set and number. The page's Japanese name must equal TCGdex's for that number first (0 disagreements over 2,826 pages). A pHash twin is not safe for Trainers: the nearest English print to 溶接工 (Welder) was Martial Arts Dojo at 8 bits. Prints Limitless does not list take the name their other prints resolved to. Five rows stayed empty rather than guessed.
- **TCGdex drops the Prism Star mark**: シェイミ is both Shaymin and Shaymin ◇. The twin tells them apart; the species name alone does not.
- **Ids are TCGdex's**, so a Japanese `SM9` (Tag Bolt) sits beside the English `sm9` (Team Up), as `SV10` / `sv10` already did. Lookups by id are exact-case; never `ilike` a set or card id.
- **Bulbagarden logos**: the search API answers anything, the media host returns 403 to a browser-style User-Agent from a script, and some files 403 Node's fetch whatever it sends (curl with a plain tool name works). Take only the exact title `File:<CODE> Logo.png` / `Logo JP.png`: for a code English shares, the search lists `<CODE> Logo EN.png` first, which is a different product. The split sets `SM1S` to `SM5p` have no logo there.
- **Not ingested:** `SM0` and `SMP2` (TCGdex lists no cards), the starter decks, and the Japanese promos (the id `SM-P` is held by the Thai promo set). The new rows have no `tcgplayer_id`, so no market price until the PriceCharting bridge links them.

## Search name dictionary (lib/search)

Search knows that Magikarp = コイキング = คอยคิง = Koiking through **`lib/search/data/pokemonNames.json`**: all 1,025 species with their English name, the catalog's English spellings, Japanese and Thai names (official first, then catalog-attested spellings), aliases (Korean/Chinese, historical/fan Thai spellings) and `late` names (romaji, fr/de/es/it). It is generated by `scripts/build-search-aliases.ts` from PokeAPI, the official Thai Pokédex (th.portal-pokemon.com), Bulbapedia/Thai Wikipedia spellings and a read-only export of the catalog's own names. **Never hand-edit the JSON** — change the script and rebuild. Source caches live in `scripts/out/search-aliases/` (gitignored). The client loads the JSON as a lazy chunk (`lib/search/dictionary.ts`); server routes use `lib/search/dictionary.server.ts`. Never import the JSON statically from anything a client component can reach.

**Rule: after ingesting any Thai or Japanese Pokémon set, or relabelling `name`/`english_name` in bulk, run the drift check:**

```bash
npx tsx scripts/build-search-aliases.ts --check </dev/null
```

It re-exports the catalog, rebuilds in memory and compares with the committed file. Exit **0** = up to date, **3** = stale, **1** = error; it writes nothing that is committed. On exit 3, rebuild with `--refresh-catalog` (add `--refresh-sources` when a new generation adds species), run `npx tsx scripts/check-search-logic.ts` (offline, must pass), and commit `lib/search/data/pokemonNames.json`.

The check also prints **catalog label conflicts**: ja/th rows whose printed name is the official name of a different species than their `english_name` says (full list: `scripts/out/search-aliases/catalog-label-conflicts.next.json`). Fix them, but **resolve each one from the card image or a pHash-verified twin, never by trusting one column** — the 2026-10-03 batch had wrong `english_name` on some rows and a wrong Thai `name` on others (e.g. Crabrawler/Crabominable names swapped across five AS-era sets). Many of them came from `lib/thai database/Pokemon Cards Master List Complete - Sheet1 (1).csv`, which the Thai import scripts read: correct the CSV line too, or a re-import brings the error back.

Design rules future edits must not break:
- **Romaji/European (`late`) names are phase-2-only** — many are ordinary words ("Fire" is Moltres in romaji, "Booster" is Flareon in German), so they resolve only when the literal search found nothing.
- **Native-name DB legs only reach rows with NULL `english_name`** (short native names flood otherwise: ปี sits inside 112 Thai names). So a ja/th row with a *wrong* `english_name` is invisible to searches for its real species — label errors are search bugs, not cosmetic.
- **Never send `foldKey`/`looseKey` output to the DB**; ILIKE legs use printed spellings via `sanitizeTerm`. Bump `FOLD_VERSION` whenever `foldKey` output changes.
- **Two Pokémon typed together name the card that prints both** ("blastoise and piplup" is Blastoise & Piplup-GX). Each typed name keeps a slot (`GroupMatch.slot`, `nameSlots` in `lib/search/types.ts`; two readings of one name, Nidoran♀/♂, share a slot). With two or more slots a row naming every one of them is band 4 and a print of just one drops to band 3 (`score.ts`), and those rows come in a fetch of their own (`buildTogetherPredicate`), because in the species OR they are a handful among hundreds and the unordered LIMIT dropped them. Joining words (`JOINING_WORDS`: and, และ, กับ, と) are never a required name fragment: the card prints "&". Before 2026-11-15 the query returned 30 Blastoise and Piplup prints and never the Tag Team card.

## Live multistream (social simulcast)

A live break is pushed to the seller's social channels (Facebook Live, YouTube, Instagram Live Producer, TikTok LIVE, Twitch, custom RTMP) by the **same LiveKit room-composite egress that records the VOD** — the destinations are added as RTMP stream outputs at go-live (`lib/livekit.ts:startRoomEgress`), so N channels cost the same egress-minutes as recording alone. Instead of LiveKit's built-in grid the egress renders **our template page `app/live/overlay`** (LiveKit custom-template contract: `?url&token&layout` query params, `START_RECORDING` / `END_RECORDING` console signals): the two feeds in the broadcaster's framing plus a burned-in CTA — `cardstreet.app/watch` as text + QR, the lot on the block (price, spots left), the pinned message and the chat tail. That overlay IS the funnel: a Facebook viewer has no buy button, so the frame tells them where it is.

- **`/watch`** (`app/watch/route.ts`) 302s to the public show that is live now (else the next scheduled, else `/live`), keeping any incoming UTMs and defaulting to `utm_source=social&utm_medium=overlay`. Ads and captions point here, never at a `/live/<uuid>`.
- **Destinations** live in `stream_destinations` (per seller; keys **AES-256-GCM encrypted** via `lib/streamKeyCrypto.ts`, new keys are encrypted under `LIVE_DESTINATION_SECRET` when set, else `SUPABASE_SERVICE_ROLE_KEY`, and decryption tries both, so the dedicated secret can be added later without re-entering saved keys; only a hint is ever returned). Per-show outcome per channel in `stream_simulcast_targets`, matched to LiveKit's `streamResults` by SHA-256 of the full URL — the full RTMP URL (it carries the key) is never logged and never stored. Both tables are RLS-on with **no policies** (service-role routes only).
- Routes: `app/api/live/destinations` (+ `[id]`) CRUD; `app/api/live/streams/[id]/simulcast` GET = per-channel status refreshed from LiveKit (`listEgress`), POST = mid-show add/remove via `updateStream` (starts a fresh egress if the old one is gone). The LiveKit webhook folds `egress_updated` / `egress_ended` results in too.
- Console UI: `components/live/MultistreamPanel.tsx` (above the Music panel). Canvas orientation (portrait 1080x1920 default / landscape) + overlay on/off are per-device localStorage prefs sent in the go-live body.
- Migration `20260916_stream_destinations.sql` — everything fails soft until it runs (the panel says so; go-live records the VOD only).
- **Hidden until show day:** `HIDDEN_ENTRY_POINTS` in `lib/betaFeatures.ts` lists `live_streams`, which removes the mobile Shop chooser door and the desktop nav "Live" item for everyone (admins included) while every /live URL, `/watch`, the console and the APIs keep working by link. It is deliberately weaker than `DISABLED_FEATURES` (which refuses the server gates too). Show day = delete the entry and push. Client surfaces read it via `isEntryPointHidden()` beside `hasBeta()`; `lib/betaAuth.ts` never consults it.
- Funnel analytics: `lib/liveEvents.ts` fires GA4 `live_view` / `live_spot_purchase` and Meta `ViewContent` / `Purchase` (THB) from the viewer, so live-stream ads can optimize on buyers.
- **Show audio** (`components/live/MusicPanel.tsx`): ONE WebAudio graph, ONE published track, two optional sources — the `live-music` bucket and `getDisplayMedia` desktop/tab capture — each with its own gain. The room permits a single extra audio publication (`publishExtraAudio` stops any previous one), which is why they are mixed rather than published separately. The capture branch connects to the destination **only, never `ctx.destination`**: the operator already hears that sound, and monitoring system audio feeds it back into the next capture buffer. Capture is desktop-browser only and feature-detects itself out of the app WebView, phones and Safari. YouTube Music cannot be integrated at all — no audio API, and its IFrame player is a cross-origin frame Web Audio cannot read; the panel carries a copyright warning because Facebook/TikTok fingerprint live audio.
- Known limits: social comments are NOT mirrored into CardStreet chat; one canvas orientation for all channels; Instagram/TikTok keys are per-broadcast; the overlay template needs a public https origin (local dev falls back to the grid layout). Runbook: `docs/live-multistream.md`.

## Buyer to seller chat

`supabase/migrations/20261014_shop_chat.sql`: `chat_threads` (one per PAIR of people, unique in either order via a LEAST/GREATEST index; `buyer_id` is just whoever wrote first and only labels the read/emailed columns) and `chat_messages` (1-2000 chars). Both are **RLS-on with no policies**: every read and write goes through `/api/chat/{threads,threads/[id],messages}` with the service-role client, which checks the caller is in the thread, refuses `profiles.banned_at`, and rate-limits sending (40 per 10 min, 20 new conversations a day, `lib/rateLimit.ts`). Server helpers in `lib/chat.server.ts`, client fetchers and types in `lib/chat.ts`.

- **Notifications** (`notifyChatRecipient` in `after()` → `lib/courier.ts:sendChatMessageNotification`): a push for every message (`type: 'chat_message'`, `threadId`); email only once per conversation until the recipient opens it, then at most every 30 min (`*_emailed_at`). Prefs keys `chat_push` / `chat_email` default on.
- **UI:** `components/chat/` (ChatThreadView, ChatInbox, ChatOverlay). On phones a conversation is a body-portaled `ChatOverlay` (z-[90]: above the shell header, below toasts) so the composer is never under the tab bar, and it consumes the Android back button via the cancelable `chat-back` event. Entry points: the Message button on `SellerProfile`, Profile → Messages (unread badge, shared with the Profile tab badge), push taps (`cs_open_chat_thread` flag + `cs-open-chat` event) and the email CTA `/?tab=messages&thread=<id>` (web `?tab=` alias and the App Link branch). Desktop: `components/desktop/DesktopChatHost.tsx` in DesktopNav, opened by `CHAT_OPEN_EVENT` (account menu, the `/seller` page's Message button) or the same email link.
- Every conversation shows a standing "pay only through Cardstreet" notice; off-platform payment is the scam a chat channel invites.
- **Support shop chats:** the team messages users from the "Cardstreet TCG Marketplace" shop (username `support`, Google sign-in support@thailandtcg.com, id in `SUPPORT_CHAT_USER_ID`, `lib/chat.server.ts`). Its conversations are read and answered in the admin **Support inbox** (below) through `/api/admin/messages` (`GET ?with=<user>` finds a conversation, `POST { toUserId, body }` starts one with its first message so a user never sees an empty chat) and `/api/admin/messages/[id]`, all admin-gated; shared server code in `lib/supportChat.server.ts`. Opening a conversation marks it read for the support account, which re-arms the chat email. That email goes to `SUPPORT_INBOX_EMAIL` (info@), not the account's own sign-in address, and its button opens `/admin/inbox?open=dm:<id>`. Admin replies send as the support shop, skip `findOffPlatform` and its strikes (the team has to be able to write "bank account"), and log the admin's id. Replying to the chat email itself reaches info@, not the user.
- **Off-platform deals are blocked, not just discouraged** (Terms section 3, "Off-Platform Transactions"). `lib/chatPolicy.ts:findOffPlatform` refuses a message at `/api/chat/messages` (422 `OFF_PLATFORM`, nothing stored; the draft returns to the composer with the reason) when it carries a 9+ digit run (phone, bank, PromptPay; "045 078 102" card lists excepted), an email, an outside link (cardstreet.app links pass), an @ or ไอดี handle, a named channel (LINE/ไลน์ but not ออนไลน์, Facebook/เฟส, IG, WhatsApp, Shopee...) off-app payment talk (โอนตรง, เลขบัญชี, พร้อมเพย์, นอกแอป, "pay you directly"...), or an offer to sell cards that are not listed (`solicit`: "I want to sell them, do you want to buy?", อยากขาย, รับซื้อ; a buyer's "I want to buy this" / "do you want to sell it for 400?" must pass). A phone number read out in words ("zero nine eight...", ศูนย์ เก้า แปด...) counts as digits. Matching runs on a normalized copy (Thai digits, full-width forms, zero-width characters). **Every refusal is a strike for life** (`chat_strikes`, migration `20261023_chat_strikes.sql`, the refused text kept for review): the first is a warning, the second suspends chat for 48 hours, the third for 7 days, the fourth for good (`profiles.chat_banned_until`, `infinity` = permanent; ladder in `lib/chat.ts:chatBanForStrike`, applied by `lib/chatModeration.server.ts:recordChatStrike`, which only ever lengthens a ban and pages Sentry per user on each suspension). The same refused text resent in the same conversation within 10 minutes counts once (`lib/chat.ts:isRepeatRefusal`), and the composer keeps Send off on a refused draft until it is edited: on 2026-11-08 a seller pressed Send twice in 3 seconds on a refused "can I have a phone number" and the warning became a 48-hour suspension in one go. A suspended sender gets 403 `CHAT_BANNED`; the thread open returns `ban` so the composer locks with the reason. Lift by hand: `UPDATE profiles SET chat_banned_until = NULL` and delete the user's `chat_strikes` rows. Messages stored before the rule are masked on read (`maskOffPlatform`, in the thread route and previews). Change the patterns with `npx tsx scripts/check-chat-policy.ts` (offline, must pass), not by feel: false positives on plain shipping talk ("Flash will collect", "ส่งถึงมือลูกค้า") are the failure to avoid. Polling, not realtime (5 s while open and visible), since the tables have no policies for realtime to authorize against.

## Support inbox (admin): DMs, tickets, reports in one place

**`/admin/inbox`** (Support → Inbox) lists everything users send the team, newest activity first: support-shop DMs, tickets (Profile → Support, and buyer problem reports from an order) and listing/seller reports. `GET /api/admin/inbox` builds it (`lib/supportInbox.ts` types; each source fails soft), and each kind opens its own pane in `app/admin/inbox/` that answers through the channel it came in: a DM reply goes to their chat, a ticket reply to the ticket (email + push), a report gets a status plus **Message reporter / Message seller**, which opens a support-shop DM in the same inbox. Removing a listing or banning stays on **User Reports** (`/admin/reports`). `/admin/tickets?ticket=` and `/admin/messages?thread=` redirect to `/admin/inbox?open=<kind>:<id>`, so old alert emails still land. **Auto-translate is OFF for now** (founder, 2026-11-08, while the Gemini billing is sorted): `AUTO_TRANSLATE_AVAILABLE = false` in `app/admin/_translation.tsx` hides the switch and forces the per-browser choice (`useAutoTranslate`, localStorage) to off, so nothing is translated unless someone presses a Translate link and replies go out as typed (the "Translate to …" preview button still works). Flip the constant to bring the switch back: on, customer text shows in English and a reply to someone writing Thai or Japanese goes out in their language with the English underneath.

**Order lookup (`/admin/orders`, Support → Orders, and the search box in the admin top bar).** For the support team: paste what the buyer or seller gave you (an order # / full id, a Flash waybill or handoff tracking number, a Stripe PaymentIntent, their email, phone, username or display name) and open the order. `GET /api/admin/orders?q=` unions those legs (`lib/adminOrders.ts` parses the query, `lib/adminOrders.server.ts` runs it; an email search pages `auth.admin.listUsers`, bounded); with no query it lists **Needs attention**: open orders carrying a computed flag (`orderFlags`: problem reported, no label 24h after payment, no Flash scan after 48h/72h, courier cancelled, `MANUAL` label, no movement for 7 days), which are the same conditions the ship-reminder and reconcile-pickup crons email about. `GET /api/admin/orders/[id]` is the pane: every order in the checkout, amounts, the parcel (waybill, label/pickup state, label PDF, tracking link), a timeline, and **both parties' contact details** (email from auth, phone and address from `profiles`, the seller's Stripe state, ban flags) with copy buttons, **Message in support chat** (`/admin/inbox?dm=<user id>` opens or starts the support-shop DM), and the tickets that name the order or come from either party plus their existing support chats. Read-only by design: a problem report is closed on its ticket in the inbox, bans stay on User Reports. Alert emails link `/admin/orders?q=<order id>`.

**Account drawer** (app/admin/_AccountDrawer.tsx, GET /api/admin/users/[id]/overview, types in lib/adminAccount.ts): every inbox pane (the Account button in a DM header, on a ticket's From line, Reporter's / Seller's account on a report) and both person cards on an order open a drawer over the page with who the person is (contact details from loadContact in lib/adminOrders.server.ts), counts, and tabs for their sales, purchases (recent orders with status + attention flags, each opening the order lookup) and listings (drafts hidden). Read-only. **Translation failures are shown, not swallowed:** translateTextsDetailed returns an error code (billing / rate_limit / no_key / unavailable, classifyGeminiError) that the translate route passes through; the inbox keeps the last one (useTranslationStatus) and shows TranslationStatusNotice plus a per-message reason. On 2026-11-08 Gemini returned 402 (prepaid credits used up) all day and the old silent fallback hid it; the same key powers the scanner, so a billing failure there is a site-wide incident.

**Where team mail goes** (`lib/supportAddresses.ts`, no imports so courier.ts and supportEmail.ts both read it): everything users send and every order alert goes to ONE inbox, `supportInboxEmail()` (`SUPPORT_INBOX_EMAIL`, default info@cardstreet.app): ticket and problem-report alerts (`notifySupportInbox`, which names the disputed order, seller and buyer, so the old separate founder email for a report is gone), support-shop chat alerts, and the 72h unshipped-order page (`sendUnshippedOrderAlert`). `founderAlertEmail()` (`FOUNDER_ALERT_EMAIL`, default brandon@cardstreet.app) gets only the non-support business signals: partner activated, breaker application. `customerSupportEmail()` (`CARDSTREET_SUPPORT_EMAIL`, default the inbox address) is the contact address printed in customer emails; the Vercel value should be the inbox address too, or replies land elsewhere. Before 2026-11-08 these were split across the founder's personal Gmail, the support shop's sign-in address (support@thailandtcg.com) and info@; the one remaining sender to support@thailandtcg.com is the weekly social-insights report (`SOCIAL_INSIGHTS_EMAIL`).

**Live facts on an order (2026-11-23).** Our rows only summarise three things that decide a support case, so the order page asks for them when it opens (`GET /api/admin/orders/[id]/live`, `lib/adminCase.server.ts`, read-only, each source fails soft in its own slot):
- **The parcel:** Flash's routes API for a waybill of ours, 17TRACK `gettrackinfo` for a number the seller gave. Shown as "Carrier says, just now" under the label status. On 2026-11-18 an order read "in transit" here while Flash showed it delivered and signed for.
- **The money:** the PaymentIntent and its refunds from Stripe (on the seller's connected account for TH). Shows each refund's status, the card refund's bank reference (ARN), a PromptPay refund that is waiting on the buyer's bank details with the date it lapses, whether our fee went back, and a red line when Stripe and the order disagree (fully refunded in Stripe but still open here; cancelled here with no refund there). One payment covers a whole checkout, so only the unambiguous mismatches are called out.
- **Whether our notices arrived:** Courier's message log for the buyer and the seller (`GET /messages?recipient=`, by email AND by user id, since the app passes the user id on some sends only), newest six, with "did not arrive" in red. Postmark returns Thai subjects as RFC 2047 encoded words; `decodeSubject` unwraps them.

**Is the person there, and can we reach them.** `AdminContact` (loadContact) now carries `lastActiveAt`, `pushEnabled` (a `notification_preferences.fcm_token` exists) and `emailKind` (`apple_relay` = a Sign in with Apple Hide-My-Email address, which bounces until the sending domains are registered with Apple). `AdminOrderDetail.sellerActivity` (`loadSellerActivity`) says whether the seller has opened the app since the sale and gives their record (delivered / on the way / waiting to ship / cancelled after payment). The order page's person cards, the Account drawer and the order list rows ("Seller last in app 12 Nov, not since the sale") show them, plus whether the person opened our last support chat (`AdminOrderThread.theirLastReadAt`). A seller who has not been in the app since the sale is a refund, not a chase.

**Entering a tracking number for a seller** (`POST /api/admin/orders/[id]/tracking`, the "The seller sent a tracking number? Enter it" form in the Parcel card): runs the seller's own Send-it-myself code for the parcel the order belongs to: `shipSelf` from paid, `handOffParcel` from an unscanned label (both move the orders to shipped and send the buyer the usual notification), or, for a parcel already sent, corrects the carrier and number in place, clears the old 17TRACK state, registers the new number and notifies nobody. Before this only the seller's app could enter a number.

**A ticket shows its order.** `GET /api/admin/tickets/[id]` returns `orders` (`ordersForTicket`: the UUIDs in "Order: <id>" lines, `#SHORT` ids, and the order linked by `dispute_ticket_id`), and the ticket pane shows one row per checkout with status, flags and parcel. Setting a ticket to Resolved while an order it names is still open asks first: two tickets were resolved on 2026-11-18 while their order sat unrefunded here.

**Claude in the admin: "Brief me" and the morning report.** `lib/supportAssist.server.ts`, model `claude-opus-5-5` through `@anthropic-ai/sdk` (`client.beta.messages.parse` with a Zod schema; the SDK's helper needs the `zod/v4` import), key `ANTHROPIC_API_KEY`. **It reads and drafts; it never sends, refunds or cancels.** One request per brief, no agent loop: `buildCaseContext` gathers the order, the live facts above, both people's activity, the tickets about the order and the last messages of the three chats (support with buyer, support with seller, buyer with seller), with **no email address, phone number or street address in it**, and Claude returns what happened, where it stands, one next step, a caution, and a reply drafted in Thai with English under it. `POST /api/admin/assist/brief` (`{ orderId }` or `{ ticketId }`), UI `app/admin/_CaseBrief.tsx` on the order page and the ticket pane. "Use this reply" puts the draft in that pane's own message box (the ticket composer, or the support-chat box for the buyer or seller); a draft meant for the other channel gets a link there and a Copy button. Without the key the button says to add it. The system prompt holds the house rules (two ways to ship, reminder and cancel timings, PromptPay refunds, 17TRACK lag, unreachable people, never suggest an outside channel, never recommend a ban): when one of those rules changes in the product, change `SYSTEM_PROMPT` and `DIGEST_PROMPT` too.
- **Morning report:** `app/api/cron/support-digest` (daily 01:05 UTC = 08:05 Bangkok) emails the support inbox every case that needs a person (`lib/supportDigest.server.ts`): flagged orders one per checkout with "seller last in the app", tracking numbers the carrier has no record of a day after they were entered, refunds waiting on a buyer's bank details, and open tickets with their order's state. With the key set, Claude adds one suggested action per case and a headline (`adviseDigest`); without it, or if that call fails, the facts go out alone. Nothing is sent on a morning with nothing to report. `?dry=1` returns the report as JSON without mailing.

## Support tickets: email + translation

- **Inbox:** every new ticket (Profile → Support, and buyer problem reports from `/api/orders/[id]/report`) and every customer reply is emailed to `SUPPORT_INBOX_EMAIL` (default `info@cardstreet.app`) by `lib/supportEmail.ts:notifySupportInbox`, with an English translation. Every team answer (admin console, dispute close, or email) emails + pushes the customer (`notifyCustomerOfReply`, push `type: 'support_reply'` opens Profile → Support via `/?tab=support`).
- **Translation:** `lib/supportTranslate.ts` (Gemini Flash, batched, warm-instance cache, fails soft). Only non-ASCII text is sent for English. The admin console calls the admin-gated `POST /api/admin/tickets/translate` for the list, the thread, and the "Translate to Thai" reply button (bilingual draft: Thai, then the English original).
- **Reply by email:** Reply-To is `<SUPPORT_INBOUND_ADDRESS local>+<token>@<domain>`; Postmark inbound posts the reply to `app/api/webhooks/support-email`. The token (role + ticket-id prefix + 64-bit HMAC) is the only authorization; From headers are never trusted, and the team token only ever goes to the inbox. Sized to fit the 64-char local-part limit; don't lengthen it. Without `SUPPORT_INBOUND_ADDRESS`, the inbox alert's Reply-To is the customer's own address (replies reach them but are not recorded on the ticket).

## Applying migrations

**Don't use `supabase db push`.** The local migration history is desynced from the remote DB — `db push` would try to replay 27 already-applied migrations.

For a new migration, apply it directly via:

```bash
npx supabase db query --linked -f supabase/migrations/<file>.sql
```

For programmatic SQL via the service-role client, follow the pattern in `scripts/run_migration.ts`.

## Deploying

Vercel auto-deploys on push to `origin/main`.

**Local working tree usually has large unrelated WIP** (Android assets, env files, deleted routes). When shipping a focused change, deploy from a fresh worktree off `origin/main` rather than the local tree:

```bash
git fetch origin main
git worktree add ../cs-<name> origin/main
# Apply only the focused changes inside ../cs-<name>
cd ../cs-<name> && git checkout -b <branch>
git add <only-the-relevant-files>
git commit -m "..."
git push origin <branch>:main
cd .. && git worktree remove cs-<name> --force && git worktree prune
```

This keeps unrelated WIP out of production and avoids accidental clobbering of teammate commits on `main`.

## Performance: card and set load speed

Tested and confirmed effective on 2026-05-20. Preserve these patterns when touching grid/list views or the pokemonService layer in either web or `cardstreet-mobile/`.

### Always thumbnail with `image_small`, never `image_large`

`pokemon_cards` has both `image_small` and `image_large` columns. Grid/list views must use `image_small`; only the card detail screen should hit `image_large`. The mobile mapper in [cardstreet-mobile/services/pokemonService.ts](cardstreet-mobile/services/pokemonService.ts) returns both as `card.images.small` and `card.images.large` — components must pick the right one. Loading the large image as a thumbnail was the single biggest cause of slow set loads.

### Origin-specific thumbnail URL transforms

`image_small` from the DB may be a base URL with no quality suffix. Two origins need explicit thumbnail variants:

- **TCGdex** (`tcgdex.net`): strip any trailing `/(low|high)(\.ext)?` or `.ext`, then append `/low.webp` for thumbs, `/high.webp` for full.
- **pokemontcg.io**: `foo.png` is small, `foo_hires.png` is large. Strip `_hires` for thumbs.

Web: implemented in [lib/imageUtils.ts](lib/imageUtils.ts) (`getThumbnailUrl`, `getPreviewUrl`, `getOptimizedImageUrl`). Mobile: inline in the card mapper since `next/image` isn't available.

The legacy `fixTcgdexUrl` helpers that append `.png` only work for *full-size* fetches — never use them on a path destined for the thumbnail grid.

### Don't `select('*')` from `pokemon_cards`

The `raw_data` JSONB column is large (~tens of KB per row). For list queries, select explicit columns plus only the joins the mapper needs:

```ts
.select('id, name, english_name, set_id, number, rarity, image_small, image_large, language, raw_data->tcgplayer, pokemon_sets(name, printed_total, total), market_values(condition, market_avg, currency, last_updated)')
```

The `raw_data->tcgplayer` JSONB path keeps the price fallback without pulling the rest of the blob. **Always project `currency` in a `market_values(...)` join** — `market_avg` is USD for most non-Thai rows, and `lib/cardMapper.ts` only converts when `currency === 'USD'`; omitting it silently renders USD amounts as THB (~36x too low). The web `/api/sets/[setId]/cards` route and the mobile `fetchCardsBySet`/`searchCards` both follow this pattern.

### `.eq('set_id', ...)` — never `.ilike` without wildcards

`.ilike` without wildcards defeats the b-tree index on `set_id` and forces a sequential scan. If you hit a case-mismatch issue, normalize at write time, not query time.

### `expo-image` cache policy + prefetch (mobile)

All `<Image>` components in `cardstreet-mobile/` should pass `cachePolicy="memory-disk"` so images survive screen unmounts. When a set is selected, call `Image.prefetch(...)` on the first ~30 small-image URLs and on all set logos so the second visit feels instant. The detail screen uses the cached small image as `placeholder` for the large one, eliminating the blank-flash transition.

### Persistent set/card cache (mobile)

In `cardstreet-mobile/services/pokemonService.ts`, `setsCache` and `cardsCache` are in-memory Maps **backed by AsyncStorage** with TTL — 24h for sets, 6h for cards. Cache key prefix is `pokemonCache:v1:` — bump the version segment if the schema of a cached value changes (e.g. you add a new field to `Card` that consumers now require). Without the version bump, returning users will hit stale shapes from disk and crash.

## Internationalization (i18n), locale routing & SEO

CardStreet is Thailand-first and bilingual (Thai + English), built so adding markets/languages later is mostly config. Keep the four axes separate — **language** (UI), **market/region**, **currency**, **catalog** — they are not the same thing (a Thai buyer may want an English UI with THB pricing).

### Single sources of truth

- `lib/markets.ts` — `MARKETS` config (mirrors `lib/games.ts`). TH is live; SG/MY/PH/US are configured-but-dormant. Each market declares languages, default language, currency, `stripeRegion`, shipping provider, and BCP-47 `locales`. Read from here; don't hardcode per-market values.
- `lib/i18nRouting.ts` — the locale-in-URL scheme and `buildAlternates(path)` / `sitemapAlternates(path)` helpers for canonical + `hreflang`.
- UI strings live in `lib/locales/{en,th}.json`, read via `useTranslation()` (`t('namespace.key')`). The desktop site uses the `desktop.*` namespace (chrome + `desktop.{sell,orders,card,cart}`).

### Locale-in-URL scheme (lightweight, middleware-driven — not next-intl)

- **Thai is canonical at the bare path** (`/`, `/faq`); **English lives under `/en`** (`/en`, `/en/faq`); `/th/*` 301-redirects to the bare path.
- `middleware.ts` strips a leading `/en` and **rewrites** to the bare route while keeping the `/en` URL in the browser; it sets a server-readable `cs_lang` cookie and forwards the resolved locale to the server via the **`x-cs-lang` request header**. First-visit default is **Thai** — English is opt-in via `/en` or the in-app language toggle, **not** geo-negotiated. The locale strip runs *before* the existing desktop-rewrite/admin-guard logic so the two concerns don't tangle (`resolveExperience` returns the internal target; the locale wrapper re-attaches the prefix on redirects, rewrites on `/en`). When adding routes that should be localized, extend the `config.matcher`.
- `app/layout.tsx` is `async`: it reads `x-cs-lang` (then the `cs_lang` cookie) → `<html lang>` + the `initialLanguage` prop on `UserSettingsProvider`, so the server renders the right language with no flash. The provider seeds its initial language from that prop and **writes the `cs_lang` cookie** whenever the language changes (incl. `updateLanguage`). Reading `headers()`/`cookies()` in the root layout makes all routes dynamically rendered — fine for this mostly-dynamic app.

### FAQ + content pages (SEO/GEO)

- `lib/faqData.ts` is the single source for FAQ content (bilingual, plain-string answers so they serialize into schema.org). `buildFaqJsonLd()` emits a `FAQPage` JSON-LD block.
- `app/faq/page.tsx` is the canonical, server-rendered FAQ page (metadata + JSON-LD + `buildAlternates('/faq')` for canonical/hreflang). `components/FaqList.tsx` renders the bilingual accordion (native `<details>`, no-JS-friendly) and is reused by `app/help/page.tsx`. The desktop homepage shows a featured-questions teaser (`components/desktop/DesktopFaqTeaser.tsx`) linking to `/faq`.
- `app/sitemap.ts` lists the public content routes with per-locale `hreflang`; `app/robots.ts` points to it and blocks `/admin`, `/api`, `/desktop`.
- **Universal content pages (mobile-first indexing).** `/card/*`, `/sets/*`, `/seller/*`, and the six game landing pages (`/pokemon`, `/one-piece`, `/yugioh`, `/mtg`, `/lorcana`, `/riftbound` — content in `lib/gameLanding.ts`, route `app/desktop/games/[slug]/page.tsx`) are served from the `/desktop` tree to **every** device — phones included. Do NOT reintroduce a phone→`/` redirect on these paths: Google indexes with its smartphone crawler, and the redirect made the whole catalog invisible (the mid-2026 zero-traffic root cause). Only the native app UA (`CardStreetApp` marker) bounces to the SPA. `DesktopNav` collapses to a hamburger below `lg` to keep these pages phone-usable.
- Sitewide `Organization` + `WebSite` (with `SearchAction`) JSON-LD is emitted by `app/layout.tsx`; card pages add `Product`, set pages `ItemList`, seller pages `OnlineStore`, game pages `FAQPage`/`CollectionPage`/`BreadcrumbList`. `app/llms.txt/route.ts` serves the AI-answer-engine overview.
- **Canonicals are locale-aware.** `buildAlternates(path, pathLocale)` makes each locale variant self-canonical, driven by the `x-cs-path-locale` header middleware derives from the **URL prefix only** — never the `cs_lang` cookie, or a returning English-preference visitor would flip the Thai canonical. Every hreflang alternate must be self-canonical; the previous always-Thai canonical de-indexed the whole `/en` tree. Noindexed pages (`/sell`, `/orders`, `/collection`, `/settings`) emit no hreflang, and `/help` is the one deliberate cross-canonical (→ `/faq`, whose FAQ accordion it duplicates), so it also carries no hreflang and is absent from the sitemap.
- **IndexNow** (`lib/indexNow.ts`) pings Bing/Yandex/Naver/Seznam — not Google — when a card page gains a listing, so pages jump the crawl queue instead of waiting behind ~80k discovered-but-unindexed URLs. Hooked into all three publish paths: `app/api/listings` POST, `app/api/alerts/listing-created` (the client-insert choke point), and `lib/draftListings.ts` (draft→active). **The key constant in `lib/indexNow.ts` and the filename in `public/<key>.txt` must stay identical** — a mismatch silently rejects every submission. Submissions are skipped off production so preview/dev never advertise unreachable URLs. Fails soft everywhere; indexing must never break a listing write.

> Expansion roadmap (TH → SEA → US), phase status, and the open follow-ups (hreflang on the other `'use client'` content pages, language-toggle URL navigation, per-locale OG/JSON-LD) live in the agent memory note `project_i18n_market_expansion.md`, not here.

## Set browser (`/sets`) and the set switcher

`/sets` is the desktop card database: pick a game (tabs), a language (segmented control, multi-language games only), then a set. One game in one language is on screen at a time, cut into sections with a sticky jump list. Before 2026-11-13 it was a single grid of every set in the catalog (about 1,400) with English, Japanese and Thai prints interleaved.

- **Sections come from `lib/setGroups.ts`, not from `pokemon_sets.series`.** That column is a real era for English Pokémon, the placeholder "Pokémon (JP)" / "Pokémon (TH)" for half the Japanese and Thai rows, empty for Thai starter decks, Scryfall's set type for Magic and the game's own name everywhere else. `setGroupFor` reads Pokémon's era from the series, then the set code, then the date; One Piece is cut by product line (from the id), Magic by set type, the rest by year. A shelf under 25 sets (Lorcana, Riftbound) is one flat grid. A newly ingested Pokémon era needs a row in `POKEMON_ERAS` and its code prefix in `CODE_TO_ERA`.
- **The choice lives in the URL**: `/sets?game=onepiece&lang=ja` (`lang` is the catalog code, `ja`; `jp` is accepted). Written with `replaceState`, read with `useSearchParams`, so Back from a set page returns to the same shelf. The canonical stays `/sets`. A Thai-language visitor opens on Thai prints where a game has them.
- **Every set link stays in the server HTML.** `/sets` is the hub the catalog is linked from and crawlers never click a tab, so the shelves that are not open render as `<nav hidden>` link lists (`SetDirectory` in `components/desktop/DesktopSetsBrowser.tsx`) and only the open one carries tiles. Do not replace this with client-only rendering of the active tab.
- **Typed search is universal**: it searches every game and language (name, printed code, id, section name) and hides the tabs while a query is typed, the same rule as the app's Explore search.
- **Tile art** is `components/desktop/SetTileArt.tsx`: a plain lazy `<img>` that falls through logo, pack photo, symbol, then a wordmark with the set code. Lighter than the app's `components/SetArtwork.tsx` on purpose (up to 646 tiles on a heavily crawled page). The fallback pictures come from `lib/setArt.ts:resolveMissingSetArt`, shared with `/api/sets` so a set shows the same art in the app and on desktop. Scryfall's black set symbols are inverted in the dark theme only.
- **Set pages** (`/sets/<id>`) carry `components/desktop/DesktopSetSwitcher.tsx`: older / newer arrows (server-rendered links from `getSetPageData`'s `neighbors`, ordered by release date within the set's game and language) and a **Change set** picker whose list is fetched from `/api/sets` only when the button is reached for. The breadcrumb's game and language crumbs link back into the browser on that shelf.

## Conventions

- Avoid emojis in code, comments, and UI unless the user explicitly asks for them.
- Comments explain **why**, not what — well-named identifiers do the rest.
- Single source of truth for the `Card` shape: `types.ts`. Mapping from DB rows: `lib/cardMapper.ts`.
- Migrations are timestamped `YYYYMMDD_short_description.sql`.
- Service-role keys, payment secrets, and SerpAPI keys live only in server code / env, never in `'use client'` modules.
- Server-side scanner / migration scripts read env from `.env.local` directly (see `scripts/backfill-phashes.mjs` for the convention).
- **Homegrown dotenv parsers must strip surrounding quotes.** Values in `.env.local` are often wrapped in `"..."`; Next.js strips those automatically (per the dotenv spec), but the naive `process.env[k] = v` parser used in `scripts/*.mjs` does not. A `GEMINI_API_KEY="AIza..."` line passed through unstripped sends Google a literal quoted string and you get `API_KEY_INVALID` on every call. If a script's API calls fail with auth errors when production works, this is almost certainly why.

## Useful breadcrumbs

- Card scanning architecture decisions: see commit messages on `fa035ba`, `9ed7dbd`, `74cc0fe`.
- pHash thresholds (`DIST_HIGH_CONFIDENCE = 8`, `DIST_CANDIDATE_CEILING = 20`): top of `services/scannerService.ts`.
- Hamming-distance SQL function and the search RPC: `supabase/migrations/20260519_phash_card_scanning.sql`.
- Flash Express integration: `lib/flashExpress.ts`, `supabase/migrations/20260502_flash_express_migration.sql`.
- Stripe Connect architecture evolution: `23835f9` (dual-platform skeleton), `a129fff` (TH destination-charge refactor), `6b8251d` (self-heal stale account IDs), `1e00ac0` (return URL allowlist), `6bfef54` (webhook 410 fallback for unconfigured regions). Initial `stripe_account_id` schema: `supabase/migrations/20260412120000_add_stripe_account_id.sql`. Dual-platform columns: `supabase/migrations/20260515_stripe_region_dual_platform.sql`.

## Shop hub + auction house (beta, grant-only)

Two dark-shipped features gated by **GRANT_ONLY** flags in `lib/betaFeatures.ts` — the admin role does NOT pass them; an account needs the explicit `profiles.beta_features` entry. Kill-switch rows: `beta_feature_flags` (`shop_hub`, `auctions`). Grant: `UPDATE profiles SET beta_features = array_append(beta_features, 'shop_hub') WHERE id = '<uuid>';` (same for `auctions`).

- **Shop hub** (`components/ShopHub.tsx`): the mobile Shop tab opens on a four-way switch — Marketplace / Auction House (`/auctions`) / Live Breaks (`/live`) / Digital Packs (`/packs`) — for `shop_hub` holders; everyone else lands straight on the Marketplace as before. `components/MobileHome.tsx` wires it (`showShopChooser`, history push for the back gesture). Desktop gets an Auctions nav item for `auctions` holders.
- **Auction house** (eBay-style timed auctions): schema `auctions` / `bids` / `auction_strikes` (`supabase/migrations/20260704_auction_house.sql`, applied), ALL bid logic in the `place_bid()` RPC under `FOR UPDATE` (proxy max bids, tie to the earlier bidder, increment ladder, +2 min soft close). The ladder and every timing constant are single-sourced in `lib/auctionRules.ts` and mirrored in `auction_bid_increment()` — change both together. Max bids are secret: they live only on `bids.max_amount`, whose RLS exposes own rows; public history is API-served with the max stripped. `auctions.mode` = `timed` (this) or `live` (live-break lots share the table and `place_bid`); the timed lifecycle RPCs (`close_due_auctions`, `void_overdue_auction_orders`, `expire_second_chance_offers`) and the sweep are scoped to `mode = 'timed'` (`20261021_auction_timed_scope.sql`).
- **Closing + payment**: `POST /api/auctions/sweep` (CRON_SECRET) closes due auctions, settles (`lib/auctionSettlement.ts`: a synthetic `listings` row born `sold` + a `pending_payment` order, partner-tier fee, shipping ฿0 because shipping is in the price), voids deadbeats after 24h (strike; 2 strikes / 90 days suspends bidding) and offers the runner-up a second chance at their max. The winner pays through the EXISTING `/api/checkout` rail — `PaymentModal` in `existingTransferGroup` mode backed by `/api/orders/pay-context`. Bids require TH geo + a complete, phone-valid shipping profile, so a winner is always chargeable and shippable. The seller must be `charges_enabled` to start an auction; photos of the actual item are always required.
- **Not scheduled yet**: the every-minute pg_cron job (`supabase/cron-close-auctions.sql`) and the `close-auctions` edge function (relay into the sweep; needs the `CRON_SECRET` function secret) are deployed at launch, not before. Until then auctions do not close on their own.
- **Exit criterion**: `node scripts/hammer-auction-bids.mjs` (pass the project secret key as `SUPABASE_SECRET_KEY=...`, see the script header) — concurrent bids must match the serialized-replay oracle exactly. Run it before shipping any engine change.

## Slab Packs (prototype, admin wall)

Mystery packs that each hold one card (a raw single, or a graded slab), sold per game (Pokémon / One Piece / Lorcana, `PACK_GAMES`; each game has its own pool and tables, a game with no stock is not shown, and a tier whose floor class has no card in stock is greyed out as sold out), at **`/packs`**. A playable prototype of the mechanics and the mobile experience, running on Cardstreet's real card stock; **it takes no money** — no wallet, payment or shipping behind it. Full design: `docs/specs/slab-packs.md`.

- **Mechanic = fixed, published odds (since 2026-10-23), not a sealed series.** Each tier has a table of every card the pack can contain with its own chance; a pull is one independent draw, and the table changes only when stock changes (a pulled card leaves it, a sold-back card returns), never because of who is buying; no card is ever shown as pulled or gone (the founder's ask, matching Courtyard). **Only the floor class (D) pauses a pack** (founder, 2026-11-07): a sold-out class above it folds its chance into the next stocked class below (`effectiveOdds`), the lobby and odds sheet leave that class out, and `buildTable` refuses only when the floor is empty. Fairness is per pull, commit-then-reveal: a SHA-256 of a secret seed is shown before the rip, the seed after, and the slab's page re-runs the draw (`lib/slabPacks/engine.ts`, pure and deterministic; `npx tsx scripts/check-slab-packs.ts` must pass before any engine or tier change).
- **`lib/slabPacks/tiers.ts` is the single source** for the tier ladder (prices, class odds), the hit classes (D to SS as multiples of the pack price: 0.5-0.7 / 0.7-1 / 1-2 / 2-5 / 5-10 / 10-30, Courtyard's measured shape; shown to buyers as money ranges, never card counts), the floor, the target average (0.95, where Courtyard sits) and the sell-back. **`lib/slabPacks/policy.ts`** holds the money rules: no top-up (the wallet holds sell-back credit only; packs are paid by card, wallet or coins at 100 coins = ฿1), a 5% seller fee for pulls listed on the marketplace instead of 9%, shipping out of the vault as a three-step flow (address typed in, a quote with optional 1.5% insurance and terms, checkout paid up front: ฿1,200 flat, 14–21 days), and the cash-out gates (identity + bank, 7-day hold, ฿1,000 minimum, 3% fee, ฿100k per 30 days, 5–7 business days). All working defaults.
- **The stock is real, the rest is stand-in.** `lib/slabPacks/inventory.ts` is the card stock: the founder's sourcing sheet resolved against the catalog by `scripts/slab-packs-inventory.mjs` (48 card types / 53 copies on 2026-11-08, Pokémon only, each with the catalog's mirrored art and the sheet's market value; a value under the Bronze floor is raised to ฿80 and the row says so). `pool.ts` turns it into `Slab[]`; the preview store keeps a per-browser `stock` count (a pull takes a copy, a sell-back returns it, the tables are rebuilt from what is left, a pack pauses when its floor class is empty) and a bounded set of stock snapshots so an old pull still verifies against the table it was drawn from (`Pull.stockHash`). Card payments are simulated; the wallet, verification flags, listings and shipments are browser state (`lib/slabPacks/previewStore.ts`). The simulated collectors take nothing out of stock and are off by default. The spec's "Connecting to the rest of Cardstreet" section lists what the real build needs (custody columns on `collection_items`, a custody listing type with a house-account charge, a wallet ledger, KYC flags).
- **Access:** `profiles.role = 'admin'` only (`lib/slabPacks/access.ts`, checked in `app/packs/layout.tsx`); everyone else gets a 404. The door is the Digital Packs tile in the Shop hub (itself grant-only). It is deliberately not a `lib/betaFeatures` entry until it touches money. `SLAB_PACKS_DEV_OPEN=1` opens it locally without a session and is ignored outside `NODE_ENV=development`.
- **Ladder (2026-11-04):** three packs on sale, **Bronze ฿150, Silver ฿450, Gold ฿750** (`status: 'live'` in `tiers.ts`), built to clear singles (ex cards above all) out of a ~$1,000 inventory; Platinum ฿2,325, Emerald ฿3,875 (assumed; the 10-24 brief had it at Diamond's price), Diamond ฿7,750 and Galaxy Opal ฿15,500 are `sold_out` (in the carousel at their price, dimmed under a Sold out ribbon, not buyable, no table, never pulled by the bots; a live tier whose floor has run dry shows the same way). The live packs share one pool, so a card counts in every pack whose bands it fits and the chase cards are stocked once. The sourcing sheet is `docs/specs/digital-rips-card-ladder-2026-11-04.xlsx` (56 slots, ~฿35,700, fill-in card list, live coverage per pack and class). The stock is raw near-mint singles (`grade: 'raw'`, no grader's label on the card). Each tier has a `theme.material` (metal / gem / galaxy) that dresses the pack, the lobby light and the opening (`[data-material]` rules in `slabPacks.css`). Adding cards (the four in the mail) is a row in `ROWS` of `scripts/slab-packs-inventory.mjs`, `--write`, then the check script, which prints each live pack's average pull against the 95% target as a warning, not a failure (on the 2026-11-08 stock Bronze is 102%, Silver 95%, Gold 106%: Gold's one C card and its B/A cards sit high in their bands, so it pays out more than it takes until cheaper cards land in those bands or its price moves).
- **UI:** `components/slabPacks/` (pack and slab are drawn in CSS/SVG, no image assets; styles in `slabPacks.css`, scoped under `.sp-root`, always dark). Sound is synthesised (`lib/slabPacks/sfx.ts`), no audio files. `/packs?demo=<tier>:<classes>` opens a chosen pull, `&auto=1` cuts the pack without a gesture, `&still=1` turns motion off (`lib/slabPacks/debug.ts`, development only).
- **No repeats, and three rules the opening depends on (2026-11-09, from the founder's phone).** A buyer never pulls a card they already pulled in the same order, nor the card they pulled last (`engine.ts` `poolWithoutRepeats`, applied in the store's `buy`; it gives way only when it would empty the floor). The published table stays the stock's; a pull's `stockHash` snapshot is the pool it was really drawn from, so it still verifies. (1) **Nothing under an open stage is painted**: the screens sit in a `visibility: hidden` wrapper while `session` is set and the ambient light hides on phones (`.sp-root[data-stage]`), because a phone that dropped a frame of the stage mid-rip showed the pack carousel through it. (2) **Card art is decoded before it is needed** (`lib/slabPacks/art.ts`): a pack's art is fetched at purchase, the top pulls' a beat after the lobby settles, `SlabCard` keeps the small image under the large one, and the reveal holds the slab face-down up to 2.5s for art that has not arrived (`flipWhenReady`). (3) **Never re-key a wrapper around `SlabCard` to restart an animation**: it remounts the card image; the step bump swaps two identical animations instead (`sp-bump` / `sp-bump-alt`).

## Shareable wishlists

A collector shares the cards they are hoping for as `cardstreet.app/wishlist/<token>`, built for the 2026 holiday "hint at your gift" promotion. `lib/wishlistShare.ts:isGiftSeason` (November to 10 January) switches the share message, the Vault/Collection nudge strip and the page copy to holiday wording, and back to neutral afterwards with no edit.

- **Schema:** `supabase/migrations/20261107_wishlist_shares.sql`. `wishlist_shares` is one row per user with a random 16-char base64url token minted by `POST /api/wishlist/share` and owner-only RLS; it is its own table because `profiles` is readable by every signed-in user, so a token column there would hand every wishlist to everyone. The public read is the anon-callable SECURITY DEFINER RPC `public_wishlist_by_token` (owner display fields + wishlist rows minus `priceHistory`, NULL for unknown/off/banned). `DELETE` keeps the row with `enabled = false`; turning sharing back on mints a NEW token, so a link that was turned off stays dead.
- **Page:** `app/desktop/wishlist/[token]/page.tsx` renders `components/wishlist/PublicWishlistView.tsx` with `lib/wishlistShareData.ts` (RPC, then the cheapest active listing + shop count per card so a gift-giver can act on it; available cards first, 200-card cap). Universal: middleware `WISHLIST_SHARE_RE` rewrites every client, the native app included (`/wishlist/` is in `lib/nativeWebPaths.ts`), with no `Vary: User-Agent`. Noindex, no hreflang, OG image = the first card's art.
- **Share UI:** `components/wishlist/WishlistShareSheet.tsx` (reads the current state on open, Create link, OS share sheet / Copy / LINE / Facebook / X, Turn off link) from the mobile Vault wishlist header and the desktop Collection Wishlist tab. GA4 `wishlist_share_link` / `wishlist_share` with the channel (`lib/wishlistShareEvents.ts`, deliberately outside `engagementEvents.ts`, which mirrors the XP ledger). Everything fails soft until the migration runs: the sheet says sharing is not available, the page 404s.
- **Status bar in the Android app.** The WebView draws under the status bar on every page, and Android reports `env(safe-area-inset-top)` as 0, so a page the shell navigates to as a real URL (this one, the breaker landing, a pay link) lost the `--sat` floor the SPA shell sets on mount and its header sat under the clock. `app/layout.tsx` now sets the `--sat` / `--sab` floors inline for the app's UA before first paint, and `DesktopNav`'s sticky header (and the cart drawer) pad by `var(--sat)`. Any page added to `lib/nativeWebPaths.ts` must pad its own top edge the same way.
