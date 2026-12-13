import React, { useState, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Card, CardCondition } from '@/types';
import { createClient } from '@/lib/supabase/client';
import { calculateRecommendedPrice } from '@/lib/utils/priceCalculator';
import { useTranslation } from '@/lib/hooks/useTranslation';
import { usePremium } from '@/lib/hooks/usePremium';
import { minListingPriceThb } from '@/lib/pricingFloors';
import { clampRecommendation, evaluatePrice, isUsableMarketValue } from '@/lib/listingPriceGuidance';
import * as Sentry from '@sentry/nextjs';
import {
  LIVE_SHOT_REQUIRED_FROM_THB,
  PHOTOS_REQUIRED_FROM_THB,
  UPLOADS_UNLOCK_AT_DELIVERED_SALES,
  catalogArtAllowed,
  uploadAllowed,
  type ListingPhotoSource,
} from '@/lib/listingPhotoPolicy';
import { UnsupportedPhotoError, normalizeListingPhoto } from '@/lib/listingPhoto';
import { photoEntryFor, type PhotoEntry, type PhotoPlatform } from '@/lib/listingPhotoEntry';
import { marketplaceService } from '@/services/marketplaceService';
import { Camera, CameraResultType, CameraSource } from '@capacitor/camera';
import { Capacitor } from '@capacitor/core';
import CustomSelect from './CustomSelect';
import SellerInfoModal from './SellerInfoModal';
import { getThumbnailUrl } from '@/lib/imageUtils';
import { LISTING_GRADING_COMPANIES } from '@/lib/listingDisplay';
import { useBetaFeatures } from '@/lib/hooks/useBetaFeatures';
import { AUCTION_DURATION_HOURS, thbToSatang } from '@/lib/auctionRules';

// Shown once per device the first time the listing form opens, so a new seller
// understands the fees and that they pay Flash for shipping at pickup.
const SELLER_INFO_ACK_KEY = 'cs_seller_info_ack_v1';

// The test middleware.ts:isDesktopClient applies. A computer has no camera this
// form can drive, so there its photo tile opens the file picker.
const PHONE_UA_RE = /Android|iPhone|iPod|iPad|Mobile|Mobi/i;

type PhotoStage = 'capture' | 'read' | 'pick' | 'prepare';

// Photo failures were only console.warn'ed, so two sellers could report "the
// photo I take does not attach" (2026-11-08, 2026-12-02) with nothing on our
// side to look at. Every failure now says which step broke and on what.
function reportPhotoFailure(stage: PhotoStage, error: unknown, extra: Record<string, unknown> = {}) {
  try {
    Sentry.captureException(error instanceof Error ? error : new Error(String((error as any)?.message ?? error ?? 'photo failure')), {
      level: 'warning',
      tags: {
        area: 'listing-photo',
        stage,
        platform: Capacitor.isNativePlatform() ? Capacitor.getPlatform() : 'web',
      },
      extra,
    });
  } catch {
    /* reporting must never break the form */
  }
}

/** 'copy' only on the server's explicit refusal; any fault of ours keeps the photo. */
async function checkPhotoIsOwn(cardId: string, side: 'front' | 'back', url: string, source: ListingPhotoSource): Promise<'ok' | 'copy'> {
  try {
    const res = await fetch('/api/listings/photo-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cardId, side, url, source }),
    });
    if (res.status === 409) {
      const out = await res.json().catch(() => ({}));
      if (out?.code === 'PHOTO_COPY') return 'copy';
    }
    return 'ok';
  } catch {
    return 'ok';
  }
}

interface ListingFormProps {
  card: Card;
  initialCondition?: CardCondition;
  /** Open on the auction tab (the Auction House "Start an auction" door).
   *  Only honoured for 'auctions' grant holders; others see the fixed form. */
  initialSaleFormat?: 'fixed' | 'auction';
  onClose: () => void;
  onSuccess: (data?: any) => Promise<void> | void;
}

