// Rutas públicas de la landing: la demo en vivo y el formulario de contacto.
//
// GET  /api/demo           QR de la máquina demo y cuántos pagos lleva hoy (sin datos personales).
// GET  /api/demo/en-vivo   WebSocket: avisa cada pago a la demo para llenar el garrafón.
// POST /api/demo/simular   Solo con SIMULACION=1: apunta el cobro en el libro simulado de pey y manda un aviso firmado
//                          por el mismo camino que pey (así el cuadre del portal también cuadra en local).
// POST /api/contacto       "Quiero probarlo en mi máquina".

import { firmarAviso } from "../core/firma.ts";
import { generarId, sha256Hex } from "../core/tokens.ts";
import { inicioDelDiaCdmx, validarContacto } from "../core/validaciones.ts";
import { apuntarEnPeySimulado } from "./conciliar.ts";
import { maquina, type FilaMaquina } from "./db.ts";
import { json } from "./http.ts";
import { crearQrFijo } from "./pey.ts";
import { manejarAviso, type PagoProcesado } from "./webhook.ts";

const CONTACTO_MAX_BYTES = 4096;
const CONTACTOS_POR_HORA = 5;

export async function estadisticasDemo(db: D1Database) {
  const fila = await db
    .prepare(
      `SELECT COUNT(*) AS pagos, COALESCE(SUM(monto_centavos), 0) AS total, MAX(fecha_pago) AS ultimo
       FROM pagos WHERE maquina_id = 'demo' AND fecha_pago >= ?`,
    )
    .bind(inicioDelDiaCdmx())
    .first<{ pagos: number; total: number; ultimo: string | null }>();
  return { pagosHoy: fila?.pagos ?? 0, totalHoyCentavos: fila?.total ?? 0, ultimoPago: fila?.ultimo ?? null };
}

async function demoConQr(env: Env): Promise<FilaMaquina | null> {
  const m = await maquina(env.DB, "demo");
  if (!m) return null;
  // En local, la demo crea sola su QR simulado. En producción el QR real se genera desde el portal.
  if (!m.qr_id && env.SIMULACION === "1") {
    const qr = await crearQrFijo(env, { montoCentavos: m.precio_centavos, concepto: "Demo Sin Morralla", metadata: { maquina: "demo" } });
    await env.DB.prepare("UPDATE maquinas SET qr_id = ?, qr_string = ?, qr_monto_centavos = ? WHERE id = 'demo'")
      .bind(qr.id, qr.qrString, m.precio_centavos)
      .run();
    return { ...m, qr_id: qr.id, qr_string: qr.qrString, qr_monto_centavos: m.precio_centavos };
  }
  return m;
}

export async function manejarPublico(
  request: Request,
  env: Env,
  url: URL,
  alProcesar: (r: PagoProcesado) => Promise<void>,
  conectar: (canal: "demo") => Promise<Response>,
): Promise<Response> {
  const metodo = request.method;

  if (metodo === "GET" && url.pathname === "/api/demo") {
    const m = await demoConQr(env);
    if (!m) return json({ error: "La demo no está configurada" }, 503);
    return json({
      montoCentavos: m.qr_monto_centavos ?? m.precio_centavos,
      qrString: m.qr_string,
      simulacion: env.SIMULACION === "1",
      ...(await estadisticasDemo(env.DB)),
    });
  }

  if (metodo === "GET" && url.pathname === "/api/demo/en-vivo") return conectar("demo");

  if (metodo === "POST" && url.pathname === "/api/demo/simular") {
    if (env.SIMULACION !== "1") return json({ error: "No encontrado" }, 404);
    const m = await demoConQr(env);
    if (!m?.qr_id) return json({ error: "La demo no tiene QR" }, 503);
    const montoCentavos = m.qr_monto_centavos ?? m.precio_centavos;
    const transactionId = generarId("SIMTX");
    const claveRastreo = generarId("SIMRK");
    const fechaSeg = Math.floor(Date.now() / 1000);
    const concepto = "Demo Sin Morralla (simulado)";
    await apuntarEnPeySimulado(env.DB, {
      transaction_id: transactionId,
      codi_qr_id: m.qr_id,
      monto_centavos: montoCentavos,
      concepto,
      clave_rastreo: claveRastreo,
      fecha_seg: fechaSeg,
      maquina_id: "demo",
    });
    const cuerpo = JSON.stringify({
      type: "codi.qr.payment_received",
      amount: montoCentavos / 100,
      codiQrId: m.qr_id,
      concept: concepto,
      datePaid: fechaSeg,
      metadata: { trackingKey: claveRastreo, externalMetadata: { maquina: "demo" } },
      transactionId,
    });
    const id = generarId("msg_sim");
    const ts = Math.floor(Date.now() / 1000);
    const aviso = new Request(new URL("/webhooks/pey", url), {
      method: "POST",
      body: cuerpo,
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": String(ts),
        "webhook-signature": await firmarAviso(env.PEY_WEBHOOK_SECRET, id, ts, cuerpo),
      },
    });
    return manejarAviso(aviso, env, alProcesar);
  }

  if (metodo === "POST" && url.pathname === "/api/contacto") {
    if (Number(request.headers.get("content-length") ?? 0) > CONTACTO_MAX_BYTES) return json({ error: "Mensaje demasiado largo" }, 413);
    const texto = await request.text();
    if (texto.length > CONTACTO_MAX_BYTES) return json({ error: "Mensaje demasiado largo" }, 413);
    let datos: unknown;
    try {
      datos = JSON.parse(texto);
    } catch {
      return json({ error: "Formato inválido" }, 400);
    }
    // Campo trampa invisible: las personas lo dejan vacío, los bots lo llenan.
    const trampa = typeof datos === "object" && datos !== null ? (datos as { sitio?: unknown }).sitio : undefined;
    if (String(trampa ?? "").trim()) return json({ ok: true });
    const contacto = validarContacto(datos);
    if (!contacto.ok) return json({ error: contacto.error }, 400);

    // Límite por IP (guardada como huella con sal, no en claro) para que un script no llene la tabla.
    const ip = request.headers.get("cf-connecting-ip") ?? "desconocida";
    const huella = await sha256Hex(`contacto:${env.PORTAL_TOKEN ?? ""}:${ip}`);
    const ahora = new Date();
    const haceUnaHora = new Date(ahora.getTime() - 3_600_000).toISOString();
    const previos = await env.DB.prepare("SELECT COUNT(*) AS n FROM contactos WHERE ip_hash = ? AND creado_en >= ?")
      .bind(huella, haceUnaHora)
      .first<{ n: number }>();
    if ((previos?.n ?? 0) >= CONTACTOS_POR_HORA) return json({ error: "Ya recibimos tus datos. Intenta más tarde." }, 429);

    const c = contacto.valor;
    await env.DB.prepare("INSERT INTO contactos (nombre, telefono, correo, mensaje, creado_en, ip_hash) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(c.nombre, c.telefono, c.correo, c.mensaje, ahora.toISOString(), huella)
      .run();
    return json({ ok: true });
  }

  return json({ error: "No encontrado" }, 404);
}
