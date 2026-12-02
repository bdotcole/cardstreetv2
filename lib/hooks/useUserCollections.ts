import { useState, useEffect, useRef } from 'react';
import { createClient } from '@/lib/supabase/client';
import { authCheckUnavailable } from '@/lib/supabase/authCheck';
import { Card, UserCollectionItem, CardCondition, CustomCollection, OrphanListing } from '@/types';
import { ensureUserProfile } from '@/lib/utils/ensureUserProfile';
import { trackEngagement } from '@/lib/engagementEvents';
import { normalizeCard } from '@/lib/utils/normalizeCard';

interface UseUserCollectionsReturn {
    collections: CustomCollection[];
    /**
     * The seller's live listings that no vault item matched (see
     * OrphanListing), one per card + condition group. Empty for guests.
     */
    orphanListings: OrphanListing[];
    isLoading: boolean;
    error: string | null;
    addCollection: (name: string, includeInPortfolio?: boolean) => Promise<string>;
    deleteCollection: (collectionId: string) => Promise<void>;
    updateCollection: (collectionId: string, updates: Partial<CustomCollection>) => Promise<void>;
    addCardToCollection: (collectionId: string, card: Card, details?: Partial<UserCollectionItem>) => Promise<void>;
    removeCardFromCollection: (collectionId: string, itemId: string) => Promise<void>;
    updateCollectionItem: (collectionId: string, itemId: string, updates: Partial<UserCollectionItem>) => Promise<void>;
    /**
     * Take one market group (the `listedGroupKey` of a Listings entry) off the
     * screen at once and run `write`, the call that really cancels it, behind
     * that. Resolves when the write has landed; if it throws, the entry is
     * put back and the error rethrown.
     */
    removeListedGroup: (groupKey: string, write: () => Promise<unknown>) => Promise<void>;
    refreshCollections: () => Promise<void>;
}

/** The market group a listed item belongs to; the Vault's Listings view keys its entries the same way. */
const listedGroupKeyOf = (item: UserCollectionItem) => item.listedGroupKey ?? `${item.cardId}|${item.condition}`;

