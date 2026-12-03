// Offline check of supabase/migrations/20261130_listings_client_write_lock.sql.
//
// A throwaway in-memory Postgres (PGlite) is given the live rules for listings
// (policies, grants, the four older triggers, set_shop_paused). The same
// scenarios then run before the migration (the control: every hole must be
// open there, or the test proves nothing) and after it.
//
// PGlite is not a dependency of this repo, so run it from a scratch folder that
// has it:
//   mkdir pgtest && cd pgtest && npm init -y && npm i @electric-sql/pglite
//   node <repo>/scripts/check-listings-lock.mjs [other-migration.sql]
// The optional argument checks a different copy of the SQL (for example the
// comment-free text handed over for the SQL Editor). Exit 0 = all passed.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Resolved from the folder the command runs in, not from this file, so the
// package can live outside the repo.
let PGlite;
try {
    const resolved = createRequire(path.join(process.cwd(), 'noop.js')).resolve('@electric-sql/pglite');
    ({ PGlite } = await import(pathToFileURL(resolved).href));
} catch {
    console.error('@electric-sql/pglite was not found from this folder. See the header of this file.');
    process.exit(2);
}

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mig = (name) => fs.readFileSync(path.join(repo, 'supabase', 'migrations', name), 'utf8');

const A = '00000000-0000-0000-0000-00000000000a'; // seller, Stripe finished
const B = '00000000-0000-0000-0000-00000000000b'; // seller, no Stripe
const C = '00000000-0000-0000-0000-00000000000c'; // seller, Stripe finished, shop paused
const BUYER = '00000000-0000-0000-0000-00000000000d';
const L = {
    active: '10000000-0000-0000-0000-000000000001',
    sold: '10000000-0000-0000-0000-000000000002',
    removed: '10000000-0000-0000-0000-000000000003',
    cancelled: '10000000-0000-0000-0000-000000000004',
    draftB: '10000000-0000-0000-0000-000000000005',
    pausedC: '10000000-0000-0000-0000-000000000006',
    cheap: '10000000-0000-0000-0000-000000000007',
    active2: '10000000-0000-0000-0000-000000000008',
    active3: '10000000-0000-0000-0000-000000000009',
};
const ORDER = '20000000-0000-0000-0000-000000000001';
const PHOTO = 'https://x.supabase.co/storage/v1/object/public/listing-images/listings/c1/1_front.jpg';

const pauseFile = mig('20260925_seller_shop_pause.sql');
const pauseFns = pauseFile.slice(pauseFile.indexOf('-- 3. Hold any'), pauseFile.indexOf('-- 5. Expose'));
if (!pauseFns.includes('set_shop_paused')) throw new Error('could not slice the shop-pause functions');

