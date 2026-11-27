'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from '@/lib/hooks/useTranslation';
import { useLiveKitRoom } from '@/lib/hooks/useLiveKitRoom';
import { TrackVideo } from '@/components/live/TrackVideo';
import { isNativeShell, openInSystemBrowser } from '@/components/live/shared';

/**
 * The COMPANION CAM: the broadcaster's second device, launched by scanning
 * the console's QR code. The URL fragment says which slot it fills:
 * `s=table` (default — old links carry no `s`) publishes the REAR camera as
 * the table cam; `s=main` publishes the FRONT camera as the face cam (the
 * console kept the table slot for itself, or is manage-only). Video only by
 * default — the console device carries the mic; `a=1` (set only when a
 * manage-only console invites the face cam, i.e. no other device has a mic)
 * adds this device's microphone.
 *
 * No login: the LiveKit token in the URL FRAGMENT is the auth. Fragments never
 * leave the browser (not sent in requests, absent from server logs), the token
 * is short-lived, publisher-scoped to this one room, and dies when the room
 * closes. The page deliberately fetches nothing.
 *
 * Two guards, because the link is the only credential and anyone can craft
 * one (2026-11 audit):
 *   - The page connects only to this deployment's own LiveKit server
 *     (`livekitUrl`, from the server wrapper in page.tsx). The fragment's `u`
 *     must name the same host or the link is refused; the page used to connect
 *     to whatever `u` said.
 *   - Nothing starts until the person taps Start. The sequence used to run on
 *     load, so a device that had already granted the camera (every scanner
 *     user in the app) began streaming the moment a link opened. Do not move
 *     runSequence back into a mount effect.
 *
 * Sequencing: the camera is opened FIRST (the permission gate), and only a
 * granted camera proceeds to connect + publish. On a first visit getUserMedia
 * blocks on the browser's permission prompt — running it mid-connection used
 * to strand the page on "Connecting..." forever (a room that died while the
 * prompt was up made publishTrack never settle, and there was no timeout or
 * retry). Each phase now has its own state, the connect phase is bounded, and
 * every failure lands on a Retry that restarts the sequence from scratch.
 *
 * The Capacitor shell runs the SAME sequence: the binary carries
 * android.permission.CAMERA and the WebView grants getUserMedia (the in-app
 * scanner proves it), so an upfront native block would strand a device that
 * works. The browser handoff is a recovery FALLBACK — reached only after a
 * real capture failure — which also means no code change when a future binary
 * widens permissions.
 */

type CamState = 'ready' | 'permission' | 'connecting' | 'live' | 'invalid' | 'error' | 'stopped' | 'inapp';
type CamErrorKey = 'connectError' | 'cameraError' | 'cameraDenied';
type CamSlot = 'main' | 'table';

const CONNECT_TIMEOUT_MS = 12000;

type CamLink = { token: string; camSlot: CamSlot; audio: boolean };

/**
 * Reads the link's fragment. Returns null for anything that is not a complete
 * link to OUR LiveKit server: no token, no `u`, a `u` on another host, or a
 * deployment with no LiveKit server configured.
 */
function parseCamLink(livekitUrl: string | null): CamLink | null {
    if (!livekitUrl) return null;
    const hash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
    const params = new URLSearchParams(hash);
    const token = params.get('t');
    const url = params.get('u');
    if (!token || !url) return null;
    try {
        const given = new URL(url);
        const ours = new URL(livekitUrl);
        if (given.protocol !== ours.protocol || given.host.toLowerCase() !== ours.host.toLowerCase()) {
            return null;
        }
    } catch {
        return null;
    }
    return {
        token,
        // Absent `s` = table, for links minted by pre-slot consoles.
        camSlot: params.get('s') === 'main' ? 'main' : 'table',
        audio: params.get('a') === '1',
    };
}

