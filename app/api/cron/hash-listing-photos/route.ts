import { expectedCronAuth } from '@/lib/cronAuth';
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createAdminClient } from '@/lib/supabase/admin';
import { isSellerPhotoUrl } from '@/lib/listingPhotoPolicy';
import { computePhotoPrint, fetchOwnStorageImage, printToBytea } from '@/lib/listingPhotoPrint';

/**
 * Fingerprints the listing photos that have no print yet.
 *
 * The copy check (POST /api/listings/photo-check) compares a new photo with
 * every other shop's photo of the same card, so a photo that was never
 * fingerprinted is one a thief can copy unnoticed. That is every photo taken
 * before 2026-12-02, and any that reaches `listings` by a path that skips the
 * check. This walks the listings a buyer can see and fills in what is missing,
 * with source 'unknown' (we cannot say afterwards how a photo arrived, so it
 * gets no "Taken in the app" mark).
 *
 * It only records. A photo already on the market is never judged or removed
 * here. Once the backlog is done a run is a few dozen cheap reads.
 *
 * Auth: Vercel Cron `Authorization: Bearer ${CRON_SECRET}`. nodejs for sharp.
 */

export const runtime = 'nodejs';
export const maxDuration = 300;

const TIME_BUDGET_MS = 240_000;
const PAGE = 500;
// Photo URLs are about 150 characters; an `in` list of them rides the query string.
const LOOKUP_CHUNK = 40;
const CONCURRENCY = 5;

interface Photo { url: string; seller_id: string; card_id: string; side: 'front' | 'back' }

export async function GET(request: NextRequest) {
    if (request.headers.get('authorization') !== expectedCronAuth()) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const admin = createAdminClient();
    const started = Date.now();
    const summary = { listings: 0, photos: 0, alreadyPrinted: 0, printed: 0, unreadable: 0, errors: 0, truncated: false };
    const seen = new Set<string>();

    let cursor: string | null = null;
    outer: for (;;) {
        let query = admin
            .from('listings')
            .select('id, seller_id, card_id, image_front_url, image_back_url')
            .in('status', ['active', 'paused', 'draft'])
            .not('image_front_url', 'is', null)
            .order('id', { ascending: true })
            .limit(PAGE);
        if (cursor) query = query.gt('id', cursor);
        const { data: listings, error } = await query;
        if (error) {
            Sentry.captureException(new Error(`hash-listing-photos page failed: ${error.message}`));
            return NextResponse.json({ ok: false, error: error.message, ...summary }, { status: 500 });
        }
        if (!listings || listings.length === 0) break;
        cursor = (listings[listings.length - 1] as any).id as string;
        summary.listings += listings.length;

        const photos: Photo[] = [];
        for (const l of listings as any[]) {
            for (const [side, url] of [['front', l.image_front_url], ['back', l.image_back_url]] as const) {
                if (!isSellerPhotoUrl(url) || seen.has(url) || !l.card_id || !l.seller_id) continue;
                seen.add(url);
                photos.push({ url, seller_id: l.seller_id, card_id: l.card_id, side });
            }
        }
        summary.photos += photos.length;

        for (let i = 0; i < photos.length; i += LOOKUP_CHUNK) {
            if (Date.now() - started > TIME_BUDGET_MS) { summary.truncated = true; break outer; }
            const chunk = photos.slice(i, i + LOOKUP_CHUNK);
            const { data: have, error: haveErr } = await admin
                .from('listing_photo_prints')
                .select('url')
                .in('url', chunk.map((p) => p.url));
            if (haveErr) {
                // The table is not there yet (its migration has not run): nothing to do.
                return NextResponse.json({ ok: true, notReady: true, error: haveErr.message, ...summary });
            }
            const printed = new Set((have || []).map((r: any) => r.url as string));
            const missing = chunk.filter((p) => !printed.has(p.url));
            summary.alreadyPrinted += chunk.length - missing.length;

            for (let j = 0; j < missing.length; j += CONCURRENCY) {
                await Promise.all(missing.slice(j, j + CONCURRENCY).map(async (p) => {
                    try {
                        const image = await fetchOwnStorageImage(p.url, ['listing-images']);
                        if (!image) { summary.unreadable++; return; }
                        const print = await computePhotoPrint(image);
                        const { error: insErr } = await admin.from('listing_photo_prints').upsert(
                            { url: p.url, seller_id: p.seller_id, card_id: p.card_id, side: p.side, source: 'unknown', print: printToBytea(print) },
                            { onConflict: 'url', ignoreDuplicates: true },
                        );
                        if (insErr) summary.errors++; else summary.printed++;
                    } catch {
                        // An image sharp cannot decode (the two HEIC files from 2026-11-07).
                        summary.unreadable++;
                    }
                }));
            }
        }
        if (listings.length < PAGE) break;
    }

    return NextResponse.json({ ok: true, ...summary, tookMs: Date.now() - started });
}
