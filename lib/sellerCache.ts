// Seller chips for the marketplace grid, remembered in the browser.
//
// A page of listings used to wait on a second request for its sellers' names,
// avatars and ratings, every page and every sort. The whole market is a few
// dozen shops (56 with an active listing on 2026-12-03), so after the first
// page nearly every seller has already been read. Remembered here for five
// minutes; only ids not seen yet cost a request.
//
// Browser only (module state): server loaders keep lib/publicProfiles.ts's
// attachSellers, which reads every time.

import { fetchPublicSellers, type PublicSeller } from '@/lib/publicProfiles';

type QueryableClient = Parameters<typeof fetchPublicSellers>[0];

const SELLER_TTL_MS = 5 * 60_000;
const remembered = new Map<string, { seller: PublicSeller; at: number }>();

/**
 * attachSellers, reading only the sellers not remembered. Mutates and returns
 * the same array. Fails soft like the original: a seller that cannot be read
 * leaves the row without a chip, or with the copy last read if there is one.
 */
export async function attachSellersCached<T extends { seller_id: string; seller?: unknown }>(
    supabase: QueryableClient,
    rows: T[],
): Promise<T[]> {
    if (!rows || rows.length === 0) return rows;
    const now = Date.now();
    const wanted = new Set<string>();
    for (const row of rows) {
        if (!row.seller_id) continue;
        const hit = remembered.get(row.seller_id);
        if (!hit || now - hit.at > SELLER_TTL_MS) wanted.add(row.seller_id);
    }
    if (wanted.size > 0) {
        const fetched = await fetchPublicSellers(supabase, [...wanted]);
        for (const [id, seller] of fetched) remembered.set(id, { seller, at: now });
    }
    for (const row of rows) {
        (row as { seller?: unknown }).seller = remembered.get(row.seller_id)?.seller;
    }
    return rows;
}
