// door-event: nimmt Torzustände aus Apple-Home-Automationen an und schreibt sie in public.door_events.
// Auth: Header "x-door-token" (nur der SHA-256-Hash liegt hier). verify_jwt ist aus, weil Kurzbefehle kein JWT senden.
//   POST {"door":"Garage","state":"open"}  -> neuer Eintrag
//   GET                                       -> letzter Zustand je Tor (View door_latest)
// Deploy: verify_jwt = false
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const TOKEN_SHA256 = "cf36ad8f010c872fa394ab65d4c6278da6a22330290cf398c63c180243a6f24b";

const STATES: Record<string, string> = {
  open: "open", offen: "open", geöffnet: "open", geoeffnet: "open",
  closed: "closed", zu: "closed", geschlossen: "closed",
  opening: "opening", öffnet: "opening", oeffnet: "opening",
  closing: "closing", schließt: "closing", schliesst: "closing",
  stopped: "stopped", angehalten: "stopped", gestoppt: "stopped",
  obstructed: "obstructed", blockiert: "obstructed", hindernis: "obstructed",
};

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  const token = req.headers.get("x-door-token") ?? "";
  if (!token || !safeEqual(await sha256Hex(token.trim()), TOKEN_SHA256)) {
    return json({ error: "unauthorized" }, 401);
  }

  if (req.method === "GET") {
    const { data, error } = await db.from("door_latest").select("door_name, state, created_at");
    if (error) return json({ error: error.message }, 500);
    return json(data);
  }

  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  let body: { door?: unknown; state?: unknown };
  try { body = await req.json(); } catch { return json({ error: "invalid json" }, 400); }

  const door = typeof body.door === "string" && body.door.trim() ? body.door.trim().slice(0, 64) : "Garage";
  const state = STATES[String(body.state ?? "").trim().toLowerCase()];
  if (!state) return json({ error: "unknown state", allowed: Object.keys(STATES) }, 400);

  const { data, error } = await db.from("door_events")
    .insert({ door_name: door, state })
    .select("id, door_name, state, created_at")
    .single();
  if (error) return json({ error: error.message }, 500);
  return json(data, 201);
});
