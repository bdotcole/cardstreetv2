'use client';

import React, { useEffect, useState } from 'react';
import { useTranslation } from '@/lib/hooks/useTranslation';

// "Taken in the app": the seller shot this listing's photo in Cardstreet's own
// camera, not from a saved file (lib/listingPhotoPolicy.ts). Shown beside the
// seller's photos wherever a buyer looks at them. Renders nothing for an
// uploaded photo, for one older than the record, or if the lookup fails: the
// absence of the mark says nothing against a listing.

type Source = 'camera' | 'upload' | null;
const cache = new Map<string, Promise<{ front: Source; back: Source } | null>>();

function fetchPhotoSource(listingId: string) {
  let hit = cache.get(listingId);
  if (!hit) {
    hit = fetch(`/api/listings/photo-source?listingId=${encodeURIComponent(listingId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    cache.set(listingId, hit);
  }
  return hit;
}

interface ListingPhotoSourceMarkProps {
  listingId: string | null | undefined;
  /** Only ask when the listing has a photo of its own to say something about. */
  hasPhoto: boolean;
  className?: string;
}

const ListingPhotoSourceMark: React.FC<ListingPhotoSourceMarkProps> = ({ listingId, hasPhoto, className = '' }) => {
  const { t } = useTranslation();
  const [live, setLive] = useState(false);
  useEffect(() => {
    setLive(false);
    if (!listingId || !hasPhoto) return;
    let cancelled = false;
    fetchPhotoSource(listingId).then((s) => { if (!cancelled) setLive(s?.front === 'camera'); });
    return () => { cancelled = true; };
  }, [listingId, hasPhoto]);
  if (!live) return null;

  return (
    <span
      title={t('listingPhotos.takenInAppNote')}
      className={`inline-flex items-center gap-1.5 rounded-full border border-brand-green/30 bg-brand-green/10 px-2.5 py-1 text-[10px] font-bold text-brand-green ${className}`}
    >
      <i className="fa-solid fa-camera text-[9px]"></i>
      {t('listingPhotos.sourceCamera')}
    </span>
  );
};

export default ListingPhotoSourceMark;