async function build() {
    const db = new PGlite();
    await db.exec(`
        CREATE ROLE anon NOLOGIN;
        CREATE ROLE authenticated NOLOGIN;
        CREATE ROLE service_role NOLOGIN BYPASSRLS;
        CREATE SCHEMA auth;
        CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
            $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
        CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT current_user::text $$;
        GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

        CREATE TABLE public.profiles (
            id uuid PRIMARY KEY, role text, stripe_account_id text, stripe_details_submitted boolean,
            shop_paused_at timestamptz, banned_at timestamptz);
        ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
        CREATE POLICY "Users can view own profile" ON public.profiles FOR SELECT USING ((SELECT auth.uid()) = id);

        CREATE TABLE public.listings (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            seller_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
            card_id text NOT NULL, card_data jsonb NOT NULL,
            price numeric NOT NULL CHECK (price > 0),
            condition text NOT NULL CHECK (condition IN ('Mint','Near Mint','Lightly Played','Moderately Played','Heavily Played','Damaged','Sealed')),
            is_graded boolean DEFAULT false, grading_company text, grade numeric,
            status text DEFAULT 'active' CHECK (status IN ('active','sold','cancelled','draft','removed','paused')),
            created_at timestamptz DEFAULT now(), sold_at timestamptz, updated_at timestamptz DEFAULT now(),
            image_front_url text, image_back_url text, deal_ratio numeric,
            accepts_offers boolean NOT NULL DEFAULT false, stale_nudged_at timestamptz);
        ALTER TABLE public.listings ENABLE ROW LEVEL SECURITY;
        CREATE POLICY "Active listings are viewable by everyone" ON public.listings FOR SELECT USING (status = 'active' OR auth.uid() = seller_id);
        CREATE POLICY "Users can create own listings" ON public.listings FOR INSERT WITH CHECK ((SELECT auth.uid()) = seller_id);
        CREATE POLICY "Sellers can update own listings" ON public.listings FOR UPDATE USING ((SELECT auth.uid()) = seller_id);
        CREATE POLICY "Sellers can delete own listings" ON public.listings FOR DELETE USING ((SELECT auth.uid()) = seller_id);
        CREATE POLICY "banned_users_cannot_insert_listings" ON public.listings AS RESTRICTIVE FOR INSERT TO authenticated
            WITH CHECK (NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.banned_at IS NOT NULL));
        CREATE POLICY "banned_users_cannot_update_listings" ON public.listings AS RESTRICTIVE FOR UPDATE TO authenticated
            USING (NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.banned_at IS NOT NULL));

        CREATE TABLE public.orders (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            listing_id uuid REFERENCES public.listings(id) ON DELETE SET NULL,
            buyer_id uuid, seller_id uuid, status text NOT NULL DEFAULT 'pending');
        ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
        CREATE POLICY "buyer reads" ON public.orders FOR SELECT USING (auth.uid() = buyer_id);
        CREATE POLICY "seller reads" ON public.orders FOR SELECT USING (auth.uid() = seller_id);

        CREATE FUNCTION public.update_updated_at_column() RETURNS trigger LANGUAGE plpgsql AS
            $$ BEGIN NEW.updated_at = now(); RETURN NEW; END; $$;
        CREATE TRIGGER update_listings_updated_at BEFORE UPDATE ON public.listings
            FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

        CREATE SCHEMA storage;
        CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid);
        ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
        CREATE POLICY "Auth Upload Access" ON storage.objects FOR INSERT WITH CHECK (bucket_id = 'listing-images' AND auth.role() = 'authenticated');
        CREATE POLICY "Auth Update Access" ON storage.objects FOR UPDATE USING (bucket_id = 'listing-images' AND auth.uid() = owner);
        CREATE POLICY "Auth Delete Access" ON storage.objects FOR DELETE USING (bucket_id = 'listing-images' AND auth.uid() = owner);
        CREATE POLICY "Avatar owner update" ON storage.objects FOR UPDATE USING (bucket_id = 'avatars' AND auth.uid() = owner);
        CREATE POLICY "Avatar owner delete" ON storage.objects FOR DELETE USING (bucket_id = 'avatars' AND auth.uid() = owner);
        CREATE POLICY "read all" ON storage.objects FOR SELECT USING (true);
        GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
        GRANT ALL ON storage.objects TO anon, authenticated, service_role;

        -- Supabase's default: every public table is fully granted to the API roles.
        GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
    `);
    await db.exec(mig('20261021_removed_listings_stay_removed.sql'));
    await db.exec(mig('20261104_graded_listing_photos_required.sql'));
    await db.exec(pauseFns);
    await db.exec(`
        INSERT INTO public.profiles (id, role, stripe_account_id, stripe_details_submitted, shop_paused_at) VALUES
            ('${A}', NULL, 'acct_a', true, NULL),
            ('${B}', NULL, NULL, NULL, NULL),
            ('${C}', NULL, 'acct_c', true, now()),
            ('${BUYER}', NULL, NULL, NULL, NULL);
        INSERT INTO public.listings (id, seller_id, card_id, card_data, price, condition, status, sold_at) VALUES
            ('${L.active}',    '${A}', 'c1', '{"name":"Real card"}', 50, 'Near Mint', 'active', NULL),
            ('${L.active2}',   '${A}', 'c1', '{"name":"Real card"}', 50, 'Near Mint', 'active', NULL),
            ('${L.active3}',   '${A}', 'c1', '{"name":"Real card"}', 50, 'Near Mint', 'active', NULL),
            ('${L.sold}',      '${A}', 'c2', '{"name":"Sold card"}', 80, 'Near Mint', 'sold', now()),
            ('${L.removed}',   '${A}', 'c3', '{"name":"Fake"}',      60, 'Near Mint', 'removed', NULL),
            ('${L.cancelled}', '${A}', 'c4', '{"name":"Old"}',       60, 'Near Mint', 'cancelled', NULL),
            ('${L.draftB}',    '${B}', 'c5', '{"name":"Draft"}',     60, 'Near Mint', 'draft', NULL),
            ('${L.cheap}',     '${A}', 'c7', '{"name":"Bulk"}',       5, 'Near Mint', 'active', NULL);
        -- inserted as 'active' and held by the pause trigger, like the live rows
        INSERT INTO public.listings (id, seller_id, card_id, card_data, price, condition, status) VALUES
            ('${L.pausedC}', '${C}', 'c6', '{"name":"Held"}', 60, 'Near Mint', 'active');
        INSERT INTO public.orders (id, listing_id, buyer_id, seller_id, status) VALUES
            ('${ORDER}', '${L.sold}', '${BUYER}', '${A}', 'paid');
        INSERT INTO storage.objects (bucket_id, name, owner) VALUES
            ('listing-images', 'listings/c2/1_front.jpg', '${A}'),
            ('avatars', 'a/avatar.png', '${A}');
    `);
    return db;
}

