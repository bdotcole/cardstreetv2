// Measures the listing-photo copy check (lib/listingPhotoPrint.ts) on real photos.
//
// The check must tell a COPIED file (someone else's listing photo or the catalog
// image, saved and uploaded again) from an HONEST second photo of the same card.
// Run this before changing PRINT_W / PRINT_H / COPY_MAX_MAD: it prints how far
// apart each kind of pair sits, and the threshold has to fall in the gap.
//
//   node scripts/calibrate-photo-prints.mjs <pairs.json>
//
// pairs.json: { cross_seller: [{a_url,b_url}], same_seller: [{a_url,b_url}],
//               vs_catalog: [{photo_url,catalog_url}] }, public image URLs only
// (the read-only query that builds it is in the 2026-12-02 notes in CLAUDE.md).
// Reads public URLs and writes nothing.

import fs from 'node:fs';
import sharp from 'sharp';

const PRINT_W = 48;
const PRINT_H = 64;

async function fetchBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

// Keep in step with lib/listingPhotoPrint.ts:computePhotoPrint. Two passes on
// purpose: the catalog images are WebP with transparent corners, and resizing
// one with its alpha still attached shifted the whole print by 4 to 9 grey
// levels against a flattened copy of the same file.
async function print(buf, w = PRINT_W, h = PRINT_H) {
  const flat = await sharp(buf).rotate().flatten({ background: '#ffffff' }).toColourspace('srgb').png().toBuffer();
  return sharp(flat).greyscale().resize(w, h, { fit: 'fill' }).raw().toBuffer();
}

function mad(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

// What a thief's upload goes through: saved, maybe shrunk by a chat app, then
// re-encoded as JPEG by the listing form.
async function reencode(buf, scale, quality) {
  const meta = await sharp(buf).metadata();
  const width = Math.max(64, Math.round((meta.width || 800) * scale));
  // A browser canvas paints transparency black before it encodes a JPEG.
  return sharp(buf).rotate().flatten({ background: '#000000' }).resize({ width }).jpeg({ quality }).toBuffer();
}

function summarize(label, values) {
  if (!values.length) { console.log(`${label}: no pairs`); return; }
  const s = [...values].sort((x, y) => x - y);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  console.log(
    `${label.padEnd(34)} n=${String(s.length).padStart(3)}  min=${s[0].toFixed(2)}  p05=${q(0.05).toFixed(2)}  p25=${q(0.25).toFixed(2)}  median=${q(0.5).toFixed(2)}  p95=${q(0.95).toFixed(2)}  max=${s[s.length - 1].toFixed(2)}`,
  );
}

async function pool(items, size, fn) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (i < items.length) {
      const item = items[i++];
      try { out.push(await fn(item)); } catch (e) { console.warn('skip:', String(e.message || e).slice(0, 120)); }
    }
  }));
  return out.filter((v) => v != null);
}

const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));

const cross = await pool(input.cross_seller || [], 6, async (p) => {
  const [a, b] = await Promise.all([fetchBuffer(p.a_url), fetchBuffer(p.b_url)]);
  return mad(await print(a), await print(b));
});
summarize('two sellers, same card', cross);

const same = await pool(input.same_seller || [], 6, async (p) => {
  const [a, b] = await Promise.all([fetchBuffer(p.a_url), fetchBuffer(p.b_url)]);
  return mad(await print(a), await print(b));
});
summarize('one seller, same card, two files', same);

const catalogPairs = await pool(input.vs_catalog || [], 6, async (p) => {
  const [photo, catalog] = await Promise.all([fetchBuffer(p.photo_url), fetchBuffer(p.catalog_url)]);
  const photoPrint = await print(photo);
  const catalogPrint = await print(catalog);
  const copies = [];
  // Copies of a listing photo and of the catalog image, three ways each.
  for (const [scale, quality] of [[1, 82], [0.6, 80], [0.35, 70]]) {
    copies.push({ kind: `photo copy x${scale} q${quality}`, value: mad(photoPrint, await print(await reencode(photo, scale, quality))) });
    copies.push({ kind: `catalog copy x${scale} q${quality}`, value: mad(catalogPrint, await print(await reencode(catalog, scale, quality))) });
  }
  return { honest: mad(photoPrint, catalogPrint), copies };
});
summarize('seller photo vs catalog image', catalogPairs.map((r) => r.honest));
const kinds = new Map();
for (const r of catalogPairs) for (const c of r.copies) kinds.set(c.kind, [...(kinds.get(c.kind) || []), c.value]);
for (const [kind, values] of kinds) summarize(kind, values);
