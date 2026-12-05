// ---- Ruta de reparto: cuántos km recorre la MOTO, nunca la línea recta ----
// Lo usan submit-order (el cobro que vale) y mapas (lo que ven la tienda y Comandas),
// para que los tres digan lo mismo. Decisión de Ivan (4 dic 2026): el envío se cobra
// por distancia recorrible en moto con mapas; NUNCA en línea recta ni línea recta × factor.
//
// Orden:
//   1) Google Routes API, modo TWO_WHEELER (moto). Honduras tiene cobertura.
//   2) Si Google falla o tarda: OSRM en carro (gratis). La ruta en carro casi siempre es
//      igual o un poco más larga que la de moto, así que no regala envío.
//   3) Si los dos fallan: null → "a convenir". El carnicero pone el precio a mano.
//
// COSTO: Google cobra la moto como "Compute Routes Enterprise": 1,000 gratis al mes y
// $15 por cada 1,000 después (verificado el 5 dic 2026 en developers.google.com/maps/
// billing-and-pricing/sku-details/routes). Por eso cada ruta medida se guarda en
// `ruta_cache` (punto redondeado a ~11 m): la tienda la mide al ubicar a la clienta y,
// cuando llega el pedido, el servidor la reusa en vez de pagarla otra vez.

export type Punto = { lat: number; lng: number };
export type Fuente = "moto" | "carro";
export type Ruta = { km: number | null; fuente: Fuente | null };

export const ORIGEN: Punto = { lat: 14.1091381, lng: -87.1916749 }; // Mercado San Pablo, El Manchén

/** Clave de caché: el destino redondeado a 4 decimales (~11 m). El origen es fijo. */
export const claveRuta = (b: Punto) => `${b.lat.toFixed(4)},${b.lng.toFixed(4)}`;

const DIAS_MOTO = 60;  // una calle no cambia de largo de un mes a otro
const HORAS_CARRO = 6; // el respaldo se guarda poco: la próxima vez se reintenta Google

/** Google Routes, moto. Devuelve km o null si falla, tarda o no hay clave. */
export async function rutaMotoKm(a: Punto, b: Punto, key: string | undefined, timeoutMs = 6000): Promise<number | null> {
  if (!key) return null;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    const r = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": "routes.distanceMeters",
      },
      body: JSON.stringify({
        origin: { location: { latLng: { latitude: a.lat, longitude: a.lng } } },
        destination: { location: { latLng: { latitude: b.lat, longitude: b.lng } } },
        travelMode: "TWO_WHEELER",
      }),
    });
    clearTimeout(t);
    if (!r.ok) { console.error("routes http", r.status); return null; }
    const j = await r.json();
    const m = j?.routes?.[0]?.distanceMeters;
    if (typeof m !== "number" || !isFinite(m) || m <= 0) return null;
    return m / 1000;
  } catch {
    return null;
  }
}

/** OSRM en carro (respaldo gratis). km o null. */
export async function rutaCarroKm(a: Punto, b: Punto, timeoutMs = 6000): Promise<number | null> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    const url = `https://router.project-osrm.org/route/v1/driving/${a.lng},${a.lat};${b.lng},${b.lat}?overview=false`;
    const r = await fetch(url, { signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const j = await r.json();
    const m = j?.routes?.[0]?.distance;
    if (typeof m !== "number" || !isFinite(m) || m <= 0) return null;
    return m / 1000;
  } catch {
    return null;
  }
}

/** Mide la ruta ORIGEN → b: primero la caché, después moto, después carro.
 *  `supa` es un cliente con service role (la tabla no la ve nadie más). */
export async function medirRuta(supa: any, b: Punto, key = Deno.env.get("GOOGLE_MAPS_KEY")): Promise<Ruta> {
  const k = claveRuta(b);
  try {
    const { data } = await supa.from("ruta_cache").select("km,fuente,created_at").eq("k", k).maybeSingle();
    if (data && data.km != null) {
      const km = Number(data.km); // numeric puede llegar como texto
      const edadH = (Date.now() - new Date(data.created_at).getTime()) / 3_600_000;
      const vigente = data.fuente === "moto" ? edadH < DIAS_MOTO * 24 : edadH < HORAS_CARRO;
      if (vigente && isFinite(km)) return { km, fuente: data.fuente };
    }
  } catch (_) { /* sin caché se mide igual */ }

  let km = await rutaMotoKm(ORIGEN, b, key);
  let fuente: Fuente | null = km != null ? "moto" : null;
  if (km == null) {
    km = await rutaCarroKm(ORIGEN, b);
    fuente = km != null ? "carro" : null;
  }
  if (km != null && fuente) {
    try {
      await supa.from("ruta_cache").upsert({ k, km, fuente, created_at: new Date().toISOString() });
    } catch (_) { /* si no se guarda, la próxima se vuelve a medir */ }
  }
  return { km, fuente };
}