/** Run SQL as an API role with a signed-in user id. Returns { rows, affected } or { error }. */
async function as(db, role, uid, sql) {
    await db.exec(`SET ROLE ${role}; SELECT set_config('request.jwt.claim.sub', '${uid ?? ''}', false);`);
    try {
        const r = await db.query(sql);
        return { rows: r.rows, affected: r.affectedRows ?? 0 };
    } catch (e) {
        return { error: String(e.message || e) };
    } finally {
        await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.sub', '', false);`);
    }
}
const one = async (db, sql) => (await db.query(sql)).rows[0];

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; failures.push(`${name}${detail ? ' -> ' + detail : ''}`); }
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : '  [' + (detail ?? '') + ']'}`);
}
const refused = (r, code) => !!r.error && (!code || r.error.includes(code));
const worked = (r, n) => !r.error && (n === undefined || r.affected === n || r.rows.length === n);
const d = (r) => r.error ? `error: ${r.error}` : `affected ${r.affected}, rows ${r.rows.length}`;

const INSERT_COLS = `(seller_id, card_id, card_data, price, condition, is_graded, grading_company, grade, image_front_url, image_back_url, accepts_offers, status)`;
const row = (seller, status, price = 50) =>
    `('${seller}', 'c9', '{"name":"New"}', ${price}, 'Near Mint', false, NULL, NULL, NULL, NULL, false, '${status}')`;

// ---------------------------------------------------------------------------
console.log('\n== CONTROL: before the migration every hole must be open ==');
{
    const db = await build();
    let r = await as(db, 'authenticated', A, `UPDATE public.listings SET card_data = '{"name":"Swapped"}', condition = 'Damaged', image_front_url = 'x' WHERE id = '${L.sold}'`);
    check('control: seller rewrites a sold listing', worked(r, 1), d(r));
    r = await as(db, 'authenticated', A, `UPDATE public.listings SET status = 'active' WHERE id = '${L.sold}'`);
    check('control: seller puts a sold listing back on the market', worked(r, 1), d(r));
    await db.exec(`UPDATE public.listings SET status = 'sold' WHERE id = '${L.sold}'`);
    r = await as(db, 'authenticated', A, `DELETE FROM public.listings WHERE id = '${L.sold}'`);
    const o = await one(db, `SELECT listing_id FROM public.orders WHERE id = '${ORDER}'`);
    check('control: seller deletes a sold listing and the order loses its item', worked(r, 1) && o.listing_id === null, d(r));
    r = await as(db, 'authenticated', B, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(B, 'active')}`);
    check('control: seller without Stripe inserts an active listing', worked(r, 1), d(r));
    r = await as(db, 'authenticated', B, `UPDATE public.listings SET status = 'active' WHERE id = '${L.draftB}'`);
    check('control: seller without Stripe flips a draft to active', worked(r, 1), d(r));
    r = await as(db, 'authenticated', A, `INSERT INTO public.listings (seller_id, card_id, card_data, price, condition, status, sold_at, created_at) VALUES ('${A}', 'c9', '{}', 50, 'Near Mint', 'sold', now(), '2020-01-01')`);
    check('control: seller inserts a row already sold with a chosen date', worked(r, 1), d(r));
    r = await as(db, 'authenticated', A, `UPDATE storage.objects SET name = name WHERE bucket_id = 'listing-images'`);
    check('control: seller overwrites a listing photo', worked(r, 1), d(r));
    await db.close();
}

