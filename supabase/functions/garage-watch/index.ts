// garage-watch: prüft jede Minute (pg_cron -> pg_net) den Garagenzustand und schickt Pushover-Meldungen.
//   - Tor seit after_min (Standard 15) Minuten nicht zu  -> Push, danach alle 30 Min erneut (max. 8)
//   - Tor blockiert (obstructed)                         -> sofort Push (hohe Priorität)
//   - Tor nach einer Warnung wieder zu                   -> Push "wieder zu"
// Empfänger: Dashboard-Konten mit Pushover-Key in notify_settings; Opt-out/Schwelle über
// notify_settings.sensor_config.garage = { enabled: bool, after_min: number }.
// Auth: Header x-cron-token (nur SHA-256-Hash hier; Klartext liegt im Vault als garage_watch_token).
// Test: ?dry=1 (nichts senden/schreiben), optional &door=TEST&now=<ISO>.
// Deploy: verify_jwt = false. Cron/Tabelle: supabase/garage_watch.sql
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const TOKEN_SHA256 = "a5ac36d65af1325ed3f02f3e05d6e56360a44f9ea8a444ff35a127fe56f2170b";
const PUSHOVER_TOKEN = Deno.env.get("PUSHOVER_TOKEN") ?? "";
const TZ = "Europe/Vienna";

const USERS: Record<string, string> = {
  "2cad2207-2c30-426a-b70b-5147bbadcb43": "chris",
  "4c031bdb-057c-463d-af03-b76de682a9f3": "anja",
};
const DEFAULT_AFTER_MIN = 15;
const REPEAT_MIN = 30;
const MAX_REMINDERS = 8;
const NOT_CLOSED = new Set(["open", "opening", "stopped", "obstructed"]);

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function sha256Hex(s: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function dur(min: number) {
  const m = Math.round(min);
  if (m < 60) return `${m} Min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} h ${r} Min` : `${h} h`;
}
function clock(iso: string) {
  return new Intl.DateTimeFormat("de-AT", { timeZone: TZ, hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
}

type Action = { user_id: string; who: string; kind: string; title: string; message: string; priority: number; write: () => Promise<unknown> };

Deno.serve(async (req) => {
  const token = (req.headers.get("x-cron-token") ?? "").trim();
  if (!token || !safeEqual(await sha256Hex(token), TOKEN_SHA256)) return json({ error: "unauthorized" }, 401);

  const url = new URL(req.url);
  const dry = url.searchParams.get("dry") === "1";
  const door = (dry && url.searchParams.get("door")) || "Garage";
  const nowMs = dry && url.searchParams.get("now") ? Date.parse(url.searchParams.get("now")!) : Date.now();

  const { data: evts, error: e1 } = await db.from("door_events")
    .select("id, state, created_at").eq("door_name", door)
    .lte("created_at", new Date(nowMs).toISOString())
    .order("created_at", { ascending: false }).order("id", { ascending: false }).limit(200);
  if (e1) return json({ error: e1.message }, 500);
  if (!evts?.length) return json({ door, status: "no data" });

  const latest = evts[0];
  let openSince: string | null = null;
  if (NOT_CLOSED.has(latest.state)) {
    for (const e of evts) { if (e.state === "closed") break; openSince = e.created_at; }
  }
  const minutesOpen = openSince ? (nowMs - Date.parse(openSince)) / 60000 : 0;

  const { data: settings, error: e2 } = await db.from("notify_settings")
    .select("user_id, pushover_user_key, sensor_config").in("user_id", Object.keys(USERS));
  if (e2) return json({ error: e2.message }, 500);

  const actions: Action[] = [];
  for (const s of settings ?? []) {
    if (!s.pushover_user_key) continue;
    const cfg = (s.sensor_config ?? {}).garage ?? {};
    if (cfg.enabled === false) continue;
    const after = Number(cfg.after_min) > 0 ? Number(cfg.after_min) : DEFAULT_AFTER_MIN;
    const who = USERS[s.user_id];
    const key = { user_id: s.user_id, door_name: door };

    if (openSince) {
      // blockiert: sofort, einmal pro Event
      if (latest.state === "obstructed") {
        const { data: row } = await db.from("door_alerts").select("reminders")
          .match({ ...key, kind: "obstructed", ref_at: latest.created_at }).maybeSingle();
        if (!row) actions.push({
          user_id: s.user_id, who, kind: "obstructed", priority: 1,
          title: `${door}: blockiert!`,
          message: `Das Tor meldet ein Hindernis (${clock(latest.created_at)} Uhr).`,
          write: () => db.from("door_alerts").upsert({ ...key, kind: "obstructed", ref_at: latest.created_at, reminders: 1, updated_at: new Date().toISOString() }),
        });
      }
      // offen gelassen: nach `after` Minuten, dann alle REPEAT_MIN
      if (minutesOpen >= after) {
        const due = Math.min(MAX_REMINDERS, 1 + Math.floor((minutesOpen - after) / REPEAT_MIN));
        const { data: row } = await db.from("door_alerts").select("reminders")
          .match({ ...key, kind: "open", ref_at: openSince }).maybeSingle();
        if (due > (row?.reminders ?? 0)) actions.push({
          user_id: s.user_id, who, kind: "open", priority: 0,
          title: `${door} offen`,
          message: `Das Tor steht seit ${dur(minutesOpen)} offen (seit ${clock(openSince)} Uhr).`,
          write: () => db.from("door_alerts").upsert({ ...key, kind: "open", ref_at: openSince, reminders: due, updated_at: new Date().toISOString() }),
        });
      }
    } else {
      // wieder zu: für jede gewarnte, noch nicht abgeschlossene Offen-Phase einmal melden
      const { data: rows } = await db.from("door_alerts").select("ref_at")
        .match({ ...key, kind: "open", closed_sent: false }).gt("reminders", 0)
        .lt("ref_at", latest.created_at);
      for (const r of rows ?? []) {
        const was = (Date.parse(latest.created_at) - Date.parse(r.ref_at)) / 60000;
        actions.push({
          user_id: s.user_id, who, kind: "closed", priority: -1,
          title: `${door} wieder zu`,
          message: `Geschlossen um ${clock(latest.created_at)} Uhr – war ${dur(was)} offen.`,
          write: () => db.from("door_alerts").update({ closed_sent: true, updated_at: new Date().toISOString() })
            .match({ ...key, kind: "open", ref_at: r.ref_at }),
        });
      }
    }
  }

  const summary = {
    door, dry, latest_state: latest.state, open_since: openSince,
    minutes_open: Math.round(minutesOpen), token_present: PUSHOVER_TOKEN.length > 0,
    actions: actions.map(({ who, kind, title, message }) => ({ who, kind, title, message })),
    sent: 0, failed: [] as string[],
  };
  if (dry || !actions.length) return json(summary);
  if (!PUSHOVER_TOKEN) return json({ ...summary, error: "PUSHOVER_TOKEN not set" }, 500);

  for (const a of actions) {
    const s = (settings ?? []).find((x) => x.user_id === a.user_id)!;
    const res = await fetch("https://api.pushover.net/1/messages.json", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: PUSHOVER_TOKEN, user: s.pushover_user_key, title: a.title, message: a.message, priority: String(a.priority) }),
    });
    if (res.ok) { await a.write(); summary.sent++; }
    else summary.failed.push(`${a.who}/${a.kind}: HTTP ${res.status}`);
  }
  return json(summary);
});
