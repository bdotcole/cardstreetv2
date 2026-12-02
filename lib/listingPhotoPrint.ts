/**
 * The fingerprint that tells a COPIED listing photo from an honest one.
 *
 * Allowing sellers to upload a file (lib/listingPhotoPolicy.ts) opens the door
 * the camera-only rule was shutting: listing a card you do not hold with a
 * picture saved from the catalog or from another shop. So an uploaded file is
 * compared with the catalog image of that card and with every other seller's
 * photo of it, and refused when it is the same picture.
 *
 * The print is the photo flattened onto white, greyscaled and squeezed to
 * 48 x 64: 3,072 bytes. Two prints are compared by their mean absolute
 * difference in grey levels (0 to 255). Measured on live listing photos,
 * 2026-12-02 (scripts/calibrate-photo-prints.mjs):
 *
 *   a copy, re-encoded as JPEG, shrunk to as little as 35%   0.05 to 3.7
 *   two sellers' own photos of the same card (40 pairs)      36 to 98
 *   a seller's photo against the catalog image (40 pairs)    30 to 129
 *
 * COPY_MAX_MAD sits in that gap, close to the copies. NOT measured: a flatbed
 * scan cropped to the card's edge against the catalog image, which is the pair
 * most likely to sit low (there were no scans to measure). If honest scans start
 * being refused, read the Sentry warnings this check sends and raise nothing
 * without re-running the script.
 *
 * Why not the scanner's 64-bit dHash (lib/phash.ts): that one is built to say
 * "these are the SAME CARD", so two honest photos of one card land within a few
 * bits of each other by design. This has to say "these are the same FILE".
 *
 * Server only (sharp). Never import from a client component.
 */

import sharp from 'sharp';

export const PRINT_W = 48;
export const PRINT_H = 64;
export const PRINT_BYTES = PRINT_W * PRINT_H;

/** At or under this mean difference, two prints are the same picture. */
export const COPY_MAX_MAD = 6;

/**
 * Two passes on purpose. The catalog images are WebP with transparent corners,
 * and greyscaling + resizing one in a single pass, alpha still attached, moved
 * the whole print 4 to 9 grey levels away from a flattened copy of the same
 * file, which is the size of the gap this check relies on.
 */
export async function computePhotoPrint(image: Buffer): Promise<Buffer> {
  const flat = await sharp(image)
    .rotate()
    .flatten({ background: '#ffffff' })
    .toColourspace('srgb')
    .png()
    .toBuffer();
  return sharp(flat).greyscale().resize(PRINT_W, PRINT_H, { fit: 'fill' }).raw().toBuffer();
}

/** Mean absolute difference in grey levels; Infinity for prints that cannot be compared. */
export function printDistance(a: Buffer | Uint8Array | null | undefined, b: Buffer | Uint8Array | null | undefined): number {
  if (!a || !b || a.length !== PRINT_BYTES || b.length !== PRINT_BYTES) return Infinity;
  let sum = 0;
  for (let i = 0; i < PRINT_BYTES; i++) sum += Math.abs(a[i] - b[i]);
  return sum / PRINT_BYTES;
}

export function isCopy(a: Buffer | Uint8Array | null | undefined, b: Buffer | Uint8Array | null | undefined): boolean {
  return printDistance(a, b) <= COPY_MAX_MAD;
}

/** PostgREST takes and returns bytea as `\x<hex>`. */
export function printToBytea(print: Buffer): string {
  return '\\x' + print.toString('hex');
}

export function byteaToPrint(value: unknown): Buffer | null {
  if (typeof value !== 'string') return null;
  const hex = value.startsWith('\\x') ? value.slice(2) : value;
  if (hex.length !== PRINT_BYTES * 2 || /[^0-9a-f]/i.test(hex)) return null;
  return Buffer.from(hex, 'hex');
}

/**
 * Downloads an image that lives in OUR storage and nowhere else. The URL comes
 * from a client, so it is pinned to the project's own host and a public bucket
 * path: this must never become a way to make the server fetch an address of the
 * caller's choosing.
 */
export async function fetchOwnStorageImage(url: string, buckets: string[]): Promise<Buffer | null> {
  const base = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  if (!base) return null;
  let parsed: URL;
  let origin: URL;
  try {
    parsed = new URL(url);
    origin = new URL(base);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.host !== origin.host) return null;
  const allowed = buckets.some((b) => parsed.pathname.startsWith(`/storage/v1/object/public/${b}/`));
  if (!allowed) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(parsed.toString(), { signal: controller.signal, redirect: 'error' });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    // A listing photo is a JPEG of at most 2048px; anything far beyond that is not one.
    if (buf.length === 0 || buf.length > 15 * 1024 * 1024) return null;
    return buf;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
