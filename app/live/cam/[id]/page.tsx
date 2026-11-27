import CompanionCam from './CompanionCam';

// Reads LIVEKIT_URL per request, never at build time.
export const dynamic = 'force-dynamic';

/**
 * Server wrapper for the companion cam. Its one job is to hand the client the
 * LiveKit server this deployment uses, so the page can refuse a link that
 * points anywhere else.
 *
 * The link's fragment used to name the server itself (`u=wss://...`) and the
 * page connected to whatever it said, on load, with no tap. A crafted link
 * therefore streamed the visitor's camera to a server of the sender's choosing
 * (2026-11 audit). The signal URL is not a secret (every viewer connects to
 * it), so passing it as a prop exposes nothing new.
 */
export default function CompanionCamPage() {
    return <CompanionCam livekitUrl={process.env.LIVEKIT_URL ?? null} />;
}
