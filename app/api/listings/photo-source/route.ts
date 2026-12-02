import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';

// How a listing's photos arrived, for the "Taken in the app" mark buyers see
// (lib/listingPhotoPolicy.ts). Public: it says 'camera' or 'upload' about photos
// that are already public, nothing else.
//
// A separate small read on purpose. The marketplace selects listing columns by
// name, so a new column on `listings` would have broken every listing query
// until its migration ran; this fails soft to "no mark" instead.

export const runtime = 'nodejs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Source = 'camera' | 'upload' | null;

export async function GET(request: NextRequest) {
    const id = request.nextUrl.searchParams.get('listingId') || '';
    const none = { front: null as Source, back: null as Source };
    if (!UUID_RE.test(id)) return NextResponse.json(none, { status: 400 });

    try {
        const admin = createAdminClient();
        const { data: listing } = await admin
            .from('listings')
            .select('image_front_url, image_back_url')
            .eq('id', id)
            .maybeSingle();
        const urls = [listing?.image_front_url, listing?.image_back_url].filter((u): u is string => typeof u === 'string' && u.length > 0);
        if (!urls.length) return cached(none);

        const { data: rows, error } = await admin.from('listing_photo_prints').select('url, source').in('url', urls);
        if (error) return cached(none);
        const byUrl = new Map((rows || []).map((r: any) => [r.url as string, r.source as string]));
        const read = (url: string | null | undefined): Source => {
            const s = url ? byUrl.get(url) : undefined;
            return s === 'camera' || s === 'upload' ? s : null;
        };
        return cached({ front: read(listing?.image_front_url), back: read(listing?.image_back_url) });
    } catch {
        return cached(none);
    }
}

function cached(body: { front: Source; back: Source }) {
    // A photo's source never changes once recorded.
    return NextResponse.json(body, { headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=3600' } });
}
