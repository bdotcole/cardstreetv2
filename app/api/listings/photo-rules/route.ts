import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { LIVE_SHOT_REQUIRED_FROM_THB, UPLOADS_UNLOCK_AT_DELIVERED_SALES } from '@/lib/listingPhotoPolicy';

// The signed-in seller's record, for the listing form's photo rule: a seller
// with fewer than UPLOADS_UNLOCK_AT_DELIVERED_SALES delivered sales must shoot a
// card live once it is priced at LIVE_SHOT_REQUIRED_FROM_THB or more
// (lib/listingPhotoPolicy.ts:uploadAllowed). Personal, so never cached.

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The buyer has the card: the sale happened and was not undone.
const DELIVERED_STATUSES = ['delivered', 'completed'];

export async function GET() {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const admin = createAdminClient();
    // Counted per checkout would be fairer than per row, but a seller's first
    // three delivered cards are what this asks about and rows say that directly.
    const { count, error } = await admin
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .eq('seller_id', user.id)
        .in('status', DELIVERED_STATUSES);

    return NextResponse.json(
        {
            // null = the count failed. The form then lets the upload through: a
            // seller with fifty sales must not be told to "list from a phone"
            // because of a fault of ours, and nothing is enforced on this number.
            deliveredSales: error ? null : count ?? 0,
            unlockAtDeliveredSales: UPLOADS_UNLOCK_AT_DELIVERED_SALES,
            liveShotRequiredFromThb: LIVE_SHOT_REQUIRED_FROM_THB,
        },
        { headers: { 'Cache-Control': 'no-store' } },
    );
}
