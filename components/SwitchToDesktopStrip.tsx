'use client';

import React, { useEffect, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { useTranslation } from '@/lib/hooks/useTranslation';

// The way back from "Switch to mobile site".
//
// The desktop site links /?view=mobile (footer and account menu), which sets the
// cs_view cookie and serves this shell to a computer. Nothing here linked back:
// a seller who tried the mobile view on a laptop stayed in it until they changed
// browser (reported 2026-12-02). middleware.ts already honours /?view=desktop.
//
// A computer only ever renders this shell through that override, so "not the
// app, not a phone" is the whole test; the cookie itself need not be read. It
// must stay hidden inside the native app, where the override would win over the
// app's own user-agent (isDesktopClient checks the cookie first) and strand the
// WebView on the desktop site.

const APP_UA_MARKER = 'CardStreetApp';
// The same test middleware.ts:isDesktopClient applies.
const PHONE_UA_RE = /Android|iPhone|iPod|iPad|Mobile|Mobi/i;

export function isComputerInMobileView(userAgent: string, isNativePlatform: boolean): boolean {
  if (isNativePlatform) return false;
  if (userAgent.includes(APP_UA_MARKER)) return false;
  return !PHONE_UA_RE.test(userAgent);
}

const SwitchToDesktopStrip: React.FC = () => {
  const { t } = useTranslation();
  // Decided after mount: the server render has no user-agent to read here, and
  // a mismatch on hydration is worse than a strip that appears a frame late.
  const [show, setShow] = useState(false);
  useEffect(() => {
    setShow(isComputerInMobileView(navigator.userAgent || '', Capacitor.isNativePlatform()));
  }, []);
  if (!show) return null;

  return (
    <div className="shrink-0 w-full flex items-center justify-center gap-2 px-4 py-1.5 bg-slate-900 border-b border-white/5 text-[11px] text-slate-400">
      <span>{t('desktop.mobileViewNote')}</span>
      {/* Hard navigation, like the link that brought them here: the middleware
          sets the cookie and re-routes. nofollow: a preference toggle, not a page. */}
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
      <a href="/?view=desktop" rel="nofollow" className="font-black text-brand-cyan hover:underline">
        {t('desktop.switchToDesktop')}
      </a>
    </div>
  );
};

export default SwitchToDesktopStrip;
