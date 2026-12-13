/**
 * Offline check of how the listing form opens the camera or a photo picker on
 * each device (lib/listingPhotoEntry.ts). No network, no database, no browser.
 *
 *   npx tsx scripts/check-listing-photo-entry.ts
 *
 * Must pass before a change to that file or to the photo handlers in
 * components/ListingForm.tsx ships. The cases marked REGRESSION are the ones
 * that left the iPhone app unable to attach a listing photo from 2026-11-08 to
 * 2026-12-13: the camera plugin must never be the way in there.
 */
import { photoEntryFor, type PhotoEntry, type PhotoEntryContext, type PhotoPlatform } from '../lib/listingPhotoEntry';

let failures = 0;
function check(name: string, got: PhotoEntry, want: PhotoEntry) {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (!ok) failures++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`}`);
}

const ctx = (platform: PhotoPlatform, over: Partial<PhotoEntryContext> = {}): PhotoEntryContext => ({
    platform,
    isComputer: false,
    canUpload: true,
    pluginFailed: false,
    ...over,
});

const liveShot: PhotoEntry = { via: 'input', capture: true, source: 'camera' };
const picker: PhotoEntry = { via: 'input', capture: false, source: 'upload' };

// The iPhone / iPad app.
check('REGRESSION ios app: the tile opens the camera through the form input', photoEntryFor('shoot', ctx('ios')), liveShot);
check('REGRESSION ios app: "Upload a photo" opens the form input', photoEntryFor('upload', ctx('ios')), picker);
check('ios app: a seller who must shoot live still can', photoEntryFor('shoot', ctx('ios', { canUpload: false })), liveShot);
check('ios app: a seller who must shoot live cannot upload', photoEntryFor('upload', ctx('ios', { canUpload: false })), { via: 'refused', reason: 'live-shot' });
check('ios app: an earlier plugin failure changes nothing', photoEntryFor('shoot', ctx('ios', { pluginFailed: true })), liveShot);

// A phone browser (Safari, Chrome): the form input, inside the tap.
check('phone browser: the tile opens the camera through the form input', photoEntryFor('shoot', ctx('web')), liveShot);
check('phone browser: "Upload a photo" opens the form input', photoEntryFor('upload', ctx('web')), picker);
check('phone browser: a seller who must shoot live cannot upload', photoEntryFor('upload', ctx('web', { canUpload: false })), { via: 'refused', reason: 'live-shot' });

// A computer: its tile is the picker, recorded as an upload.
check('computer: the tile is the file picker', photoEntryFor('shoot', ctx('web', { isComputer: true })), picker);
check('computer: a seller who must shoot live is sent to a phone', photoEntryFor('shoot', ctx('web', { isComputer: true, canUpload: false })), { via: 'refused', reason: 'live-shot-needs-phone' });

// The Android app: the plugin, until it fails once.
check('android app: the tile shoots through the plugin', photoEntryFor('shoot', ctx('android')), { via: 'plugin', source: 'camera' });
check('android app: "Upload a photo" picks through the plugin', photoEntryFor('upload', ctx('android')), { via: 'plugin', source: 'upload' });
check('android app: a seller who must shoot live cannot upload', photoEntryFor('upload', ctx('android', { canUpload: false })), { via: 'refused', reason: 'live-shot' });
check('android app after a plugin failure: the tile is the picker, as an upload', photoEntryFor('shoot', ctx('android', { pluginFailed: true })), picker);
check('android app after a plugin failure: "Upload a photo" is the picker', photoEntryFor('upload', ctx('android', { pluginFailed: true })), picker);
check(
    'android app after a plugin failure: a required live shot is not swapped for a saved picture',
    photoEntryFor('shoot', ctx('android', { pluginFailed: true, canUpload: false })),
    { via: 'refused', reason: 'camera-unavailable' },
);

// No device is ever left with no way in while uploads are allowed, and nothing
// but the Android app is ever sent to the plugin.
const before = failures;
for (const platform of ['ios', 'android', 'web'] as PhotoPlatform[]) {
    for (const isComputer of [false, true]) {
        for (const pluginFailed of [false, true]) {
            for (const action of ['shoot', 'upload'] as const) {
                const entry = photoEntryFor(action, ctx(platform, { isComputer, pluginFailed }));
                const label = `${platform}${isComputer ? ' computer' : ''}${pluginFailed ? ' (plugin failed)' : ''} ${action}`;
                if (entry.via === 'refused') {
                    failures++;
                    console.log(`FAIL ${label}: refused while uploads are allowed`);
                } else if (entry.via === 'plugin' && platform !== 'android') {
                    failures++;
                    console.log(`FAIL ${label}: sent to the camera plugin outside the Android app`);
                } else if (entry.via === 'input' && entry.capture !== (entry.source === 'camera')) {
                    failures++;
                    console.log(`FAIL ${label}: "camera" must mean the capture input and nothing else`);
                }
            }
        }
    }
}
if (failures === before) console.log('ok   every device has a way in, and only the Android app uses the plugin');

if (failures) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
}
console.log('\nall listing photo entry checks passed');