// ---------------------------------------------------------------------------
console.log('\n== AFTER the migration ==');
const db = await build();
const migration = process.argv[2] ? fs.readFileSync(process.argv[2], 'utf8') : mig('20261130_listings_client_write_lock.sql');
const results = await db.exec(migration);
const checkRows = Object.fromEntries(results[results.length - 1].rows.map((r) => [r.check, r.value]));
console.log('result check:', JSON.stringify(checkRows));
check('result check: insert columns', checkRows.insert_columns === 'accepts_offers, card_data, card_id, condition, grade, grading_company, image_back_url, image_front_url, is_graded, price, seller_id, status', checkRows.insert_columns);
check('result check: update columns', checkRows.update_columns === 'price, status', checkRows.update_columns);
check('result check: no table-level writes', checkRows.table_level_insert === 'false' && checkRows.table_level_update === 'false' && checkRows.table_level_delete === 'false');
check('result check: anon has no write', checkRows.anon_any_write === 'false', checkRows.anon_any_write);
check('result check: trigger installed, no delete policy, no photo overwrite policy', checkRows.trigger_installed === 'true' && checkRows.delete_policies === '0' && checkRows.photo_overwrite_policies === '0');

let r;
console.log('\n-- what the app does must still work --');
r = await as(db, 'authenticated', A, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(A, 'active')} RETURNING *`);
check('seller with Stripe lists a card (insert, returning *)', worked(r, 1) && r.rows[0].status === 'active', d(r));
r = await as(db, 'authenticated', A, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(A, 'active')}, ${row(A, 'active')}, ${row(A, 'active')} RETURNING id`);
check('seller lists three copies in one insert', worked(r, 3), d(r));
r = await as(db, 'authenticated', A, `INSERT INTO public.listings ${INSERT_COLS} VALUES ('${A}', 'c9', '{"name":"New"}', 900, 'Lightly Played', true, 'PSA', 9, '${PHOTO}', '${PHOTO}', true, 'active') RETURNING id`);
check('seller lists a graded card with photos and offers on', worked(r, 1), d(r));
r = await as(db, 'authenticated', B, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(B, 'draft')} RETURNING status`);
check('seller without Stripe saves a draft', worked(r, 1) && r.rows[0].status === 'draft', d(r));
r = await as(db, 'authenticated', C, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(C, 'active')} RETURNING status`);
check('paused shop lists a card and it is held as paused', worked(r, 1) && r.rows[0].status === 'paused', d(r));
r = await as(db, 'authenticated', C, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(C, 'paused')} RETURNING status`);
check('paused shop adds another copy of a paused listing', worked(r, 1), d(r));
r = await as(db, 'authenticated', A, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(A, 'active', 5)} RETURNING id`);
check('a 5 baht listing is still accepted (floor not enforced here)', worked(r, 1), d(r));
r = await as(db, 'authenticated', A, `UPDATE public.listings SET price = 45 WHERE id = '${L.active}' AND status IN ('active','draft','paused') RETURNING id`);
check('seller reprices an active listing', worked(r, 1), d(r));
r = await as(db, 'authenticated', A, `UPDATE public.listings SET price = 8 WHERE id = '${L.cheap}' RETURNING id`);
check('seller reprices a 5 baht listing to 8 baht', worked(r, 1), d(r));
r = await as(db, 'authenticated', B, `UPDATE public.listings SET price = 70 WHERE id = '${L.draftB}' RETURNING id`);
check('seller reprices a draft', worked(r, 1), d(r));
r = await as(db, 'authenticated', A, `UPDATE public.listings SET status = 'cancelled' WHERE id = '${L.active2}' AND status IN ('active','draft','paused') RETURNING id`);
check('seller cancels an active listing', worked(r, 1), d(r));
r = await as(db, 'authenticated', B, `UPDATE public.listings SET status = 'cancelled' WHERE id = '${L.draftB}' RETURNING id`);
check('seller cancels a draft', worked(r, 1), d(r));
r = await as(db, 'authenticated', C, `UPDATE public.listings SET status = 'cancelled' WHERE id = '${L.pausedC}' RETURNING id`);
check('seller cancels a paused listing', worked(r, 1), d(r));
r = await as(db, 'authenticated', A, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(A, 'active', 500)}`);
check('the photo rule still answers with its own reason', refused(r, 'LISTING_PHOTOS_REQUIRED'), d(r));

console.log('\n-- shop pause and reopen (SECURITY DEFINER) --');
r = await as(db, 'authenticated', C, `SELECT public.set_shop_paused(false) AS n`);
const cActive = await one(db, `SELECT count(*)::int AS n FROM public.listings WHERE seller_id = '${C}' AND status = 'active'`);
check('reopening the shop turns paused listings active', !r.error && r.rows[0].n === 2 && cActive.n === 2, `${d(r)}; active now ${cActive.n}`);
r = await as(db, 'authenticated', C, `SELECT public.set_shop_paused(true) AS n`);
const cPaused = await one(db, `SELECT count(*)::int AS n FROM public.listings WHERE seller_id = '${C}' AND status = 'paused'`);
check('pausing the shop turns active listings paused', !r.error && cPaused.n === 2, `${d(r)}; paused now ${cPaused.n}`);

console.log('\n-- hole 1: a sold listing --');
for (const [what, sql] of [
    ['price', `UPDATE public.listings SET price = 1 WHERE id = '${L.sold}'`],
    ['status to active', `UPDATE public.listings SET status = 'active' WHERE id = '${L.sold}'`],
    ['status to cancelled', `UPDATE public.listings SET status = 'cancelled' WHERE id = '${L.sold}'`],
]) {
    r = await as(db, 'authenticated', A, sql);
    check(`sold listing: ${what} refused`, refused(r, 'LISTING_SOLD_LOCKED'), d(r));
}
for (const col of [`card_data = '{"name":"Swapped"}'`, `condition = 'Damaged'`, `image_front_url = 'x'`, `image_back_url = 'x'`, `card_id = 'zz'`,
    `is_graded = true`, `grade = 10`, `grading_company = 'PSA'`, `sold_at = NULL`, `created_at = now()`, `seller_id = '${B}'`, `accepts_offers = true`, `deal_ratio = 1`]) {
    r = await as(db, 'authenticated', A, `UPDATE public.listings SET ${col} WHERE id = '${L.sold}'`);
    check(`sold listing: ${col.split(' =')[0]} refused`, refused(r, 'permission denied'), d(r));
    r = await as(db, 'authenticated', A, `UPDATE public.listings SET ${col} WHERE id = '${L.active}'`);
    check(`active listing: ${col.split(' =')[0]} refused`, refused(r, 'permission denied'), d(r));
}
r = await as(db, 'authenticated', A, `DELETE FROM public.listings WHERE id = '${L.sold}'`);
check('sold listing: delete refused', refused(r, 'permission denied'), d(r));
r = await as(db, 'authenticated', A, `DELETE FROM public.listings WHERE id = '${L.active}'`);
check('active listing: delete refused', refused(r, 'permission denied'), d(r));
const soldNow = await one(db, `SELECT l.status, l.price::int AS price, l.card_data->>'name' AS name, l.condition, o.listing_id FROM public.listings l JOIN public.orders o ON o.listing_id = l.id WHERE o.id = '${ORDER}'`);
check('sold listing and its order are exactly as they were', soldNow && soldNow.status === 'sold' && soldNow.price === 80 && soldNow.name === 'Sold card' && soldNow.condition === 'Near Mint', JSON.stringify(soldNow));
r = await as(db, 'authenticated', A, `UPDATE storage.objects SET name = 'listings/c2/other.jpg' WHERE bucket_id = 'listing-images'`);
check('listing photo: overwrite does nothing', worked(r, 0), d(r));
r = await as(db, 'authenticated', A, `DELETE FROM storage.objects WHERE bucket_id = 'listing-images'`);
check('listing photo: delete does nothing', worked(r, 0), d(r));
r = await as(db, 'authenticated', A, `INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('listing-images', 'listings/c9/2_front.jpg', '${A}')`);
check('listing photo: a new upload still works', worked(r, 1), d(r));
r = await as(db, 'authenticated', A, `UPDATE storage.objects SET name = 'a/avatar2.png' WHERE bucket_id = 'avatars'`);
check('avatar: replacing your own avatar still works', worked(r, 1), d(r));

console.log('\n-- hole 2: getting onto the market --');
r = await as(db, 'authenticated', B, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(B, 'active')}`);
check('no Stripe: active insert refused', refused(r, 'LISTING_SELLER_NOT_READY'), d(r));
r = await as(db, 'authenticated', B, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(B, 'paused')}`);
check('no Stripe: paused insert refused', refused(r, 'LISTING_SELLER_NOT_READY'), d(r));
r = await as(db, 'authenticated', B, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(B, 'draft')} RETURNING id`);
const newDraft = r.rows?.[0]?.id;
r = await as(db, 'authenticated', B, `UPDATE public.listings SET status = 'active' WHERE id = '${newDraft}'`);
check('no Stripe: draft to active refused', refused(r, 'LISTING_STATUS_LOCKED'), d(r));
r = await as(db, 'authenticated', B, `UPDATE public.listings SET status = 'paused' WHERE id = '${newDraft}'`);
check('no Stripe: draft to paused refused', refused(r, 'LISTING_STATUS_LOCKED'), d(r));
for (const st of ['sold', 'removed', 'cancelled']) {
    r = await as(db, 'authenticated', A, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(A, st)}`);
    check(`insert as ${st} refused`, refused(r, 'LISTING_STATUS_LOCKED'), d(r));
}
for (const st of ['sold', 'draft', 'paused', 'removed']) {
    r = await as(db, 'authenticated', A, `UPDATE public.listings SET status = '${st}' WHERE id = '${L.active}'`);
    check(`active to ${st} refused`, refused(r, 'LISTING_STATUS_LOCKED'), d(r));
}
r = await as(db, 'authenticated', A, `UPDATE public.listings SET status = 'active' WHERE id = '${L.cancelled}'`);
check('cancelled back to active refused', refused(r, 'LISTING_STATUS_LOCKED'), d(r));
r = await as(db, 'authenticated', A, `UPDATE public.listings SET status = 'active' WHERE id = '${L.removed}'`);
check('removed back to active keeps its own reason', refused(r, 'LISTING_REMOVED_LOCKED'), d(r));
r = await as(db, 'authenticated', A, `INSERT INTO public.listings (seller_id, card_id, card_data, price, condition, status, created_at) VALUES ('${A}', 'c9', '{}', 50, 'Near Mint', 'active', '2020-01-01')`);
check('insert with a chosen created_at refused', refused(r, 'permission denied'), d(r));
r = await as(db, 'authenticated', A, `INSERT INTO public.listings (seller_id, card_id, card_data, price, condition, status, sold_at) VALUES ('${A}', 'c9', '{}', 50, 'Near Mint', 'active', now())`);
check('insert with a chosen sold_at refused', refused(r, 'permission denied'), d(r));
r = await as(db, 'authenticated', A, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(B, 'active')}`);
check('insert under another seller refused', refused(r), d(r));
r = await as(db, 'authenticated', A, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(A, 'active', 10000001)}`);
check('price above the ceiling refused on insert', refused(r, 'LISTING_PRICE_OUT_OF_RANGE'), d(r));
r = await as(db, 'authenticated', A, `UPDATE public.listings SET price = 10000001 WHERE id = '${L.active}'`);
check('price above the ceiling refused on reprice', refused(r, 'LISTING_PRICE_OUT_OF_RANGE'), d(r));
r = await as(db, 'authenticated', BUYER, `UPDATE public.listings SET price = 1 WHERE id = '${L.active}'`);
check("another user's reprice touches nothing", worked(r, 0), d(r));
r = await as(db, 'anon', null, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(A, 'active')}`);
check('signed-out insert refused', refused(r, 'permission denied'), d(r));
r = await as(db, 'anon', null, `UPDATE public.listings SET price = 1 WHERE id = '${L.active}'`);
check('signed-out update refused', refused(r, 'permission denied'), d(r));

