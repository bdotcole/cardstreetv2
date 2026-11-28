import { createClient } from '@/lib/supabase/client';

/**
 * Does this browser hold a Supabase session?
 *
 * For hooks that ask our own API about "the signed-in user" from pages every
 * visitor loads (card, set and seller pages): with no session the answer is
 * already known, and asking is a server run per page view that returns a
 * constant. getSession() reads the stored session; it does not call our API,
 * and only reaches the auth server to renew an expired token, which the app
 * would do anyway.
 *
 * Unknown counts as signed in: when storage cannot be read the caller asks the
 * server as it always did, so a real user is never shown the signed-out answer
 * by mistake.
 */
export async function hasLocalSession(): Promise<boolean> {
    try {
        const { data, error } = await createClient().auth.getSession();
        if (error) return true;
        return !!data.session;
    } catch {
        return true;
    }
}
