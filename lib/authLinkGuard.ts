/**
 * Helpers for the native shell's auth deep links (components/MobileHome.tsx,
 * `appUrlOpen`).
 *
 * Any app or web page on the phone can fire a cardstreet.app link at the app,
 * so a sign-in link proves nothing about who sent it. Redeemed without a
 * check, a crafted link replaced the signed-in account with the sender's own,
 * and whatever the person then entered (address, phone, payout setup) landed
 * in an account the sender controls (2026-11 audit). The shell therefore never
 * swaps an existing session on a link alone.
 *
 * Pure module: no next/* or @capacitor/* imports.
 */

/**
 * The `sub` (user id) claim of a JWT, or null when it cannot be read.
 *
 * This is NOT verification. It only answers "which account does this token
 * claim to be for", so the shell can tell a refresh of the current account
 * from a swap to another one. GoTrue still validates the token itself.
 */
export function jwtSubject(token: string): string | null {
    try {
        const payload = token.split('.')[1];
        if (!payload) return null;
        const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
        const sub = (JSON.parse(json) as { sub?: unknown }).sub;
        return typeof sub === 'string' ? sub : null;
    } catch {
        return null;
    }
}

/** A link to this app's own site: the WebView's host, or the production domain. */
export function isOwnHttpsLink(link: URL): boolean {
    if (link.protocol !== 'https:') return false;
    const host = link.hostname.toLowerCase();
    return (
        host === 'cardstreet.app' ||
        host === 'www.cardstreet.app' ||
        (typeof window !== 'undefined' && host === window.location.hostname.toLowerCase())
    );
}
