'use client';

import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  User, Mail, Phone, MapPin, CreditCard, Gift, Shield, Bell,
  Package, History, HelpCircle, FileText, Lock, ChevronRight,
  ChevronLeft, Check, X, Truck, Clock, CheckCircle,
  AlertCircle, Star, Crown, Zap, LogOut, Settings, ShoppingBag,
  Wallet, Loader2, Pencil, Moon, Sun, Store, Tag, Radio, MessageCircle, Eye, LayoutDashboard
} from 'lucide-react';
import { UserProfile, Offer, Card } from '@/types';
import type { WatchedListing } from '@/lib/listingWatches';
import WatchList from './WatchList';
import AuthModal from './AuthModal';
import CurrencySwitcher from './CurrencySwitcher';
import AvatarFrame from './rewards/AvatarFrame';
import { FRAME_STYLES } from '@/lib/rewardTiers';
import OffersInbox from './OffersInbox';
import SupportTickets from './SupportTickets';
import MyLiveShows from './live/MyLiveShows';
import FollowList from './FollowList';
import { fetchFollowSummary } from '@/lib/follows';
import ChatInbox from './chat/ChatInbox';
import ChatOverlay from './chat/ChatOverlay';
import { useChatUnread } from '@/lib/hooks/useChatUnread';
import { useToShipBadge, notifyShipmentsChanged } from '@/lib/hooks/useToShipBadge';
import type { ChatUser } from '@/lib/chat';
import StripeConnectSection from './StripeConnectSection';
import ShopPauseSection from './ShopPauseSection';
import ShopMinOrderSection from './ShopMinOrderSection';
import GooglePlacesAddressInput from './GooglePlacesAddressInput';
import ThaiAddressFields from './ThaiAddressFields';
import type { ParsedThaiAddress } from '@/lib/utils/parseGoogleAddress';
import { isValidThaiPhone } from '@/lib/utils/phone';
import { createClient } from '@/lib/supabase/client';
import { useTranslation } from '@/lib/hooks/useTranslation';
import { useToast } from '@/lib/contexts/ToastContext';
import { useUserSettings } from '@/lib/contexts/UserSettingsContext';
import { useBetaFeatures } from '@/lib/hooks/useBetaFeatures';
import { getThumbnailUrl } from '@/lib/imageUtils';
import OrderCardMeta from './OrderCardMeta';
import { groupByTransferGroup, groupByParcel, countCheckouts, isAwaitingLabel, isUnscannedParcel, isPickupCancelled, isHandoffable, hasShippingLabel, handoffOf, parcelsByBuyer, isRealWaybill, sellerNetOf, buyerPaidOf, type ShipMethod } from '@/lib/orderGroups';
import { ShipChoices, CourierSheet, ParcelHandoffNote, SendMyselfSheet, HandoffSummary, CantSendSheet, type PickupInfo, type RecipientInfo, type CantSendItem } from '@/components/ParcelHandoff';
import { cardAddedToCollection, canReportOrder, canReviewOrder, shipByDate, canBuyerCancelUnshipped, isUnshippedOrder, buyerCancelDate, canSellerCancel, type SellerCancelReason } from '@/lib/orderDisputes';
import ReviewSheet from '@/components/ReviewSheet';
import ReportProblemSheet from '@/components/ReportProblemSheet';
import { useOfferBadge } from '@/lib/hooks/useOfferBadge';
import AttributionSurvey from '@/components/AttributionSurvey';
import SellerChecklist from '@/components/SellerChecklist';
import { resolveSellerState, type SellerState } from '@/lib/sellerState';
import { CONSUMER_PRO_ENABLED } from '@/lib/entitlements';
import { SELLER_REQUIRED_PROFILE_FIELDS } from '@/lib/profileValidation';

interface ProfileProps {
  user: UserProfile | null;
  // Equipped Collector Pass frame key — worn around the header avatar so the
  // owner sees exactly what the seller page shows.
  rewardsFrame?: string | null;
  onNavigatePartner?: () => void;
  // Opens a followed shop from the Following list (the shell owns the shop page).
  onOpenSeller?: (sellerId: string, hint: { display_name: string | null; username: string | null; avatar_url: string | null }) => void;
  onGuestLogin?: () => void;
  // Notifies the parent shell whether a slide-in sub-panel is open, so the
  // Android hardware back button can close the panel instead of falling
  // through to the tab-switch fallback. See the back handler in app/page.tsx.
  onPanelStateChange?: (open: boolean) => void;
  // OBO: opens the shell's payment modal to pay an accepted offer. The shell
  // owns the PaymentModal + acceptedOfferId plumbing, so the Offers inbox just
  // hands the accepted offer up. Undefined when the offers flag is off.
  onPayOffer?: (args: { offer: Offer }) => void;
  // OBO: opens the CardDetails overlay for an offer's listing. The overlay
  // renders above this panel (it's a sibling of <main>), so closing it drops
  // the user right back on the Offers panel. Undefined when offers are off.
  onViewListing?: (offer: Offer) => void;
  /** Watching list: opens a live listing's sheet. */
  onOpenListing?: (listing: WatchedListing) => void;
  /** Watching list: opens the card for a listing that has sold or gone. */
  onOpenCard?: (card: Card) => void;
  // Hands a saved display name up so the shell's user.name (seeded from the
  // OAuth full_name, which never changes) shows it everywhere else too.
  onDisplayNameChange?: (name: string) => void;
}

// Slide panel animation variants
const slideVariants = {
  initial: { x: '100%', opacity: 0 },
  animate: { x: 0, opacity: 1, transition: { type: 'spring' as const, damping: 25, stiffness: 200 } },
  exit: { x: '100%', opacity: 0, transition: { duration: 0.2 } }
};

const fadeVariants = {
  initial: { opacity: 0, y: 20 },
  animate: { opacity: 1, y: 0, transition: { duration: 0.3 } },
  exit: { opacity: 0, y: -20, transition: { duration: 0.2 } }
};

// Downscale a user-picked image to a square-friendly avatar (longest side
// capped at `max`) and re-encode as JPEG. Keeps avatar files tiny so they load
// fast in the header and grids — consistent with the app's thumbnail policy.
async function downscaleImage(file: File, max: number): Promise<Blob> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error('Could not read image'));
    reader.readAsDataURL(file);
  });
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Could not load image'));
    el.src = dataUrl;
  });
  const scale = Math.min(1, max / Math.max(img.width, img.height));
  const w = Math.round(img.width * scale);
  const h = Math.round(img.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas not supported');
  ctx.drawImage(img, 0, 0, w, h);
  return await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode image'))), 'image/jpeg', 0.85)
  );
}

// Types for profile data
interface UserSettings {
  phone_number: string | null;
  shipping_address: {
    street?: string;
    city?: string;
    state?: string;
    postal_code?: string;
    country?: string;
  };
  two_factor_enabled: boolean;
  notify_price_drops: boolean;
  notify_order_updates: boolean;
  notify_marketing: boolean;
  // Live-show blasts. Stored in notification_preferences rather than
  // user_settings, but served and saved through the same profile endpoint so
  // this screen keeps one settings shape.
  show_live_email: boolean;
  show_live_push: boolean;
}

interface Order {
  id: string;
  status: 'pending' | 'paid' | 'label_generated' | 'processing' | 'shipped' | 'in_transit' | 'out_for_delivery' | 'delivered' | 'completed' | 'cancelled' | 'disputed';
  created_at: string;
  estimated_delivery: string | null;
  total_amount: number;
  // Collector Pass voucher taken off this row's charge (lib/orderGroups buyerPaidOf).
  discount_amount?: number | null;
  delivered_at?: string | null;
  completed_at?: string | null;
  // The buyer's review of this order (one per order), from /api/profile/orders.
  review?: { rating: number; comment: string | null } | null;
  // One row per listing; a multi-item checkout shares one transfer_group
  // (one payment, one parcel). The panels render one card per group.
  transfer_group?: string | null;
  // Live-break spot orders: no listing snapshot; the server resolves the
  // stream/lot/spot display context instead (lib/breakOrderContext). Their
  // parcel is consolidated at stream settle, so per-order label actions are
  // hidden for them.
  break_spot_id?: string | null;
  break_context?: { title: string; imageSmall: string | null } | null;
  // Seller shipments only: who the parcel goes to, so parcels for the same
  // buyer can be spotted (and combined) at a glance.
  buyer_id?: string | null;
  buyer?: { display_name: string | null; phone?: string | null; address?: string | null } | null;
  listing: {
    card_data: any;
    condition: string;
  } | null;
  // Tracking lives on shipping_labels (one-to-one with orders). The pre-Flash
  // Order shape had top-level tracking_number/carrier columns; those never
  // existed in the DB, they were always meant to come from the join.
  shipping_labels?: {
    tracking_number?: string | null;
    carrier_name?: string | null;
    label_url?: string | null;
    courier_tracking_url?: string | null;
    estimated_delivery_date?: string | null;
    status?: string | null;
    // Seller side: whether a Flash courier is booked (components/ParcelHandoff).
    pickup_status?: string | null;
    updated_at?: string | null;
    // Set when the seller shipped outside our Flash waybill (lib/orderGroups
    // HandoffFields): the carrier and number the buyer should look at.
    handoff_carrier?: string | null;
    handoff_tracking_number?: string | null;
    handed_off_at?: string | null;
  }[];
}

interface Sale {
  id: string;
  total_amount: number;
  platform_fee: number;
  // Buyer voucher paid out of OUR fee; platform_fee above is stored already
  // reduced by it (lib/orderGroups sellerNetOf).
  discount_amount?: number | null;
  status: string;
  transfer_group?: string | null;
  // Only set once an order is completed; null for paid/shipped/etc. Fall back
  // to created_at when rendering so a null never becomes `new Date(null)` = epoch.
  completed_at: string | null;
  created_at: string;
  break_spot_id?: string | null;
  break_context?: { title: string; imageSmall: string | null } | null;
  listing: {
    card_data: any;
    condition: string;
    price: number;
  } | null;
}

// Where a sale stands, for the Seller Dashboard's recent-sales rows: a parcel
// still to pack reads "To ship", a finished one "Completed", anything in
// between its shipping state. Statuses with no label (disputed) show the raw
// value rather than a translation key.
const SALE_STAGE_KEYS = new Set(['label_generated', 'shipped', 'in_transit', 'out_for_delivery', 'delivered']);
const saleStageLabel = (
  status: string,
  t: (key: string) => string,
): { text: string; tone: 'orange' | 'green' | 'slate' } => {
  if (status === 'paid' || status === 'processing') return { text: t('profile.toShip'), tone: 'orange' };
  if (status === 'completed') return { text: t('profile.status_completed'), tone: 'green' };
  return {
    text: SALE_STAGE_KEYS.has(status) ? t(`profile.status_${status}`) : status.replace(/_/g, ' '),
    tone: 'slate',
  };
};

// Display name/thumbnail for an order/sale row. Live-break spot orders have no
// listing snapshot — the server-resolved break_context ("<stream> — <lot> ·
// Spot #N" + lot art) takes precedence, and a break row whose context failed
// to resolve must read as a live-break spot, never a generic "Card Order".
const rowDisplayName = (
  row: { break_spot_id?: string | null; break_context?: { title: string } | null; listing?: { card_data: any } | null },
  t: (key: string) => string,
  fallbackKey: string,
) => row.break_context?.title || row.listing?.card_data?.name || t(row.break_spot_id ? 'profile.liveBreakSpot' : fallbackKey);

const rowDisplayImage = (
  row: { break_context?: { imageSmall: string | null } | null; listing?: { card_data: any } | null },
): string | null => row.break_context?.imageSmall || row.listing?.card_data?.images?.small || null;

type ActivePanel = 'none' | 'account' | 'settings' | 'orders' | 'sales' | 'support' | 'payouts' | 'offers' | 'liveShows' | 'following' | 'followers' | 'messages' | 'watching';

// Shared delivery-progress view: the five-step timeline plus the carrier
// tracking row. Rendered for both the buyer's Track Orders panel and the
// seller's Track Order modal so each side sees identical status. The real DB
// statuses don't map 1:1 to the timeline steps, so we collapse them:
// paid -> processing, label_generated -> preparing for shipment (the label is
// ready for the seller to print), in_transit -> shipped, completed -> delivered.
// Without this mapping the timeline shows blank for parts of the order's life.
const TIMELINE_STEPS = ['processing', 'preparing_for_shipment', 'shipped', 'out_for_delivery', 'delivered'] as const;

// Bilingual step labels. Kept inline (the component is module-scope and only
// needs the language flag) and matched against the full step key so the EN
// fallback never leaks an underscore like the old `replace('_', ' ')` did.
const TIMELINE_LABELS: Record<string, { en: string; th: string }> = {
  processing: { en: 'Processing', th: 'กำลังดำเนินการ' },
  preparing_for_shipment: { en: 'Preparing Shipment', th: 'กำลังเตรียมจัดส่ง' },
  shipped: { en: 'Shipped', th: 'จัดส่งแล้ว' },
  out_for_delivery: { en: 'Out for Delivery', th: 'กำลังนำจ่าย' },
  delivered: { en: 'Delivered', th: 'จัดส่งสำเร็จ' },
};