const ListingForm: React.FC<ListingFormProps> = ({ card, initialCondition, initialSaleFormat = 'fixed', onClose, onSuccess }) => {
  const { t, isThai } = useTranslation();
  // Admins may seed the marketplace below the standard 20-baht floor (e.g. a
  // 1-baht test/seed listing); everyone else keeps the 20 minimum. This is UX
  // only -- usePremium fails closed, so a lookup miss safely keeps the 20 floor,
  // and the server/DB independently enforce price > 0. A sub-floor sale never
  // teaches market value (lib/pricingFloors.ts).
  const { isAdmin } = usePremium();
  const minPrice = minListingPriceThb(isAdmin);
  // Sealed products list factory-sealed only: condition is locked and grading
  // doesn't apply, so both sections are hidden below.
  const isSealed = !!card.isSealed;
  const [price, setPrice] = useState<string>('');
  const [condition, setCondition] = useState<CardCondition>(
    isSealed ? CardCondition.Sealed : (initialCondition || CardCondition.NM)
  );
  const [isGraded, setIsGraded] = useState(false);
  const [gradingCompany, setGradingCompany] = useState('PSA');
  const [grade, setGrade] = useState('10');
  // OBO Best-Offer opt-in. The toggle only renders while the offers feature flag
  // is on (see the JSX below); the field is always sent so the write path is
  // consistent, and defaults false so non-OBO listings are unchanged.
  const [acceptsOffers, setAcceptsOffers] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recommendedPrice, setRecommendedPrice] = useState<number>(0);
  // Cheapest active listing for this same card, for the "lowest active listing
  // ฿Y" line. Undefined until loaded / when there are none — a seller who is
  // the first to list must not be shown a comparison to nothing.
  const [lowestActive, setLowestActive] = useState<number | undefined>(undefined);
  // Second tap for a price far above market (see OVER_MARKET_CONFIRM_RATIO).
  const [overpriceAcknowledged, setOverpriceAcknowledged] = useState(false);
  // Copies of this exact card. Creates N identical listing rows, so each can
  // sell independently (see createListing's `quantity`).
  const [quantity, setQuantity] = useState(1);
  const [useCatalogArt, setUseCatalogArt] = useState(false);

  // ── Auction mode (beta, GRANT_ONLY 'auctions') ──
  // Visible only to granted accounts; the fixed-price flow is untouched for
  // everyone else. In auction mode this form posts directly to /api/auctions
  // (photos still uploaded the same way, and always required — the winning
  // price is unknown up front, so catalog art can never stand in) and skips
  // the parent's listing-publish path by resolving onSuccess(null). One item
  // per auction: the copies control and the OBO toggle are hidden.
  const { hasBeta } = useBetaFeatures();
  const canAuction = hasBeta('auctions');
  const [saleFormat, setSaleFormat] = useState<'fixed' | 'auction'>(initialSaleFormat);
  const isAuction = canAuction && saleFormat === 'auction';
  const [reservePrice, setReservePrice] = useState<string>('');
  const [buyNowPrice, setBuyNowPrice] = useState<string>('');
  const [durationHours, setDurationHours] = useState<number>(72);
  React.useEffect(() => {
    if (isAuction) setUseCatalogArt(false);
  }, [isAuction]);

  // Photo states
  const [frontImageBlob, setFrontImageBlob] = useState<Blob | null>(null);
  const [frontImagePreview, setFrontImagePreview] = useState<string | null>(null);
  const [backImageBlob, setBackImageBlob] = useState<Blob | null>(null);
  const [backImagePreview, setBackImagePreview] = useState<string | null>(null);
  // Which photo is being decoded and re-encoded right now (a HEIC on Android
  // takes a couple of seconds through WASM). The tile shows a spinner and the
  // submit button waits, so the form can never be sent with half a photo.
  const [photoBusy, setPhotoBusy] = useState<'front' | 'back' | null>(null);
  // How each photo arrived: shot here, or picked as a file. Recorded with the
  // photo, and a live shot shows buyers a "Taken in the app" mark.
  const [frontSource, setFrontSource] = useState<ListingPhotoSource | null>(null);
  const [backSource, setBackSource] = useState<ListingPhotoSource | null>(null);
  // The seller's delivered sales, for the live-shot rule
  // (lib/listingPhotoPolicy.ts:uploadAllowed). null = not known: still loading,
  // or the lookup failed. Not known lets the upload through. Reading it as "no
  // record" told a seller with fifty sales to list from a phone whenever the
  // lookup failed, and the rule is a signal, not something a server enforces.
  const [deliveredSales, setDeliveredSales] = useState<number | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    fetch('/api/listings/photo-rules')
      .then((r) => (r.ok ? r.json() : null))
      .then((out) => { if (!cancelled && out && typeof out.deliveredSales === 'number') setDeliveredSales(out.deliveredSales); })
      .catch(() => { /* stays unknown */ });
    return () => { cancelled = true; };
  }, []);
  const [isComputer, setIsComputer] = useState(false);
  React.useEffect(() => {
    const ua = navigator.userAgent || '';
    // An iPad's Safari calls itself a Mac. It has a camera and no mouse: a phone
    // for this form's purposes, or its seller is told to "list from a phone"
    // while holding one.
    const isIpad = /Macintosh/i.test(ua) && (navigator.maxTouchPoints || 0) > 1;
    setIsComputer(!Capacitor.isNativePlatform() && !PHONE_UA_RE.test(ua) && !isIpad);
  }, []);

  // First-listing explainer: open it on mount unless this device already
  // acknowledged it. SSR-safe (localStorage read deferred to an effect).
  const [showSellerInfo, setShowSellerInfo] = useState(false);
  React.useEffect(() => {
    try {
      if (!localStorage.getItem(SELLER_INFO_ACK_KEY)) setShowSellerInfo(true);
    } catch {
      /* localStorage unavailable (private mode) — just skip the explainer */
    }
  }, []);

  const dismissSellerInfo = () => {
    try { localStorage.setItem(SELLER_INFO_ACK_KEY, '1'); } catch { /* ignore */ }
    setShowSellerInfo(false);
  };

  // Portal target is document.body, which only exists after mount. See the
  // note above the return for why the form is portaled at all.
  const [mounted, setMounted] = useState(false);
  React.useEffect(() => setMounted(true), []);

  const isSubmittingRef = useRef(false);
  const frontFileInputRef = useRef<HTMLInputElement>(null);
  const backFileInputRef = useRef<HTMLInputElement>(null);

  // Recalculate recommendation when inputs change
  React.useEffect(() => {
    const rec = calculateRecommendedPrice({
      basePrice: card.marketPrice,
      condition,
      isGraded,
      gradingCompany: isGraded ? gradingCompany : undefined,
      grade: isGraded ? grade : undefined
    });
    // Clamped to the public floor: a recommendation the form would then reject
    // is a bug the seller has to diagnose. Admins keep their own lower floor,
    // so only clamp when the seller is held to 20.
    setRecommendedPrice(isAdmin ? Math.round(rec) : clampRecommendation(rec));
  }, [card.marketPrice, condition, isGraded, gradingCompany, grade, isAdmin]);

  // Lowest active listing on the same card. Best-effort: a failure just hides
  // that half of the guidance rather than blocking the form.
  React.useEffect(() => {
    if (!card?.id) return;
    let cancelled = false;
    marketplaceService
      .getListingsForCard(card.id)
      .then((rows) => {
        if (cancelled) return;
        const prices = rows.map((r) => Number(r.price)).filter((p) => Number.isFinite(p) && p > 0);
        setLowestActive(prices.length ? Math.min(...prices) : undefined);
      })
      .catch(() => { /* guidance degrades to market-only */ });
    return () => { cancelled = true; };
  }, [card?.id]);

  // Any edit re-arms the confirm tap, so an acknowledged 3x price cannot be
  // silently edited up to 10x and published on the already-spent confirmation.
  const guidance = evaluatePrice(parseFloat(price), card.marketPrice, lowestActive);
  React.useEffect(() => { setOverpriceAcknowledged(false); }, [price]);

  // A graded card never qualifies, whatever the price: the slab is what the
  // buyer is paying for and the catalog image does not show it.
  const canUseCatalogArt = catalogArtAllowed(parseFloat(price), condition, isGraded);
  // Untick automatically when the seller edits past the threshold or flips
  // the graded toggle, so the option can never be silently in force for a
  // card it does not cover.
  React.useEffect(() => {
    if (!canUseCatalogArt) setUseCatalogArt(false);
  }, [canUseCatalogArt]);

  // Every photo, from the camera or a file picker, becomes a JPEG the size
  // the catalog expects before it is previewed or uploaded. The preview is
  // the very blob that will be uploaded, so what the seller sees is what the
  // buyer gets: a HEIC that the phone could show but no buyer's browser could
  // render is what put broken back photos on two listings (2026-11-07).
  const acceptPhoto = async (side: 'front' | 'back', raw: Blob, source: ListingPhotoSource) => {
    setPhotoBusy(side);
    setError(null);
    try {
      const jpeg = await normalizeListingPhoto(raw);
      const previewUrl = URL.createObjectURL(jpeg);
      const replacePreview = (previous: string | null) => {
        if (previous?.startsWith('blob:')) URL.revokeObjectURL(previous);
        return previewUrl;
      };
      if (side === 'front') {
        setFrontImageBlob(jpeg);
        setFrontImagePreview(replacePreview);
        setFrontSource(source);
      } else {
        setBackImageBlob(jpeg);
        setBackImagePreview(replacePreview);
        setBackSource(source);
      }
    } catch (e) {
      console.warn('[ListingForm] Photo could not be prepared:', e);
      reportPhotoFailure('prepare', e, { source, type: raw.type || 'unknown', bytes: raw.size, unsupported: e instanceof UnsupportedPhotoError });
      setError(t(e instanceof UnsupportedPhotoError ? 'listingPhotos.unsupportedFormat' : 'listingPhotos.processingFailed'));
    } finally {
      setPhotoBusy(null);
    }
  };

  // May a file stand in for a live shot at the price typed so far? An auction's
  // final price is unknown, so one reads as expensive.
  const canUpload = deliveredSales === null || uploadAllowed(isAuction ? Infinity : parseFloat(price), deliveredSales);
  const liveShotRuleText = (key: 'listingPhotos.liveShotRule' | 'listingPhotos.liveShotNeedsPhone') =>
    t(key)
      .replace('{sales}', String(UPLOADS_UNLOCK_AT_DELIVERED_SALES))
      .replace('{price}', LIVE_SHOT_REQUIRED_FROM_THB.toLocaleString());

  // How this device opens the camera or a picker is decided in
  // lib/listingPhotoEntry.ts: only the Android app goes through the camera
  // plugin, and the iPhone app and every browser use the hidden inputs below.
  // In the iPhone app the plugin's photo never reached this form, and from
  // 2026-11-08 to 2026-12-13 the plugin was the only way in there.
  const pluginFailedRef = useRef(false);
  // How each side's input was last opened, for its change handler to record.
  const pendingSourceRef = useRef<Record<'front' | 'back', ListingPhotoSource>>({ front: 'upload', back: 'upload' });

  const entryFor = (action: 'shoot' | 'upload'): PhotoEntry =>
    photoEntryFor(action, {
      platform: Capacitor.getPlatform() as PhotoPlatform,
      isComputer,
      canUpload,
      pluginFailed: pluginFailedRef.current,
    });

  const refusalText = (reason: Extract<PhotoEntry, { via: 'refused' }>['reason']) =>
    reason === 'camera-unavailable'
      ? t('listingPhotos.cameraFailed')
      : liveShotRuleText(reason === 'live-shot-needs-phone' ? 'listingPhotos.liveShotNeedsPhone' : 'listingPhotos.liveShotRule');

  // Must run inside the tap, with nothing awaited before it: Safari and the
  // iPhone app open a file input only for the gesture that asked for it.
  const openInput = (side: 'front' | 'back', entry: Extract<PhotoEntry, { via: 'input' }>) => {
    const input = side === 'front' ? frontFileInputRef.current : backFileInputRef.current;
    if (!input) return;
    // With `capture` a phone opens its camera and offers nothing else (the
    // live shot); without it, the photo library and files.
    if (entry.capture) input.setAttribute('capture', 'environment');
    else input.removeAttribute('capture');
    pendingSourceRef.current[side] = entry.source;
    input.click();
  };

  // A plugin fault turns the form's own picker on for the rest of this form
  // (see photoEntryFor). A refused permission is not a fault: the seller is
  // told to allow the camera, and the tile should still be the camera after.
  const notePluginFailure = (e: unknown) => {
    const message = String((e as { message?: unknown } | null | undefined)?.message ?? e ?? '');
    if (!/denied|permission/i.test(message)) pluginFailedRef.current = true;
  };

  // Reads the picture the camera plugin handed back (Android app only). Its
  // own step, with its own message: until 2026-12 a shot that was taken but
  // could not be read either vanished without a word (no webPath) or told the
  // seller to "allow the camera", which they had just used.
  const readCaptured = async (side: 'front' | 'back', image: { webPath?: string; format?: string }, source: ListingPhotoSource) => {
    let blob: Blob;
    try {
      if (!image.webPath) throw new Error('camera returned no file path');
      const response = await fetch(image.webPath);
      blob = await response.blob();
      if (!blob.size) throw new Error('camera returned an empty file');
    } catch (e) {
      pluginFailedRef.current = true;
      console.warn('[ListingForm] Captured photo could not be read:', e);
      reportPhotoFailure('read', e, { source, format: image.format || 'unknown', hasPath: !!image.webPath });
      setError(t('listingPhotos.readFailed'));
      return;
    }
    await acceptPhoto(side, blob, source);
  };

  // The photo tile: the live shot on a phone, the file picker on a computer.
  const takePhoto = async (side: 'front' | 'back') => {
    if (photoBusy) return;
    const entry = entryFor('shoot');
    if (entry.via === 'refused') { setError(refusalText(entry.reason)); return; }
    if (entry.via === 'input') { openInput(side, entry); return; }
    let image: { webPath?: string; format?: string };
    try {
      image = await Camera.getPhoto({
        quality: 80,
        allowEditing: false,
        resultType: CameraResultType.Uri,
        source: CameraSource.Camera // the camera, never the gallery: this is the live shot
      });
    } catch (e: any) {
      // A seller who backs out of the camera has changed their mind; opening a
      // picker on top of that was never wanted anywhere.
      if (/cancel/i.test(String(e?.message ?? e ?? ''))) return;
      notePluginFailure(e);
      console.warn('[ListingForm] Camera failed:', e);
      reportPhotoFailure('capture', e);
      setError(t('listingPhotos.cameraFailed'));
      return;
    }
    await readCaptured(side, image, 'camera');
  };

  // The second way in: a file (a flatbed scan, a photo taken earlier). Refused
  // only where the live-shot rule applies.
  const uploadPhoto = async (side: 'front' | 'back') => {
    if (photoBusy) return;
    const entry = entryFor('upload');
    if (entry.via === 'refused') { setError(refusalText(entry.reason)); return; }
    if (entry.via === 'input') { openInput(side, entry); return; }
    let image: { webPath?: string; format?: string };
    try {
      image = await Camera.getPhoto({
        quality: 90,
        allowEditing: false,
        resultType: CameraResultType.Uri,
        source: CameraSource.Photos,
      });
    } catch (e: any) {
      if (/cancel/i.test(String(e?.message ?? e ?? ''))) return;
      notePluginFailure(e);
      console.warn('[ListingForm] Photo picker failed:', e);
      reportPhotoFailure('pick', e);
      setError(t('listingPhotos.pickFailed'));
      return;
    }
    await readCaptured(side, image, 'upload');
  };

  const handleFilePicked = (e: React.ChangeEvent<HTMLInputElement>, side: 'front' | 'back') => {
    const file = e.target.files?.[0];
    // Clear the input so picking the same file again still fires onChange
    // (after a format error the seller may retry with the same file).
    e.target.value = '';
    if (!file) return;
    void acceptPhoto(side, file, pendingSourceRef.current[side]);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    // Sealed products need one photo of the item; the second angle is optional.
    // Raw cards still require both faces for condition assessment — UNLESS the
    // card is cheap and near-mint enough for the catalog image to stand in
    // (lib/listingPhotoPolicy.ts; never for sealed). Two photographs per
    // 40-baht common is why bulk never gets listed.
    if (!useCatalogArt && (!frontImageBlob || (!isSealed && !backImageBlob))) {
      setError(isThai
        ? (isSealed ? 'กรุณาอัปโหลดรูปถ่ายสินค้า' : 'กรุณาอัปโหลดรูปภาพด้านหน้าและด้านหลังของการ์ด')
        : (isSealed ? 'Please provide a photo of the sealed product.' : 'Please provide both front and back photos of the card.'));
      return;
    }
    // The checkbox can be left ticked while the price or condition is edited
    // past the threshold — re-check against the values being submitted, not
    // against what was true when it was ticked.
    if (useCatalogArt && !canUseCatalogArt) {
      setError(t('listingPhotos.photosRequired'));
      return;
    }
    // The live-shot rule, against the price being submitted: a file can be
    // attached while the price box is empty or low, and the price raised after.
    if (!useCatalogArt && !canUpload && ((frontImageBlob && frontSource === 'upload') || (backImageBlob && backSource === 'upload'))) {
      setError(liveShotRuleText(isComputer ? 'listingPhotos.liveShotNeedsPhone' : 'listingPhotos.liveShotRule'));
      return;
    }

    // A price far above market takes a second, deliberate tap. Not a modal:
    // the seller may have a good reason (a graded card the catalog undervalues,
    // a print the market row does not distinguish), so this must be a speed
    // bump, not a wall. Any edit to the price re-arms it.
    if (guidance.requiresConfirm && !overpriceAcknowledged) {
      setOverpriceAcknowledged(true);
      setError(t('listingPrice.confirmPrompt'));
      return;
    }

    if (isSubmittingRef.current) return;
    isSubmittingRef.current = true;

    setIsSubmitting(true);
    setError(null);

    try {
      // Defer database insertion to the parent component (page.tsx)
      // which uses marketplaceService and handles global state updates

      let front_url: string | null = null;
      let back_url: string | null = null;
      const supabase = createClient();

      // Catalog art: leave both URLs null. The listing tile already falls back
      // to card_data.images when image_front_url is absent, so nothing needs a
      // placeholder written into it — and a null keeps "this seller supplied a
      // photo" answerable later.
      if (!useCatalogArt && frontImageBlob) {
        // Upload Front Image
        const frontPath = `listings/${card.id}/${Date.now()}_front.jpg`;
        const { data: frontData, error: frontError } = await supabase.storage
          .from('listing-images')
          .upload(frontPath, frontImageBlob, { contentType: 'image/jpeg' });

        if (frontError) throw new Error("Failed to upload front image: " + frontError.message);
        front_url = supabase.storage.from('listing-images').getPublicUrl(frontData.path).data.publicUrl;
      }

      // Upload Back Image (optional for sealed products)
      if (!useCatalogArt && backImageBlob) {
        const backPath = `listings/${card.id}/${Date.now()}_back.jpg`;
        const { data: backData, error: backError } = await supabase.storage
          .from('listing-images')
          .upload(backPath, backImageBlob, { contentType: 'image/jpeg' });

        if (backError) throw new Error("Failed to upload back image: " + backError.message);
        back_url = supabase.storage.from('listing-images').getPublicUrl(backData.path).data.publicUrl;
      }

      // Each photo is checked against the catalog image and every other shop's
      // photo of this card before anything is listed, and its source recorded
      // (POST /api/listings/photo-check). A copy stops here. Its files stay in
      // the bucket, on no listing: a seller's session cannot delete from
      // listing-images (20261130_listings_client_write_lock.sql), which is
      // what keeps the photos of a sold listing where the order reads them.
      const uploaded: Array<{ side: 'front' | 'back'; url: string; source: ListingPhotoSource }> = [];
      if (front_url) uploaded.push({ side: 'front', url: front_url, source: frontSource ?? 'upload' });
      if (back_url) uploaded.push({ side: 'back', url: back_url, source: backSource ?? 'upload' });
      if (uploaded.length) {
        const verdicts = await Promise.all(uploaded.map((u) => checkPhotoIsOwn(card.id, u.side, u.url, u.source)));
        if (verdicts.includes('copy')) {
          throw new Error(t('listingPhotos.copyRefused'));
        }
      }

      if (isAuction) {
        // Auction mode: this form owns the create call. Amounts go up as
        // integer satang; the server validates ladder/duration rules.
        const res = await fetch('/api/auctions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            card_id: card.id,
            card_data: card,
            condition,
            is_graded: isGraded,
            grading_company: isGraded ? gradingCompany : null,
            grade: isGraded ? parseFloat(grade) : null,
            image_front_url: front_url,
            image_back_url: back_url,
            starting_price_satang: thbToSatang(parseFloat(price)),
            reserve_price_satang: reservePrice ? thbToSatang(parseFloat(reservePrice)) : null,
            buy_now_price_satang: buyNowPrice ? thbToSatang(parseFloat(buyNowPrice)) : null,
            duration_hours: durationHours,
          }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(out?.error || (isThai ? 'สร้างการประมูลไม่สำเร็จ' : 'Failed to start the auction'));
        }
        // null = nothing for the parent to publish; it still resets its view.
        await onSuccess(null);
        onClose();
        return;
      }

      const listingData = {
        card_id: card.id,
        quantity,
        price: parseFloat(price),
        condition,
        is_graded: isGraded,
        grading_company: isGraded ? gradingCompany : null,
        grade: isGraded ? parseFloat(grade) : null,
        image_front_url: front_url,
        image_back_url: back_url,
        accepts_offers: acceptsOffers
      };

      await onSuccess(listingData);
      onClose();
    } catch (err: any) {
      setError(err.message);
      setIsSubmitting(false);
      isSubmittingRef.current = false;
    }
  };

  if (!mounted) return null;

  // Portaled to document.body. The mobile shell's <main> is its own stacking
  // context (z-10) with the bottom tab bar as a z-40 sibling, so a modal
  // rendered in place always paints beneath the tab bar no matter its own
  // z-index; the old pb-40 on the scroll body only papered over that. The
  // portal escapes the shell's safe-area padding, so the insets are
  // re-applied here. Same trap as AuthModal (fdc92af) and SellerInfoModal.
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{
        paddingTop: 'max(1rem, env(safe-area-inset-top, 0px))',
        paddingBottom: 'max(1rem, env(safe-area-inset-bottom, 0px))',
      }}
    >
      <SellerInfoModal isOpen={showSellerInfo} onClose={dismissSellerInfo} />
      {/* A tap on the dimmed margin closes an untouched form. Once a photo
          has been attached it does nothing: the margin is 16px wide on a phone,
          a stray thumb closed the form, and both photos had to be shot again
          (2026-11 audit). The X still closes. */}
      <div
        className="absolute inset-0 bg-black/80 backdrop-blur-sm"
        onClick={() => { if (!frontImageBlob && !backImageBlob && !isSubmitting) onClose(); }}
      ></div>

      {/* dvh, not vh: on mobile browsers 100vh is the URL-bar-hidden height.
          The header never shrinks; only the body scrolls, capped to the panel. */}
      <div className="relative w-full max-w-md max-h-[90dvh] flex flex-col bg-slate-900 border border-white/10 rounded-2xl shadow-2xl overflow-hidden animate-slideUp">
        {/* Header */}
        <div className="bg-brand-darker/50 p-4 border-b border-white/5 flex justify-between items-center flex-shrink-0">
          <h3 className="text-white font-black italic skew-x-[-5deg] text-lg uppercase">{isThai ? 'รายการขาย' : 'List for Sale'}</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={isThai ? 'ปิด' : 'Close'}
            className="w-10 h-10 -mr-2 flex items-center justify-center rounded-full text-slate-400 hover:text-white hover:bg-white/5 transition-colors"
          >
            <i className="fa-solid fa-xmark text-lg"></i>
          </button>
        </div>

        <div className="p-6 pb-8 overflow-y-auto overscroll-contain min-h-0">
          {/* Card Preview */}
          <div className="flex gap-4 mb-6">
            <div className="w-20 h-28 bg-brand-darker rounded-lg border border-white/10 overflow-hidden flex-shrink-0">
              <img src={getThumbnailUrl(card.images?.small || card.imageUrl)} alt={card.name} decoding="async" className={`w-full h-full ${isSealed ? 'object-contain' : 'object-cover'}`} />
            </div>
            <div className="min-w-0 flex-1">
              <h4 className="text-white font-bold truncate">{card.name}</h4>
              <p className="text-xs text-slate-400">{isSealed ? card.set : `${card.set} #${card.number}`}</p>
              <div className="mt-2 text-xs text-brand-green font-bold bg-brand-green/10 inline-block px-2 py-1 rounded">
                {isThai ? 'ตลาด' : 'Market'}: ฿{card.marketPrice?.toLocaleString() || '-'}
              </div>
            </div>
          </div>

          <form onSubmit={handleSubmit} className="space-y-5">
            {/* Sale format — granted 'auctions' accounts only */}
            {canAuction && (
              <div>
                <label className="block text-xs font-bold text-slate-400 uppercase mb-1.5">{isThai ? 'รูปแบบการขาย' : 'Sale format'}</label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setSaleFormat('fixed')}
                    className={`h-10 rounded-lg text-xs font-bold border transition-all ${!isAuction
                      ? 'bg-brand-cyan text-brand-darker border-brand-cyan'
                      : 'bg-white/5 text-slate-400 border-white/5 hover:border-white/20'}`}
                  >
                    <i className="fa-solid fa-tag mr-1.5"></i>{isThai ? 'ราคาตายตัว' : 'Fixed price'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSaleFormat('auction')}
                    className={`h-10 rounded-lg text-xs font-bold border transition-all ${isAuction
                      ? 'bg-amber-400 text-brand-darker border-amber-400'
                      : 'bg-white/5 text-slate-400 border-white/5 hover:border-white/20'}`}
                  >
                    <i className="fa-solid fa-gavel mr-1.5"></i>{isThai ? 'ประมูล' : 'Auction'}
                  </button>
                </div>
              </div>
            )}

            {/* Price Input */}
            <div>
              <div className="flex justify-between items-end mb-1.5">
                <label className="text-xs font-bold text-slate-400 uppercase">
                  {isAuction ? (isThai ? 'ราคาเริ่มต้น' : 'Starting price') : (isThai ? 'ราคาขาย' : 'Asking Price')} (THB)
                </label>
                {recommendedPrice > 0 && (
                  <button
                    type="button"
                    onClick={() => setPrice(recommendedPrice.toString())}
                    className={`text-[10px] text-brand-cyan hover:text-white font-bold transition-colors ${isThai ? '' : 'uppercase'}`}
                  >
                    {t('listingPrice.useRecommended')}: ฿{recommendedPrice.toLocaleString()}
                  </button>
                )}
              </div>
              <div className="relative">
                <span className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-500 font-bold">฿</span>
                <input
                  type="number"
                  required
                  min={minPrice}
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                  className={`w-full h-12 bg-white/5 border rounded-xl pl-8 pr-4 text-white font-bold outline-none transition-colors placeholder-slate-600 ${
                    guidance.warn ? 'border-amber-400/60 focus:border-amber-400' : 'border-white/10 focus:border-brand-cyan'
                  }`}
                  placeholder={recommendedPrice > 0 ? `${t('listingPrice.useRecommended')}: ${recommendedPrice.toLocaleString()}` : '0.00'}
                />
              </div>
              {/* Buyers pay this number and nothing more: checkout adds no
                  shipping line, so shipping has to be inside the price. */}
              <p className="mt-1.5 text-[11px] text-slate-500 leading-snug">{t('listingPrice.includeShipping')}</p>

              {/* Price guidance. Silent when the catalog's market value is the
                  10-baht placeholder daily-market-update writes for a card it
                  has no real price for (52% of Thai rows) — comparing against
                  that would be confidently wrong and would push a correct
                  price down. isUsableMarketValue is the gate. */}
              {(isUsableMarketValue(card.marketPrice) || guidance.lowestActive !== undefined) && (
                <div className="mt-2 space-y-1">
                  {guidance.percentFromMarket !== undefined && (
                    <p className={`text-[11px] font-bold ${guidance.warn ? 'text-amber-400' : guidance.verdict === 'under' ? 'text-brand-green' : 'text-slate-400'}`}>
                      {Math.abs(guidance.percentFromMarket) < 3
                        ? t('listingPrice.atMarket')
                        : `${Math.abs(guidance.percentFromMarket)}% ${guidance.percentFromMarket > 0 ? t('listingPrice.aboveMarket') : t('listingPrice.belowMarket')}`}
                    </p>
                  )}
                  {guidance.lowestActive !== undefined && (
                    <p className="text-[11px] text-slate-500">
                      {t('listingPrice.lowestActive')}: ฿{guidance.lowestActive.toLocaleString()}
                    </p>
                  )}
                  {guidance.warn && (
                    <p className="text-[11px] text-amber-400/80 leading-snug">{t('listingPrice.highWarning')}</p>
                  )}
                </div>
              )}
            </div>

            {/* Auction-only pricing + duration */}
            {isAuction && (
              <div className="space-y-4 bg-amber-400/5 border border-amber-400/20 rounded-xl p-4 animate-fadeIn">
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-bold text-slate-400 uppercase mb-1.5">
                      {isThai ? 'ราคาขั้นต่ำ (ไม่บังคับ)' : 'Reserve (optional)'}
                    </label>
                    <div className="relative">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 font-bold text-sm">฿</span>
                      <input
                        type="number"
                        min="0"
                        value={reservePrice}
                        onChange={(e) => setReservePrice(e.target.value)}
                        className="w-full h-11 bg-white/5 border border-white/10 rounded-xl pl-7 pr-2 text-white font-bold focus:border-amber-400 outline-none placeholder-slate-600 text-sm"
                        placeholder="—"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-400 uppercase mb-1.5">
                      {isThai ? 'ซื้อเลย (ไม่บังคับ)' : 'Buy It Now (optional)'}
                    </label>
                    <div className="relative">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 font-bold text-sm">฿</span>
                      <input
                        type="number"
                        min="0"
                        value={buyNowPrice}
                        onChange={(e) => setBuyNowPrice(e.target.value)}
                        className="w-full h-11 bg-white/5 border border-white/10 rounded-xl pl-7 pr-2 text-white font-bold focus:border-amber-400 outline-none placeholder-slate-600 text-sm"
                        placeholder="—"
                      />
                    </div>
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-400 uppercase mb-1.5">{isThai ? 'ระยะเวลา' : 'Duration'}</label>
                  <div className="grid grid-cols-4 gap-2">
                    {AUCTION_DURATION_HOURS.map((h) => (
                      <button
                        key={h}
                        type="button"
                        onClick={() => setDurationHours(h)}
                        className={`h-10 rounded-lg text-xs font-bold border transition-all ${durationHours === h
                          ? 'bg-amber-400 text-brand-darker border-amber-400'
                          : 'bg-white/5 text-slate-400 border-white/5 hover:border-white/20'}`}
                      >
                        {h / 24}{isThai ? ' วัน' : 'd'}
                      </button>
                    ))}
                  </div>
                </div>
                <p className="text-[10px] text-slate-500">
                  {isThai
                    ? 'ระบบจะบิดแทนผู้ซื้อแบบอัตโนมัติ การบิดใน 2 นาทีสุดท้ายจะต่อเวลาอีก 2 นาที ผู้ชนะต้องชำระภายใน 24 ชั่วโมง'
                    : 'Bidders set a max and the system bids for them. Bids in the final 2 minutes extend the auction 2 minutes. The winner pays within 24 hours.'}
                </p>
              </div>
            )}

            {/* Copies. One listing row per copy — see createListing's quantity.
                An auction is always a single item. */}
            {!isAuction && (
            <div>
              <label className="block text-xs font-bold text-slate-400 uppercase mb-1.5">{t('listingPhotos.quantity')}</label>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                  disabled={quantity <= 1}
                  className="w-10 h-10 rounded-xl bg-white/5 border border-white/10 text-white font-black disabled:opacity-30 active:scale-95 transition-all"
                >
                  −
                </button>
                <span className="w-12 text-center text-white font-black tabular-nums text-lg">{quantity}</span>
                <button
                  type="button"
                  onClick={() => setQuantity((q) => Math.min(20, q + 1))}
                  disabled={quantity >= 20}
                  className="w-10 h-10 rounded-xl bg-white/5 border border-white/10 text-white font-black disabled:opacity-30 active:scale-95 transition-all"
                >
                  +
                </button>
                {quantity > 1 && (
                  <span className="text-[11px] text-slate-500 leading-snug flex-1">{t('listingPhotos.quantityHint')}</span>
                )}
              </div>
            </div>
            )}

            {/* Condition — sealed products are factory sealed by definition */}
            {isSealed ? (
              <div>
                <label className="block text-xs font-bold text-slate-400 uppercase mb-1.5">{isThai ? 'สภาพสินค้า' : 'Condition'}</label>
                <div className="h-10 rounded-lg text-xs font-bold border bg-brand-cyan/10 text-brand-cyan border-brand-cyan/30 flex items-center justify-center gap-2">
                  <i className="fa-solid fa-box"></i>
                  {isThai ? 'ซีล (ยังไม่แกะ)' : 'Factory Sealed'}
                </div>
              </div>
            ) : (
              <div>
                <label className="block text-xs font-bold text-slate-400 uppercase mb-1.5">{isThai ? 'สภาพการ์ด' : 'Condition'}</label>
                <div className="grid grid-cols-3 gap-2">
                  {Object.entries(CardCondition).filter(([, cond]) => cond !== CardCondition.Sealed).map(([abbr, cond]) => (
                    <button
                      key={cond}
                      type="button"
                      onClick={() => setCondition(cond)}
                      className={`h-10 rounded-lg text-xs font-bold border transition-all ${condition === cond
                        ? 'bg-brand-cyan text-brand-darker border-brand-cyan'
                        : 'bg-white/5 text-slate-400 border-white/5 hover:border-white/20'
                        }`}
                    >
                      {abbr}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Grading Toggle — not applicable to sealed products */}
            {!isSealed && (
            <div className="flex items-center gap-3 py-2">
              <button
                type="button"
                onClick={() => setIsGraded(!isGraded)}
                className={`w-12 h-6 rounded-full p-1 transition-colors ${isGraded ? 'bg-brand-cyan' : 'bg-slate-700'}`}
              >
                <div className={`w-4 h-4 bg-white rounded-full shadow-md transform transition-transform ${isGraded ? 'translate-x-6' : 'translate-x-0'}`}></div>
              </button>
              <span className="text-sm font-bold text-white">{isThai ? 'การ์ดใบนี้ได้รับการเกรดอย่างเป็นทางการ' : 'This card is professionally graded'}</span>
            </div>
            )}

            {!isSealed && isGraded && (
              <div className="grid grid-cols-2 gap-4 bg-white/5 p-4 rounded-xl border border-white/5 animate-fadeIn">
                <div>
                  <label className="block text-xs font-bold text-slate-400 uppercase mb-1.5">Company</label>
                  <CustomSelect
                    ariaLabel="Company"
                    value={gradingCompany}
                    onChange={setGradingCompany}
                    options={LISTING_GRADING_COMPANIES.map((company) => ({ value: company, label: company }))}
                    triggerClassName="w-full h-10 bg-brand-darker border border-white/10 rounded-lg px-3 text-white text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-400 uppercase mb-1.5">Grade</label>
                  <input
                    type="number"
                    value={grade}
                    onChange={(e) => setGrade(e.target.value)}
                    className="w-full h-10 bg-brand-darker border border-white/10 rounded-lg px-3 text-white text-sm"
                    max="10"
                    min="1"
                    step="0.5"
                  />
                </div>
                <p className="col-span-2 text-[11px] text-slate-400 leading-snug">
                  {isThai
                    ? 'การ์ดเกรดต้องถ่ายรูปเคสจริงทั้งด้านหน้าและด้านหลัง ให้เห็นฉลากและหมายเลขใบรับรองชัดเจน ใช้รูปจากแคตตาล็อกไม่ได้'
                    : 'Photograph the slab itself, front and back, with the label and cert number readable. The catalog image cannot stand in for a graded card.'}
                </p>
              </div>
            )}

            {/* Accept offers (OBO) toggle — only while the offers feature is live */}
            {!isAuction && process.env.NEXT_PUBLIC_ENABLE_OFFERS === '1' && (
              <div className="flex items-center gap-3 py-2">
                <button
                  type="button"
                  onClick={() => setAcceptsOffers(!acceptsOffers)}
                  className={`w-12 h-6 rounded-full p-1 transition-colors ${acceptsOffers ? 'bg-brand-cyan' : 'bg-slate-700'}`}
                >
                  <div className={`w-4 h-4 bg-white rounded-full shadow-md transform transition-transform ${acceptsOffers ? 'translate-x-6' : 'translate-x-0'}`}></div>
                </button>
                <span className="text-sm font-bold text-white">
                  {isThai ? 'รับข้อเสนอราคา (ต่อรองได้)' : 'Accept offers (OBO)'}
                </span>
              </div>
            )}

            {/* Photos. Required, except for cheap raw near-mint singles where
                the catalog image may stand in — see lib/listingPhotoPolicy.ts. */}
            <div>
              <label className="block text-xs font-bold text-slate-400 uppercase mb-2">
                {useCatalogArt
                  ? (isThai ? 'รูปการ์ด' : 'Card photo')
                  : (isThai ? 'รูปถ่ายจริง (บังคับ)' : (isSealed ? 'Real Photo (Required)' : 'Real Photos (Required)'))}
              </label>

              {/* Only offered once the price and condition actually qualify, so
                  the checkbox never appears next to a card it cannot cover. */}
              {canUseCatalogArt && !isAuction && (
                <label className="flex items-start gap-3 rounded-xl border border-white/10 bg-white/[0.03] px-4 py-3 mb-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={useCatalogArt}
                    onChange={(e) => setUseCatalogArt(e.target.checked)}
                    className="mt-0.5 w-4 h-4 accent-brand-cyan"
                  />
                  <span className="min-w-0">
                    <span className="block text-sm font-bold text-white">{t('listingPhotos.useCatalogArt')}</span>
                    <span className="block text-[11px] text-slate-500 mt-0.5 leading-snug">{t('listingPhotos.useCatalogArtHint')}</span>
                  </span>
                </label>
              )}

              {useCatalogArt ? (
                <div className="flex items-center gap-3 rounded-xl border border-white/10 bg-white/[0.03] p-3">
                  <img
                    src={getThumbnailUrl(card.images?.small || card.imageUrl)}
                    alt={card.name}
                    className={`w-14 h-20 rounded-lg ${isSealed ? 'object-contain' : 'object-cover'}`}
                  />
                  <p className="text-[11px] text-slate-400 leading-snug">
                    {isThai
                      ? `ใช้รูปแคตตาล็อกได้เพราะราคาต่ำกว่า ฿${PHOTOS_REQUIRED_FROM_THB} และสภาพ NM`
                      : `Catalog image is allowed here: near-mint and under ฿${PHOTOS_REQUIRED_FROM_THB}.`}
                  </p>
                </div>
              ) : (
              <div className="flex gap-4">
                {/* Front Photo */}
                <div className="flex-1">
                  <input 
                    type="file" 
                    accept="image/*" 
                    ref={frontFileInputRef} 
                    className="hidden" 
                    onChange={(e) => handleFilePicked(e, 'front')}
                  />
                  <div 
                    onClick={() => takePhoto('front')}
                    className="w-full aspect-[3/4] rounded-xl border-2 border-dashed border-white/20 bg-white/5 flex flex-col items-center justify-center cursor-pointer hover:border-brand-cyan hover:bg-white/10 transition-colors overflow-hidden group relative"
                  >
                    {photoBusy === 'front' ? (
                      <div className="w-6 h-6 border-2 border-brand-cyan border-t-transparent rounded-full animate-spin"></div>
                    ) : frontImagePreview ? (
                      <>
                        <img src={frontImagePreview} className="w-full h-full object-cover" />
                        {frontSource && (
                          <span className="absolute left-1.5 bottom-1.5 rounded-md bg-black/70 px-1.5 py-0.5 text-[9px] font-bold text-white">
                            {t(frontSource === 'camera' ? 'listingPhotos.sourceCamera' : 'listingPhotos.sourceUpload')}
                          </span>
                        )}
                        <div className="absolute inset-0 bg-black/40 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                          <i className={`fa-solid ${isComputer ? 'fa-arrow-up-from-bracket' : 'fa-camera'} text-white text-xl`}></i>
                        </div>
                      </>
                    ) : (
                      <div className="text-center p-2">
                        <i className={`fa-solid ${isComputer ? 'fa-arrow-up-from-bracket' : 'fa-camera'} text-slate-400 text-2xl mb-2 group-hover:text-brand-cyan transition-colors`}></i>
                        <p className="text-[10px] text-slate-300 font-bold uppercase tracking-widest">{isSealed ? (isThai ? 'รูปสินค้า' : 'Product') : (isThai ? 'ด้านหน้า' : 'Front')}</p>
                      </div>
                    )}
                  </div>
                  {/* The tile shoots; this picks a file. A computer's tile is
                      already the picker, and the live-shot rule hides it. */}
                  {!isComputer && canUpload && (
                    <button
                      type="button"
                      onClick={() => uploadPhoto('front')}
                      disabled={photoBusy !== null}
                      className="mt-2 w-full text-center text-[11px] font-bold text-slate-400 hover:text-white disabled:opacity-40 transition-colors"
                    >
                      <i className="fa-solid fa-arrow-up-from-bracket mr-1.5"></i>{t('listingPhotos.upload')}
                    </button>
                  )}
                </div>

                {/* Back Photo */}
                <div className="flex-1">
                  <input 
                    type="file" 
                    accept="image/*" 
                    ref={backFileInputRef} 
                    className="hidden" 
                    onChange={(e) => handleFilePicked(e, 'back')}
                  />
                  <div 
                    onClick={() => takePhoto('back')}
                    className="w-full aspect-[3/4] rounded-xl border-2 border-dashed border-white/20 bg-white/5 flex flex-col items-center justify-center cursor-pointer hover:border-brand-cyan hover:bg-white/10 transition-colors overflow-hidden group relative"
                  >
                    {photoBusy === 'back' ? (
                      <div className="w-6 h-6 border-2 border-brand-cyan border-t-transparent rounded-full animate-spin"></div>
                    ) : backImagePreview ? (
                      <>
                        <img src={backImagePreview} className="w-full h-full object-cover" />
                        {backSource && (
                          <span className="absolute left-1.5 bottom-1.5 rounded-md bg-black/70 px-1.5 py-0.5 text-[9px] font-bold text-white">
                            {t(backSource === 'camera' ? 'listingPhotos.sourceCamera' : 'listingPhotos.sourceUpload')}
                          </span>
                        )}
                        <div className="absolute inset-0 bg-black/40 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                          <i className={`fa-solid ${isComputer ? 'fa-arrow-up-from-bracket' : 'fa-camera'} text-white text-xl`}></i>
                        </div>
                      </>
                    ) : (
                      <div className="text-center p-2">
                        <i className={`fa-solid ${isComputer ? 'fa-arrow-up-from-bracket' : 'fa-camera'} text-slate-400 text-2xl mb-2 group-hover:text-brand-cyan transition-colors`}></i>
                        <p className="text-[10px] text-slate-300 font-bold uppercase tracking-widest">{isSealed ? (isThai ? 'มุมอื่น (ไม่บังคับ)' : 'Optional') : (isThai ? 'ด้านหลัง' : 'Back')}</p>
                      </div>
                    )}
                  </div>
                  {!isComputer && canUpload && (
                    <button
                      type="button"
                      onClick={() => uploadPhoto('back')}
                      disabled={photoBusy !== null}
                      className="mt-2 w-full text-center text-[11px] font-bold text-slate-400 hover:text-white disabled:opacity-40 transition-colors"
                    >
                      <i className="fa-solid fa-arrow-up-from-bracket mr-1.5"></i>{t('listingPhotos.upload')}
                    </button>
                  )}
                </div>
              </div>
              )}

              {/* How a photo may arrive, in one line; the live-shot rule in
                  its place when it applies to this seller and this price. */}
              {!useCatalogArt && (
                <p className="mt-2 text-[11px] leading-snug text-slate-500">
                  {!canUpload
                    ? liveShotRuleText(isComputer ? 'listingPhotos.liveShotNeedsPhone' : 'listingPhotos.liveShotRule')
                    : t(isComputer ? 'listingPhotos.howHintComputer' : 'listingPhotos.howHint')}
                </p>
              )}
            </div>

            {error && (
              <div className="p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-red-400 text-xs font-bold flex items-center gap-2">
                <i className="fa-solid fa-circle-exclamation"></i>
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={isSubmitting || photoBusy !== null}
              className="w-full h-14 bg-brand-green hover:bg-brand-green/90 active:scale-[0.98] rounded-xl text-brand-darker font-black uppercase tracking-wider shadow-lg shadow-brand-green/20 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
            >
              {isSubmitting ? (
                <div className="w-5 h-5 border-2 border-brand-darker border-t-transparent rounded-full animate-spin"></div>
              ) : isAuction ? (
                <>
                  <i className="fa-solid fa-gavel"></i>
                  {isThai ? 'เริ่มการประมูล' : 'Start Auction'}
                </>
              ) : (
                <>
                  <i className="fa-solid fa-tag"></i>
                  {isThai ? 'รายการขาย' : 'List for Sale'}
                </>
              )}
            </button>
          </form>
        </div>
      </div>
    </div>,
    document.body
  );
};

export default ListingForm;
