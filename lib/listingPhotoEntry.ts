/**
 * How the listing form opens the camera or a photo picker on this device.
 *
 * Two ways exist. The Capacitor camera plugin (a native screen that hands a
 * file back over the bridge), and the form's own `<input type="file">`, which
 * every browser and both app WebViews implement themselves: with `capture` a
 * phone opens its camera and offers nothing else, without it the phone offers
 * the photo library and files.
 *
 * The rule: **only the Android app uses the plugin.** Everything else (the
 * iPhone and iPad app, every phone browser, every computer) uses the input,
 * opened inside the tap itself.
 *
 * Why. From 2026-11-08 to 2026-12-13 no seller using only the iPhone app
 * attached a single listing photo (18 had in the seven weeks before; measured
 * from `storage.objects.owner_id` on `listing-images` against the devices in
 * `auth.sessions.user_agent`). In that app the plugin's photo has never been
 * seen to reach the form. Until 2026-11-08 the form's catch block fell through
 * to the hidden input whenever the plugin failed, so iPhone sellers were
 * listing through the input all along without anyone knowing; c096fcbb removed
 * that fall-through for the apps (it was a gallery leak on Android), and the
 * "Upload a photo" link added on 2026-12-02 went through the same plugin. Both
 * doors were shut on iPhone for five weeks. Which step of the plugin path fails
 * there was not established (Sentry could not be read that day). The plugin
 * hands back a `capacitor://localhost/_capacitor_file_/...` address for a page
 * served from https://cardstreet.app, which WebKit may refuse as insecure
 * content; that is a suspicion, not a finding. The input does not depend on it.
 *
 * Phone browsers move to the input too. There the plugin has no native side
 * and falls back to an input of its own, but only after loading its web half
 * on first use: Safari opens a file input only inside the tap that asked for
 * it, so the first tap after a page load could do nothing.
 *
 * The Android app keeps the plugin because it works there (measured the same
 * way). If it ever fails, `pluginFailed` turns the form's own picker on for
 * the rest of that form, so a plugin fault can never again leave a seller with
 * no way to attach a photo. Such a photo is recorded as an upload, not a live
 * shot: Android's picker may hand back a saved picture, and "Taken in the app"
 * must not be claimed for one.
 *
 * Pure module. Offline check: `npx tsx scripts/check-listing-photo-entry.ts`
 * (must pass before a change to this file or to the form's photo handlers).
 */

import type { ListingPhotoSource } from './listingPhotoPolicy';

/** `Capacitor.getPlatform()`: 'ios' and 'android' are the apps, 'web' is any browser. */
export type PhotoPlatform = 'ios' | 'android' | 'web';

export interface PhotoEntryContext {
    platform: PhotoPlatform;
    /** A browser on a computer: no camera this form can drive. */
    isComputer: boolean;
    /** lib/listingPhotoPolicy.ts:uploadAllowed for this seller and price. */
    canUpload: boolean;
    /** The camera plugin has already failed once in this form. */
    pluginFailed: boolean;
}

export type PhotoEntry =
    /** Open the Capacitor camera plugin: the camera for 'camera', the photo library for 'upload'. */
    | { via: 'plugin'; source: ListingPhotoSource }
    /** Click the form's own file input, with or without the `capture` attribute. */
    | { via: 'input'; capture: boolean; source: ListingPhotoSource }
    /**
     * Nothing may open. 'live-shot': this seller must shoot this card live.
     * 'live-shot-needs-phone': the same, on a computer. 'camera-unavailable':
     * a live shot is required and the camera plugin has failed.
     */
    | { via: 'refused'; reason: 'live-shot' | 'live-shot-needs-phone' | 'camera-unavailable' };

const usesPlugin = (ctx: PhotoEntryContext) => ctx.platform === 'android' && !ctx.pluginFailed;

/**
 * What a tap does. 'shoot' is the photo tile, 'upload' the "Upload a photo"
 * link under it.
 */
export function photoEntryFor(action: 'shoot' | 'upload', ctx: PhotoEntryContext): PhotoEntry {
    if (action === 'upload') {
        if (!ctx.canUpload) return { via: 'refused', reason: 'live-shot' };
        if (usesPlugin(ctx)) return { via: 'plugin', source: 'upload' };
        return { via: 'input', capture: false, source: 'upload' };
    }

    // A computer's tile is the file picker, and is recorded as an upload.
    if (ctx.isComputer) {
        if (!ctx.canUpload) return { via: 'refused', reason: 'live-shot-needs-phone' };
        return { via: 'input', capture: false, source: 'upload' };
    }
    if (usesPlugin(ctx)) return { via: 'plugin', source: 'camera' };
    if (ctx.platform === 'android') {
        // The Android app after a plugin failure: its picker, as an upload.
        if (!ctx.canUpload) return { via: 'refused', reason: 'camera-unavailable' };
        return { via: 'input', capture: false, source: 'upload' };
    }
    return { via: 'input', capture: true, source: 'camera' };
}
