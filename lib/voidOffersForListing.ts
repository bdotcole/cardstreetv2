import { createAdminClient } from '@/lib/supabase/admin';
import { sendOfferExpiredNotification } from '@/lib/courier';

type OpenOffer = {
    id: string;
    buyer_id: string;
    seller_id: string;
    actor_role: string;
    amount: number;
};

/**
 * Who is told that an offer on a sold listing is over: the person who made it,
 * unless the offer was with the buyer of this very sale.
 *
 * An offer between the seller and the person who just bought the card is
 * settled by the sale, not lapsed. Until 2026-12-08 the paid offer went through
 * the same loop as the losing ones, so seconds after paying, the buyer (or, for
 * a counter the buyer accepted, the seller) was sent "Offer expired: your offer
 * is no longer active (it expired, or the card was sold or taken down)". All 9
 * offers paid up to then went through it. Keyed on the buyer, not on the paid
 * offer's id, so a buyer who had an offer open and then paid the asking price
 * is not told it expired either.
 */
export function offerorToNotify(offer: OpenOffer, soldToBuyerId?: string | null): string | null {
    if (soldToBuyerId && offer.buyer_id === soldToBuyerId) return null;
    return offer.actor_role === 'buyer' ? offer.buyer_id : offer.seller_id;
}

/**
 * Close every still-open offer on a sold listing, and notify the offerors who
 * lost out (see offerorToNotify for who is left out).
 *
 * Every open offer is closed, the paid one included: there is no "paid" status,
 * and an offer left `accepted` on a sold listing keeps a live Pay button in the
 * buyer's Offers list and "Waiting for buyer to pay" in the seller's. A paid
 * offer is the row with `accepted_order_id` set, whatever its status says.
 *
 * Called from the authoritative post-payment point
 * (lib/fulfillOrder.ts:fulfillOrdersByTransferGroup) so there are zero false
 * voids: fulfillment only runs after payment is confirmed. Each void is a CAS
 * on `status IN ('pending','accepted')`, so a re-run (fulfillment is idempotent)
 * is a no-op.
 *
 * Flag-gated: while NEXT_PUBLIC_ENABLE_OFFERS !== '1' this early-returns, so the
 * fulfillment hook is inert even though the code is deployed. Never throws — the
 * caller wraps it, and a notification hiccup must never fail fulfillment.
 */
export async function voidOffersForSoldListing(
    listingId: string,
    soldToBuyerId?: string | null,
): Promise<void> {
    if (process.env.NEXT_PUBLIC_ENABLE_OFFERS !== '1') return;

    const admin = createAdminClient();
    const { data: open } = await admin
        .from('offers')
        .select('id, buyer_id, seller_id, actor_role, amount')
        .eq('listing_id', listingId)
        .in('status', ['pending', 'accepted']);

    for (const o of (open || []) as OpenOffer[]) {
        const { data: won } = await admin
            .from('offers')
            .update({ status: 'expired' })
            .eq('id', o.id)
            .in('status', ['pending', 'accepted'])
            .select('id');
        if (!won || won.length !== 1) continue; // lost the race; skip

        const offerorId = offerorToNotify(o, soldToBuyerId);
        if (!offerorId) continue;
        try {
            await sendOfferExpiredNotification(offerorId, {
                offerId: o.id,
                listingId,
                amount: o.amount,
            });
        } catch (e) {
            console.error('[VoidOffers] notify (non-fatal):', e);
        }
    }
}