export default function CompanionCam({ livekitUrl }: { livekitUrl: string | null }) {
    const { t } = useTranslation();
    const [state, setState] = useState<CamState>('ready');
    // Whether this link also asks for the microphone, so the Start screen can
    // say so before anything is captured.
    const [withMic, setWithMic] = useState(false);
    // Which slot this device fills — parsed from the fragment in runSequence
    // (client-only; the fragment doesn't exist during SSR). Drives the camera
    // facing, the LIVE chip label and the rotate hint.
    const [slot, setSlot] = useState<CamSlot>('table');
    const [errorKey, setErrorKey] = useState<CamErrorKey>('connectError');
    const [copyResult, setCopyResult] = useState<'copied' | 'failed' | null>(null);
    // Live aspect of the published camera (w/h). A portrait publish wastes the
    // viewer's wide table slot, so we nudge toward landscape. The 'resize'
    // media event keeps this current across mid-stream rotation — no republish
    // needed: the sender keeps the same MediaStreamTrack, the new dimensions
    // ride the existing RTP stream, and the viewer's aspect-hugging slots
    // follow via their own 'resize' listeners.
    const [camAspect, setCamAspect] = useState<number | null>(null);
    const onCamAspect = useCallback(
        (next: number) => setCamAspect((prev) => (prev === next ? prev : next)),
        [],
    );
    const [rotateHintDismissed, setRotateHintDismissed] = useState(false);
    const { connect, disconnect, publishCamera, startPreview, stopPreview, localVideo } =
        useLiveKitRoom();
    // Monotonic attempt counter: a retry (or the connect timeout) bumps it so
    // an in-flight prior attempt can no longer touch state when its awaits
    // finally settle.
    const attemptRef = useRef(0);
    const timeoutRef = useRef<number | null>(null);

    // A capture failure inside the native shell is recoverable rather than
    // fatal: the same URL opened in Chrome always can grant the camera, and
    // the #fragment (the LiveKit token) survives the handoff without ever
    // leaving the device. Outside the shell there is nowhere to escape to, so
    // the normal error + Retry stands.
    const failCamera = useCallback((err: unknown) => {
        if (isNativeShell()) {
            setState('inapp');
            return;
        }
        const name = err instanceof Error ? err.name : '';
        setErrorKey(name === 'NotAllowedError' ? 'cameraDenied' : 'cameraError');
        setState('error');
    }, []);

    const runSequence = useCallback(async () => {
        const attempt = ++attemptRef.current;

        // Slot + mic ride the same fragment as the token (see file header).
        const link = parseCamLink(livekitUrl);
        if (!link || !livekitUrl) {
            setState('invalid');
            return;
        }
        const { token, camSlot, audio } = link;
        const facingMode = camSlot === 'main' ? 'user' : 'environment';
        setSlot(camSlot);

        // Phase 1 — the permission gate. Open the camera BEFORE touching the
        // room so a blocked/slow permission prompt can't strand a half-built
        // connection; there is deliberately no timeout here (the user may sit
        // on the prompt as long as they like).
        setState('permission');
        try {
            await startPreview({ facingMode, audio });
        } catch (err) {
            if (attemptRef.current !== attempt) return;
            failCamera(err);
            return;
        }
        if (attemptRef.current !== attempt) return;

        // Phase 2 — connect + publish (adopts the preview tracks, so no
        // re-prompt). Bounded: a hang surfaces Retry, not an eternal spinner.
        setState('connecting');
        const timer = window.setTimeout(() => {
            if (attemptRef.current !== attempt) return;
            attemptRef.current += 1; // orphan the hung attempt
            void disconnect();
            stopPreview();
            setErrorKey('connectError');
            setState('error');
        }, CONNECT_TIMEOUT_MS);
        timeoutRef.current = timer;
        try {
            await connect(livekitUrl, token);
            if (attemptRef.current !== attempt) return;
            await publishCamera({ facingMode, audio });
            if (attemptRef.current !== attempt) return;
            setState('live');
        } catch (err) {
            if (attemptRef.current !== attempt) return;
            void disconnect();
            stopPreview();
            const name = err instanceof Error ? err.name : '';
            if (name === 'NotAllowedError') {
                failCamera(err);
                return;
            }
            setErrorKey('connectError');
            setState('error');
        } finally {
            window.clearTimeout(timer);
        }
    }, [connect, disconnect, publishCamera, startPreview, stopPreview, failCamera, livekitUrl]);

    // Full clean-slate restart: tear down any stale room/preview first so
    // connect() builds a fresh Room instead of early-returning the dead one.
    const retry = useCallback(async () => {
        attemptRef.current += 1;
        await disconnect();
        stopPreview();
        void runSequence();
    }, [disconnect, stopPreview, runSequence]);

    // On load: validate the link and label the Start screen. The camera is NOT
    // opened here (see file header); runSequence runs from the Start button.
    useEffect(() => {
        const link = parseCamLink(livekitUrl);
        if (!link) {
            setState('invalid');
            return;
        }
        setSlot(link.camSlot);
        setWithMic(link.audio);
    }, [livekitUrl]);

    useEffect(
        () => () => {
            if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
        },
        [],
    );

    const stop = async () => {
        await disconnect();
        setState('stopped');
    };

    const copyLink = async () => {
        try {
            await navigator.clipboard.writeText(window.location.href);
            setCopyResult('copied');
        } catch {
            setCopyResult('failed');
        }
    };

    return (
        <main className="h-[100dvh] bg-black text-white relative overflow-hidden">
            {state === 'live' && localVideo && (
                <TrackVideo
                    track={localVideo}
                    onAspect={onCamAspect}
                    className="absolute inset-0 w-full h-full object-cover"
                />
            )}

            {state === 'live' && (
                <>
                    <div className="absolute top-0 inset-x-0 pt-[calc(var(--sat)+0.75rem)] px-4 flex justify-center pointer-events-none">
                        <span className="px-3 py-1.5 rounded-full bg-brand-red text-white text-[11px] font-black uppercase tracking-widest flex items-center gap-2">
                            <span className="w-2 h-2 rounded-full bg-white animate-pulse"></span>
                            {slot === 'main'
                                ? t('live.cam.liveMain') || 'LIVE — face cam'
                                : t('live.cam.live') || 'LIVE — table cam'}
                        </span>
                    </div>
                    {/* Landscape nudge is table-only: the face slot cover-crops,
                        so a portrait face cam loses nothing. */}
                    {slot === 'table' && camAspect !== null && camAspect < 1 && !rotateHintDismissed && (
                        <div className="absolute top-[calc(var(--sat)+3.75rem)] inset-x-0 px-6 flex justify-center">
                            <div className="flex items-center gap-2.5 max-w-[320px] px-3.5 py-2.5 rounded-xl bg-black/60 border border-white/15 backdrop-blur-sm">
                                <i className="fa-solid fa-rotate text-brand-cyan text-sm shrink-0"></i>
                                <p className="text-[11px] text-slate-200 leading-snug text-left">
                                    {t('live.cam.rotateHint') ||
                                        'Rotate your phone sideways to fill the stream'}
                                </p>
                                <button
                                    onClick={() => setRotateHintDismissed(true)}
                                    aria-label={t('live.payment.close') || 'Close'}
                                    className="w-7 h-7 shrink-0 rounded-full bg-white/10 flex items-center justify-center text-slate-300 active:scale-90 transition-all"
                                >
                                    <i className="fa-solid fa-xmark text-xs"></i>
                                </button>
                            </div>
                        </div>
                    )}
                    <div className="absolute bottom-0 inset-x-0 pb-[calc(var(--sab)+1.25rem)] flex justify-center">
                        <button
                            onClick={() => void stop()}
                            className="px-8 h-12 rounded-full bg-white/15 border border-white/30 backdrop-blur-sm text-white text-xs font-black uppercase tracking-[0.2em] active:scale-95 transition-all"
                        >
                            {t('live.cam.stop') || 'Stop'}
                        </button>
                    </div>
                </>
            )}

            {state !== 'live' && (
                <div className="absolute inset-0 flex flex-col items-center justify-center text-center px-8">
                    {state === 'ready' && (
                        <>
                            <i className="fa-solid fa-camera text-brand-cyan text-3xl mb-4"></i>
                            <p className="text-sm font-bold text-white leading-relaxed">
                                {slot === 'main' ? t('live.cam.startTitleMain') : t('live.cam.startTitle')}
                            </p>
                            <p className="text-xs text-slate-400 mt-2 leading-relaxed">
                                {withMic ? t('live.cam.startDescMic') : t('live.cam.startDesc')}
                            </p>
                            <button
                                onClick={() => void runSequence()}
                                className="mt-6 px-8 h-12 rounded-full bg-brand-cyan text-brand-darker text-xs font-black uppercase tracking-[0.2em] active:scale-95 transition-all"
                            >
                                {t('live.cam.start')}
                            </button>
                        </>
                    )}
                    {state === 'permission' && (
                        <>
                            <i className="fa-solid fa-camera text-brand-cyan text-3xl mb-4"></i>
                            <p className="text-sm text-slate-300 leading-relaxed">
                                {t('live.cam.allowCamera') || 'Allow camera access to continue'}
                            </p>
                        </>
                    )}
                    {state === 'connecting' && (
                        <>
                            <i className="fa-solid fa-circle-notch animate-spin text-brand-cyan text-2xl mb-4"></i>
                            <p className="text-sm text-slate-300">{t('live.cam.connecting') || 'Connecting...'}</p>
                        </>
                    )}
                    {state === 'invalid' && (
                        <>
                            <i className="fa-solid fa-qrcode text-slate-600 text-3xl mb-4"></i>
                            <p className="text-sm text-slate-300 leading-relaxed">
                                {t('live.cam.invalidLink') ||
                                    'This camera link is invalid or expired — rescan the QR code from the console'}
                            </p>
                        </>
                    )}
                    {state === 'error' && (
                        <>
                            <i className="fa-solid fa-triangle-exclamation text-brand-red text-3xl mb-4"></i>
                            <p className="text-sm text-slate-300 leading-relaxed">
                                {errorKey === 'cameraDenied'
                                    ? t('live.cam.cameraDenied') ||
                                      'Camera access was blocked — allow the camera for this site in your browser settings, then retry'
                                    : errorKey === 'cameraError'
                                      ? slot === 'main'
                                          ? t('live.cam.cameraErrorFront') ||
                                            'Could not access the front camera'
                                          : t('live.cam.cameraError') || 'Could not access the rear camera'
                                      : t('live.cam.connectError') || 'Could not connect to the stream'}
                            </p>
                            <button
                                onClick={() => void retry()}
                                className="mt-6 px-8 h-12 rounded-full bg-brand-cyan text-brand-darker text-xs font-black uppercase tracking-[0.2em] active:scale-95 transition-all"
                            >
                                {t('live.cam.retry') || 'Retry'}
                            </button>
                        </>
                    )}
                    {state === 'stopped' && (
                        <>
                            <i className="fa-solid fa-video-slash text-slate-600 text-3xl mb-4"></i>
                            <p className="text-sm text-slate-300">{t('live.cam.stopped') || 'Camera stopped'}</p>
                        </>
                    )}
                    {state === 'inapp' && (
                        <>
                            <i className="fa-solid fa-arrow-up-right-from-square text-brand-cyan text-3xl mb-4"></i>
                            <p className="text-sm font-bold text-white leading-relaxed">
                                {t('live.cam.inAppTitle') ||
                                    'Open this link in Chrome to use your phone as a camera'}
                            </p>
                            <p className="text-xs text-slate-400 mt-2 leading-relaxed">
                                {t('live.cam.inAppDesc') ||
                                    "The app couldn't start the camera on this device — the browser can."}
                            </p>
                            <div className="mt-5 w-full max-w-[280px] space-y-2">
                                <button
                                    onClick={() => void openInSystemBrowser(window.location.href)}
                                    className="w-full h-12 rounded-xl bg-brand-cyan text-brand-darker text-xs font-black uppercase tracking-widest active:scale-95 transition-all"
                                >
                                    <i className="fa-solid fa-arrow-up-right-from-square mr-2"></i>
                                    {t('live.cam.openInBrowser') || 'Open in browser'}
                                </button>
                                <button
                                    onClick={() => void copyLink()}
                                    className="w-full h-12 rounded-xl bg-white/10 text-slate-200 text-xs font-black uppercase tracking-widest active:scale-95 transition-all"
                                >
                                    <i className="fa-solid fa-copy mr-2"></i>
                                    {t('live.cam.copyLink') || 'Copy link'}
                                </button>
                            </div>
                            {copyResult === 'copied' && (
                                <p className="text-[11px] text-brand-green mt-3">
                                    {t('live.console.linkCopied') || 'Link copied'}
                                </p>
                            )}
                            {copyResult === 'failed' && (
                                <p className="text-[11px] text-brand-red mt-3">
                                    {t('live.console.copyError') || 'Could not copy the link'}
                                </p>
                            )}
                        </>
                    )}
                </div>
            )}
        </main>
    );
}
