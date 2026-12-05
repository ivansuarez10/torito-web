// Prueba de la lógica de envío de submit-order.
//   deno test supabase/functions/submit-order/envio.test.ts
//
// No necesita red: la ruta se inyecta. Regla (Ivan, 4 dic 2026): se cobra por RUTA en
// moto; nunca en línea recta. Sin ruta → "a convenir".
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { costoEnvioReal, ORIGEN, pinDeDireccion, tarifa } from "./envio.ts";
import type { Ruta } from "../_shared/ruta.ts";

const linkDe = (lat: number, lng: number) =>
  `Col. Ejemplo, casa 1 · 📍 Ubicación: https://maps.google.com/?q=${lat.toFixed(6)},${lng.toFixed(6)}`;
const moto = (km: number) => async (): Promise<Ruta> => ({ km, fuente: "moto" });
const sinRuta = async (): Promise<Ruta> => ({ km: null, fuente: null });

Deno.test("retiro en local nunca cobra envío", async () => {
  assertEquals((await costoEnvioReal(linkDe(14.0730, -87.1750), false, moto(9))).costo, 0);
});

Deno.test("sin pin va a convenir, no al mínimo", async () => {
  // ESTE es el caso que costó plata: dirección escrita a mano, sin ubicación marcada.
  const r = await costoEnvioReal("Col. Lomas del Guijarro, casa 8", true, moto(9));
  assertEquals(r.motivo, "sin_pin");
  assertEquals(r.costo, 0);
});

Deno.test("se cobra sobre los km de la RUTA en moto", async () => {
  const r = await costoEnvioReal(linkDe(14.0730, -87.1750), true, moto(9.0));
  assertEquals(r.motivo, "calculado");
  assertEquals(r.source, "moto");
  assertEquals(r.km, 9.0);
  assertEquals(r.costo, 130); // 50 + 9 × 9 = 131 → redondeado a 5 = 130
});

Deno.test("si Google falla y responde el respaldo en carro, cobra sobre esa ruta", async () => {
  const r = await costoEnvioReal(linkDe(14.0730, -87.1750), true, async () => ({ km: 10, fuente: "carro" }));
  assertEquals(r.source, "carro");
  assertEquals(r.costo, tarifa(10));
});

Deno.test("sin ruta medible NO se estima con línea recta: queda a convenir", async () => {
  const r = await costoEnvioReal(linkDe(14.0730, -87.1750), true, sinRuta);
  assertEquals(r.motivo, "sin_ruta");
  assertEquals(r.costo, 0);
});

Deno.test("fuera de zona POR RUTA aunque en recta quede adentro", async () => {
  // ~4 km en recta, pero la moto tiene que dar 27 km de vuelta: fuera de zona.
  const r = await costoEnvioReal(linkDe(14.0730, -87.1750), true, moto(27));
  assertEquals(r.motivo, "fuera_de_zona");
  assertEquals(r.costo, 0);
});

Deno.test("lejos en recta es fuera de zona sin gastar una consulta", async () => {
  let llamado = false;
  const espia = async (): Promise<Ruta> => { llamado = true; return { km: 5, fuente: "moto" }; };
  const r = await costoEnvioReal(linkDe(14.4500, -87.1750), true, espia); // ~38 km en recta
  assertEquals(r.motivo, "fuera_de_zona");
  assertEquals(llamado, false);
});

Deno.test("retiro y sin pin tampoco gastan consulta", async () => {
  let llamado = false;
  const espia = async (): Promise<Ruta> => { llamado = true; return { km: 5, fuente: "moto" }; };
  await costoEnvioReal(linkDe(14.07, -87.17), false, espia);
  await costoEnvioReal("sin link", true, espia);
  assertEquals(llamado, false);
});

Deno.test("el pin sobre la carnicería cobra el mínimo", async () => {
  const r = await costoEnvioReal(linkDe(ORIGEN.lat, ORIGEN.lng), true, moto(0.1));
  assertEquals(r.costo, 50);
});

Deno.test("la tarifa sube con la distancia, siempre", () => {
  assertEquals(tarifa(12) > tarifa(4), true);
  assertEquals(tarifa(0), 50);
});

// ESTE es el agujero que se tapó el 1 oct 2026. Lo que la clienta escribe en
// "¿Cómo es tu casa?" viaja ANTES del pin del GPS, así que un link de Maps tecleado
// ahí le ganaba al GPS de verdad y cobraba el mínimo.
Deno.test("un link de Maps tecleado en la dirección NO le gana al pin del GPS", () => {
  const casaLejos = { lat: 14.0730, lng: -87.1750 };
  const tecleado = `Porton azul, maps.google.com/?q=${ORIGEN.lat},${ORIGEN.lng}`; // la carnicería
  const addr = `${tecleado} · 📍 Ubicación: https://maps.google.com/?q=${casaLejos.lat.toFixed(6)},${casaLejos.lng.toFixed(6)}`;
  assertEquals(pinDeDireccion(addr), casaLejos); // gana el GPS, no lo tecleado
});

Deno.test("una marca falsa tecleada antes no desplaza a la de la tienda", () => {
  const casaLejos = { lat: 14.0730, lng: -87.1750 };
  const addr = `📍 Ubicación: https://maps.google.com/?q=${ORIGEN.lat},${ORIGEN.lng} · 📍 Ubicación: https://maps.google.com/?q=${casaLejos.lat.toFixed(6)},${casaLejos.lng.toFixed(6)}`;
  assertEquals(pinDeDireccion(addr), casaLejos); // vale la ÚLTIMA, que es la que pega la tienda
});

Deno.test("sin la marca de la tienda, un link suelto no vale como ubicación", async () => {
  assertEquals(pinDeDireccion("Vivo en maps.google.com/?q=14.109138,-87.191675"), null);
  assertEquals((await costoEnvioReal("Vivo en maps.google.com/?q=14.109138,-87.191675", true, moto(3))).motivo, "sin_pin");
});

Deno.test("coordenadas imposibles se descartan", () => {
  assertEquals(pinDeDireccion("… 📍 Ubicación: https://maps.google.com/?q=999.9,-87.1"), null);
  assertEquals(pinDeDireccion("… 📍 Ubicación: https://maps.google.com/?q=0.000000,0.000000"), null);
  assertEquals(pinDeDireccion("sin link"), null);
});
