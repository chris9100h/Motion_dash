-- motion_events: Zugriffsrechte
--
-- Stand 29.11.2026 (Migration motion_events_dashboard_read im Projekt ebbuvdzgstrhrcsbrlez).
--
-- Schreiben: Sensor-Skript mit service_role (Policy "Service role kann alles").
-- Lesen:     nur die freigegebenen Dashboard-Konten.
-- anon:      kein Zugriff (vorher Policy "public read" — damit war für jeden
--            mit dem Anon-Key sichtbar, wann wo Bewegung war).

drop policy if exists "public read" on public.motion_events;
revoke all on public.motion_events from anon;
revoke insert, update, delete, truncate on public.motion_events from authenticated;
grant select on public.motion_events to authenticated;

drop policy if exists "motion_events dashboard read" on public.motion_events;
create policy "motion_events dashboard read" on public.motion_events
  for select to authenticated
  using ((select auth.uid()) in (
    '2cad2207-2c30-426a-b70b-5147bbadcb43'::uuid,
    '4c031bdb-057c-463d-af03-b76de682a9f3'::uuid
  ));

-- Weiteres Konto freigeben: Policy in motion_events_policies.sql UND door_events.sql
-- um die UUID ergänzen und beide Blöcke im SQL-Editor ausführen.
