'use client';

import { useCallback, useEffect, useState } from 'react';
import RewardsHub from '@/components/rewards/RewardsHub';
import { useRewardsSummary } from '@/lib/hooks/useRewardsSummary';
import { useDesktopCart } from '@/components/desktop/DesktopCartContext';

/**
 * Desktop mount point for the Rewards Hub.
 *
 * Lives in the desktop layout rather than inside DesktopNav on purpose: the
 * nav's `backdrop-blur` establishes a containing block, so a fixed-position
 * overlay rendered from inside it would be trapped under the header instead of
 * covering the viewport.
 *
 * The nav's coin chip opens it through the shared 'cs:openRewards' window
 * event — the same contract the mobile shell and the Profile menu row use, so
 * any future entry point works without touching this file.
 */
export default function DesktopRewardsHost() {
    const [open, setOpen] = useState(false);
    const { user } = useDesktopCart();
    // Shares the module-level cache with the nav chip: one /api/rewards/summary
    // fetch, and a claim here updates the chip via the hook's change event.
    // Signed in only, like the chip: this sits in the layout of every catalog
    // page, and asking for a signed-out visitor was a request that could only
    // come back 401, once per page view.
    const { summary, refresh } = useRewardsSummary(!!user);

    useEffect(() => {
        const onOpen = () => setOpen(true);
        window.addEventListener('cs:openRewards', onOpen);
        return () => window.removeEventListener('cs:openRewards', onOpen);
    }, []);

    const close = useCallback(() => setOpen(false), []);

    // Signed out, no beta grant, or kill switch off: the hook fails closed and
    // there is nothing to open.
    if (!summary) return null;

    return <RewardsHub open={open} onClose={close} summary={summary} refresh={refresh} />;
}
