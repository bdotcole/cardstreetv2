import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { checkRateLimit } from '@/lib/rateLimit';
import { isSellerPhotoUrl } from '@/lib/listingPhotoPolicy';
import {
    byteaToPrint,
    computePhotoPrint,
    fetchOwnStorageImage,
    printDistance,
    printToBytea,
    COPY_MAX_MAD,
} from '@/lib/listingPhotoPrint';

// A seller's listing photo, just uploaded: is it their own picture, or a copy of
// the catalog image or of another shop's photo of the same card? Called by the
// listing form after each upload and before the listing is written
// (lib/listingPhotoPolicy.ts has the rule, lib/listingPhotoPrint.ts the measure).
//
//   200 { ok: true, recorded }   keep the photo. `recorded` false = not checked
//                                (the table is not there yet, or the image could
//                                not be read): an honest seller is never blocked
//                                by a fault of ours.
//   409 { code: 'PHOTO_COPY' }   the same picture as one already on Cardstreet.
//                                The form says so. The upload stays in the
//                                bucket, on no listing: a seller's session
//                                cannot delete from listing-images.
//
// This route never deletes anything. It is handed a URL by a client, and a route
// that removed "the copy" could be pointed at someone else's photo.

export const runtime = 'nodejs'; // sharp
export const maxDuration = 30;

type Side = 'front' | 'back';

function tableMissing(error: { code?: string; message?: string } | null | undefined): boolean {
    if (!error) return false;
    return error.code === '42P01' || error.code === 'PGRST205' || /listing_photo_prints/.test(error.message || '') && /not exist|not find|schema cache/i.test(error.message || '');
}

export async function POST(request: NextRequest) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await request.json().catch(() => null) as { cardId?: unknown; side?: unknown; url?: unknown; source?: unknown } | null;
    const cardId = typeof body?.cardId === 'string' ? body.cardId.trim() : '';
    const side: Side = body?.side === 'back' ? 'back' : 'front';
    const url = typeof body?.url === 'string' ? body.url : '';
    const source = body?.source === 'camera' ? 'camera' : 'upload';
    if (!cardId || cardId.length > 120 || !isSellerPhotoUrl(url)) {
        return NextResponse.json({ error: 'Bad request' }, { status: 400 });
    }

    // Each call downloads and decodes images. A listing needs two; a busy seller
    // a few dozen an hour.
    const limit = await checkRateLimit(`photo-check:${user.id}`, { windowSeconds: 3600, max: 400 });
    if (!limit.allowed) return NextResponse.json({ ok: true, recorded: false, reason: 'rate_limited' });

    const admin = createAdminClient();
    try {
        // Seen before? The same seller re-checking their own file is fine (five
        // copies of a card share one photo). Somebody else's URL is not theirs.
        const known = await admin.from('listing_photo_prints').select('seller_id').eq('url', url).maybeSingle();
        if (tableMissing(known.error)) return NextResponse.json({ ok: true, recorded: false, reason: 'not_ready' });
        if (known.data) {
            if (known.data.seller_id === user.id) return NextResponse.json({ ok: true, recorded: true });
            return refuse(user.id, cardId, side, url, 'listing', 0);
        }

        // A URL that is already the photo of another shop's listing is that shop's
        // file, whether or not it has been fingerprinted yet. Without this, the
        // first caller to name a photo was recorded as its owner: the real owner's
        // next upload of the same file was then refused as a copy, and the photo
        // could carry a "Taken in the app" mark it never earned. The form only
        // ever sends a file it has just uploaded, which is on no listing yet.
        const [asFront, asBack] = await Promise.all([
            admin.from('listings').select('id').eq('image_front_url', url).neq('seller_id', user.id).limit(1),
            admin.from('listings').select('id').eq('image_back_url', url).neq('seller_id', user.id).limit(1),
        ]);
        if ((asFront.data && asFront.data.length > 0) || (asBack.data && asBack.data.length > 0)) {
            return refuse(user.id, cardId, side, url, 'listing', 0);
        }

        const image = await fetchOwnStorageImage(url, ['listing-images']);
        if (!image) return NextResponse.json({ ok: true, recorded: false, reason: 'unreadable' });
        const print = await computePhotoPrint(image);

        // The catalog image of the card, fingerprinted once and kept.
        const catalogPrint = await catalogPrintFor(admin, cardId);
        if (catalogPrint) {
            const d = printDistance(print, catalogPrint);
            if (d <= COPY_MAX_MAD) return refuse(user.id, cardId, side, url, 'catalog', d);
        }

        // Every other shop's photo of this card. A card rarely has more than a
        // handful; the cap only bounds a pathological one.
        const others = await admin
            .from('listing_photo_prints')
            .select('url, print')
            .eq('card_id', cardId)
            .neq('source', 'catalog')
            .neq('seller_id', user.id)
            .limit(300);
        for (const row of others.data || []) {
            const d = printDistance(print, byteaToPrint((row as { print: unknown }).print));
            if (d <= COPY_MAX_MAD) return refuse(user.id, cardId, side, url, 'listing', d);
        }

        const inserted = await admin.from('listing_photo_prints').upsert(
            { url, seller_id: user.id, card_id: cardId, side, source, print: printToBytea(print) },
            { onConflict: 'url', ignoreDuplicates: true },
        );
        return NextResponse.json({ ok: true, recorded: !inserted.error });
    } catch (error) {
        // A fault here must not stop a listing; it must be seen.
        Sentry.captureException(error instanceof Error ? error : new Error(String(error)), {
            tags: { area: 'listing-photo', stage: 'copy-check' },
        });
        return NextResponse.json({ ok: true, recorded: false, reason: 'error' });
    }
}

function refuse(userId: string, cardId: string, side: Side, url: string, match: 'catalog' | 'listing', distance: number) {
    // Every refusal is reported: if honest photos start landing here, this is
    // where it shows, with the distance that decided it.
    Sentry.captureMessage('Listing photo refused as a copy', {
        level: 'warning',
        tags: { area: 'listing-photo', stage: 'copy-check', match },
        extra: { userId, cardId, side, url, distance: Number(distance.toFixed(2)), threshold: COPY_MAX_MAD },
    });
    return NextResponse.json({ ok: false, code: 'PHOTO_COPY', match }, { status: 409 });
}

async function catalogPrintFor(admin: ReturnType<typeof createAdminClient>, cardId: string): Promise<Buffer | null> {
    const { data: card } = await admin
        .from('pokemon_cards')
        .select('image_large, image_small')
        .eq('id', cardId)
        .maybeSingle();
    const catalogUrl = (card?.image_large || card?.image_small || '') as string;
    if (!catalogUrl) return null;

    const stored = await admin.from('listing_photo_prints').select('print').eq('url', catalogUrl).maybeSingle();
    const have = byteaToPrint(stored.data?.print);
    if (have) return have;

    // Only the mirrored image in our own bucket: a card still on a third-party
    // host is not fetched from here.
    const image = await fetchOwnStorageImage(catalogUrl, ['card-images']);
    if (!image) return null;
    const print = await computePhotoPrint(image);
    await admin.from('listing_photo_prints').upsert(
        { url: catalogUrl, seller_id: null, card_id: cardId, side: 'catalog', source: 'catalog', print: printToBytea(print) },
        { onConflict: 'url', ignoreDuplicates: true },
    );
    return print;
}
