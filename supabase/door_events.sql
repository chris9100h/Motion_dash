-- Garage-Torzustände — History aller Events
--
-- Stand 29.11.2026 (Migrationen secure_door_events, door_events_dashboard_read,
-- door_events_dashboard_read_add_second_user im Projekt ebbuvdzgstrhrcsbrlez).
--
-- Schreiben: nur die Edge Function `door-event` (Apple-Home-Automationen,
--            Header x-door-token, schreibt mit service_role).
-- Lesen:     nur die freigegebenen Dashboard-Konten (Policy unten).
-- anon:      kein Zugriff.

create table if not exists public.door_events (
  id            bigserial primary key,
  door_name     text              not null,
  state         text              not null,
  created_at    timestamptz       not null default now()
);

alter table public.door_events drop constraint if exists door_events_state_check;
alter table public.door_events
  add constraint door_events_state_check
    check (state in ('open','closed','opening','closing','stopped','obstructed'));

alter table public.door_events drop constraint if exists door_events_door_name_len;
alter table public.door_events
  add constraint door_events_door_name_len
    check (char_length(door_name) between 1 and 64);

create index if not exists door_events_door_created_idx
  on public.door_events (door_name, created_at desc);

alter table public.door_events enable row level security;

-- Realtime, damit das Dashboard neue Einträge sofort sieht
-- (einmalig; schlägt fehl, wenn die Tabelle schon in der Publication ist)
-- alter publication supabase_realtime add table public.door_events;

-- Alte offene Policies (anon durfte lesen und schreiben) entfernen
drop policy if exists "door_events insert" on public.door_events;
drop policy if exists "door_events select" on public.door_events;

revoke all on public.door_events from anon, authenticated;
grant select on public.door_events to authenticated;

drop policy if exists "door_events dashboard read" on public.door_events;
create policy "door_events dashboard read" on public.door_events
  for select to authenticated
  using ((select auth.uid()) in (
    '2cad2207-2c30-426a-b70b-5147bbadcb43'::uuid,
    '4c031bdb-057c-463d-af03-b76de682a9f3'::uuid
  ));

-- Letzter Zustand pro Tor
create or replace view public.door_latest with (security_invoker = true) as
  select distinct on (door_name) door_name, state, created_at
  from public.door_events
  order by door_name, created_at desc, id desc;
revoke all on public.door_latest from anon, authenticated;
grant select on public.door_latest to authenticated;

-- Aufräumen (pg_cron, Job cleanup-door-events, täglich 03:00):
-- älter als 7 Tage löschen, aber den neuesten Eintrag je Tor behalten
-- delete from public.door_events d
--   where d.created_at < now() - interval '7 days'
--     and d.id <> (select x.id from public.door_events x
--                  where x.door_name = d.door_name
--                  order by x.created_at desc, x.id desc limit 1);
