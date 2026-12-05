// Supabase Edge Function: mapas
// La única puerta a Google Maps. La clave (GOOGLE_MAPS_KEY) vive acá, en los secretos de
// Supabase, y nunca llega al navegador.
//
// Dos acciones (POST JSON):
//   { accion: "ruta", lat, lng }  → { km, fuente: "moto"|"carro" } o { km: null }
//       PÚBLICA: la usa el checkout de la tienda (clienta anónima) y Comandas. Frenada por
//       IP en la base (rl_hit), porque cada consulta en moto le cuesta a Ivan después de las
//       1,000 gratis del mes. Las rutas se guardan en ruta_cache: el mismo punto no se paga dos veces.
//   { accion: "buscar", q }       → { lugares: [{ nombre, direccion, lat, lng }] }
//       SOLO con sesión de Comandas (admin@ / carnicero@): es el buscador de direcciones.
//       Places Text Search; lo buscado se guarda en geo_cache 30 días.
//
// Deploy: verify_jwt = false (la tienda llama con la clave pública; "buscar" valida la sesión acá).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { claveRuta, medirRuta, ORIGEN, type Punto } from "../_shared/ruta.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// Misma lógica de IP que submit-order (ver su cabecera): cf-connecting-ip primero, y de
// x-forwarded-for la ÚLTIMA entrada, que la pone el proxy y no el cliente.
function clientIp(req: Request): string {
  const cf = (req.headers.get("cf-connecting-ip") || "").trim();
  if (cf) return cf;
  const hops = (req.headers.get("x-forwarded-for") || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (hops.length) return hops[hops.length - 1];
  return (req.headers.get("x-real-ip") || "").trim() || "unknown";
}

async function limitado(supa: any, clave: string, reglas: { secs: number; max: number; tag: string }[]) {
  for (const r of reglas) {
    const { data, error } = await supa.rpc("rl_hit", { p_key: clave + ":" + r.tag, p_window_secs: r.secs, p_max: r.max });
    if (error) { console.error("rl_hit", error.message); return false; } // ante duda, no bloquear
    if (data === true) return true;
  }
  return false;
}

// Generosos a propósito: una clienta ubica su casa 1–3 veces; en Honduras muchas salen por
// la misma IP (CGNAT). Un abuso hace cientos.
const RUTA_IP = [{ secs: 600, max: 40, tag: "10m" }, { secs: 86400, max: 200, tag: "d" }];
const BUSCAR_USR = [{ secs: 60, max: 60, tag: "m" }, { secs: 86400, max: 600, tag: "d" }];


// Colonia o barrio del punto, para decirle a la clienta "te ubicamos en Col. Kennedy" y que
// confirme de un vistazo que el GPS cayó bien. Google Geocoding (reverse): 10,000 gratis al
// mes. Se guarda en ruta_cache.lugar: el mismo punto no se paga dos veces. Si falla: null
// (la pantalla simplemente no muestra la colonia; el envío no depende de esto).
async function lugarDe(supa: any, b: Punto): Promise<string | null> {
  const k = claveRuta(b);
  try {
    const { data } = await supa.from("ruta_cache").select("lugar").eq("k", k).maybeSingle();
    if (data?.lugar) return data.lugar;
  } catch (_) { /* se busca igual */ }
  const key = Deno.env.get("GOOGLE_MAPS_KEY");
  if (!key) return null;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${b.lat},${b.lng}&language=es&key=${key}`;
    const r = await fetch(url, { signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const j = await r.json();
    if (j?.status !== "OK") { console.error("geocode", j?.status); return null; }
    const pick = (tipos: string[]) => {
      for (const res of j.results || []) {
        for (const c of res.address_components || []) {
          if (tipos.some((x) => (c.types || []).includes(x))) return String(c.long_name || "");
        }
      }
      return "";
    };
    const lugar = (pick(["neighborhood"]) || pick(["sublocality_level_1", "sublocality"]) || pick(["route"])).slice(0, 80) || null;
    if (lugar) { try { await supa.from("ruta_cache").update({ lugar }).eq("k", k); } catch (_) {} }
    return lugar;
  } catch {
    return null;
  }
}

const norm = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const supa = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  let p: any;
  try { p = await req.json(); } catch { return json({ error: "invalid_json" }, 400); }

  // ---------- RUTA ----------
  if (p?.accion === "ruta") {
    const lat = Number(p?.lat), lng = Number(p?.lng);
    if (!isFinite(lat) || !isFinite(lng)) return json({ error: "bad_point" }, 400);
    // Solo puntos razonables alrededor de Tegucigalpa (~1° ≈ 110 km). Fuera de eso no se mide.
    if (Math.abs(lat - ORIGEN.lat) > 1 || Math.abs(lng - ORIGEN.lng) > 1) return json({ km: null, fuera: true });
    if (await limitado(supa, "mapas:ruta:" + clientIp(req), RUTA_IP)) return json({ km: null, limitado: true }, 429);
    const r = await medirRuta(supa, { lat, lng });
    // La colonia solo si hay ruta y está en zona (fuera de zona no vale la consulta).
    const lugar = r.km != null && r.km <= 25 ? await lugarDe(supa, { lat, lng }) : null;
    return json({ km: r.km != null ? Math.round(r.km * 100) / 100 : null, fuente: r.fuente, lugar });
  }

  // ---------- BUSCAR (solo Comandas) ----------
  if (p?.accion === "buscar") {
    const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = await supa.auth.getUser(tok);
    if (!u?.user) return json({ error: "sin_sesion" }, 401);
    const q = String(p?.q ?? "").trim().slice(0, 120);
    if (q.length < 3) return json({ lugares: [] });
    if (await limitado(supa, "mapas:buscar:" + u.user.id, BUSCAR_USR)) return json({ error: "limitado" }, 429);

    const k = norm(q);
    try {
      const { data } = await supa.from("geo_cache").select("lugares,created_at").eq("q", k).maybeSingle();
      if (data && Date.now() - new Date(data.created_at).getTime() < 30 * 86_400_000) return json({ lugares: data.lugares, cache: true });
    } catch (_) { /* se busca igual */ }

    const key = Deno.env.get("GOOGLE_MAPS_KEY");
    if (!key) return json({ error: "sin_clave" }, 500);
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 7000);
      const r = await fetch("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": key,
          "X-Goog-FieldMask": "places.displayName,places.formattedAddress,places.location",
        },
        body: JSON.stringify({
          textQuery: q,
          languageCode: "es",
          regionCode: "HN",
          pageSize: 6,
          locationBias: { circle: { center: { latitude: ORIGEN.lat, longitude: ORIGEN.lng }, radius: 30000 } },
        }),
      });
      clearTimeout(t);
      if (!r.ok) { console.error("places http", r.status, await r.text()); return json({ error: "google" }, 502); }
      const j = await r.json();
      const lugares = (j?.places || [])
        .filter((x: any) => x?.location && isFinite(x.location.latitude) && isFinite(x.location.longitude))
        .map((x: any) => ({
          nombre: x.displayName?.text || "",
          direccion: x.formattedAddress || "",
          lat: x.location.latitude,
          lng: x.location.longitude,
        }));
      try { await supa.from("geo_cache").upsert({ q: k, lugares, created_at: new Date().toISOString() }); } catch (_) {}
      return json({ lugares });
    } catch {
      return json({ error: "google" }, 502);
    }
  }

  return json({ error: "accion" }, 400);
});
