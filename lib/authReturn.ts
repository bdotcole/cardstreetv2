/**
 * Where a sign-in round trip ends.
 *
 * Signing up from a card, set or seller page used to throw the page away:
 * Google / Apple sign-in and the email confirmation link all came back to `/`,
 * which on a phone is a different shell with a different cart. A visitor who
 * added a card, tapped "Sign in to checkout" and picked Google landed on the
 * home feed with an empty cart and no trace of the card (2026-11 audit).
 *
 * The page is carried in a short-lived cookie rather than a `?next=` on the
 * provider redirect URL: Supabase only honours redirect URLs on its allow
 * list and falls back to the site root otherwise, which is the very failure
 * being fixed. /api/auth/callback has always read this cookie as a fallback;
 * it is now also cleared after one use (it used to linger for an hour, so a
 * password-reset request followed by a Google sign-in landed on the reset
 * page).
 *
 * Pure module apart from `document` / `window`, which are only touched inside
 * the client functions. Safe to import from the server route.
 */

export const AUTH_RETURN_COOKIE = 'cardstreet_auth_redirect';

const MAX_AGE_SECONDS = 60 * 60;

/**
 * Only a same-site relative path may be returned to. The value is appended to
 * our own origin, so `//evil.com`, `/\evil.com` and anything not starting
 * with a single slash would be an open redirect.
 */
export function isSafeReturnPath(path: string | null | undefined): path is string {
    return !!path && path.startsWith('/') && !path.startsWith('//') && !path.startsWith('/\\');
}

/** Tolerant decode + validation, for both the server route and the client. */
export function decodeReturnPath(raw: string | null | undefined): string | null {
    if (!raw) return null;
    let value = raw;
    // The cookie is written URL-encoded; some readers hand it back decoded.
    if (!value.startsWith('/')) {
        try { value = decodeURIComponent(value); } catch { return null; }
    }
    return isSafeReturnPath(value) ? value : null;
}

/** Shell roots restore their own state; there is no page to come back to. */
function isShellRoot(pathname: string): boolean {
    return pathname === '/' || pathname === '/en' || pathname === '/en/' || pathname === '/th' || pathname === '/th/';
}

/**
 * Client: remember the page the visitor is on before a sign-in that leaves it
 * (OAuth, or an email link opened later in this browser). From a shell root it
 * CLEARS any earlier value instead, so an abandoned attempt on some other page
 * cannot redirect this one.
 */
export function rememberReturnPath(): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const { pathname, search, protocol } = window.location;
    if (isShellRoot(pathname)) {
        clearReturnPath();
        return;
    }
    const secure = protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${AUTH_RETURN_COOKIE}=${encodeURIComponent(pathname + search)}; path=/; max-age=${MAX_AGE_SECONDS}; SameSite=Lax${secure}`;
}

export function clearReturnPath(): void {
    if (typeof document === 'undefined') return;
    document.cookie = `${AUTH_RETURN_COOKIE}=; path=/; max-age=0; SameSite=Lax`;
}

/** Client: read the remembered page once and clear it. */
export function takeReturnPath(): string | null {
    if (typeof document === 'undefined') return null;
    const entry = document.cookie.split('; ').find((c) => c.startsWith(`${AUTH_RETURN_COOKIE}=`));
    const path = decodeReturnPath(entry ? entry.slice(AUTH_RETURN_COOKIE.length + 1) : null);
    clearReturnPath();
    return path;
}
