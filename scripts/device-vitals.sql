-- Device vital signs: how many people did each core thing, on each kind of
-- device, in each of the last ten 7-day windows. Read-only.
--
--   npx supabase db query --linked -f scripts/device-vitals.sql
--
-- Why this exists: from 2026-11-08 to 2026-12-13 the iPhone app could not
-- attach a listing photo and nobody saw it. Nothing crashed and nothing
-- alerted; the only trace was a number that went to zero for one device while
-- every other device carried on. This query is that number, for every core
-- action, so the next one shows as a row marked STOPPED.
--
-- How a person is put on a device: by the user agents of their sessions in
-- auth.sessions ("CardStreetApp" marks the two apps). Someone seen on one kind
-- of device only is counted there; someone seen on two is "Several devices".
-- It is an approximation, and it errs toward "Unknown":
--   * a session last refreshed by our own server reads "node", so its device
--     is lost (about a fifth of sessions);
--   * a signed-out person has no session, so older weeks thin out;
--   * the iPad app and iPad Safari both call themselves a Mac. With the app
--     marker that is the iPhone app; without it, a computer.
-- So read a row against its own earlier weeks, never against another row, and
-- give "Unknown" no weight: it empties toward the present by construction.
--
-- flag: STOPPED = nobody in the last two weeks where the six weeks before
-- averaged two people or more. DOWN = the last two weeks are under a third of
-- that average (average of three or more). A flag is a question, not a
-- verdict: open the surface on that device, and read Sentry for the action.
-- The numbers here are small (a handful of sellers a week per device), so one
-- empty week is noise and the flags wait for two. That makes this a two-week
-- alarm at best: it is the floor under everything else, not a substitute for
-- running a change on the device it touches.
--
-- First run, 2026-12-13: it showed the listing-photo hole (iPhone app only:
-- 8 people the week before 11-08, then 0, 0, 1, 0) and one nobody had reported,
-- "signed up with Apple" at 0 for two weeks on every device.
--
-- Columns w9 .. w0 are people (distinct users), oldest week first; w0 is the
-- seven days ending now.

with device as (
    select user_id,
        bool_or(ua ilike '%CardStreetApp%' and ua ~* 'iPhone|iPad|Macintosh') as ios_app,
        bool_or(ua ilike '%CardStreetApp%' and ua ilike '%Android%') as android_app,
        bool_or(ua not ilike '%CardStreetApp%' and ua ~* 'iPhone|iPad') as ios_web,
        bool_or(ua not ilike '%CardStreetApp%' and ua ilike '%Android%') as android_web,
        bool_or(ua not ilike '%CardStreetApp%' and ua !~* 'iPhone|iPad|Android'
                and ua ~* 'Windows|Macintosh|X11|CrOS') as computer
    from (select user_id, coalesce(user_agent, '') as ua from auth.sessions) s
    group by user_id
),
grp as (
    select user_id,
        case
            when ios_app and not (android_app or ios_web or android_web or computer) then '1 iPhone app only'
            when android_app and not (ios_app or ios_web or android_web or computer) then '2 Android app only'
            when ios_web and not (ios_app or android_app or android_web or computer) then '3 iPhone browser only'
            when android_web and not (ios_app or android_app or ios_web or computer) then '4 Android browser only'
            when computer and not (ios_app or android_app or ios_web or android_web) then '5 Computer only'
            when ios_app or android_app or ios_web or android_web or computer then '6 Several devices'
            else '7 Unknown'
        end as device
    from device
),
ev as (
    select '01 signed up' as action, id as user_id, created_at as at
      from auth.users where created_at > now() - interval '70 days'
    union all
    -- One row per way of signing up: a provider can die by itself. Sign in with
    -- Apple stopped on 2026-11-29 (Apple refuses our client secret once it is
    -- six months old) and Google and email carried on around it.
    select case coalesce(raw_app_meta_data->>'provider', 'email')
               when 'apple' then '01a signed up with Apple'
               when 'google' then '01b signed up with Google'
               else '01c signed up with email'
           end, id, created_at
      from auth.users where created_at > now() - interval '70 days'
    union all
    select '02 card scanned', user_id, created_at
      from public.scan_events where user_id is not null and created_at > now() - interval '70 days'
    union all
    select '03 card added to Vault', c.user_id, ci.added_at
      from public.collection_items ci join public.collections c on c.id = ci.collection_id
     where ci.added_at > now() - interval '70 days'
    union all
    select '04 wishlist add', user_id, added_at
      from public.wishlists where added_at > now() - interval '70 days'
    union all
    select '05 listing created', seller_id, created_at
      from public.listings where created_at > now() - interval '70 days'
    union all
    select '06 listing photo uploaded', owner_id::uuid, created_at
      from storage.objects
     where bucket_id = 'listing-images' and created_at > now() - interval '70 days'
       and owner_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    union all
    select '07 order placed', buyer_id, created_at
      from public.orders where created_at > now() - interval '70 days'
    union all
    select '08 offer made', buyer_id, created_at
      from public.offers where actor_role = 'buyer' and created_at > now() - interval '70 days'
    union all
    select '09 chat message sent', sender_id, created_at
      from public.chat_messages where created_at > now() - interval '70 days'
),
agg as (
    select e.action,
           coalesce(g.device, '7 Unknown') as device,
           floor(extract(epoch from (now() - e.at)) / 604800)::int as wk,
           count(distinct e.user_id) as users
    from ev e left join grp g using (user_id)
    group by 1, 2, 3
),
wide as (
    select action, device,
           coalesce(max(users) filter (where wk = 9), 0) as w9,
           coalesce(max(users) filter (where wk = 8), 0) as w8,
           coalesce(max(users) filter (where wk = 7), 0) as w7,
           coalesce(max(users) filter (where wk = 6), 0) as w6,
           coalesce(max(users) filter (where wk = 5), 0) as w5,
           coalesce(max(users) filter (where wk = 4), 0) as w4,
           coalesce(max(users) filter (where wk = 3), 0) as w3,
           coalesce(max(users) filter (where wk = 2), 0) as w2,
           coalesce(max(users) filter (where wk = 1), 0) as w1,
           coalesce(max(users) filter (where wk = 0), 0) as w0
    from agg
    group by 1, 2
)
select action, device, w9, w8, w7, w6, w5, w4, w3, w2, w1, w0,
       case
           -- "Unknown" thins toward the present by construction (see above).
           when device = '7 Unknown' then ''
           when w1 + w0 = 0 and (w7 + w6 + w5 + w4 + w3 + w2) >= 12 then 'STOPPED'
           when (w7 + w6 + w5 + w4 + w3 + w2) >= 18
                and (w1 + w0) / 2.0 < (w7 + w6 + w5 + w4 + w3 + w2) / 6.0 / 3.0 then 'DOWN'
           else ''
       end as flag
from wide
order by action, device;
