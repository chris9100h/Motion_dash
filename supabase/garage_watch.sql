-- Garage-Push: "Tor offen gelassen" / "blockiert" / "wieder zu"
--
-- Stand 29.11.2026 (Migrationen door_alerts, garage_watch_cron im Projekt ebbuvdzgstrhrcsbrlez).
-- Edge Function: supabase/functions/garage-watch (verify_jwt = false, Header x-cron-token).
-- Einstellungen je Nutzer: notify_settings.sensor_config.garage = { enabled, after_min }
-- (fehlt der Eintrag: an, nach 15 Min). Pushover-App-Token: Secret PUSHOVER_TOKEN.

-- Merkt sich, welche Pushes schon raus sind (nur service_role)
create table if not exists public.door_alerts (
  user_id     uuid        not null references auth.users(id) on delete cascade,
  door_name   text        not null,
  kind        text        not null check (kind in ('open','obstructed')),
  ref_at      timestamptz not null,           -- open: Beginn der Offen-Phase; obstructed: Zeit des Events
  reminders   int         not null default 0, -- open: Anzahl gesendeter Erinnerungen
  closed_sent boolean     not null default false,
  updated_at  timestamptz not null default now(),
  primary key (user_id, door_name, kind, ref_at)
);
alter table public.door_alerts enable row level security;
revoke all on public.door_alerts from anon, authenticated;

select cron.schedule('cleanup-door-alerts', '15 3 * * *',
  $$delete from public.door_alerts where updated_at < now() - interval '30 days'$$);

-- Token für den Cron-Aufruf liegt im Vault (Klartext NICHT hier eintragen):
--   select vault.create_secret('<token>', 'garage_watch_token', 'x-cron-token für Edge Function garage-watch');
-- In der Function steht nur der SHA-256-Hash (TOKEN_SHA256).

-- Jede Minute prüfen
select cron.schedule('garage-watch', '* * * * *', $cmd$
  select net.http_post(
    url := 'https://ebbuvdzgstrhrcsbrlez.supabase.co/functions/v1/garage-watch',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-token', (select decrypted_secret from vault.decrypted_secrets where name = 'garage_watch_token')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 15000
  )
$cmd$);