console.log('\n-- the server (service role) keeps every ability --');
r = await as(db, 'service_role', null, `UPDATE public.listings SET status = 'active' WHERE id = '${L.sold}' AND status = 'sold'`);
check('server: abandoned checkout puts a reserved listing back', worked(r, 1), d(r));
r = await as(db, 'service_role', null, `UPDATE public.listings SET status = 'sold', sold_at = now() WHERE id = '${L.sold}' AND status = 'active'`);
check('server: checkout reserves and settles a listing', worked(r, 1), d(r));
r = await as(db, 'service_role', null, `UPDATE public.listings SET card_data = card_data || '{"marketPrice": 12}' WHERE id = '${L.active}'`);
check('server: cron refreshes card_data', worked(r, 1), d(r));
r = await as(db, 'service_role', null, `UPDATE public.listings SET status = 'active' WHERE id = '${newDraft}' AND status = 'draft'`);
check('server: draft publish', worked(r, 1), d(r));
r = await as(db, 'service_role', null, `INSERT INTO public.listings (seller_id, card_id, card_data, price, condition, status, sold_at) VALUES ('${A}', 'auction', '{}', 300, 'Near Mint', 'sold', now()) RETURNING id`);
check('server: auction settlement inserts a listing born sold', worked(r, 1), d(r));
r = await as(db, 'service_role', null, `DELETE FROM public.listings WHERE id = '${r.rows?.[0]?.id}'`);
check('server: auction rollback deletes it', worked(r, 1), d(r));
r = await as(db, 'service_role', null, `UPDATE public.listings SET status = 'cancelled', sold_at = NULL WHERE id = '${L.sold}'`);
check('server: refund cancels a sold listing', worked(r, 1), d(r));
r = await as(db, 'service_role', null, `UPDATE public.listings SET status = 'removed' WHERE id = '${L.active3}'`);
check('server: moderation removes a listing', worked(r, 1), d(r));

console.log('\n-- running the migration a second time changes nothing --');
const again = await db.exec(migration);
const againRows = Object.fromEntries(again[again.length - 1].rows.map((x) => [x.check, x.value]));
check('second run: same result check', JSON.stringify(againRows) === JSON.stringify(checkRows), JSON.stringify(againRows));
r = await as(db, 'authenticated', A, `INSERT INTO public.listings ${INSERT_COLS} VALUES ${row(A, 'active')} RETURNING id`);
check('second run: seller can still list', worked(r, 1), d(r));

await db.close();
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log('FAILURES:\n - ' + failures.join('\n - ')); process.exit(1); }