export function useUserCollections(): UseUserCollectionsReturn {
    const [collections, setCollections] = useState<CustomCollection[]>([]);
    const [orphanListings, setOrphanListings] = useState<OrphanListing[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    // Bookkeeping for removeListedGroup. A reload reads the database, and one
    // that read it before a removal's write landed would put the entry the
    // seller just removed back on screen until the next reload. So a reload is
    // thrown away when a write is still in flight, or when a removal started
    // or settled after the reload began; once the last write has settled, a
    // reload is started if any of them landed, so the database always has
    // the final word.
    const writesInFlightRef = useRef(0);
    const localEpochRef = useRef(0);
    const reloadOwedRef = useRef(false);

    const loadCollections = async () => {
        const supabase = createClient();
        const epochAtStart = localEpochRef.current;

        try {
            const { data: { user }, error: authError } = await supabase.auth.getUser();

            if (!user) {
                // No connection is not "signed out": keep the Vault that is
                // on screen and let the next reload catch up.
                if (authCheckUnavailable(authError)) {
                    setError(authError?.message || 'Could not reach the server');
                    return;
                }

                // Guest user - return empty collections
                setCollections([]);
                setOrphanListings([]);
                setIsLoading(false);
                return;
            }

            // Heal legacy accounts that signed up before the profile/default-collection
            // trigger existed (or where it silently failed). Without this, those users
            // see an empty Vault forever because they have no rows in `collections`.
            await ensureUserProfile();

            // Fetch collections with their items
            const { data: collectionsData, error: collectionsError } = await supabase
                .from('collections')
                .select('*')
                .eq('user_id', user.id)
                .order('created_at', { ascending: true });

            if (collectionsError) throw collectionsError;

            // Fetch all collection items for this user, paging past PostgREST's
            // 1,000-row default so a large vault (partner bulk imports) is never
            // silently truncated into "missing" cards the seller then re-adds.
            const collectionIds = collectionsData?.map(c => c.id) || [];

            const fetchAllItems = async () => {
                const all: any[] = [];
                if (collectionIds.length === 0) return all;
                for (let from = 0; ; from += 1000) {
                    const { data, error } = await supabase
                        .from('collection_items')
                        .select('*')
                        .in('collection_id', collectionIds)
                        .order('added_at', { ascending: true })
                        .range(from, from + 999);
                    if (error) throw error;
                    all.push(...(data || []));
                    if (!data || data.length < 1000) break;
                }
                return all;
            };

            // Items and listings do not depend on each other: run them together
            // instead of as a third and fourth sequential round trip to Singapore.
            // Drafts (created before Stripe onboarding finished) must count as
            // "listed" here, else the Vault shows the card as unlisted and the
            // seller re-lists it into a duplicate.
            // The seller's timed auctions ride along for the same reason: a copy
            // that is on the block (or sold and awaiting the winner's payment)
            // must read as committed, not as a free card to list again. Only the
            // 'auctions' beta can read the table (RLS), so everyone else simply
            // gets no rows; a failure here degrades to "no auctions" rather than
            // taking the whole Vault down with it.
            // Paged like the items above: a shop with more than 1,000 live rows
            // (each copy is a row) otherwise loses the newest ones from its
            // Listings view, with nothing to say they are missing.
            const fetchAllListings = async (): Promise<{ data: any[] | null; error: any }> => {
                const all: any[] = [];
                for (let from = 0; ; from += 1000) {
                    const { data, error } = await supabase
                        .from('listings')
                        .select('*')
                        .eq('seller_id', user.id)
                        .in('status', ['active', 'draft', 'paused'])
                        // Oldest first: the group rule below keys on the oldest row,
                        // like marketplaceService.ownListingIdsForCard. The id breaks
                        // ties so two pages never disagree on the order.
                        .order('created_at', { ascending: true })
                        .order('id', { ascending: true })
                        .range(from, from + 999);
                    if (error) return { data: null, error };
                    all.push(...(data || []));
                    if (!data || data.length < 1000) break;
                }
                return { data: all, error: null };
            };

            const [itemsData, listingsResult, auctionsResult] = await Promise.all([
                fetchAllItems(),
                fetchAllListings(),
                supabase
                    .from('auctions')
                    .select('id, card_id, condition, status, ends_at, order:orders!auctions_order_id_fkey(status)')
                    .eq('seller_id', user.id)
                    .in('status', ['live', 'sold']),
            ]);
            const { data: listingsData, error: listingsError } = listingsResult;

            if (listingsError) throw listingsError;

            // A sold auction stays 'sold' forever; it only still commits the copy
            // while the winner's order is unpaid (payment moves the copy to the
            // buyer's collection, exactly like a marketplace sale).
            type AuctionRow = { id: string; card_id: string; condition: string; status: string; order: { status: string } | { status: string }[] | null };
            const committedAuctions: AuctionRow[] = auctionsResult.error
                ? []
                : ((auctionsResult.data ?? []) as unknown as AuctionRow[]).filter((a) => {
                    if (a.status === 'live') return true;
                    const order = Array.isArray(a.order) ? a.order[0] : a.order;
                    return !order || order.status === 'pending_payment';
                });
            if (auctionsResult.error) console.warn('[useUserCollections] auctions lookup failed (ignored):', auctionsResult.error.message);
            const userAuctionsMap: Record<string, AuctionRow[]> = {};
            committedAuctions.forEach((a) => {
                (userAuctionsMap[a.card_id] ||= []).push(a);
            });

            // Map listings by card_id for easy consumption
            // If user has multiple listings for same card, we keep an array to match multiple items
            const userListingsMap: Record<string, any[]> = {};
            (listingsData || []).forEach(listing => {
                if (!userListingsMap[listing.card_id]) {
                    userListingsMap[listing.card_id] = [];
                }
                userListingsMap[listing.card_id].push(listing);
            });

            // The rows the seller-side actions act on for an item: every live
            // row at the item's condition when any exist there, else every row
            // sharing the oldest row's condition (the rule in
            // marketplaceService.ownListingIdsForCard; change both). Read from
            // the unconsumed list, so a vault item listed twenty times counts
            // 20 units rather than the one row it matched below.
            const liveRowsByCard: Record<string, any[]> = {};
            (listingsData || []).forEach(listing => {
                (liveRowsByCard[listing.card_id] ||= []).push(listing);
            });
            const listedGroupFor = (cardId: string, condition: string | undefined) => {
                const rows = liveRowsByCard[cardId] ?? [];
                if (rows.length === 0) return null;
                const exact = rows.filter(r => r.condition === condition);
                const cond: string = exact.length ? (condition as string) : rows[0].condition;
                return { key: `${cardId}|${cond}`, units: rows.filter(r => r.condition === cond).length };
            };
            const matchedGroupKeys = new Set<string>();

            // Group items by collection
            const collectionsWithItems: CustomCollection[] = (collectionsData || []).map(col => ({
                id: col.id,
                name: col.name,
                includeInPortfolio: col.include_in_portfolio,
                createdAt: col.created_at,
                items: (itemsData || [])
                    .filter(item => item.collection_id === col.id)
                    .map(item => {
                        // Find a matching listing for this item (matching card ID and condition ideally)
                        let matchedListing: any = null;
                        const potentialListings = userListingsMap[item.card_id];

                        if (potentialListings && potentialListings.length > 0) {
                            // Try to match by condition first
                            const exactMatchIdx = potentialListings.findIndex(l => l.condition === item.condition);
                            if (exactMatchIdx !== -1) {
                                matchedListing = potentialListings.splice(exactMatchIdx, 1)[0];
                            } else {
                                // Fallback to any listing for same card
                                matchedListing = potentialListings.shift();
                            }
                        }

                        // Same consume-one matching for auctions, so two copies of a
                        // card can be one listed and one on the block. A copy that
                        // already matched a listing is skipped: the auction belongs
                        // to a different copy.
                        let matchedAuction: AuctionRow | null = null;
                        const potentialAuctions = matchedListing ? undefined : userAuctionsMap[item.card_id];
                        if (potentialAuctions && potentialAuctions.length > 0) {
                            const exactIdx = potentialAuctions.findIndex(a => a.condition === item.condition);
                            matchedAuction = exactIdx !== -1 ? potentialAuctions.splice(exactIdx, 1)[0] : potentialAuctions.shift()!;
                        }

                        const listedGroup = matchedListing ? listedGroupFor(item.card_id, item.condition) : null;
                        if (listedGroup) matchedGroupKeys.add(listedGroup.key);

                        return {
                            id: item.id,
                            cardId: item.card_id,
                            // Normalize: legacy rows can have null `set` / `number` /
                            // `marketPrice` in card_data, which crashed the Vault.
                            card: normalizeCard(item.card_data, item.card_id),
                            quantity: item.quantity,
                            condition: item.condition as CardCondition,
                            purchasePrice: parseFloat(item.purchase_price || '0'),
                            addedAt: item.added_at,
                            isListing: !!matchedListing,
                            listingPrice: matchedListing ? parseFloat(matchedListing.price) : undefined,
                            listingStatus: matchedListing ? matchedListing.status : undefined,
                            listedAt: matchedListing ? matchedListing.created_at : undefined,
                            listingIsGraded: matchedListing ? !!matchedListing.is_graded : undefined,
                            listedUnits: listedGroup?.units,
                            listedGroupKey: listedGroup?.key,
                            inAuction: !!matchedAuction,
                            auctionId: matchedAuction?.id,
                            auctionStatus: matchedAuction ? (matchedAuction.status as 'live' | 'sold') : undefined,
                            // Grading now lives on the collection_items row itself (bulk
                            // import / graded copies), so it shows even when not listed.
                            // Fall back to a matched listing for legacy rows without the columns.
                            isGraded: item.is_graded ?? (matchedListing ? matchedListing.is_graded : false),
                            gradingCompany: item.grading_company ?? (matchedListing ? matchedListing.grading_company : undefined),
                            grade: item.grade != null ? Number(item.grade) : (matchedListing ? matchedListing.grade : undefined)
                        };
                    })
            }));

            // Live rows no item reached, grouped by card + condition. One
            // copy sold and fulfilment removed the (single) vault item while
            // the other copies stayed on the market, or the item was deleted
            // by hand: either way the seller must still see and manage them.
            // Keyed on the exact condition, which is what the card-keyed
            // actions resolve to when rows exist at that condition.
            const orphanGroups = new Map<string, any[]>();
            (listingsData || []).forEach(listing => {
                const key = `${listing.card_id}|${listing.condition}`;
                if (matchedGroupKeys.has(key)) return;
                const group = orphanGroups.get(key);
                if (group) group.push(listing);
                else orphanGroups.set(key, [listing]);
            });
            const orphans: OrphanListing[] = [...orphanGroups.values()].map(rows => {
                const rep = rows[0];
                return {
                    id: rep.id,
                    cardId: rep.card_id,
                    card: normalizeCard(rep.card_data, rep.card_id),
                    condition: rep.condition as CardCondition,
                    price: parseFloat(rep.price),
                    status: rep.status,
                    units: rows.length,
                    createdAt: rep.created_at,
                };
            });

            // Stale against a removal the screen already shows (see the refs
            // above). Thrown away, but not lost: whoever asked for this reload
            // still gets one, from the write when it settles or by reading again.
            if (writesInFlightRef.current > 0) {
                reloadOwedRef.current = true;
                return;
            }
            if (epochAtStart !== localEpochRef.current) {
                await loadCollections();
                return;
            }

            setCollections(collectionsWithItems);
            setOrphanListings(orphans);
            setError(null);
        } catch (err: any) {
            console.error('Error loading collections:', err);
            setError(err.message);
        } finally {
            setIsLoading(false);
        }
    };

    useEffect(() => {
        const supabase = createClient();
        loadCollections();

        // Re-load whenever the auth session changes. Without this, a user who
        // signs in *after* this hook mounts (the common case on cold start,
        // because auth restoration is async) never sees their collections.
        // Skip noisy events that don't change user identity (token refreshes
        // every hour would otherwise cause redundant reloads).
        const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
            if (event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED') return;
            loadCollections();
        });

        return () => subscription.unsubscribe();
    }, []);

    const addCollection = async (name: string, includeInPortfolio: boolean = true): Promise<string> => {
        const supabase = createClient();

        try {
            const { data: { user } } = await supabase.auth.getUser();
            if (!user) throw new Error('Must be signed in to create collections');

            // Ensure user profile exists (for legacy users)
            await ensureUserProfile();

            const { data, error } = await supabase
                .from('collections')
                .insert({
                    user_id: user.id,
                    name,
                    include_in_portfolio: includeInPortfolio
                })
                .select()
                .single();

            if (error) throw error;

            // Add to local state
            setCollections(prev => [...prev, {
                id: data.id,
                name: data.name,
                includeInPortfolio: data.include_in_portfolio,
                createdAt: data.created_at,
                items: []
            }]);

            return data.id; // Return the new collection ID
        } catch (err: any) {
            console.error('Error adding collection:', err);
            setError(err.message);
            throw err;
        }
    };

    const deleteCollection = async (collectionId: string) => {
        const supabase = createClient();

        try {
            const { data: { user } } = await supabase.auth.getUser();
            if (!user) throw new Error('Must be signed in to delete collections');

            const { error } = await supabase
                .from('collections')
                .delete()
                .eq('id', collectionId);

            if (error) throw error;

            setCollections(prev => prev.filter(c => c.id !== collectionId));
        } catch (err: any) {
            console.error('Error deleting collection:', err);
            setError(err.message);
            throw err;
        }
    };

    const updateCollection = async (collectionId: string, updates: Partial<CustomCollection>) => {
        const supabase = createClient();

        try {
            const { data: { user } } = await supabase.auth.getUser();
            if (!user) throw new Error('Must be signed in to update collections');

            const dbUpdates: any = {};
            if (updates.name !== undefined) dbUpdates.name = updates.name;
            if (updates.includeInPortfolio !== undefined) dbUpdates.include_in_portfolio = updates.includeInPortfolio;

            const { error } = await supabase
                .from('collections')
                .update(dbUpdates)
                .eq('id', collectionId);

            if (error) throw error;

            setCollections(prev => prev.map(c =>
                c.id === collectionId ? { ...c, ...updates } : c
            ));
        } catch (err: any) {
            console.error('Error updating collection:', err);
            setError(err.message);
            throw err;
        }
    };

    const addCardToCollection = async (
        collectionId: string,
        card: Card,
        details?: Partial<UserCollectionItem>
    ) => {
        const supabase = createClient();

        try {
            const { data: { user } } = await supabase.auth.getUser();
            if (!user) throw new Error('Must be signed in to add to your vault');

            // Ensure user profile exists (for legacy users)
            await ensureUserProfile();

            // Normalize on the write side too — guarantees nothing with null
            // required fields ever lands in card_data, regardless of caller.
            const safeCard = normalizeCard(card, card.id);

            const { data, error } = await supabase
                .from('collection_items')
                .insert({
                    collection_id: collectionId,
                    card_id: safeCard.id,
                    card_data: safeCard,
                    quantity: details?.quantity || 1,
                    condition: details?.condition || (safeCard.isSealed ? CardCondition.Sealed : CardCondition.NM),
                    purchase_price: details?.purchasePrice || safeCard.marketPrice || 0
                })
                .select()
                .single();

            if (error) throw error;

            // After the insert succeeds, so the GA count matches the ledger's:
            // the vault_add reward is granted by a row trigger, and a failed
            // insert grants nothing.
            trackEngagement('vault_add', { card_id: safeCard.id, game: safeCard.game ?? '' });

            // Update local state
            setCollections(prev => prev.map(col => {
                if (col.id === collectionId) {
                    return {
                        ...col,
                        items: [...col.items, {
                            id: data.id,
                            cardId: data.card_id,
                            card: normalizeCard(data.card_data, data.card_id),
                            quantity: data.quantity,
                            condition: data.condition as CardCondition,
                            purchasePrice: parseFloat(data.purchase_price),
                            addedAt: data.added_at,
                            isListing: false
                        }]
                    };
                }
                return col;
            }));
        } catch (err: any) {
            console.error('Error adding card to collection:', err);
            setError(err.message);
            throw err;
        }
    };

    const removeCardFromCollection = async (collectionId: string, itemId: string) => {
        const supabase = createClient();

        try {
            const { data: { user } } = await supabase.auth.getUser();
            if (!user) throw new Error('Must be signed in to remove cards');

            const { error } = await supabase
                .from('collection_items')
                .delete()
                .eq('id', itemId);

            if (error) throw error;

            setCollections(prev => prev.map(col => {
                if (col.id === collectionId) {
                    return {
                        ...col,
                        items: col.items.filter(item => item.id !== itemId)
                    };
                }
                return col;
            }));
        } catch (err: any) {
            console.error('Error removing card from collection:', err);
            setError(err.message);
            throw err;
        }
    };

    const updateCollectionItem = async (
        collectionId: string,
        itemId: string,
        updates: Partial<UserCollectionItem>
    ) => {
        const supabase = createClient();

        try {
            const { data: { user } } = await supabase.auth.getUser();
            if (!user) throw new Error('Must be signed in to update cards');

            const dbUpdates: any = {};
            if (updates.quantity !== undefined) dbUpdates.quantity = updates.quantity;
            if (updates.condition !== undefined) dbUpdates.condition = updates.condition;
            if (updates.purchasePrice !== undefined) dbUpdates.purchase_price = updates.purchasePrice;

            // Fields like isListing/listingPrice are derived from the
            // listings table, not stored on collection_items — when only
            // those change, skip the (empty) DB write and just merge locally.
            if (Object.keys(dbUpdates).length > 0) {
                const { error } = await supabase
                    .from('collection_items')
                    .update(dbUpdates)
                    .eq('id', itemId);

                if (error) throw error;
            }

            setCollections(prev => prev.map(col => {
                if (col.id === collectionId) {
                    return {
                        ...col,
                        items: col.items.map(item =>
                            item.id === itemId ? { ...item, ...updates } : item
                        )
                    };
                }
                return col;
            }));
        } catch (err: any) {
            console.error('Error updating collection item:', err);
            setError(err.message);
            throw err;
        }
    };

    const removeListedGroup = async (groupKey: string, write: () => Promise<unknown>) => {
        const inGroup = (item: UserCollectionItem) => !!item.isListing && listedGroupKeyOf(item) === groupKey;
        const orphanInGroup = (orphan: OrphanListing) => `${orphan.cardId}|${orphan.condition}` === groupKey;

        // What the entry looks like now, to put back if the write fails. A
        // reload cannot do that: the usual reason a write fails is no
        // connection, and then the reload fails too.
        const itemsBefore = new Map<string, UserCollectionItem>();
        collections.forEach(col => col.items.forEach(item => {
            if (inGroup(item)) itemsBefore.set(item.id, item);
        }));
        const orphansBefore = orphanListings.filter(orphanInGroup);

        writesInFlightRef.current++;
        localEpochRef.current++;
        setCollections(prev => prev.map(col => col.items.some(inGroup)
            ? {
                ...col,
                items: col.items.map(item => inGroup(item)
                    ? { ...item, isListing: false, listingPrice: undefined, listingStatus: undefined, listedUnits: undefined, listedGroupKey: undefined }
                    : item),
            }
            : col));
        setOrphanListings(prev => prev.filter(orphan => !orphanInGroup(orphan)));

        try {
            await write();
            reloadOwedRef.current = true;
        } catch (err) {
            setCollections(prev => prev.map(col => col.items.some(item => itemsBefore.has(item.id))
                ? {
                    ...col,
                    items: col.items.map(item => {
                        const before = itemsBefore.get(item.id);
                        return before
                            ? { ...item, isListing: before.isListing, listingPrice: before.listingPrice, listingStatus: before.listingStatus, listedUnits: before.listedUnits, listedGroupKey: before.listedGroupKey }
                            : item;
                    }),
                }
                : col));
            setOrphanListings(prev => [...prev, ...orphansBefore.filter(orphan => !prev.some(p => p.id === orphan.id))]);
            throw err;
        } finally {
            writesInFlightRef.current--;
            localEpochRef.current++;
            // Quiet (no isLoading): the screen already shows the result, this
            // only settles what a local edit cannot know, such as another
            // condition's rows now matching the vault item. Only after a
            // write that landed (a failed one changed nothing to re-read) or
            // when a reload was thrown away while this one was in flight.
            if (writesInFlightRef.current === 0 && reloadOwedRef.current) {
                reloadOwedRef.current = false;
                void loadCollections();
            }
        }
    };

    const refreshCollections = async () => {
        setIsLoading(true);
        await loadCollections();
    };

    return {
        collections,
        orphanListings,
        isLoading,
        error,
        addCollection,
        deleteCollection,
        updateCollection,
        addCardToCollection,
        removeCardFromCollection,
        updateCollectionItem,
        removeListedGroup,
        refreshCollections
    };
}