const OrderTrackingTimeline: React.FC<{ order: Order; isThai: boolean }> = ({ order, isThai }) => {
  const timelineStatus =
    order.status === 'paid' || order.status === 'processing' || order.status === 'pending'
      ? 'processing'
      : order.status === 'label_generated'
        ? 'preparing_for_shipment'
        : order.status === 'shipped' || order.status === 'in_transit'
          ? 'shipped'
          : order.status === 'out_for_delivery'
            ? 'out_for_delivery'
            : order.status === 'delivered' || order.status === 'completed'
              ? 'delivered'
              : 'processing';
  const currentIdx = TIMELINE_STEPS.indexOf(timelineStatus as typeof TIMELINE_STEPS[number]);
  const label = order.shipping_labels?.[0];
  const stepLabel = (step: string) => {
    const l = TIMELINE_LABELS[step];
    return l ? (isThai ? l.th : l.en) : step.replace(/_/g, ' ');
  };

  return (
    <>
      {/* items-start + a fixed column width keeps the five circles evenly
          spaced and lets the longer "Preparing for Shipment" label wrap
          beneath its node without shoving the row out of alignment; the
          connector's mt-4 pins it to the circles' vertical centre. */}
      <div className="flex items-start">
        {TIMELINE_STEPS.map((step, idx) => {
          const isComplete = idx <= currentIdx;
          const isCurrent = idx === currentIdx;
          return (
            <React.Fragment key={step}>
              <div className="flex flex-col items-center gap-1 w-12 shrink-0">
                <div className={`w-8 h-8 rounded-full flex items-center justify-center transition-colors ${isComplete ? 'bg-brand-green' : 'bg-slate-800'} ${isCurrent ? 'ring-2 ring-brand-green ring-offset-2 ring-offset-brand-darker' : ''}`}>
                  {step === 'processing' && <Clock className={`w-4 h-4 ${isComplete ? 'text-black' : 'text-slate-600'}`} />}
                  {step === 'preparing_for_shipment' && <FileText className={`w-4 h-4 ${isComplete ? 'text-black' : 'text-slate-600'}`} />}
                  {step === 'shipped' && <Package className={`w-4 h-4 ${isComplete ? 'text-black' : 'text-slate-600'}`} />}
                  {step === 'out_for_delivery' && <Truck className={`w-4 h-4 ${isComplete ? 'text-black' : 'text-slate-600'}`} />}
                  {step === 'delivered' && <CheckCircle className={`w-4 h-4 ${isComplete ? 'text-black' : 'text-slate-600'}`} />}
                </div>
                <span className={`w-full [overflow-wrap:anywhere] text-[8px] uppercase tracking-wider text-center leading-tight ${isCurrent ? 'text-brand-green font-bold' : 'text-slate-600'}`}>
                  {stepLabel(step)}
                </span>
              </div>
              {idx < TIMELINE_STEPS.length - 1 && (
                <div className={`flex-1 h-0.5 mt-4 ${idx < currentIdx ? 'bg-brand-green' : 'bg-slate-800'}`} />
              )}
            </React.Fragment>
          );
        })}
      </div>

      {/* Tracking — pulled from the shipping_labels join. MANUAL is the
          sentinel the region-error fallback uses; show a different message
          for those since the parcel can't actually be tracked. */}
      {(() => {
        // The seller shipped outside our waybill: what they told us is the
        // only tracking there is, and the Flash link would show state 0.
        const handoff = handoffOf(label);
        if (handoff) {
          return (
            <div className="flex items-center gap-2 text-xs flex-wrap">
              <span className="text-slate-500">{isThai ? 'จัดส่งโดย' : 'Shipped via'}:</span>
              <span className="text-white">{handoff.carrier || (isThai ? 'ขนส่งอื่น' : 'another carrier')}</span>
              {handoff.trackingNumber && <span className="text-white font-mono">{handoff.trackingNumber}</span>}
            </div>
          );
        }
        if (!label?.tracking_number) return null;
        if (label.tracking_number === 'MANUAL') {
          return (
            <div className="flex items-center gap-2 text-xs">
              <span className="text-slate-500">Tracking:</span>
              <span className="text-amber-300 italic">Manual handling — support will be in touch</span>
            </div>
          );
        }
        return (
          <div className="flex items-center gap-2 text-xs flex-wrap">
            <span className="text-slate-500">Tracking:</span>
            <span className="text-white font-mono">{label.tracking_number}</span>
            {label.courier_tracking_url && (
              <a
                href={label.courier_tracking_url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-brand-cyan hover:underline text-[10px] uppercase tracking-widest font-bold"
              >
                Track ↗
              </a>
            )}
            {label.carrier_name && (
              <span className="text-slate-600 text-[10px] uppercase tracking-widest">
                via {label.carrier_name}
              </span>
            )}
          </div>
        );
      })()}
    </>
  );
};

const Profile: React.FC<ProfileProps> = ({ user, rewardsFrame, onNavigatePartner, onOpenSeller, onGuestLogin, onPanelStateChange, onPayOffer, onViewListing, onOpenListing, onOpenCard, onDisplayNameChange }) => {
  const { t, isThai } = useTranslation();
  const { showToast } = useToast();
  // App-level settings (theme); renamed to avoid clashing with the local
  // user_settings state below.
  const { settings: appSettings, updateTheme, updateCurrency } = useUserSettings();
  // Live-breaks beta (fails closed — no grant, no menu item, zero hint).
  const { hasBeta } = useBetaFeatures();
  // Count for the "My Offers" row badge — offers accepted and awaiting the
  // buyer's payment had no in-app surface at all before this.
  const offerBadge = useOfferBadge(
    process.env.NEXT_PUBLIC_ENABLE_OFFERS === '1' && !!user && user.provider !== 'guest',
  );
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [activePanel, setActivePanel] = useState<ActivePanel>('none');
  // Messages row badge + the open conversation (a body-portaled overlay above
  // the Messages panel, so its composer is never under the tab bar).
  const chatUnread = useChatUnread(!!user && user.provider !== 'guest');
  // Seller Dashboard row badge (and the shell's Profile tab, which adds it to
  // the offers and chat counts): parcels still waiting for a label.
  const toShip = useToShipBadge(!!user && user.provider !== 'guest');
  // Which list the Seller Dashboard shows: the parcels to pack or the sales.
  const [dashboardView, setDashboardView] = useState<'toShip' | 'sales'>('toShip');
  // Where the Stripe card sits in the dashboard: first until payouts are
  // enabled (then it is the only thing to do), last once the seller is set up.
  // null while the status is loading or failed.
  const [stripeReady, setStripeReady] = useState<boolean | null>(null);
  // noShop: the peer is a buyer reached from a parcel card, so the chat header offers no "View shop".
  const [openChat, setOpenChat] = useState<{ threadId: string | null; other?: ChatUser | null; noShop?: boolean } | null>(null);
  const supabase = createClient();

  // Profile data state
  const [settings, setSettings] = useState<UserSettings>({
    phone_number: null,
    shipping_address: {},
    two_factor_enabled: false,
    notify_price_drops: true,
    notify_order_updates: true,
    notify_marketing: false,
    show_live_email: true,
    show_live_push: true
  });
  const [orders, setOrders] = useState<Order[]>([]);
  const [ordersError, setOrdersError] = useState<string | null>(null);
  // Starts true so the panel never says "No active orders" before the first
  // load has answered.
  const [ordersLoading, setOrdersLoading] = useState(true);
  const [sales, setSales] = useState<Sale[]>([]);
  const [shipments, setShipments] = useState<Order[]>([]);
  const [totalEarnings, setTotalEarnings] = useState(0);
  const [isLoading, setIsLoading] = useState(false);

  // Edit states
  const [editName, setEditName] = useState('');
  const [editUsername, setEditUsername] = useState('');
  const [editPhone, setEditPhone] = useState('');
  const [editBio, setEditBio] = useState('');
  const [editAddress, setEditAddress] = useState({ address: '', district: '', state: '', province: '', postcode: '' });
  const [profileData, setProfileData] = useState<any>(null);

  // Avatar upload. avatarOverride shows the new photo instantly while the
  // auth USER_UPDATED event propagates the metadata change back to page.tsx.
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [avatarOverride, setAvatarOverride] = useState<string | null>(null);

  // Modal states. Confirm-delivery works on a whole transfer group (a
  // multi-item purchase arrives as one parcel), so the modal holds every
  // order id in the group; the review itself rides only the first.
  const [reviewModalOrderIds, setReviewModalOrderIds] = useState<string[] | null>(null);
  // Stand-alone review (an order that completed on its own) and the
  // report-a-problem sheet, both keyed on the group's primary order.
  const [reviewSheetOrder, setReviewSheetOrder] = useState<Order | null>(null);
  const [reportSheetOrder, setReportSheetOrder] = useState<Order | null>(null);
  // Seller-side delivery tracking. Holds the order id whose tracking timeline
  // is open in the full-screen tracking modal — reached from a pending
  // shipment card or from the "Track Order" affordance on the label-saved
  // screen. The order is looked up in `shipments` (the seller's list).
  const [trackingOrderId, setTrackingOrderId] = useState<string | null>(null);

  // Shipping-label download modal. On Android (Capacitor) we fetch the PDF
  // ourselves and write it to the device with @capacitor/filesystem, then
  // offer an Open/Print affordance via @capacitor/share — keeping the user
  // inside the app instead of bouncing them to Chrome Custom Tabs.
  // On web we keep the traditional attachment-header download.
  const [labelModal, setLabelModal] = useState<{
    orderId: string | null;
    savedUri: string | null;
    savedFilename: string | null;
    loading: boolean;
    error: string | null;
  }>({ orderId: null, savedUri: null, savedFilename: null, loading: false, error: null });
  const [reviewScore, setReviewScore] = useState<number>(5);
  const [reviewComment, setReviewComment] = useState<string>('');
  const [isProcessingAction, setIsProcessingAction] = useState(false);

  // Scroll to top when panel changes
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [activePanel]);

  // Seller tracking modal: poll Flash once for the viewed shipment so the
  // timeline reflects reality even when the webhook/cron missed an event.
  // Keyed on the modal opening only — the refetch below mutates `shipments`,
  // and depending on it would refire the sweep in a loop.
  useEffect(() => {
    if (!trackingOrderId) return;
    const s = shipments.find((x) => x.id === trackingOrderId);
    const pno = s?.shipping_labels?.[0]?.tracking_number;
    if (!s || !pno || pno === 'MANUAL') return;
    if (!['label_generated', 'shipped', 'in_transit', 'out_for_delivery'].includes(s.status)) return;
    fetch(`/api/orders/track?orderId=${trackingOrderId}`, { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const labelMoved = d?.label?.status && d.label.status !== s.shipping_labels?.[0]?.status;
        const orderMoved = d?.order?.status && d.order.status !== s.status;
        if (labelMoved || orderMoved) fetchShipments();
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackingOrderId]);

  // Keep the parent shell informed about whether a sub-panel is open so the
  // Android hardware back button closes the panel instead of switching tabs.
  useEffect(() => {
    onPanelStateChange?.(activePanel !== 'none');
  }, [activePanel, onPanelStateChange]);

  // The shell dispatches this when the hardware back button is pressed while a
  // sub-panel is open — close the panel rather than letting the shell navigate.
  // Sales History is reached from inside Seller Account, so back from it
  // returns there rather than jumping to the Profile root.
  const activePanelRef = useRef<ActivePanel>('none');
  activePanelRef.current = activePanel;
  useEffect(() => {
    const handler = () => setActivePanel(activePanelRef.current === 'sales' ? 'payouts' : 'none');
    window.addEventListener('profile-panel-back', handler);
    return () => window.removeEventListener('profile-panel-back', handler);
  }, []);

  // Following / Followers under the shop name. Re-read whenever the user is
  // back on the Profile root, so an unfollow in the Following list shows.
  // Null hides the row (signed out, guest, or before the follows migration).
  const [followCounts, setFollowCounts] = useState<{ followers: number; following: number } | null>(null);
  const viewerId = user && user.provider !== 'guest' ? user.id : null;
  useEffect(() => {
    if (!viewerId) { setFollowCounts(null); return; }
    if (activePanel !== 'none') return;
    const controller = new AbortController();
    void fetchFollowSummary(viewerId, controller.signal).then((found) => {
      if (controller.signal.aborted) return;
      setFollowCounts(found?.available ? { followers: found.followers, following: found.following } : null);
    });
    return () => controller.abort();
  }, [viewerId, activePanel]);

  // An order to land on, from an email link (cardstreet.app/orders/<id>, via
  // the shell's appUrlOpen) or a push tap: which panel depends on which side
  // of the order this user is on. The seller's "View your order" must end on
  // the shipment with its Print Shipping Label button, not the Profile root —
  // Android App Links intercept every cardstreet.app URL, so without this the
  // path was dropped and sellers landed on home with no way to the label.
  const [focusOrderId, setFocusOrderId] = useState<string | null>(null);
  const focusOrder = async (orderId: string) => {
    let seller = false;
    try {
      // Orders RLS admits buyer and seller, so a missing row means neither.
      const { data } = await supabase
        .from('orders')
        .select('seller_id')
        .eq('id', orderId)
        .maybeSingle<{ seller_id: string }>();
      seller = !!data && data.seller_id === user?.id;
    } catch { /* unknown side: the buyer panel is the safer default */ }
    setFocusOrderId(orderId);
    if (seller) openSellerDashboard('toShip');
    else openPanel('orders');
  };
  useEffect(() => {
    if (!user?.id) return;
    try {
      const pending = sessionStorage.getItem('cs_focus_order');
      if (pending && /^[0-9a-f-]{36}$/i.test(pending)) {
        sessionStorage.removeItem('cs_focus_order');
        void focusOrder(pending);
      }
    } catch { /* storage unavailable (private mode) */ }
    // Already-mounted case (user was on this tab): the shell's tab switch is
    // a no-op and nothing remounts, so the flag read above never re-runs.
    const onOpenOrder = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      try { sessionStorage.removeItem('cs_focus_order'); } catch { /* mount-time read handles it */ }
      if (typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)) void focusOrder(id);
    };
    window.addEventListener('cs-open-order', onOpenOrder);
    return () => window.removeEventListener('cs-open-order', onOpenOrder);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);
  // Bring the focused card into view once its list has loaded, then let the
  // highlight go when the panel closes.
  useEffect(() => {
    if (!focusOrderId) return;
    if (activePanel === 'none') { setFocusOrderId(null); return; }
    const el = document.getElementById(`order-card-${focusOrderId}`);
    if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [focusOrderId, activePanel, orders, shipments]);

  // Auto-open the payouts panel when Stripe redirects back from Connect
  // onboarding. The StripeConnectSection's own useEffect strips the query
  // param after handling it (refresh-from-Stripe on 'complete', restart-link
  // on 'refresh'), so this only fires once per redirect.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const cn = new URLSearchParams(window.location.search).get('stripe_connect');
    if (cn === 'complete' || cn === 'refresh') {
      setActivePanel('payouts');
    }
  }, []);

  // Post-Stripe-return checklist. Resolved once, from the same helper both
  // shells use, and only when the URL says we just came back from onboarding —
  // it is a "here is what's left" card, not a permanent fixture.
  const [sellerChecklistState, setSellerChecklistState] = useState<SellerState | null>(null);
  const [hasAnyListing, setHasAnyListing] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const cn = new URLSearchParams(window.location.search).get('stripe_connect');
    if (cn !== 'complete' || !user?.id) return;
    let cancelled = false;
    void (async () => {
      try {
        const supabase = createClient();
        const [{ data: profile }, statusRes, { count }] = await Promise.all([
          supabase
            .from('profiles')
            .select(SELLER_REQUIRED_PROFILE_FIELDS.join(','))
            .eq('id', user.id)
            .single<Record<string, string | boolean | null>>(),
          fetch('/api/stripe/connect/status').then((r) => (r.ok ? r.json() : null)).catch(() => null),
          supabase
            .from('listings')
            .select('id', { count: 'exact', head: true })
            .eq('seller_id', user.id),
        ]);
        if (cancelled) return;
        setHasAnyListing((count ?? 0) > 0);
        setSellerChecklistState(resolveSellerState(true, profile, statusRes));
      } catch {
        // Best-effort card — silence beats a broken one.
      }
    })();
    return () => { cancelled = true; };
  }, [user?.id]);

  // Opened from the shell's stalled-payout banner: the shell sets this flag
  // and switches to the profile tab (remounting us) — land on payouts.
  useEffect(() => {
    try {
      if (sessionStorage.getItem('cs_open_payouts') === '1') {
        sessionStorage.removeItem('cs_open_payouts');
        setActivePanel('payouts');
      }
    } catch { /* storage unavailable (private mode) */ }
  }, []);

  // Opened from an offer-email CTA (/?view=offers): the shell sets this flag
  // and switches to the profile tab (remounting us) — land on the Offers panel.
  // The panel itself is already gated on the offers feature flag, so this is
  // inert when offers are off.
  useEffect(() => {
    try {
      if (sessionStorage.getItem('cs_open_offers') === '1') {
        sessionStorage.removeItem('cs_open_offers');
        setActivePanel('offers');
      }
    } catch { /* storage unavailable (private mode) */ }
  }, []);

  // Bounced here from a desktop-only URL on a phone: middleware rewrites
  // /orders -> /?tab=orders and /settings -> /?tab=settings, and the shell
  // turns those into a flag + the profile tab (see TAB_ALIASES in
  // components/MobileHome.tsx). Land on the panel the URL actually named
  // instead of the profile root.
  useEffect(() => {
    try {
      if (sessionStorage.getItem('cs_open_orders') === '1') {
        sessionStorage.removeItem('cs_open_orders');
        setActivePanel('orders');
        return;
      }
      if (sessionStorage.getItem('cs_open_settings') === '1') {
        sessionStorage.removeItem('cs_open_settings');
        setActivePanel('settings');
        return;
      }
      // Support-reply email CTA (/?tab=support) or push tap.
      if (sessionStorage.getItem('cs_open_support') === '1') {
        sessionStorage.removeItem('cs_open_support');
        setActivePanel('support');
        return;
      }
      // Chat push tap or email CTA (/?tab=messages&thread=<id>).
      const chatThread = sessionStorage.getItem('cs_open_chat_thread');
      const openMessages = sessionStorage.getItem('cs_open_messages') === '1';
      if (chatThread || openMessages) {
        sessionStorage.removeItem('cs_open_chat_thread');
        sessionStorage.removeItem('cs_open_messages');
        setActivePanel('messages');
        if (chatThread) setOpenChat({ threadId: chatThread });
        return;
      }
      // Watched-listing push tap (/?tab=watching).
      if (sessionStorage.getItem('cs_open_watching') === '1') {
        sessionStorage.removeItem('cs_open_watching');
        setActivePanel('watching');
      }
    } catch { /* storage unavailable (private mode) */ }
  }, []);

  // Offer push tap while Profile is already mounted (user was on this tab):
  // the shell's tab switch is a no-op and nothing remounts, so the flag read
  // above never re-runs — open the panel directly and clear the flag so it
  // doesn't fire again on a later remount.
  useEffect(() => {
    const onOpenOffers = () => {
      try { sessionStorage.removeItem('cs_open_offers'); } catch { /* mount-time read handles it */ }
      setActivePanel('offers');
    };
    window.addEventListener('cs-open-offers', onOpenOffers);
    const onOpenSupport = () => {
      try { sessionStorage.removeItem('cs_open_support'); } catch { /* mount-time read handles it */ }
      setActivePanel('support');
    };
    window.addEventListener('cs-open-support', onOpenSupport);
    const onOpenChat = () => {
      let threadId: string | null = null;
      try {
        threadId = sessionStorage.getItem('cs_open_chat_thread');
        sessionStorage.removeItem('cs_open_chat_thread');
        sessionStorage.removeItem('cs_open_messages');
      } catch { /* mount-time read handles it */ }
      setActivePanel('messages');
      if (threadId) setOpenChat({ threadId });
    };
    window.addEventListener('cs-open-chat', onOpenChat);
    const onOpenWatching = () => {
      try { sessionStorage.removeItem('cs_open_watching'); } catch { /* mount-time read handles it */ }
      setActivePanel('watching');
    };
    window.addEventListener('cs-open-watching', onOpenWatching);
    return () => {
      window.removeEventListener('cs-open-offers', onOpenOffers);
      window.removeEventListener('cs-open-support', onOpenSupport);
      window.removeEventListener('cs-open-chat', onOpenChat);
      window.removeEventListener('cs-open-watching', onOpenWatching);
    };
  }, []);

  // Fetch profile data on mount
  // Fetch profile data on mount / when the authenticated user changes.
  // We clear profileData first so a previous user's data (or a stale
  // email-prefix fallback) doesn't flash before the new data arrives.
  useEffect(() => {
    if (user && user.provider !== 'guest') {
      setProfileData(null);
      fetchProfileData();
    } else {
      setProfileData(null);
    }
  }, [user]);

  const fetchProfileData = async () => {
    try {
      const res = await fetch('/api/profile');
      if (res.ok) {
        const data = await res.json();
        if (data.profile) setProfileData(data.profile);
        if (data.settings) setSettings(data.settings);
      }
    } catch (error) {
      console.error('Error fetching profile:', error);
    }
  };

  const fetchOrders = async (): Promise<Order[]> => {
    setOrdersError(null);
    setOrdersLoading(true);
    try {
      // limit=50 (was the 10-row default) so a multi-item purchase's rows
      // can't be clipped at the page boundary and render as a partial group.
      const res = await fetch('/api/profile/orders?status=active&limit=50', {
        // Capacitor mobile webview sometimes doesn't include cookies on
        // same-origin requests by default — force it so the session is
        // attached on iOS/Android builds.
        credentials: 'include',
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setOrders(data.orders || []);
        return data.orders || [];
      } else {
        const msg = data.error || `Server returned ${res.status}`;
        console.error('Error fetching orders:', msg);
        setOrdersError(msg);
        setOrders([]);
      }
    } catch (error: any) {
      console.error('Error fetching orders:', error);
      setOrdersError(error?.message || 'Network error');
      setOrders([]);
    } finally {
      setOrdersLoading(false);
    }
    return [];
  };

  // Viewing Track Orders self-heals stale statuses: /api/orders/track polls
  // Flash and advances the order server-side. Webhooks can be dropped and the
  // reconcile cron runs hourly, so the moment the buyer actually looks is the
  // one time staleness is guaranteed visible — sync it then. Capped at 10
  // orders and one sweep per minute: each call is a signed Flash API request
  // against a per-merchant rate limit, and a buyer toggling the panel must
  // not burn it. Refetch only if something actually advanced.
  const lastSweepAtRef = useRef(0);
  const syncInFlightOrders = async (list: Order[]) => {
    if (Date.now() - lastSweepAtRef.current < 60_000) return;
    const inFlight = list
      .filter((o) => {
        const pno = o.shipping_labels?.[0]?.tracking_number;
        return ['label_generated', 'shipped', 'in_transit', 'out_for_delivery'].includes(o.status) && pno && pno !== 'MANUAL';
      })
      .slice(0, 10);
    if (inFlight.length === 0) return;
    lastSweepAtRef.current = Date.now();
    const results = await Promise.allSettled(
      inFlight.map((o) =>
        fetch(`/api/orders/track?orderId=${o.id}`, { credentials: 'include' }).then((r) => (r.ok ? r.json() : null))
      )
    );
    const advanced = results.some((r, i) => {
      if (r.status !== 'fulfilled' || !r.value) return false;
      const before = inFlight[i];
      return (
        (r.value.label?.status && r.value.label.status !== before.shipping_labels?.[0]?.status) ||
        (r.value.order?.status && r.value.order.status !== before.status)
      );
    });
    if (advanced) fetchOrders();
  };

  const fetchSales = async () => {
    try {
      const res = await fetch('/api/profile/sales?limit=50');
      if (res.ok) {
        const data = await res.json();
        setSales(data.sales);
        setTotalEarnings(data.totalEarnings);
      }
    } catch (error) {
      console.error('Error fetching sales:', error);
    }
  };

  const fetchShipments = async () => {
    try {
      const res = await fetch('/api/profile/shipments?limit=50');
      if (res.ok) {
        const data = await res.json();
        setShipments(data.shipments);
        setPickupInfo(data.pickup ?? null);
        // Every label action reloads this list, so this is where the badges
        // learn that a parcel no longer waits for its label.
        notifyShipmentsChanged();
      }
    } catch (error) {
      console.error('Error fetching shipments:', error);
    }
  };

  // Every way into the Seller Dashboard (menu row, order push, Stripe return,
  // the shell's payout nudge, the seller checklist) loads its lists here, so
  // none of them lands on an empty dashboard: the flag-driven entries set the
  // panel directly and used to show no sales at all.
  useEffect(() => {
    if (activePanel !== 'payouts') return;
    fetchSales();
    fetchShipments();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePanel]);

  // Same for Track Orders. The order page's "View all orders" goes to
  // /orders, which a phone is bounced to /?tab=orders; that sets the panel
  // directly, so a buyer who had just paid saw "No active orders". Keyed on
  // the viewer too: that bounce is a fresh page load, where the panel can
  // open before the session has been read.
  useEffect(() => {
    if (activePanel !== 'orders' || !viewerId) return;
    fetchOrders().then(syncInFlightOrders);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePanel, viewerId]);

  // Swipe-to-dismiss on a delivered/completed shipment card. Optimistic:
  // the cards animate out immediately; on failure the list is refetched so
  // they come back rather than silently staying "cleared" locally only.
  // Takes the whole transfer group — one swipe dismisses the parcel, and the
  // clear endpoint stamps seller_cleared_at per order row.
  const clearShipments = async (orderIds: string[]) => {
    setShipments((prev) => prev.filter((s) => !orderIds.includes(s.id)));
    try {
      const results = await Promise.all(orderIds.map((orderId) =>
        fetch('/api/profile/shipments/clear', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ orderId }),
        })
      ));
      if (results.some((res) => !res.ok)) throw new Error();
    } catch {
      showToast(t('profile.shipmentClearFailed'), 'error');
      fetchShipments();
    }
  };

  // Labels are minted when the seller is ready (lib/parcels), so the seller
  // decides which of a buyer's orders travel together. One handler serves
  // all three buttons: create for one checkout, combine several checkouts,
  // or add to a waybill Flash has not scanned yet. On success the list
  // refreshes and the label opens for printing (any order id in the parcel
  // works: every row carries the same waybill).
  const [labelBusyIds, setLabelBusyIds] = useState<string[]>([]);
  // Booking a Flash courier (components/ParcelHandoff CourierSheet): a new
  // parcel mints its label with the pickup in one request ('create'); a
  // labelled parcel books again ('pickup'). Both carry the orders and the
  // buyer so the sheet can hand over to Send it yourself. Adding cards to an
  // existing parcel skips the sheet; that parcel is already arranged.
  const [shipSheet, setShipSheet] = useState<
    | { mode: 'create'; orderIds: string[]; recipient: RecipientInfo | null }
    | { mode: 'pickup'; trackingNumber: string; orderIds: string[]; recipient: RecipientInfo | null; canSendMyself: boolean }
    | null
  >(null);
  // "Also send this buyer's other orders in the same parcel", per card (keyed
  // by the card's first order id). Off by default: combining is the seller's
  // call, since a label for cards they do not have in hand is hard to undo.
  const [combineFor, setCombineFor] = useState<Record<string, boolean>>({});
  const [pickupInfo, setPickupInfo] = useState<PickupInfo | null>(null);
  const [pickupBusyPno, setPickupBusyPno] = useState<string | null>(null);
  const createLabel = async (orderIds: string[], attachToTrackingNumber?: string, shipMethod?: ShipMethod) => {
    setLabelBusyIds(orderIds);
    try {
      const res = await fetch('/api/orders/label/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ orderIds, attachToTrackingNumber, shipMethod }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || 'label create failed');
      showToast(
        attachToTrackingNumber ? t('parcel.created')
          : data?.pickupBooked ? t('parcel.createdPickup')
          : t('parcel.createdPickupFailed'),
        shipMethod === 'pickup' && !attachToTrackingNumber && !data?.pickupBooked ? 'error' : 'success',
      );
      await fetchShipments();
      if (data?.manual !== true) await openLabel(orderIds[0]);
    } catch (err) {
      console.error('Create label failed:', err);
      showToast(t('parcel.createFailed'), 'error');
    } finally {
      setLabelBusyIds([]);
    }
  };

  // Book a Flash courier for a parcel that already has its label: the booked
  // courier never came or Flash cancelled it, or a drop-off label made before
  // 2026-11-16 never reached a counter.
  const bookPickup = async (trackingNumber: string) => {
    setPickupBusyPno(trackingNumber);
    try {
      const res = await fetch('/api/orders/label/pickup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ trackingNumber }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(t(data?.code === 'PICKUP_RECENT' ? 'parcel.pickupRecent' : 'parcel.pickupFailed'), 'error');
      } else {
        showToast(t('parcel.pickupBookedToast'), 'success');
      }
      await fetchShipments();
    } catch (err) {
      console.error('Book pickup failed:', err);
      showToast(t('parcel.pickupFailed'), 'error');
    } finally {
      setPickupBusyPno(null);
    }
  };

  // Send it yourself: the seller took the parcel to any counter, paid there,
  // and enters the number from the receipt. No label yet: lib/parcels shipSelf
  // (no Flash waybill is minted). An unused label already exists (a cancelled
  // courier, an old drop-off label): handOffParcel. Either way the order
  // moves to shipped, the buyer is told and 17TRACK follows the number.
  const [sendSheet, setSendSheet] = useState<{ orderIds: string[]; recipient: RecipientInfo | null; labelled: boolean } | null>(null);
  const [sendBusy, setSendBusy] = useState(false);
  const sendMyself = async (sheet: { orderIds: string[]; labelled: boolean }, carrier: string, trackingNumber: string) => {
    setSendBusy(true);
    try {
      const res = await fetch(sheet.labelled ? '/api/orders/label/handoff' : '/api/orders/label/self-ship', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ orderIds: sheet.orderIds, carrier, trackingNumber }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(t(data?.code === 'TRACKING_REQUIRED' ? 'parcel.trackingRequired' : 'parcel.sendMyselfFailed'), 'error');
        return;
      }
      setSendSheet(null);
      showToast(t('parcel.sendMyselfDone'), 'success');
      await fetchShipments();
    } catch (err) {
      console.error('Send it yourself failed:', err);
      showToast(t('parcel.sendMyselfFailed'), 'error');
    } finally {
      setSendBusy(false);
    }
  };

  // Can't send this order (components/ParcelHandoff CantSendSheet): the card
  // sold somewhere else, is lost or damaged. /api/orders/seller-cancel refunds
  // the buyer at once and takes the listing down; the sheet stays open as the
  // receipt (`cantSendDone`) and asks whether anything else is already gone.
  const [cantSendSheet, setCantSendSheet] = useState<{ items: CantSendItem[] } | null>(null);
  const [cantSendBusy, setCantSendBusy] = useState(false);
  const [cantSendDone, setCantSendDone] = useState<{ amountThb: number } | null>(null);
  const cantSend = async (orderIds: string[], reason: SellerCancelReason) => {
    setCantSendBusy(true);
    try {
      const res = await fetch('/api/orders/seller-cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ orderIds, reason }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(
          t(data?.code === 'NOT_UNSHIPPED' ? 'parcel.cantSendAlreadyLeft'
            : data?.code === 'AUCTION_ORDER' ? 'parcel.cantSendAuction'
            : 'parcel.cantSendFailed'),
          'error',
        );
        // The order moved under the sheet (shipped, or already cancelled):
        // show the list as it is now.
        if (res.status === 409) { setCantSendSheet(null); await fetchShipments(); }
        return;
      }
      setCantSendDone({ amountThb: Number(data?.amountThb) || 0 });
      if (Array.isArray(data?.failed) && data.failed.length > 0) showToast(t('parcel.cantSendPartial'), 'error');
      await fetchShipments();
    } catch (err) {
      console.error('Seller cancel failed:', err);
      showToast(t('parcel.cantSendFailed'), 'error');
    } finally {
      setCantSendBusy(false);
    }
  };

  // Buyer: ask to cancel an order the seller has not shipped (lib/orderDisputes
  // canBuyerCancelUnshipped). It files a support ticket; the team refunds.
  const [cancelBusyGroup, setCancelBusyGroup] = useState<string | null>(null);
  const cancelUnshipped = async (transferGroup: string) => {
    if (!window.confirm(t('orderActions.cancelUnshippedConfirm'))) return;
    setCancelBusyGroup(transferGroup);
    try {
      const res = await fetch('/api/orders/cancel-unshipped', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ transferGroup }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || 'cancel failed');
      showToast(t(data?.alreadyOpen ? 'orderActions.cancelUnshippedAlready' : 'orderActions.cancelUnshippedDone'), 'success');
    } catch (err) {
      console.error('Cancel unshipped failed:', err);
      showToast(t('orderActions.cancelUnshippedFailed'), 'error');
    } finally {
      setCancelBusyGroup(null);
    }
  };

  const openLabel = async (orderId: string) => {
    setLabelModal({ orderId, savedUri: null, savedFilename: null, loading: true, error: null });
    try {
      // Step 1: request a signed URL from the server (cookies attached so
      // we can prove the caller is the order's seller). The response is a
      // self-authenticating URL valid for ~5 minutes — it lets the eventual
      // PDF fetch authenticate by query-string token instead of cookies.
      const urlRes = await fetch(`/api/orders/${orderId}/label/url`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!urlRes.ok) {
        const data = await urlRes.json().catch(() => ({}));
        setLabelModal({
          orderId,
          savedUri: null,
          savedFilename: null,
          loading: false,
          // Live-break spot orders have no per-order label (the button is
          // hidden for them, but the 409 guard can still be reached via a
          // stale list) — localize that refusal instead of echoing raw JSON.
          error: data.code === 'LIVE_BREAK_ORDER'
            ? t('profile.liveBreakLabelBlocked')
            : data.error || `Server returned ${urlRes.status}`,
        });
        return;
      }
      const { url: signedUrl } = await urlRes.json();

      const isCapacitor =
        typeof window !== 'undefined' &&
        !!(window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.();

      // Web branch: the response's Content-Disposition: attachment header
      // makes browsers trigger their native download flow on same-window
      // navigation. Nothing else needed.
      if (!isCapacitor) {
        // Preflight first so Flash recovery errors land in the modal rather
        // than as a raw JSON page in the download bar.
        const preflight = await fetch(signedUrl, { credentials: 'include' });
        if (!preflight.ok) {
          const data = await preflight.json().catch(() => ({}));
          setLabelModal({
            orderId,
            savedUri: null,
            savedFilename: null,
            loading: false,
            error: data.error || `Server returned ${preflight.status}`,
          });
          return;
        }
        setLabelModal({ orderId: null, savedUri: null, savedFilename: null, loading: false, error: null });
        window.location.href = signedUrl;
        return;
      }

      // Native (Android) branch: pull the PDF into JS as a blob, write it to
      // app-private Documents via @capacitor/filesystem, then surface an
      // Open/Print affordance that hands the saved file to the system share
      // sheet (Android exposes Print there as a target).
      //
      // Why not WebView DownloadManager: Capacitor's default download
      // listener forwards the URL to a generic system Intent and silently
      // no-ops if no default PDF viewer is registered. Writing the bytes
      // ourselves bypasses that and never leaves the app.
      const pdfRes = await fetch(signedUrl, { credentials: 'include' });
      if (!pdfRes.ok) {
        const data = await pdfRes.json().catch(() => ({}));
        setLabelModal({
          orderId,
          savedUri: null,
          savedFilename: null,
          loading: false,
          error: data.error || `Server returned ${pdfRes.status}`,
        });
        return;
      }

      const blob = await pdfRes.blob();
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = reader.result as string;
          // Strip the "data:application/pdf;base64," prefix — Filesystem
          // expects raw base64.
          resolve(result.split(',')[1] || '');
        };
        reader.onerror = () => reject(reader.error || new Error('Failed to read PDF blob'));
        reader.readAsDataURL(blob);
      });

      // Prefer the server's filename when available so it matches the
      // name the seller would see if they downloaded on web.
      const cd = pdfRes.headers.get('Content-Disposition') || '';
      const m = cd.match(/filename="?([^";]+)"?/i);
      const filename = m?.[1] || `cardstreet-${orderId}.pdf`;

      const { Filesystem, Directory } = await import('@capacitor/filesystem');
      const result = await Filesystem.writeFile({
        path: `cardstreet/labels/${filename}`,
        data: base64,
        directory: Directory.Documents,
        recursive: true,
      });

      setLabelModal({
        orderId,
        savedUri: result.uri,
        savedFilename: filename,
        loading: false,
        error: null,
      });
      showToast(t('profile.labelSavedToast'), 'success');
    } catch (err: any) {
      setLabelModal({
        orderId,
        savedUri: null,
        savedFilename: null,
        loading: false,
        error: err?.message || 'Network error',
      });
    }
  };

  // Hand the saved PDF to the system share sheet (Android lists Print there).
  const shareSavedLabel = async () => {
    if (!labelModal.savedUri) return;
    try {
      const { Share } = await import('@capacitor/share');
      await Share.share({
        title: 'Shipping Label',
        text: labelModal.savedFilename || 'Shipping label',
        url: labelModal.savedUri,
        dialogTitle: 'Open or print label',
      });
    } catch (err: any) {
      // User cancelling the share sheet throws; ignore that and only
      // surface real failures.
      if (err?.message && !/cancel/i.test(err.message)) {
        console.error('[Label] Share failed:', err);
        showToast(err.message, 'error');
      }
    }
  };

  // Open / Print: an ACTION_VIEW chooser ("Open with...") for the saved PDF,
  // so the tap lands in the seller's PDF viewer, where Print lives. The share
  // sheet used here before read as "send this somewhere", and sellers could
  // not find the label. openWithDefault:false forces the chooser even when a
  // default viewer is set — the popup IS the affordance. Falls back to the
  // share sheet on a binary that predates the plugin (UNIMPLEMENTED) or a
  // phone with no PDF viewer (plugin code '8'), so the label stays reachable.
  const openSavedLabel = async () => {
    if (!labelModal.savedUri) return;
    try {
      const { FileOpener } = await import('@capacitor-community/file-opener');
      await FileOpener.open({
        filePath: labelModal.savedUri,
        contentType: 'application/pdf',
        openWithDefault: false,
      });
      return;
    } catch (err: any) {
      console.warn('[Label] File opener unavailable, falling back to share:', err?.code || err?.message || err);
    }
    await shareSavedLabel();
  };

  const closeLabel = () => {
    setLabelModal({ orderId: null, savedUri: null, savedFilename: null, loading: false, error: null });
  };

  const handleCompleteOrder = (orderIds: string[]) => {
    setReviewModalOrderIds(orderIds);
    setReviewScore(5);
    setReviewComment('');
  };

  const executeCompleteOrder = async () => {
    if (!reviewModalOrderIds || reviewModalOrderIds.length === 0) return;
    setIsProcessingAction(true);
    try {
      // Complete every order in the transfer group (the buyer received one
      // parcel). The review rides only the first order — one purchase, one
      // review — so a five-item group doesn't mint five identical ratings.
      let firstError: string | null = null;
      let completedAny = false;
      for (let i = 0; i < reviewModalOrderIds.length; i++) {
        const res = await fetch('/api/orders/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            orderId: reviewModalOrderIds[i],
            reviewScore: i === 0 ? (reviewScore || null) : null,
            reviewComment: i === 0 ? reviewComment : ''
          })
        });
        if (res.ok) {
          completedAny = true;
        } else if (!firstError) {
          const data = await res.json().catch(() => ({}));
          firstError = data.error || `Server returned ${res.status}`;
        }
      }

      if (completedAny) {
        setReviewModalOrderIds(null);
        fetchOrders(); // Refresh
      }
      if (firstError) {
        showToast('Failed: ' + firstError, 'error');
      }
    } catch (error) {
      console.error('Error completing order:', error);
    } finally {
      setIsProcessingAction(false);
    }
  };

  const handleLogout = async () => {
    if (user?.provider === 'guest') {
      localStorage.removeItem('cardstreet-guest');
    } else {
      await supabase.auth.signOut();
    }
    // Clear per-session client state so the next signed-out / signed-in user
    // doesn't see the previous account's cart on first render.
    localStorage.removeItem('cardstreet-cart');
    window.location.reload();
  };

  const updateSettings = async (field: string, value: boolean) => {
    setSettings(prev => ({ ...prev, [field]: value }));
    try {
      await fetch('/api/profile/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [field]: value })
      });
    } catch (error) {
      console.error('Error updating settings:', error);
      // Revert on error
      setSettings(prev => ({ ...prev, [field]: !value }));
    }
  };

  const saveProfile = async () => {
    // A phone is required to buy or sell (the courier needs it). Don't block a
    // bio-only save when it's still empty, but reject a malformed number early
    // so the user fixes it here instead of hitting the checkout gate later.
    if (editPhone.trim() && !isValidThaiPhone(editPhone)) {
      showToast(t('profile.invalidPhone'), 'error');
      return;
    }
    setIsLoading(true);
    try {
      const res = await fetch('/api/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          display_name: editName,
          username: editUsername,
          phone_number: editPhone,
          bio: editBio,
          ...editAddress
        })
      });

      const data = await res.json();
      if (res.ok) {
          setProfileData((prev: any) => ({
            ...prev,
            display_name: editName,
            username: editUsername,
            phone_number: editPhone,
            bio: editBio,
            ...editAddress
          }));
          onDisplayNameChange?.(editName);
          showToast('Profile updated successfully', 'success');
      } else {
          showToast(data.error || 'Failed to update profile', 'error');
      }
    } catch (error: any) {
      console.error('Error saving profile:', error);
      const detail = error?.message ? `: ${error.message}` : '';
      showToast(`Couldn't save your profile${detail}. Please try again, or contact support if it keeps happening.`, 'error');
    }
    setIsLoading(false);
  };

  // Upload a new profile photo: downscale, push to the 'avatars' bucket under
  // the user's own folder, then store the public URL on user_metadata so it
  // surfaces everywhere user.avatar is read. Cache-bust the URL so the new
  // image shows immediately instead of a stale CDN copy.
  const handleAvatarSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow re-picking the same file later
    if (!file || !user) return;
    if (!file.type.startsWith('image/')) {
      showToast('Please choose an image file', 'error');
      return;
    }

    setAvatarUploading(true);
    try {
      const blob = await downscaleImage(file, 512);
      const path = `${user.id}/${Date.now()}.jpg`;
      const { data, error } = await supabase.storage
        .from('avatars')
        .upload(path, blob, { contentType: 'image/jpeg', upsert: true });
      if (error) throw error;

      const publicUrl = supabase.storage.from('avatars').getPublicUrl(data.path).data.publicUrl;
      const bustUrl = `${publicUrl}?v=${Date.now()}`;

      const { error: updateError } = await supabase.auth.updateUser({ data: { avatar_url: bustUrl } });
      if (updateError) throw updateError;

      // Mirror the URL onto the profiles table too. The seller/shop pages read
      // profiles.avatar_url (via the public_profiles view), which is otherwise
      // only seeded once at signup from the OAuth (Gmail) picture — so without
      // this, the shop kept showing the stale Gmail avatar. Fail-soft: the
      // user's own profile already reflects the new photo via user_metadata.
      const { error: profileAvatarError } = await supabase
        .from('profiles')
        .update({ avatar_url: bustUrl })
        .eq('id', user.id);
      if (profileAvatarError) {
        console.error('Failed to mirror avatar to profiles table:', profileAvatarError);
      }

      setAvatarOverride(bustUrl);
      showToast('Profile photo updated', 'success');
    } catch (err: any) {
      console.error('Avatar upload failed:', err);
      showToast(err?.message || "Couldn't update your photo. Please try again.", 'error');
    } finally {
      setAvatarUploading(false);
    }
  };

  // Open panel handlers
  const openPanel = (panel: ActivePanel) => {
    setActivePanel(panel);
    // Track Orders loads from its activePanel effect, which does not re-run
    // when the panel is already open (an order push tapped while on it).
    if (panel === 'orders' && activePanelRef.current === 'orders') fetchOrders();
    // Sales History, the Seller Dashboard's sub-panel. The dashboard itself
    // loads its lists from the activePanel effect above.
    if (panel === 'sales') fetchSales();
    if (panel === 'account' && user) {
      // profiles.display_name is the saved name; user.name can still be the
      // Google full_name, and seeding from it made the next save revert the
      // user's chosen name.
      setEditName(profileData?.display_name || user.name);
      setEditUsername(profileData?.username || '');
      setEditPhone(profileData?.phone_number || '');
      setEditBio(profileData?.bio || '');
      setEditAddress({
        address: profileData?.address || '',
        district: profileData?.district || '',
        state: profileData?.state || '',
        province: profileData?.province || '',
        postcode: profileData?.postcode || ''
      });
    }
  };

  // The Seller Dashboard opens on the parcels when something waits for a
  // label, otherwise on the sales; an order push or link names the view.
  const openSellerDashboard = (view?: 'toShip' | 'sales') => {
    setDashboardView(view ?? (toShip.count > 0 ? 'toShip' : 'sales'));
    setActivePanel('payouts');
  };

  // Menu sections
  const baseMenuSections = [
    // Collector Pass entry — opens the shell's Rewards Hub sheet (which
    // renders above these z-[200] panels) via the window event MobileHome
    // listens for. Beta-gated so nothing shows while the system is dark.
    ...(hasBeta('rewards')
      ? [{
          title: t('rewards.menuSection'),
          items: [
            { name: t('rewards.menuTitle'), icon: Gift, action: () => { window.dispatchEvent(new Event('cs:openRewards')); }, color: 'text-amber-400' }
          ]
        }]
      : []),
    {
      title: t('profile.account'),
      items: [
        { name: t('profile.editProfile'), icon: User, panel: 'account' as ActivePanel, color: 'text-brand-cyan' }
      ]
    },
    {
      title: t('profile.ordersSales'),
      items: [
        { name: t('profile.trackOrders'), icon: Package, panel: 'orders' as ActivePanel, color: 'text-blue-400' },
        // Buyer to seller chat. Hidden only when the server says the chat
        // tables do not exist yet.
        ...(chatUnread.available
          ? [{ name: t('chat.title'), icon: MessageCircle, panel: 'messages' as ActivePanel, color: 'text-brand-green', badge: chatUnread.unread }]
          : []),
        // Listings the buyer is watching (the eye on a tile).
        { name: t('watch.listTitle'), icon: Eye, panel: 'watching' as ActivePanel, color: 'text-brand-cyan' },
        // OBO offers inbox (received as seller + made as buyer). Flag-gated so
        // nothing appears while the feature is dark.
        ...(process.env.NEXT_PUBLIC_ENABLE_OFFERS === '1'
          ? [{ name: t('offer.menuTitle'), icon: Tag, panel: 'offers' as ActivePanel, color: 'text-brand-cyan', badge: offerBadge.actionable }]
          : []),
        // Live-breaks show manager. Beta-gated: renders only with the
        // 'live_broadcast' grant (useBetaFeatures fails closed).
        ...(hasBeta('live_broadcast')
          ? [{ name: t('live.myShows.menuTitle'), icon: Radio, panel: 'liveShows' as ActivePanel, color: 'text-brand-red' }]
          : []),
        // Seller Dashboard: earnings, the parcels to pack (Pending Shipments
        // had its own row until 2026-11-03), the latest sales with Sales
        // History one tap deeper, shop settings and the Stripe account. The
        // badge is the parcels still waiting for a label.
        { name: t('profile.sellerDashboard'), icon: LayoutDashboard, action: () => openSellerDashboard(), color: 'text-brand-cyan', badge: toShip.count }
      ]
    },
    // Settings sits directly above Support: the day-to-day sections (account,
    // orders, sales) come first, the rarely-touched ones last.
    {
      title: t('profile.securityNotifications'),
      items: [
        { name: t('profile.settings'), icon: Settings, panel: 'settings' as ActivePanel, color: 'text-purple-400' }
      ]
    },
    {
      title: t('profile.support'),
      items: [
        { name: t('profile.supportCenter'), icon: HelpCircle, panel: 'support' as ActivePanel, color: 'text-slate-400' }
      ]
    },
    {
      title: t('profile.proSection'),
      items: [
        // Standalone route (not a slide panel) — premium features live at
        // /premium, /grade, /trade, /insights outside the tab shell.
        // Hidden while the plan is off (lib/entitlements.ts). Kept in the array
        // shape rather than deleted so restoring it is one flag.
        ...(CONSUMER_PRO_ENABLED
            ? [{ name: t('profile.cardstreetPro'), icon: Crown, action: () => { window.location.href = '/premium'; }, color: 'text-brand-cyan', special: true }]
            : [])
      ]
    }
  ];

  const isPartner = user?.isPartner || profileData?.role === 'partner' || !!profileData?.partner_joined_at;
  // Operations slots in just before Settings + Support + Pro (the last three
  // sections), so Settings stays directly above Support for partners too;
  // index computed rather than hardcoded because the Rewards section above is
  // conditional and would shift a fixed slice point.
  const opsInsertAt = baseMenuSections.length - 3;
  const menuSections = isPartner ? [
    ...baseMenuSections.slice(0, opsInsertAt),
    {
      title: t('profile.operations'),
      items: [
        { name: t('profile.partnerDashboard'), icon: ShoppingBag, action: onNavigatePartner, color: 'text-brand-green', special: true }
      ]
    },
    ...baseMenuSections.slice(opsInsertAt)
  ] : baseMenuSections;

  // Guest/Logged out view
  if (!user) {
    return (
      <>
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          className="space-y-8 py-10 flex flex-col items-center justify-center min-h-[70vh]"
        >
          <div className="text-center space-y-4">
            <div className="w-24 h-24 rounded-[2.8rem] glass mx-auto flex items-center justify-center border border-brand-cyan/20 shadow-2xl shadow-brand-cyan/10 relative overflow-hidden group">
              <div className="absolute inset-0 bg-gradient-to-br from-brand-cyan/10 to-brand-green/10"></div>
              <Lock className="w-10 h-10 text-brand-cyan relative z-10 group-hover:scale-110 transition-transform duration-500" />
            </div>
            <div className="space-y-2 px-4">
              <h2 className="text-3xl font-black text-white tracking-tight uppercase leading-tight italic skew-x-[-10deg]">
                {t('profile.joinCardStreet')} <span className="text-transparent bg-clip-text bg-gradient-to-r from-brand-cyan to-brand-green">Cardstreet</span>
              </h2>
              <p className="text-sm text-slate-400 font-medium leading-relaxed max-w-[280px] mx-auto">
                {t('profile.createAccountDesc')}
              </p>
            </div>
          </div>

          <div className="w-full space-y-3 px-4 max-w-sm">
            <button
              onClick={() => setIsAuthModalOpen(true)}
              className="w-full h-14 bg-gradient-to-r from-brand-cyan to-brand-green hover:shadow-lg hover:shadow-brand-cyan/30 active:scale-95 rounded-2xl flex items-center justify-center gap-3 transition-all group font-black text-brand-darker uppercase tracking-wide text-sm"
            >
              <span>{t('profile.createAccountBtn')}</span>
              <ChevronRight className="w-5 h-5 group-hover:translate-x-1 transition-transform" />
            </button>

            <button
              onClick={() => setIsAuthModalOpen(true)}
              className="w-full h-12 bg-white/5 hover:bg-white/10 active:bg-white/15 rounded-xl flex items-center justify-center gap-2 transition-all border border-white/10 text-slate-300 font-semibold"
            >
              <span>{t('profile.alreadyHaveAccount')}</span>
            </button>

          </div>
        </motion.div>
        <AuthModal isOpen={isAuthModalOpen} onClose={() => setIsAuthModalOpen(false)} />
      </>
    );
  }

  return (
    <div className="relative min-h-screen pb-20">
      {/* Main Profile View */}
      <AnimatePresence mode="wait">
        {activePanel === 'none' && (
          <motion.div
            key="main"
            variants={fadeVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="space-y-8 py-6"
          >
            {/* Back from Stripe's hosted onboarding. Same card as /sell, shown
                on the return only: this is the moment the seller has finished
                something effortful and has no idea what is left. */}
            {sellerChecklistState && (
              <SellerChecklist
                state={sellerChecklistState}
                hasListing={hasAnyListing}
                onFixShipping={() => setActivePanel('account')}
                onSetupPayouts={() => setActivePanel('payouts')}
                onList={() => window.dispatchEvent(new Event('cs-open-vault'))}
                onDismiss={() => setSellerChecklistState(null)}
              />
            )}

            {/* "How did you hear about us" — renders only for accounts whose
                acquisition channel the cookie never captured, once, dismissible.
                Here rather than in the shell chrome: it must not compete with a
                task the user is mid-way through. */}
            <AttributionSurvey />

            {/* Profile Header */}
            <div className="text-center pb-4">
              <div className="relative w-24 h-24 mx-auto mb-5">
                {rewardsFrame && FRAME_STYLES[rewardsFrame] ? (
                  /* A worn frame is round everywhere else, so it is round here too. */
                  <AvatarFrame frame={rewardsFrame} size={96} gap={3}>
                    <img src={avatarOverride || user.avatar} className="w-full h-full object-cover" alt={user.name} />
                  </AvatarFrame>
                ) : (
                  <div className="w-24 h-24 rounded-[2.8rem] glass flex items-center justify-center p-1.5 border border-brand-cyan/20 group overflow-hidden shadow-2xl">
                    <div className="w-full h-full rounded-[2.5rem] bg-slate-900 flex items-center justify-center overflow-hidden border border-white/10">
                      <img src={avatarOverride || user.avatar} className="w-full h-full object-cover group-hover:scale-110 transition-transform duration-700" alt={user.name} />
                    </div>
                  </div>
                )}
                {user.provider !== 'guest' && (
                  <>
                    <button
                      type="button"
                      onClick={() => avatarInputRef.current?.click()}
                      disabled={avatarUploading}
                      aria-label="Change profile photo"
                      className="absolute bottom-0 right-0 w-8 h-8 rounded-full bg-brand-cyan text-black flex items-center justify-center shadow-lg border-2 border-brand-darker active:scale-90 transition-transform disabled:opacity-60"
                    >
                      {avatarUploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Pencil className="w-3.5 h-3.5" />}
                    </button>
                    <input
                      ref={avatarInputRef}
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={handleAvatarSelect}
                    />
                  </>
                )}
              </div>
              <div className="space-y-1">
                <h3 className="text-2xl font-black text-white tracking-tight italic skew-x-[-10deg]">{profileData?.display_name || user.name}</h3>
                {/* The shop name is the identity here; the @username only
                    lives on in the shop's web address. The rank chip moved
                    into the coins pill in the header. */}
                {user.provider !== 'guest' ? (
                   <div className="min-h-[1.75rem] pt-2 flex items-center justify-center gap-4">
                     {followCounts && (
                       <>
                         <button
                           type="button"
                           onClick={() => openPanel('following')}
                           className="flex items-baseline gap-1.5 active:scale-95 transition-transform"
                         >
                           <span className="text-base font-black text-white tabular-nums">{followCounts.following.toLocaleString()}</span>
                           <span className="text-xs font-bold text-slate-400">{t('seller.following')}</span>
                         </button>
                         <span className="w-px h-4 bg-white/10" aria-hidden="true"></span>
                         <button
                           type="button"
                           onClick={() => openPanel('followers')}
                           className="flex items-baseline gap-1.5 active:scale-95 transition-transform"
                         >
                           <span className="text-base font-black text-white tabular-nums">{followCounts.followers.toLocaleString()}</span>
                           <span className="text-xs font-bold text-slate-400">{t('seller.followers')}</span>
                         </button>
                       </>
                     )}
                   </div>
                ) : (
                   <p className="text-[10px] uppercase tracking-[0.4em] text-brand-cyan font-black">
                     Temporary Director
                   </p>
                )}
              </div>


            </div>

            {/* Menu Sections */}
            <div className="space-y-6">
              {menuSections.map((section) => (
                <div key={section.title} className="space-y-3">
                  <h4 className="text-slate-700 text-[9px] font-black uppercase tracking-[0.4em] px-2">{section.title}</h4>
                  <div className="glass rounded-[2rem] border-white/5 overflow-hidden shadow-xl">
                    {section.items.map((item, idx) => (
                      <button
                        key={item.name}
                        onClick={() => item.action ? item.action() : item.panel && openPanel(item.panel)}
                        className={`w-full h-14 px-5 flex items-center justify-between group active:bg-white/[0.04] transition-colors ${idx !== section.items.length - 1 ? 'border-b border-white/[0.03]' : ''}`}
                      >
                        <div className="flex items-center gap-4">
                          <item.icon className={`w-5 h-5 ${item.color} group-hover:scale-110 transition-transform`} />
                          <span className={`text-sm font-semibold ${item.special ? 'text-white' : 'text-slate-300'} group-hover:text-white transition-colors`}>
                            {item.name}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          {/* Heterogeneous menu-item shapes — only the Messages, Offers and Seller Dashboard rows carry a badge. */}
                          {!!(item as { badge?: number }).badge && (
                            <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-brand-cyan text-brand-darker text-[10px] font-black flex items-center justify-center">
                              {(item as { badge?: number }).badge}
                            </span>
                          )}
                          <ChevronRight className="w-4 h-4 text-slate-700 group-hover:translate-x-1 transition-transform" />
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            {/* Sign Out */}
            <button
              onClick={handleLogout}
              className="w-full h-14 glass rounded-[2rem] text-brand-red/70 font-bold text-xs uppercase tracking-[0.2em] border-brand-red/10 active:scale-[0.98] transition-all mt-4 hover:text-brand-red hover:bg-brand-red/5 shadow-lg flex items-center justify-center gap-3"
            >
              <LogOut className="w-4 h-4" />
              {t('profile.signOut')}
            </button>

            {/* Account deletion — required to be reachable in-app by App Store
                Guideline 5.1.1(v). Guests have no server account, so hide it for them. */}
            {user?.provider !== 'guest' && (
              <div className="flex justify-center mt-6">
                <a
                  href="/delete"
                  className="text-[11px] text-slate-500 hover:text-brand-red underline underline-offset-4 transition-colors"
                >
                  {t('profile.deleteAccount')}
                </a>
              </div>
            )}

            {/* DBD Registration Banner — Thailand Department of Business
                Development e-commerce trust mark. Legal requirement for Thai
                online merchants; the linked page lets the public verify the
                business at dbdregistered.dbd.go.th. */}
            <div className="flex justify-center mt-10 pb-6">
              <a
                href="https://dbdregistered.dbd.go.th/api/public/shopinfo?param=264F801AB2642972F5E2CFBD3345A5B9F80CC9E827CEC2581CF516701D187501"
                target="_blank"
                rel="noopener noreferrer"
              >
                {/* Served from our own public/ folder: DBD's banner endpoint
                    sits behind a bot challenge that answers browser user
                    agents with an HTML page instead of the PNG, so the image
                    never loaded in the app (2026-11-03). The verification
                    link above still goes to DBD itself. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src="/dbd-registered.png"
                  alt="DBD Registered"
                  width={324}
                  height={154}
                  className="h-12 w-auto"
                />
              </a>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Slide-in Panels */}
      <AnimatePresence>
        {/* Every panel ends at the safe-area line (bottom-[var(--sab)]), not
            the viewport edge. The tab bar is a sibling of <main> painted above
            these panels, and it ends at that line too: with inset-0 the page
            scrolled on through the strip under the bar, past the gesture area. */}
        {/* Account Panel */}
        {activePanel === 'account' && (
          <motion.div
            key="account"
            variants={slideVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="fixed inset-x-0 top-0 bottom-[var(--sab)] bg-brand-darker z-[200] overflow-y-auto"
          >
            <div className="p-4 pt-16 space-y-6" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 120px)' }}>
              <div className="flex items-center gap-4 mb-6">
                <button onClick={() => setActivePanel('none')} className="p-2 -ml-2 hover:bg-white/5 rounded-xl transition-colors">
                  <ChevronLeft className="w-5 h-5 text-slate-400" />
                </button>
                <h2 className="text-lg font-black text-white uppercase tracking-wide">{t('profile.editProfile')}</h2>
              </div>

              <div className="space-y-4">
                <div className="space-y-2">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 flex items-center gap-2">
                    <User className="w-3 h-3" /> {t('profile.name')}
                  </label>
                  <input
                    type="text"
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    className="w-full h-12 px-4 bg-white/5 border border-white/10 rounded-xl text-white placeholder-slate-600 focus:border-brand-cyan/50 focus:outline-none transition-colors"
                    placeholder={t('profile.yourName')}
                  />
                </div>

                <div className="space-y-2">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 flex items-center gap-2">
                    <User className="w-3 h-3" /> {t('profile.username')}
                  </label>
                  <input
                    type="text"
                    value={editUsername}
                    onChange={(e) => setEditUsername(e.target.value)}
                    className="w-full h-12 px-4 bg-white/5 border border-white/10 rounded-xl text-white placeholder-slate-600 focus:border-brand-cyan/50 focus:outline-none transition-colors"
                    placeholder={t('profile.enterUniqueUsername')}
                    maxLength={20}
                  />
                  {profileData?.username_updated_at && (
                     <p className="text-[10px] text-slate-500 mt-1">
                        {t('profile.usernameChangeRule')}
                     </p>
                  )}
                </div>

                <div className="space-y-2">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 flex items-center gap-2">
                    <Store className="w-3 h-3" /> {t('profile.aboutShop')}
                  </label>
                  <textarea
                    value={editBio}
                    onChange={(e) => setEditBio(e.target.value)}
                    rows={4}
                    maxLength={500}
                    className="w-full px-4 py-3 bg-white/5 border border-white/10 rounded-xl text-white placeholder-slate-600 focus:border-brand-cyan/50 focus:outline-none transition-colors resize-none"
                    placeholder={t('profile.aboutShopPlaceholder')}
                  />
                  <p className="text-[10px] text-slate-600">{t('profile.aboutShopHint')}</p>
                </div>

                <div className="space-y-2">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 flex items-center gap-2">
                    <Mail className="w-3 h-3" /> {t('profile.email')}
                  </label>
                  <input
                    type="email"
                    value={user.email}
                    disabled
                    className="w-full h-12 px-4 bg-white/5 border border-white/10 rounded-xl text-slate-500 cursor-not-allowed"
                  />
                </div>

                <div className="space-y-2">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 flex items-center gap-2">
                    <Phone className="w-3 h-3" /> {t('profile.phoneNumber')} <span className="text-rose-400">*</span>
                  </label>
                  <input
                    type="tel"
                    value={editPhone}
                    onChange={(e) => setEditPhone(e.target.value)}
                    className="w-full h-12 px-4 bg-white/5 border border-white/10 rounded-xl text-white placeholder-slate-600 focus:border-brand-cyan/50 focus:outline-none transition-colors"
                    placeholder={t('profile.phonePlaceholder')}
                  />
                  <p className="text-[10px] text-slate-600">{t('profile.phoneRequiredHint')}</p>
                </div>

                <div className="space-y-2">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 flex items-center gap-2">
                    <MapPin className="w-3 h-3" /> {t('profile.shippingAddress')}
                  </label>
                  <p className="text-[10px] text-slate-600">{t('profile.pickupAddressHint')}</p>

                  <GooglePlacesAddressInput
                    id="profile-address-autocomplete"
                    defaultValue=""
                    placeholder={isThai ? 'พิมพ์ที่อยู่เพื่อค้นหาอัตโนมัติ...' : 'Search address to auto-fill...'}
                    className="w-full h-12 px-4 bg-white/5 border border-white/10 rounded-xl text-white placeholder-slate-600 focus:border-brand-cyan/50 focus:outline-none transition-colors"
                    onAddressParsed={(parsed: ParsedThaiAddress) => {
                      setEditAddress(prev => ({
                        ...prev,
                        address: parsed.detail_address || prev.address,
                        district: parsed.sub_district || prev.district,
                        state: parsed.district || prev.state,
                        province: parsed.province || prev.province,
                        postcode: parsed.postal_code || prev.postcode,
                      }));
                    }}
                  />
                  <p className="text-[10px] text-slate-600 mt-0.5">
                    {isThai ? 'เลือกจากรายการ แล้วแก้ไขด้านล่างได้' : 'Select from suggestions, then edit below if needed'}
                  </p>

                  <input
                    type="text"
                    value={editAddress.address}
                    onChange={(e) => setEditAddress(prev => ({ ...prev, address: e.target.value }))}
                    className="w-full h-12 px-4 bg-white/5 border border-white/10 rounded-xl text-white placeholder-slate-600 focus:border-brand-cyan/50 focus:outline-none transition-colors"
                    placeholder={t('profile.streetPlaceholder')}
                  />
                  <ThaiAddressFields
                    values={{
                      province: editAddress.province,
                      state: editAddress.state,
                      district: editAddress.district,
                      postcode: editAddress.postcode,
                    }}
                    onChange={(patch) => setEditAddress(prev => ({ ...prev, ...patch }))}
                  />
                </div>
              </div>

              <button
                onClick={saveProfile}
                disabled={isLoading}
                className="w-full h-14 bg-brand-cyan hover:bg-brand-cyan/90 text-black font-bold rounded-2xl flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
              >
                {isLoading ? (
                  <div className="w-5 h-5 border-2 border-black/20 border-t-black rounded-full animate-spin" />
                ) : (
                  <>
                    <Check className="w-5 h-5" />
                    {t('profile.saveChanges')}
                  </>
                )}
              </button>
            </div>
          </motion.div>
        )}

        {/* Settings Panel */}
        {activePanel === 'settings' && (
          <motion.div
            key="settings"
            variants={slideVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="fixed inset-x-0 top-0 bottom-[var(--sab)] bg-brand-darker z-[200] overflow-y-auto"
          >
            <div className="p-4 pt-16 space-y-6" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 120px)' }}>
              <div className="flex items-center gap-4 mb-6">
                <button onClick={() => setActivePanel('none')} className="p-2 -ml-2 hover:bg-white/5 rounded-xl transition-colors">
                  <ChevronLeft className="w-5 h-5 text-slate-400" />
                </button>
                <h2 className="text-lg font-black text-white uppercase tracking-wide">{t('profile.settingsPanel')}</h2>
              </div>

              {/* Appearance Section */}
              <div className="space-y-3">
                <h4 className="text-slate-500 text-[10px] font-bold uppercase tracking-widest px-1">{t('profile.appearance')}</h4>
                <div className="glass rounded-2xl border border-white/5 p-2 flex gap-2">
                  {([
                    { theme: 'dark' as const, label: t('profile.themeDark'), Icon: Moon },
                    { theme: 'light' as const, label: t('profile.themeLight'), Icon: Sun }
                  ]).map(({ theme, label, Icon }) => (
                    <button
                      key={theme}
                      onClick={() => updateTheme(theme)}
                      className={`flex-1 h-11 rounded-xl flex items-center justify-center gap-2 text-sm font-bold transition-colors ${
                        appSettings.theme === theme
                          ? 'bg-brand-cyan text-brand-darker'
                          : 'bg-white/5 text-slate-300'
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Preferences: display currency (moved here from the header —
                  its old slot now holds the Rewards coin chip) */}
              <div className="space-y-3">
                <h4 className="text-slate-500 text-[10px] font-bold uppercase tracking-widest px-1">{t('profile.preferences')}</h4>
                <div className="glass rounded-2xl border border-white/5 p-4 flex items-center justify-between">
                  <div className="flex items-center gap-3 min-w-0">
                    <Wallet className="w-5 h-5 text-brand-cyan shrink-0" />
                    <div className="min-w-0">
                      <p className="text-white font-semibold text-sm">{t('profile.displayCurrency')}</p>
                      <p className="text-slate-500 text-xs truncate">{t('profile.displayCurrencyHint')}</p>
                    </div>
                  </div>
                  <CurrencySwitcher
                    currentCurrency={appSettings.currency}
                    onCurrencyChange={(c) => updateCurrency(c)}
                  />
                </div>
              </div>

              {/* Security Section */}
              <div className="space-y-3">
                <h4 className="text-slate-500 text-[10px] font-bold uppercase tracking-widest px-1">{t('profile.security')}</h4>
                <div className="glass rounded-2xl border border-white/5 overflow-hidden">
                  <div className="p-4 flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <Shield className={`w-5 h-5 ${settings.two_factor_enabled ? 'text-brand-green' : 'text-slate-500'}`} />
                      <div>
                        <p className="text-white font-semibold text-sm">{t('profile.twoFactorAuth')}</p>
                        <p className="text-slate-500 text-xs flex items-center gap-1">
                          {settings.two_factor_enabled ? (
                            <>
                              <CheckCircle className="w-3 h-3 text-brand-green" />
                              <span className="text-brand-green">{t('profile.secured')}</span>
                            </>
                          ) : (
                            <>
                              <AlertCircle className="w-3 h-3 text-amber-500" />
                              <span className="text-amber-500">{t('profile.notEnabled')}</span>
                            </>
                          )}
                        </p>
                      </div>
                    </div>
                    <button
                      onClick={() => updateSettings('two_factor_enabled', !settings.two_factor_enabled)}
                      className={`w-12 h-7 rounded-full transition-colors relative ${settings.two_factor_enabled ? 'bg-brand-green' : 'bg-slate-700'}`}
                    >
                      <motion.div
                        animate={{ x: settings.two_factor_enabled ? 20 : 0 }}
                        className="absolute left-1 top-1 w-5 h-5 bg-white rounded-full shadow-lg"
                      />
                    </button>
                  </div>
                </div>
              </div>

              {/* Notifications Section */}
              <div className="space-y-3">
                <h4 className="text-slate-500 text-[10px] font-bold uppercase tracking-widest px-1">{t('profile.notifications')}</h4>
                <div className="glass rounded-2xl border border-white/5 overflow-hidden divide-y divide-white/5">
                  {[
                    { key: 'notify_price_drops', label: t('profile.priceDropAlerts'), desc: t('profile.priceDropAlertsDesc') },
                    { key: 'notify_order_updates', label: t('profile.orderUpdatesAlerts'), desc: t('profile.orderUpdatesAlertsDesc') },
                    { key: 'notify_marketing', label: t('profile.marketingAlerts'), desc: t('profile.marketingAlertsDesc') },
                    // Split email from push deliberately: a show announcement
                    // is welcome as a push and unwelcome as a 6am email far
                    // more often than the reverse, and one combined switch
                    // makes people turn off both.
                    { key: 'show_live_email', label: t('profile.liveShowEmail'), desc: t('profile.liveShowEmailDesc') },
                    { key: 'show_live_push', label: t('profile.liveShowPush'), desc: t('profile.liveShowPushDesc') }
                  ].map((item) => (
                    <div key={item.key} className="p-4 flex items-center justify-between">
                      <div className="flex items-center gap-3">
                        <Bell className="w-5 h-5 text-slate-500" />
                        <div>
                          <p className="text-white font-semibold text-sm">{item.label}</p>
                          <p className="text-slate-500 text-xs">{item.desc}</p>
                        </div>
                      </div>
                      <button
                        onClick={() => updateSettings(item.key, !settings[item.key as keyof UserSettings])}
                        className={`w-12 h-7 rounded-full transition-colors relative ${settings[item.key as keyof UserSettings] ? 'bg-brand-cyan' : 'bg-slate-700'}`}
                      >
                        <motion.div
                          animate={{ x: settings[item.key as keyof UserSettings] ? 20 : 0 }}
                          className="absolute left-1 top-1 w-5 h-5 bg-white rounded-full shadow-lg"
                        />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </motion.div>
        )}

        {/* Orders Panel */}
        {activePanel === 'orders' && (
          <motion.div
            key="orders"
            variants={slideVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="fixed inset-x-0 top-0 bottom-[var(--sab)] bg-brand-darker z-[200] overflow-y-auto"
          >
            <div className="p-4 pt-16 space-y-6" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 120px)' }}>
              <div className="flex items-center gap-4 mb-6">
                <button onClick={() => setActivePanel('none')} className="p-2 -ml-2 hover:bg-white/5 rounded-xl transition-colors">
                  <ChevronLeft className="w-5 h-5 text-slate-400" />
                </button>
                <h2 className="text-lg font-black text-white uppercase tracking-wide">{isThai ? 'ติดตามคำสั่งซื้อ' : 'Track Orders'}</h2>
              </div>

              <div className="space-y-4">
                {orders.length === 0 && ordersLoading && viewerId ? (
                  <div className="flex justify-center py-12">
                    <Loader2 className="w-8 h-8 animate-spin text-brand-cyan" />
                  </div>
                ) : orders.length === 0 ? (
                  <div className="text-center py-12 space-y-4">
                    <Package className="w-12 h-12 text-slate-700 mx-auto" />
                    {ordersError ? (
                      <>
                        <p className="text-red-400 text-sm">Couldn&apos;t load orders</p>
                        <p className="text-slate-500 text-xs px-4">{ordersError}</p>
                      </>
                    ) : (
                      <p className="text-slate-500 text-sm">No active orders</p>
                    )}
                  </div>
                ) : (
                  // One card per checkout: a multi-item purchase is one payment
                  // and one parcel (see lib/orderGroups), so its rows render as
                  // item lines inside a single card with one shared timeline.
                  groupByTransferGroup(orders).map((group) => {
                    const order = group[0];
                    // What the buyer paid: list prices less their voucher (lib/orderGroups).
                    const groupTotal = group.reduce((sum, o) => sum + buyerPaidOf(o), 0);
                    const groupDiscount = group.reduce((sum, o) => sum + (Number(o.discount_amount) || 0), 0);
                    return (
                    <div
                      key={order.id}
                      id={group.some((o) => o.id === focusOrderId) ? `order-card-${focusOrderId}` : undefined}
                      className={`glass p-4 rounded-2xl border space-y-4 ${
                        group.some((o) => o.id === focusOrderId)
                          ? 'border-brand-cyan/60 ring-2 ring-brand-cyan/40'
                          : 'border-white/5'
                      }`}
                    >
                      {/* Order Header — one row per item in the parcel */}
                      {group.map((item) => {
                        const itemImage = rowDisplayImage(item);
                        return (
                        <div key={item.id} className="flex items-start gap-3">
                          <div className="w-16 h-16 rounded-xl bg-slate-800 overflow-hidden flex-shrink-0">
                            {itemImage && (
                              <img
                                src={getThumbnailUrl(itemImage)}
                                alt="Card"
                                loading="lazy"
                                decoding="async"
                                className="w-full h-full object-cover"
                              />
                            )}
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="text-white font-semibold text-sm truncate">
                              {rowDisplayName(item, t, 'profile.cardOrder')}
                            </p>
                            <OrderCardMeta cardData={item.listing?.card_data} condition={item.listing?.condition} />
                            <p className="text-brand-cyan font-bold text-sm mt-1">฿{item.total_amount?.toLocaleString()}</p>
                          </div>
                        </div>
                        );
                      })}

                      {/* Footer: the parcel total for a multi-item checkout, and
                          the voucher line whenever one was used, so the figure
                          here is the one on the buyer's card statement. */}
                      {(group.length > 1 || groupDiscount > 0) && (
                        <div className="border-t border-white/5 pt-3 space-y-1">
                          {groupDiscount > 0 && (
                            <div className="flex items-center justify-between">
                              <span className="text-slate-500 text-xs">{t('rewards.discount')}</span>
                              <span className="text-amber-300 font-bold text-xs">-฿{groupDiscount.toLocaleString()}</span>
                            </div>
                          )}
                          <div className="flex items-center justify-between">
                            <span className="text-slate-500 text-xs">
                              {group.length > 1
                                ? (isThai ? `${group.length} รายการ · จัดส่งเป็นพัสดุเดียว` : `${group.length} items · ships as one parcel`)
                                : (isThai ? 'ยอดที่ชำระ' : 'Paid')}
                            </span>
                            <span className="text-brand-cyan font-bold text-sm">฿{groupTotal.toLocaleString()}</span>
                          </div>
                        </div>
                      )}

                      <OrderTrackingTimeline order={order} isThai={isThai} />

                      {/* Order pushes land on this card, not the order page, so
                          the collection link has to be here too. */}
                      {cardAddedToCollection(order.status, !!order.break_spot_id) && (
                        <button
                          onClick={() => {
                            setActivePanel('none');
                            window.dispatchEvent(new Event('cs-open-vault'));
                          }}
                          className="w-full flex items-center justify-between gap-3 text-left text-xs font-bold"
                        >
                          <span className="min-w-0 text-slate-300">
                            <CheckCircle className="w-3.5 h-3.5 inline-block mr-1.5 -mt-0.5 text-brand-green" />
                            {t('orderActions.addedToCollection')}
                          </span>
                          <span className="shrink-0 text-brand-cyan">{t('orderActions.viewCollection')} →</span>
                        </button>
                      )}

                      {/* Buyer Action required — confirms the whole parcel */}
                      {(order.status === 'shipped' || order.status === 'out_for_delivery' || order.status === 'delivered') && (
                        <button
                          onClick={() => handleCompleteOrder(group.map((o) => o.id))}
                          className="w-full h-10 mt-2 bg-brand-cyan text-brand-darker font-bold rounded-xl text-xs uppercase tracking-widest hover:bg-white transition-colors"
                        >
                          {isThai ? 'ยืนยันการรับพัสดุและรีวิว' : 'Confirm Delivery & Review'}
                        </button>
                      )}
                      {/* Labelled but never scanned: a parcel that left outside
                          our waybill arrives without the status ever moving,
                          so the buyer who holds it can still close the order
                          (/api/orders/complete accepts this case). Quieter
                          than the confirm above: most label_generated parcels
                          are simply still with the seller. */}
                      {order.status === 'label_generated' && hasShippingLabel(order) && (
                        <button
                          onClick={() => handleCompleteOrder(group.map((o) => o.id))}
                          className="w-full h-10 mt-2 border border-brand-cyan/30 text-brand-cyan font-bold rounded-xl text-xs uppercase tracking-widest hover:bg-brand-cyan/10 transition-colors"
                        >
                          {t('orderActions.receivedEarly')}
                        </button>
                      )}
                      {/* Seller has not shipped: from day seven the buyer may ask to
                          cancel (a support ticket; the team refunds). Before that, say
                          when they can. */}
                      {!order.break_spot_id && group.every((o) => isUnshippedOrder(o, o.shipping_labels?.[0])) && (
                        group.every((o) => canBuyerCancelUnshipped(o, o.shipping_labels?.[0])) ? (
                          <button
                            onClick={() => order.transfer_group && cancelUnshipped(order.transfer_group)}
                            disabled={cancelBusyGroup === order.transfer_group || !order.transfer_group}
                            className="w-full h-10 mt-2 border border-rose-500/40 text-rose-300 font-bold rounded-xl text-xs uppercase tracking-widest hover:bg-rose-500/10 transition-colors disabled:opacity-50"
                          >
                            {t('orderActions.cancelUnshipped')}
                          </button>
                        ) : (() => {
                          const at = buyerCancelDate(order.created_at);
                          return at ? (
                            <p className="text-[11px] text-slate-500 mt-2">
                              {t('orderActions.cancelUnshippedHint').replace('{date}', at.toLocaleDateString(isThai ? 'th-TH' : 'en-GB', { day: 'numeric', month: 'short' }))}
                            </p>
                          ) : null;
                        })()
                      )}

                      {/* Review and report live here too, so an order that completed
                          on its own (the 48h auto-release) still has both paths. */}
                      {canReviewOrder(order) && order.status !== 'disputed' && (
                        order.review ? (
                          <button
                            onClick={() => setReviewSheetOrder(order)}
                            className="w-full mt-2 text-left text-amber-300 text-xs font-bold"
                          >
                            {t('orderActions.yourReview')}: {'★'.repeat(order.review.rating)} · {t('orderActions.editReview')}
                          </button>
                        ) : (
                          <button
                            onClick={() => setReviewSheetOrder(order)}
                            className="w-full h-10 mt-2 border border-amber-500/40 text-amber-300 font-bold rounded-xl text-xs uppercase hover:bg-amber-500/10 transition-colors"
                          >
                            <Star className="w-3.5 h-3.5 inline-block mr-1.5 -mt-0.5" />
                            {t('orderActions.reviewSeller')}
                          </button>
                        )
                      )}
                      {order.status === 'disputed' ? (
                        <p className="text-xs text-rose-300 mt-2">{t('orderActions.disputeOpen')}</p>
                      ) : canReportOrder(order) && (
                        <button
                          onClick={() => setReportSheetOrder(order)}
                          className="w-full mt-1 py-1 text-slate-500 hover:text-rose-300 text-[11px] font-bold uppercase transition-colors"
                        >
                          {t('orderActions.reportProblem')}
                        </button>
                      )}
                    </div>
                    );
                  })
                )}
              </div>
            </div>
          </motion.div>
        )}

        {/* OBO Offers Panel — received (as seller) + made (as buyer). The inbox
            early-returns null when the offers flag is off, and the menu item
            that opens this panel is itself flag-gated. */}
        {activePanel === 'offers' && (
          <motion.div
            key="offers"
            variants={slideVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="fixed inset-x-0 top-0 bottom-[var(--sab)] bg-brand-darker z-[200] overflow-y-auto"
          >
            <div className="p-4 pt-16 space-y-6" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 120px)' }}>
              <div className="flex items-center gap-4 mb-6">
                <button onClick={() => setActivePanel('none')} className="p-2 -ml-2 hover:bg-white/5 rounded-xl transition-colors">
                  <ChevronLeft className="w-5 h-5 text-slate-400" />
                </button>
                <h2 className="text-lg font-black text-white uppercase tracking-wide">{t('offer.menuTitle')}</h2>
              </div>

              <OffersInbox
                onPayOffer={(args) => {
                  // Close the slide panel first so the shell's PaymentModal
                  // (lower z-index) isn't hidden behind this overlay.
                  setActivePanel('none');
                  onPayOffer?.(args);
                }}
                onViewListing={(offer) => {
                  // Leave the panel open — the CardDetails overlay renders above
                  // it, so closing the card returns straight to this list.
                  onViewListing?.(offer);
                }}
              />
            </div>
          </motion.div>
        )}

        {/* Live shows panel — the live-breaks show manager. Beta-gated twice:
            the menu item above renders only with the 'live_broadcast' grant,
            and MyLiveShows itself returns null without it. */}
        {activePanel === 'liveShows' && (
          <motion.div
            key="liveShows"
            variants={slideVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="fixed inset-x-0 top-0 bottom-[var(--sab)] bg-brand-darker z-[200] overflow-y-auto"
          >
            <MyLiveShows onBack={() => setActivePanel('none')} />
          </motion.div>
        )}

        {/* Messages inbox. A conversation opens in ChatOverlay, below. */}
        {activePanel === 'messages' && (
          <motion.div
            key="messages"
            variants={slideVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="fixed inset-x-0 top-0 bottom-[var(--sab)] bg-brand-darker z-[200] overflow-y-auto"
          >
            <div className="p-4 pt-16 space-y-6" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 120px)' }}>
              <div className="flex items-center gap-4 mb-6">
                <button onClick={() => setActivePanel('none')} className="p-2 -ml-2 hover:bg-white/5 rounded-xl transition-colors">
                  <ChevronLeft className="w-5 h-5 text-slate-400" />
                </button>
                <h2 className="text-lg font-black text-white uppercase tracking-wide">{t('chat.title')}</h2>
              </div>
              <ChatInbox onOpenThread={(thread) => setOpenChat({ threadId: thread.id, other: thread.other })} />
            </div>
          </motion.div>
        )}

        {/* Following / Followers lists, opened from the counts under the name. */}
        {(activePanel === 'following' || activePanel === 'followers') && (
          <motion.div
            key={activePanel}
            variants={slideVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="fixed inset-x-0 top-0 bottom-[var(--sab)] bg-brand-darker z-[200] overflow-y-auto"
          >
            <FollowList
              kind={activePanel}
              onBack={() => setActivePanel('none')}
              onOpenSeller={(sellerId, hint) => {
                setActivePanel('none');
                onOpenSeller?.(sellerId, hint);
              }}
            />
          </motion.div>
        )}

        {/* Watching list. A row opens the listing sheet (or the card, once
            sold) at the shell level, which sits under this panel, so the
            panel closes first, like the Following list does for shops. */}
        {activePanel === 'watching' && (
          <motion.div
            key="watching"
            variants={slideVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="fixed inset-x-0 top-0 bottom-[var(--sab)] bg-brand-darker z-[200] overflow-y-auto"
          >
            <WatchList
              onBack={() => setActivePanel('none')}
              onOpenListing={(listing) => {
                setActivePanel('none');
                onOpenListing?.(listing);
              }}
              onOpenCard={(card) => {
                setActivePanel('none');
                onOpenCard?.(card);
              }}
            />
          </motion.div>
        )}

        {/* Sales History Panel */}
        {activePanel === 'sales' && (
          <motion.div
            key="sales"
            variants={slideVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="fixed inset-x-0 top-0 bottom-[var(--sab)] bg-brand-darker z-[200] overflow-y-auto"
          >
            <div className="p-4 pt-16 space-y-6" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 120px)' }}>
              <div className="flex items-center gap-4 mb-6">
                {/* Sub-panel of Seller Account: back returns there. */}
                <button onClick={() => setActivePanel('payouts')} className="p-2 -ml-2 hover:bg-white/5 rounded-xl transition-colors">
                  <ChevronLeft className="w-5 h-5 text-slate-400" />
                </button>
                <h2 className="text-lg font-black text-white uppercase tracking-wide">{t('profile.salesHistory')}</h2>
              </div>

              {/* Total Earnings */}
              <div className="glass p-4 rounded-2xl border border-brand-green/20 bg-brand-green/5">
                <p className="text-slate-400 text-xs uppercase tracking-wider mb-1">{t('profile.totalEarnings')}</p>
                <p className="text-3xl font-black text-brand-green">฿{totalEarnings.toLocaleString()}</p>
              </div>

              {/* Payout onboarding sits one level up, in Seller Account. */}

              <div className="space-y-3">
                {sales.length === 0 ? (
                  <div className="text-center py-12 space-y-4">
                    <History className="w-12 h-12 text-slate-700 mx-auto" />
                    <p className="text-slate-500 text-sm">{t('profile.noSalesYet')}</p>
                  </div>
                ) : (
                  // One card per checkout (transfer group) — a multi-item sale
                  // lists its items with a combined net at the foot.
                  groupByTransferGroup(sales).map((group) => {
                    const sale = group[0];
                    const netFor = (s: Sale) => sellerNetOf(s);
                    const saleDate = new Date(sale.completed_at ?? sale.created_at).toLocaleDateString(isThai ? 'th-TH' : 'en-US');
                    const saleImage = rowDisplayImage(sale);
                    if (group.length === 1) {
                      return (
                    <div key={sale.id} className="glass p-3 rounded-2xl border border-white/5 flex items-center gap-3">
                      <div className="w-14 h-14 rounded-xl bg-slate-800 overflow-hidden flex-shrink-0">
                        {saleImage && (
                          <img
                            src={getThumbnailUrl(saleImage)}
                            alt="Card"
                            loading="lazy"
                            decoding="async"
                            className="w-full h-full object-cover"
                          />
                        )}
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-white font-semibold text-sm truncate">
                          {rowDisplayName(sale, t, 'profile.cardSale')}
                        </p>
                        <OrderCardMeta cardData={sale.listing?.card_data} condition={sale.listing?.condition} />
                      </div>
                      <div className="text-right">
                        <p className="text-brand-green font-bold">+฿{netFor(sale).toLocaleString()}</p>
                        <p className="text-slate-600 text-[10px]">{saleDate}</p>
                      </div>
                    </div>
                      );
                    }
                    return (
                      <div key={sale.id} className="glass p-3 rounded-2xl border border-white/5 space-y-2">
                        {group.map((item) => {
                          const itemImage = rowDisplayImage(item);
                          return (
                          <div key={item.id} className="flex items-center gap-3">
                            <div className="w-14 h-14 rounded-xl bg-slate-800 overflow-hidden flex-shrink-0">
                              {itemImage && (
                                <img
                                  src={getThumbnailUrl(itemImage)}
                                  alt="Card"
                                  loading="lazy"
                                  decoding="async"
                                  className="w-full h-full object-cover"
                                />
                              )}
                            </div>
                            <div className="flex-1 min-w-0">
                              <p className="text-white font-semibold text-sm truncate">
                                {rowDisplayName(item, t, 'profile.cardSale')}
                              </p>
                              <OrderCardMeta cardData={item.listing?.card_data} condition={item.listing?.condition} />
                            </div>
                            <p className="text-slate-400 text-xs font-bold">+฿{netFor(item).toLocaleString()}</p>
                          </div>
                          );
                        })}
                        <div className="flex items-center justify-between border-t border-white/5 pt-2">
                          <span className="text-slate-500 text-xs">
                            {isThai ? `${group.length} รายการ · คำสั่งซื้อเดียว` : `${group.length} items · one order`}
                          </span>
                          <div className="text-right">
                            <p className="text-brand-green font-bold">+฿{group.reduce((sum, s) => sum + netFor(s), 0).toLocaleString()}</p>
                            <p className="text-slate-600 text-[10px]">{saleDate}</p>
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </motion.div>
        )}

        {/* Seller Dashboard: earnings, the parcels to pack or the latest
            sales, shop settings, and the Stripe account last. Pending
            Shipments had its own menu row and panel until 2026-11-03, and
            the Stripe card led this panel with the sales buried under it. */}
        {activePanel === 'payouts' && (
          <motion.div
            key="payouts"
            variants={slideVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="fixed inset-x-0 top-0 bottom-[var(--sab)] bg-brand-darker z-[200] overflow-y-auto"
          >
            {/* A flex column so the Stripe card can move by `order` without
                remounting: it holds onboarding state and listens for the
                Stripe return event, so it must stay one mounted instance. */}
            <div className="p-4 pt-16 flex flex-col gap-6" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 120px)' }}>
              <div className="flex items-center gap-4 mb-6 order-first">
                <button onClick={() => setActivePanel('none')} className="p-2 -ml-2 hover:bg-white/5 rounded-xl transition-colors">
                  <ChevronLeft className="w-5 h-5 text-slate-400" />
                </button>
                <h2 className="text-lg font-black text-white uppercase tracking-wide">{t('profile.sellerDashboard')}</h2>
              </div>

              <div className="glass p-4 rounded-2xl border border-brand-green/20 bg-brand-green/5">
                <p className="text-slate-400 text-xs uppercase tracking-wider mb-1">{t('profile.totalEarnings')}</p>
                <p className="text-3xl font-black text-brand-green">฿{totalEarnings.toLocaleString()}</p>
              </div>

              {/* To ship | Recent sales. The parcels carry the label actions
                  (create, combine, print, book a courier); the sales are the
                  money view, with Sales History one tap deeper. */}
              <div className="space-y-3">
                <div className="glass rounded-2xl border border-white/5 p-1 flex gap-1">
                  {(['toShip', 'sales'] as const).map((view) => (
                    <button
                      key={view}
                      onClick={() => setDashboardView(view)}
                      className={`flex-1 h-10 rounded-xl text-[11px] font-black uppercase tracking-widest flex items-center justify-center gap-2 transition-colors ${
                        dashboardView === view ? 'bg-white/10 text-white' : 'text-slate-500 hover:text-slate-300'
                      }`}
                    >
                      {view === 'toShip' ? t('profile.toShip') : t('profile.recentSales')}
                      {view === 'toShip' && toShip.count > 0 && (
                        <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-brand-cyan text-brand-darker text-[10px] font-black flex items-center justify-center">
                          {toShip.count}
                        </span>
                      )}
                    </button>
                  ))}
                </div>

                {dashboardView === 'toShip' ? (
                  <div className="space-y-3">
                    {shipments.length === 0 ? (
                      <div className="text-center py-12 space-y-4">
                        <Truck className="w-12 h-12 text-slate-700 mx-auto" />
                        <p className="text-slate-500 text-sm">{t('profile.noPendingShipments')}</p>
                        <p className="text-slate-600 text-xs">{t('profile.pendingShipmentsDesc')}</p>
                      </div>
                    ) : (
                      <AnimatePresence initial={false}>
                      {groupByParcel(shipments).map((group, _i, parcels) => {
                        // One card per PARCEL (waybill). A checkout is one parcel,
                        // and several of a buyer's checkouts share one when the
                        // seller labels them together (lib/parcels), so the card
                        // lists every card going into that envelope under its
                        // single label. `shipment` is the primary order; its id
                        // drives the label/track actions (every row carries the
                        // same waybill).
                        const shipment = group[0];
                        const pno = shipment.shipping_labels?.[0]?.tracking_number;
                        const checkouts = countCheckouts(group);
                        const buyerName = shipment.buyer?.display_name || null;
                        const buyerId = shipment.buyer_id || null;
                        // No label yet: the seller mints it here. The buyer's other
                        // unlabelled checkouts can go in the same parcel, and a
                        // parcel Flash has not collected yet can take these cards
                        // too (no new waybill, nothing cancelled).
                        const awaitingLabel = group.every(isAwaitingLabel);
                        const buyerKey = shipment.buyer_id || '';
                        const otherUnlabelled = awaitingLabel
                          ? (parcelsByBuyer(parcels, isAwaitingLabel).get(buyerKey) || []).filter((g) => g !== group)
                          : [];
                        const openParcel = awaitingLabel
                          ? (parcelsByBuyer(parcels, isUnscannedParcel).get(buyerKey) || [])[0]
                          : undefined;
                        const openParcelPno = openParcel?.[0]?.shipping_labels?.[0]?.tracking_number;
                        const combineIds = [group, ...otherUnlabelled].flatMap((g) => g.map((o) => o.id));
                        const shipIds = combineFor[shipment.id] && otherUnlabelled.length > 0 ? combineIds : group.map((o) => o.id);
                        const labelBusy = group.some((o) => labelBusyIds.includes(o.id));
                        // The buyer's details for the counter's form (sent by
                        // /api/profile/shipments only while the parcel has not left).
                        const recipient: RecipientInfo | null = shipment.buyer
                          ? { name: shipment.buyer.display_name ?? null, phone: shipment.buyer.phone ?? null, address: shipment.buyer.address ?? null }
                          : null;
                        // Finished shipments stay in the panel as a delivery
                        // notice until the seller swipes them away (see
                        // clearShipments). Active ones can't be dismissed.
                        const isDeliveredCard = ['delivered', 'completed'].includes(shipment.status);
                        // Live-break spot orders never get a per-order label —
                        // their parcel is consolidated at stream settle, so every
                        // label affordance is replaced by a passive notice.
                        const isBreakOrder = !!shipment.break_spot_id;
                        // Flash cancelled the booked courier (reconcile-pickups cron):
                        // flagged in the header so it is not missed in a long list.
                        const courierCancelled = !isBreakOrder && isRealWaybill(pno) && group.every(isUnscannedParcel)
                          && isPickupCancelled(group.map((o) => o.shipping_labels?.[0]));
                        // Cards the seller may still cancel and refund themselves
                        // (lib/orderDisputes canSellerCancel): nothing has left yet.
                        const cancellable = group.filter((o) => canSellerCancel(o, o.shipping_labels?.[0]));
                        const statusLine = (
                          <p className={`font-bold text-sm mt-1 ${isDeliveredCard ? 'text-brand-green' : 'text-brand-orange'}`}>
                            {/* 'completed' reads "Delivered" here — in a shipping
                                panel the parcel state is what matters; the
                                escrow-side "Completed" label lives in Sales
                                History. */}
                            {t('profile.status')}: <span className="uppercase tracking-wider text-[10px]">{t(`profile.status_${shipment.status === 'completed' ? 'delivered' : shipment.status.toLowerCase()}`) || shipment.status.replace('_', ' ')}</span>
                          </p>
                        );
                        return (
                        <motion.div
                          key={shipment.id}
                          layout
                          exit={{ opacity: 0, scale: 0.9, transition: { duration: 0.18 } }}
                          drag={isDeliveredCard ? 'x' : false}
                          dragConstraints={{ left: 0, right: 0 }}
                          dragElastic={0.8}
                          dragMomentum={false}
                          onDragEnd={(_, info) => {
                            if (isDeliveredCard && (Math.abs(info.offset.x) > 120 || Math.abs(info.velocity.x) > 600)) {
                              clearShipments(group.map((s) => s.id));
                            }
                          }}
                          id={group.some((s) => s.id === focusOrderId) ? `order-card-${focusOrderId}` : undefined}
                          className={`glass p-4 rounded-2xl border space-y-4 ${
                            group.some((s) => s.id === focusOrderId)
                              ? 'border-brand-green/60 ring-2 ring-brand-green/40'
                              : 'border-white/5'
                          }`}
                        >
                          {/* Parcel header: who it goes to, the waybill, and how
                              many checkouts were folded into it. */}
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-slate-400 text-[10px] font-bold uppercase tracking-wider truncate">
                                {t('parcel.heading')}{buyerName ? ` · ${t('parcel.to').replace('{name}', buyerName)}` : ''}
                              </p>
                              {isRealWaybill(pno) && (
                                <p className="font-mono text-[10px] text-slate-500 truncate">{pno}</p>
                              )}
                              {/* The seller's way to reach this buyer (which print did you
                                  order, is the address right) without going through
                                  support. Either side may start the conversation. */}
                              {buyerId && viewerId && (
                                <button
                                  type="button"
                                  onClick={() => setOpenChat({
                                    threadId: null,
                                    other: { id: buyerId, username: null, display_name: buyerName || t('parcel.buyer'), avatar_url: null },
                                    noShop: true,
                                  })}
                                  className="mt-1.5 inline-flex items-center gap-1.5 text-brand-cyan text-xs font-bold hover:text-white transition-colors"
                                >
                                  <MessageCircle className="w-3.5 h-3.5" />
                                  {t('parcel.messageBuyer')}
                                </button>
                              )}
                            </div>
                            <div className="flex flex-shrink-0 flex-wrap justify-end gap-1">
                              {courierCancelled && (
                                <span className="text-[10px] font-bold uppercase tracking-wider text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-lg px-2 py-1">
                                  {t('parcel.courierCancelled')}
                                </span>
                              )}
                              {checkouts > 1 && (
                                <span className="text-[10px] font-bold uppercase tracking-wider text-brand-cyan bg-brand-cyan/10 border border-brand-cyan/20 rounded-lg px-2 py-1">
                                  {t('parcel.combined').replace('{count}', String(checkouts))}
                                </span>
                              )}
                            </div>
                          </div>
                          {checkouts > 1 && !isDeliveredCard && (
                            <p className="text-brand-cyan text-xs font-semibold">{t('parcel.packTogether')}</p>
                          )}

                          {/* One row per card in the parcel. A combined parcel keeps
                              each checkout's cards under an "Order n" caption so the
                              seller can match them to the sale notifications. */}
                          {groupByTransferGroup(group).map((checkout, idx) => (
                            <div key={checkout[0].id} className="space-y-3">
                              {checkouts > 1 && (
                                <p className="text-slate-500 text-[10px] uppercase tracking-wider">
                                  {t('parcel.orderN').replace('{n}', String(idx + 1))} · {new Date(checkout[0].created_at).toLocaleString(isThai ? 'th-TH' : 'en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
                                </p>
                              )}
                              {checkout.map((item) => {
                                const itemImage = rowDisplayImage(item);
                                return (
                                <div key={item.id} className="flex items-start gap-3">
                                  <div className="w-16 h-16 rounded-xl bg-slate-800 overflow-hidden flex-shrink-0">
                                    {itemImage && (
                                      <img
                                        src={getThumbnailUrl(itemImage)}
                                        alt="Card"
                                        loading="lazy"
                                        decoding="async"
                                        className="w-full h-full object-cover"
                                      />
                                    )}
                                  </div>
                                  <div className="flex-1 min-w-0">
                                    <p className="text-white font-semibold text-sm truncate">
                                      {rowDisplayName(item, t, 'profile.cardOrder')}
                                    </p>
                                    <OrderCardMeta cardData={item.listing?.card_data} condition={item.listing?.condition} />
                                    {group.length === 1 && statusLine}
                                  </div>
                                </div>
                                );
                              })}
                            </div>
                          ))}
                          {group.length > 1 && (
                            <div className="flex items-end justify-between gap-2">
                              {statusLine}
                              <span className="text-slate-500 text-[10px] uppercase tracking-wider pb-1">
                                {t('parcel.itemsOne').replace('{count}', String(group.length))}
                              </span>
                            </div>
                          )}


                          {/* Delivery notice for sellers not opted into push or
                              email — the card lingers here until swiped away. */}
                          {isDeliveredCard && (
                            <div className="flex items-center justify-between gap-2 h-10 px-3 bg-brand-green/10 border border-brand-green/20 rounded-xl">
                              <div className="flex items-center gap-2 text-brand-green min-w-0">
                                <CheckCircle className="w-4 h-4 flex-shrink-0" />
                                <span className="font-bold text-xs uppercase tracking-widest truncate">{t('profile.shipmentDeliveredBanner')}</span>
                              </div>
                              <span className="text-slate-500 text-[10px] flex-shrink-0">{t('profile.swipeToClear')}</span>
                            </div>
                          )}
                          {/* Live-break spot order: no per-order label ever — the
                              parcel is consolidated per buyer at stream settle, so
                              the label affordances below are replaced by this
                              passive notice. */}
                          {isBreakOrder && !isDeliveredCard && (
                            <div className="w-full h-10 bg-brand-cyan/5 text-brand-cyan border border-brand-cyan/20 font-bold rounded-xl text-xs uppercase tracking-widest flex items-center justify-center px-3 text-center">
                              {t('profile.liveBreakShipsWithParcel')}
                            </div>
                          )}
                          {/* The seller said this parcel left another way: the
                              carrier and number they gave, in place of a Flash
                              timeline that will never move. */}
                          <HandoffSummary label={shipment.shipping_labels?.[0]} />
                          {/* No waybill yet: one question, two answers (a Flash
                              courier, or send it yourself from any counter),
                              optionally covering the buyer's other unlabelled
                              orders, plus adding these cards to a parcel Flash
                              has not collected. */}
                          {!isBreakOrder && awaitingLabel && (
                            <div className="space-y-2">
                              {otherUnlabelled.length > 0 && (
                                <label className="flex items-start gap-2.5 rounded-xl border border-brand-cyan/20 bg-brand-cyan/5 p-3 cursor-pointer">
                                  <input
                                    type="checkbox"
                                    checked={!!combineFor[shipment.id]}
                                    onChange={(e) => setCombineFor((prev) => ({ ...prev, [shipment.id]: e.target.checked }))}
                                    className="mt-0.5 w-4 h-4 accent-cyan-400 flex-shrink-0"
                                  />
                                  <span className="text-brand-cyan text-xs font-bold leading-relaxed">
                                    {t('parcel.combineOthers').replace('{count}', String(otherUnlabelled.length))}
                                  </span>
                                </label>
                              )}
                              <ShipChoices
                                busy={labelBusy}
                                onCourier={() => setShipSheet({ mode: 'create', orderIds: shipIds, recipient })}
                                onSendMyself={() => setSendSheet({ orderIds: shipIds, recipient, labelled: false })}
                              />
                              {openParcelPno && (
                                <div className="rounded-xl border border-amber-500/20 bg-amber-500/10 p-3 space-y-2">
                                  <p className="text-amber-300 text-xs font-bold">{t('parcel.hasOpenParcel')}</p>
                                  <button
                                    onClick={() => createLabel(group.map((o) => o.id), openParcelPno)}
                                    disabled={labelBusy}
                                    className="w-full h-9 bg-amber-500/20 text-amber-200 border border-amber-500/30 font-bold rounded-xl text-xs uppercase tracking-widest hover:bg-amber-500/30 transition-colors disabled:opacity-50"
                                  >
                                    {t('parcel.addToParcel').replace('{pno}', openParcelPno)}
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                          {/* The handling promise the buyer already read on the card
                              page; turns red once it has passed. Reminders go out
                              at 24h and 48h (app/api/cron/ship-reminders). */}
                          {!isBreakOrder && !isDeliveredCard && ['paid', 'label_generated', 'processing'].includes(shipment.status) && (() => {
                            const due = shipByDate(shipment.created_at);
                            if (!due) return null;
                            const overdue = due.getTime() < Date.now();
                            return (
                              <p className={`text-xs font-bold ${overdue ? 'text-rose-300' : 'text-amber-300'}`}>
                                {overdue ? t('orderActions.overdue') : t('orderActions.shipBy')} {due.toLocaleDateString(isThai ? 'th-TH' : 'en-GB', { day: 'numeric', month: 'short' })}
                              </p>
                            );
                          })()}
                          {/* Labelled, not yet scanned by Flash: whether a courier
                              is coming, then book one (again) or send it yourself. */}
                          {!isBreakOrder && isRealWaybill(pno) && group.every(isUnscannedParcel) && (() => {
                            const handoffable = group.every(isHandoffable);
                            const orderIds = group.map((o) => o.id);
                            return (
                              <ParcelHandoffNote
                                labels={group.map((o) => o.shipping_labels?.[0])}
                                busy={pickupBusyPno === pno}
                                onBookPickup={() => setShipSheet({ mode: 'pickup', trackingNumber: pno, orderIds, recipient, canSendMyself: handoffable })}
                                onSendMyself={handoffable ? () => setSendSheet({ orderIds, recipient, labelled: true }) : undefined}
                              />
                            );
                          })()}
                          {!isBreakOrder && shipment.shipping_labels?.[0]?.tracking_number === 'MANUAL' && (
                            <div className="space-y-2">
                              <div className="w-full h-10 bg-amber-500/10 text-amber-300 border border-amber-500/20 font-bold rounded-xl text-xs uppercase tracking-widest flex items-center justify-center px-3 text-center">
                                {t('profile.manualLabelRequired')}
                              </div>
                              {/* A MANUAL placeholder never gets a Flash scan
                                  either; the seller can send it from a counter
                                  and move the order on. */}
                              {group.every(isHandoffable) && (
                                <button
                                  onClick={() => setSendSheet({ orderIds: group.map((o) => o.id), recipient, labelled: true })}
                                  className="w-full h-10 bg-white/5 text-slate-200 border border-white/10 font-bold rounded-xl text-xs hover:bg-white/10 transition-colors"
                                >
                                  {t('parcel.sendMyself')}
                                </button>
                              )}
                            </div>
                          )}
                          {/* Print Shipping Label button. Visible whenever the
                              order is at a status where a Flash label should
                              exist — even if shipping_labels has no row yet (a
                              recovery path in /api/orders/[id]/label calls Flash
                              again with the same outTradeNo to retrieve the
                              existing shipment). Hidden only when this is a
                              MANUAL placeholder, which the block above already
                              handles with its own UI, a live-break spot order
                              (no per-order label exists to print), or a parcel
                              the seller shipped another way (the label was never
                              used). */}
                          {!isBreakOrder &&
                           ['label_generated', 'shipped', 'in_transit', 'out_for_delivery'].includes(shipment.status) &&
                           shipment.shipping_labels?.[0]?.tracking_number !== 'MANUAL' &&
                           !shipment.shipping_labels?.[0]?.handed_off_at && (
                            <button
                              onClick={() => openLabel(shipment.id)}
                              disabled={labelModal.loading && labelModal.orderId === shipment.id}
                              className="w-full h-10 flex items-center justify-center gap-2 bg-brand-green/20 text-brand-green border border-brand-green/30 font-bold rounded-xl text-xs uppercase tracking-widest hover:bg-brand-green/30 transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
                              {labelModal.loading && labelModal.orderId === shipment.id && (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              )}
                              {t('profile.printShippingLabel')}
                            </button>
                          )}
                          {/* Durable track entry point — the label-saved modal only
                              appears right after a download, so sellers need a way
                              back to the timeline afterwards. Shown through to
                              'delivered'/'completed' so the seller can follow the
                              parcel the whole way, mirroring the buyer's view. */}
                          {['label_generated', 'shipped', 'in_transit', 'out_for_delivery', 'delivered', 'completed'].includes(shipment.status) &&
                           shipment.shipping_labels?.[0]?.tracking_number !== 'MANUAL' && (
                            <button
                              onClick={() => setTrackingOrderId(shipment.id)}
                              className="w-full h-10 flex items-center justify-center gap-2 bg-brand-cyan/10 text-brand-cyan border border-brand-cyan/20 font-bold rounded-xl text-xs uppercase tracking-widest hover:bg-brand-cyan/20 transition-colors">
                              <MapPin className="w-3.5 h-3.5" />
                              {t('profile.trackOrder')}
                            </button>
                          )}
                          {/* The way out for a card that is gone (sold somewhere
                              else, lost, damaged): cancel and refund now, instead
                              of the buyer waiting a week for a parcel that is not
                              coming. Last and quiet, so it is never mistaken for
                              a way to ship. */}
                          {cancellable.length > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                setCantSendDone(null);
                                setCantSendSheet({
                                  items: cancellable.map((o) => {
                                    const image = rowDisplayImage(o);
                                    return {
                                      id: o.id,
                                      name: rowDisplayName(o, t, 'profile.cardOrder'),
                                      image: image ? getThumbnailUrl(image) : null,
                                      amount: buyerPaidOf(o),
                                    };
                                  }),
                                });
                              }}
                              className="w-full text-center text-slate-500 hover:text-rose-300 text-xs font-bold underline underline-offset-2 py-1 transition-colors"
                            >
                              {t('parcel.cantSend')}
                            </button>
                          )}
                        </motion.div>
                        );
                      })}
                      </AnimatePresence>
                    )}
                  </div>
                ) : (
                  <div className="space-y-3">
                    {sales.length === 0 ? (
                      <div className="text-center py-12 space-y-4">
                        <History className="w-12 h-12 text-slate-700 mx-auto" />
                        <p className="text-slate-500 text-sm">{t('profile.noSalesYet')}</p>
                      </div>
                    ) : (
                      <div className="glass rounded-2xl border border-white/5 divide-y divide-white/5">
                        {sales.slice(0, 5).map((sale) => {
                          const saleImage = rowDisplayImage(sale);
                          const stage = saleStageLabel(sale.status, t);
                          return (
                            <div key={sale.id} className="p-3 flex items-center gap-3">
                              <div className="w-11 h-11 rounded-lg bg-slate-800 overflow-hidden flex-shrink-0">
                                {saleImage && (
                                  <img
                                    src={getThumbnailUrl(saleImage)}
                                    alt="Card"
                                    loading="lazy"
                                    decoding="async"
                                    className="w-full h-full object-cover"
                                  />
                                )}
                              </div>
                              <div className="flex-1 min-w-0">
                                <p className="text-white font-semibold text-sm truncate">{rowDisplayName(sale, t, 'profile.cardSale')}</p>
                                <OrderCardMeta cardData={sale.listing?.card_data} />
                                <p className="text-slate-600 text-[10px]">{new Date(sale.completed_at ?? sale.created_at).toLocaleDateString(isThai ? 'th-TH' : 'en-US')}</p>
                              </div>
                              <div className="text-right shrink-0">
                                <p className="text-brand-green font-bold text-sm">+฿{sellerNetOf(sale).toLocaleString()}</p>
                                <p className={`text-[9px] font-black uppercase tracking-wider ${
                                  stage.tone === 'orange' ? 'text-brand-orange' : stage.tone === 'green' ? 'text-brand-green' : 'text-slate-500'
                                }`}>
                                  {stage.text}
                                </p>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    <button
                      onClick={() => openPanel('sales')}
                      className="w-full glass p-4 rounded-2xl border border-white/5 flex items-center gap-3 hover:bg-white/5 transition-colors"
                    >
                      <History className="w-5 h-5 text-green-400" />
                      <span className="flex-1 text-left text-white font-semibold text-sm">{t('profile.salesHistory')}</span>
                      <ChevronRight className="w-4 h-4 text-slate-500" />
                    </button>
                  </div>
                )}
              </div>

              {/* Vacation mode: pause the whole shop (hides + blocks every
                  listing) and reopen it later. Hidden until its migration runs. */}
              <ShopPauseSection />

              {/* Smallest order the shop accepts: what makes ฿10 commons
                  worth listing now that shipping is inside the price. Hidden
                  until its migration runs. */}
              <ShopMinOrderSection />

              {/* Stripe account: last once payouts are enabled, first until
                  then (a new seller has nothing else to do here). The header
                  is order-first too and earlier in the DOM, so it stays on top. */}
              <div className={stripeReady === false ? 'order-first' : 'order-last'}>
                <StripeConnectSection onStatusChange={(s) => setStripeReady(s ? s.payoutsEnabled : null)} />
              </div>
            </div>
          </motion.div>
        )}

        {/* Support Panel */}
        {activePanel === 'support' && (
          <motion.div
            key="support"
            variants={slideVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="fixed inset-x-0 top-0 bottom-[var(--sab)] bg-brand-darker z-[200] overflow-y-auto"
          >
            <div className="p-4 pt-16 space-y-6" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 120px)' }}>
              <div className="flex items-center gap-4 mb-6">
                <button onClick={() => setActivePanel('none')} className="p-2 -ml-2 hover:bg-white/5 rounded-xl transition-colors">
                  <ChevronLeft className="w-5 h-5 text-slate-400" />
                </button>
                <h2 className="text-lg font-black text-white uppercase tracking-wide">{t('profile.helpSupport')}</h2>
              </div>

              {/* In-app support tickets: submit + track replies without leaving the app */}
              <SupportTickets />

              <div className="glass rounded-2xl border border-white/5 overflow-hidden divide-y divide-white/5">
                {[
                  { icon: HelpCircle, label: t('profile.helpCenter'), href: '/help' },
                  { icon: Mail, label: t('profile.contactUs'), href: '/contact' },
                  { icon: FileText, label: t('profile.privacyPolicy'), href: '/privacy' },
                  { icon: FileText, label: t('profile.termsOfService'), href: '/terms' }
                ].map((item) => (
                  <a
                    key={item.label}
                    href={item.href}
                    className="p-4 flex items-center justify-between group hover:bg-white/[0.02] transition-colors"
                  >
                    <div className="flex items-center gap-3">
                      <item.icon className="w-5 h-5 text-slate-500 group-hover:text-white transition-colors" />
                      <span className="text-white font-semibold text-sm">{item.label}</span>
                    </div>
                    <ChevronRight className="w-4 h-4 text-slate-700 group-hover:translate-x-1 transition-transform" />
                  </a>
                ))}
              </div>

              <div className="text-center pt-8">
                <p className="text-slate-600 text-xs">Cardstreet TCG v1.0.0</p>
                <p className="text-slate-700 text-[10px] mt-1">Made with ❤️ in Thailand</p>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Label download status modal. Three states:
          - loading: fetching signed URL, downloading PDF, writing to disk.
          - error: anything along the way failed (Flash recovery, network,
            Filesystem write).
          - success: PDF saved on device — show filename and Open/Print
            (system share sheet) + Done buttons. Web users never reach the
            success state because the browser handles the attachment-header
            download natively and the modal closes immediately. */}
      <AnimatePresence>
        {(labelModal.loading || labelModal.error || labelModal.savedUri) && (
          <motion.div
            key="label-modal"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-x-0 top-0 bottom-[var(--sab)] z-[10000] flex flex-col bg-brand-darker"
          >
            <div className="flex items-center justify-between p-4 border-b border-white/5 shrink-0">
              <h3 className="text-white font-black uppercase tracking-widest text-sm">
                {t('profile.printShippingLabel')}
              </h3>
              <button
                onClick={closeLabel}
                className="w-9 h-9 flex items-center justify-center rounded-full bg-white/5 hover:bg-white/10 text-slate-400"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {labelModal.loading && (
              <div className="flex-1 flex flex-col items-center justify-center gap-3 text-slate-400">
                <Loader2 className="w-8 h-8 animate-spin text-brand-cyan" />
                <p className="text-sm">{t('profile.labelSaving')}</p>
              </div>
            )}

            {labelModal.error && (
              <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
                <AlertCircle className="w-10 h-10 text-amber-400" />
                <p className="text-amber-300 font-bold uppercase tracking-widest text-xs">
                  {t('profile.labelLoadError')}
                </p>
                <p className="text-slate-400 text-xs max-w-md leading-relaxed">{labelModal.error}</p>
              </div>
            )}

            {!labelModal.loading && !labelModal.error && labelModal.savedUri && (
              <div className="flex-1 flex flex-col items-center justify-center gap-4 p-6 text-center">
                <div className="w-14 h-14 rounded-full bg-brand-green/15 flex items-center justify-center">
                  <CheckCircle className="w-8 h-8 text-brand-green" />
                </div>
                <p className="text-white font-black uppercase tracking-widest text-sm">
                  {t('profile.labelSaved')}
                </p>
                <p className="text-slate-400 text-xs max-w-md leading-relaxed">
                  {t('profile.labelSavedLocation')}
                </p>
                {labelModal.savedFilename && (
                  <p className="text-slate-500 text-[11px] font-mono break-all max-w-md">
                    {labelModal.savedFilename}
                  </p>
                )}
                <div className="flex flex-col w-full max-w-xs gap-2 mt-2">
                  <button
                    onClick={openSavedLabel}
                    className="w-full h-12 rounded-xl bg-brand-green text-white font-black text-xs uppercase tracking-widest hover:bg-brand-green/90 active:scale-[0.98] transition-all"
                  >
                    {t('profile.labelOpenPrint')}
                  </button>
                  <p className="text-slate-500 text-[11px] leading-relaxed -mt-1">
                    {t('profile.labelOpenHint')}
                  </p>
                  {/* The share sheet stays reachable on its own button — it is
                      the route to a printer app or to sending the PDF on. */}
                  <button
                    onClick={shareSavedLabel}
                    className="w-full h-12 rounded-xl bg-white/5 border border-white/10 text-slate-200 font-bold text-xs uppercase tracking-widest hover:bg-white/10 transition-colors"
                  >
                    {t('profile.labelShare')}
                  </button>
                  {/* Track Order — opens the same delivery timeline the buyer
                      sees. Layered above this modal (higher z-index), so
                      closing it returns to the label-saved screen. */}
                  {labelModal.orderId && (
                    <button
                      onClick={() => setTrackingOrderId(labelModal.orderId)}
                      className="w-full h-12 rounded-xl bg-brand-cyan/15 border border-brand-cyan/30 text-brand-cyan font-bold text-xs uppercase tracking-widest hover:bg-brand-cyan/25 active:scale-[0.98] transition-all flex items-center justify-center gap-2"
                    >
                      <MapPin className="w-4 h-4" />
                      {t('profile.trackOrder')}
                    </button>
                  )}
                  <button
                    onClick={closeLabel}
                    className="w-full h-12 rounded-xl bg-white/5 border border-white/10 text-slate-300 font-bold text-xs uppercase tracking-widest hover:bg-white/10 transition-colors"
                  >
                    {t('profile.labelDone')}
                  </button>
                </div>
              </div>
            )}
          </motion.div>
        )}

        {/* Seller delivery-tracking modal. Mirrors the buyer's Track Orders
            timeline so the seller can follow the parcel after handing it off.
            Layered above the label-saved modal (z-[10001] > z-[10000]) so
            closing it returns to the saved-label screen when opened from
            there; it also opens standalone from a pending shipment card. */}
        {trackingOrderId && (() => {
          const trackingOrder = shipments.find((s) => s.id === trackingOrderId);
          const tLabel = trackingOrder?.shipping_labels?.[0];
          const trackingImage = trackingOrder ? rowDisplayImage(trackingOrder) : null;
          return (
            <motion.div
              key="tracking-modal"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-x-0 top-0 bottom-[var(--sab)] z-[10001] flex flex-col bg-brand-darker"
            >
              <div className="flex items-center justify-between p-4 border-b border-white/5 shrink-0">
                <h3 className="text-white font-black uppercase tracking-widest text-sm">
                  {t('profile.trackOrder')}
                </h3>
                <button
                  onClick={() => setTrackingOrderId(null)}
                  className="w-9 h-9 flex items-center justify-center rounded-full bg-white/5 hover:bg-white/10 text-slate-400"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* 120px like the other Profile panels: this page renders inside
                  the shell's <main>, so the bottom tab bar overlaps its last
                  ~80px and the timeline's final entry needs room to scroll
                  clear of it. */}
              <div className="flex-1 overflow-y-auto p-4 space-y-6" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 120px)' }}>
                {!trackingOrder ? (
                  <div className="flex flex-col items-center justify-center gap-3 text-slate-400 py-16 text-center">
                    <Package className="w-10 h-10 text-slate-700" />
                    <p className="text-sm">{t('profile.trackingUnavailable')}</p>
                  </div>
                ) : (
                  <>
                    {/* Card context so the seller knows which parcel this is */}
                    <div className="flex items-start gap-3">
                      <div className="w-16 h-16 rounded-xl bg-slate-800 overflow-hidden flex-shrink-0">
                        {trackingImage && (
                          <img
                            src={getThumbnailUrl(trackingImage)}
                            alt="Card"
                            loading="lazy"
                            decoding="async"
                            className="w-full h-full object-cover"
                          />
                        )}
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-white font-semibold text-sm truncate">
                          {rowDisplayName(trackingOrder, t, 'profile.cardOrder')}
                        </p>
                        <OrderCardMeta cardData={trackingOrder.listing?.card_data} condition={trackingOrder.listing?.condition} />
                        <p className="text-brand-orange font-bold text-sm mt-1">
                          {t('profile.status')}: <span className="uppercase tracking-wider text-[10px]">{t(`profile.status_${trackingOrder.status.toLowerCase()}`) || trackingOrder.status.replace('_', ' ')}</span>
                        </p>
                      </div>
                    </div>

                    <div className="glass p-4 rounded-2xl border border-white/5 space-y-4">
                      <OrderTrackingTimeline order={trackingOrder} isThai={isThai} />
                      {!tLabel?.tracking_number && (
                        <p className="text-slate-500 text-xs leading-relaxed text-center">
                          {t('profile.noTrackingYet')}
                        </p>
                      )}
                    </div>
                  </>
                )}
              </div>
            </motion.div>
          );
        })()}

        {reviewModalOrderIds && (
          <motion.div
            key="review-modal"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-brand-darker/90 backdrop-blur-sm"
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="w-full max-w-sm glass rounded-3xl p-6 border border-white/10 relative overflow-hidden"
            >
              <div className="absolute top-0 inset-x-0 h-1 bg-gradient-to-r from-brand-orange to-amber-500"></div>
              <div className="flex justify-between items-start mb-6">
                <h3 className="text-xl font-black text-white uppercase tracking-widest leading-tight">
                  {t('profile.confirmDelivery')}
                </h3>
                <button
                  onClick={() => setReviewModalOrderIds(null)}
                  className="w-8 h-8 rounded-full bg-white/5 flex items-center justify-center hover:bg-white/10 transition-colors"
                >
                  <i className="fa-solid fa-xmark text-slate-400"></i>
                </button>
              </div>

              <p className="text-slate-400 text-sm mb-6 leading-relaxed">
                {t('profile.confirmDeliveryMsg')}
              </p>

              <div className="space-y-4 mb-6">
                <div>
                  <label className="block text-xs font-bold text-slate-500 uppercase tracking-wider mb-2">{t('profile.rating')}</label>
                  <div className="flex gap-2">
                    {[1, 2, 3, 4, 5].map(star => (
                      <button
                        key={star}
                        onClick={() => setReviewScore(star)}
                        className={`w-10 h-10 rounded-xl flex items-center justify-center transition-all ${reviewScore >= star ? 'bg-amber-500/20 text-amber-500 border border-amber-500/50' : 'bg-white/5 text-slate-600 border border-transparent'
                          }`}
                      >
                        <i className="fa-solid fa-star text-sm"></i>
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-500 uppercase tracking-wider mb-2">{t('profile.reviewCommentOptional')}</label>
                  <textarea
                    value={reviewComment}
                    onChange={e => setReviewComment(e.target.value)}
                    className="w-full h-24 bg-black/50 border border-white/10 rounded-xl p-3 text-sm text-white placeholder:text-slate-600 focus:outline-none focus:border-brand-orange/50 resize-none"
                    placeholder={t('profile.reviewPlaceholder')}
                  />
                </div>
              </div>

              <button
                onClick={executeCompleteOrder}
                disabled={isProcessingAction}
                className="w-full h-12 rounded-xl bg-brand-orange text-white font-black text-sm uppercase tracking-widest hover:bg-white hover:text-brand-darker active:scale-[0.98] transition-all disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isProcessingAction ? t('profile.processing') : t('profile.confirmDelivery')}
              </button>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {reviewSheetOrder && (
        <ReviewSheet
          orderId={reviewSheetOrder.id}
          initial={reviewSheetOrder.review ?? null}
          onClose={() => setReviewSheetOrder(null)}
          onSaved={(r) => {
            setOrders(prev => prev.map(o => o.id === reviewSheetOrder.id ? { ...o, review: r } : o));
            setReviewSheetOrder(null);
            showToast(t('orderActions.reviewSaved'), 'success');
          }}
        />
      )}
      {reportSheetOrder && (
        <ReportProblemSheet
          orderId={reportSheetOrder.id}
          onClose={() => setReportSheetOrder(null)}
          onReported={() => {
            setReportSheetOrder(null);
            showToast(t('orderActions.reportSent'), 'success');
            fetchOrders();
          }}
        />
      )}
      {openChat && viewerId && (
        <ChatOverlay
          key={openChat.threadId ?? openChat.other?.id ?? 'chat'}
          threadId={openChat.threadId}
          other={openChat.other}
          viewerId={viewerId}
          onClose={() => setOpenChat(null)}
          onViewShop={openChat.noShop ? undefined : (peer) => {
            setOpenChat(null);
            setActivePanel('none');
            onOpenSeller?.(peer.id, { display_name: peer.display_name, username: peer.username, avatar_url: peer.avatar_url });
          }}
        />
      )}
      {shipSheet && (
        <CourierSheet
          mode={shipSheet.mode}
          pickup={pickupInfo}
          onClose={() => setShipSheet(null)}
          onEditAddress={() => {
            setShipSheet(null);
            openPanel('account');
          }}
          onConfirm={() => {
            const sheet = shipSheet;
            setShipSheet(null);
            if (sheet.mode === 'create') createLabel(sheet.orderIds, undefined, 'pickup');
            else bookPickup(sheet.trackingNumber);
          }}
          onSendMyself={shipSheet.mode === 'create' || shipSheet.canSendMyself ? () => {
            const sheet = shipSheet;
            setShipSheet(null);
            setSendSheet({ orderIds: sheet.orderIds, recipient: sheet.recipient, labelled: sheet.mode === 'pickup' });
          } : undefined}
        />
      )}
      {sendSheet && (
        <SendMyselfSheet
          recipient={sendSheet.recipient}
          labelled={sendSheet.labelled}
          busy={sendBusy}
          onClose={() => setSendSheet(null)}
          onSubmit={(carrier, trackingNumber) => sendMyself(sendSheet, carrier, trackingNumber)}
        />
      )}
      {cantSendSheet && (
        <CantSendSheet
          items={cantSendSheet.items}
          busy={cantSendBusy}
          done={cantSendDone}
          onSubmit={cantSend}
          onClose={() => { setCantSendSheet(null); setCantSendDone(null); }}
        />
      )}
    </div>
  );
};

export default Profile;
