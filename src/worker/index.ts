// Sin Morralla — Worker de Cloudflare.
// Los archivos de /web se sirven como assets; este Worker atiende /api, /webhooks y /device.
// Cada minuto vence los créditos que ninguna máquina recogió y recupera de pey los pagos cuyo aviso no llegó.

import { recuperarFaltantes, type AlRecuperar } from "./conciliar.ts";
import { vencerCreditos } from "./db.ts";
import type { Canal } from "./difusor.ts";
import { limiteVigencia, manejarDispositivo } from "./dispositivo.ts";
import { json, log } from "./http.ts";
import { manejarPortal } from "./portal.ts";
import { estadisticasDemo, manejarPublico } from "./publico.ts";
import { manejarAviso, type PagoProcesado } from "./webhook.ts";

export { Difusor } from "./difusor.ts";

/** La revisión automática mira la última media hora: tolera que pey o el cron fallen unos minutos. */
const RECUPERACION_AUTOMATICA_MS = 30 * 60_000;

function difusor(env: Env) {
  return env.DIFUSOR.getByName("principal");
}

/** Abre un WebSocket del canal indicado (la autorización ya se hizo antes de llamar). */
function conectar(request: Request, env: Env, canal: Canal): Promise<Response> {
  const encabezados = new Headers(request.headers);
  encabezados.set("x-canal", canal);
  return difusor(env).fetch(request.url, { headers: encabezados });
}

/**
 * Después de registrar un pago: avisar en vivo al portal y, si es la demo, a la landing.
 * Un pago recuperado tarde no se anuncia en la landing: su garrafón ya no tiene a nadie esperando.
 */
function avisarPago(env: Env, ctx: ExecutionContext, r: PagoProcesado, opciones: { landing: boolean; recuperado?: boolean }) {
  const evento = {
    tipo: "pago",
    maquinaId: r.maquina?.id ?? null,
    maquinaNombre: r.maquina?.nombre ?? null,
    montoCentavos: r.montoCentavos,
    pulsos: r.credito?.pulsos ?? 0,
    estado: r.credito?.estado ?? "sin-maquina",
    fecha: r.fechaPago,
    recuperado: opciones.recuperado === true,
  };
  const fallo = (canal: string) => (e: unknown) => log("aviso_en_vivo_fallido", { canal, mensaje: String(e) });
  ctx.waitUntil(difusor(env).difundir("portal", evento).catch(fallo("portal")));
  if (opciones.landing && r.maquina?.virtual === 1) {
    ctx.waitUntil(
      estadisticasDemo(env.DB)
        .then((stats) => difusor(env).difundir("demo", { tipo: "pago", montoCentavos: r.montoCentavos, fecha: r.fechaPago, ...stats }))
        .catch(fallo("demo")),
    );
  }
}

const alRecuperarCon =
  (env: Env, ctx: ExecutionContext): AlRecuperar =>
  async (r) =>
    avisarPago(env, ctx, r, { landing: r.servido, recuperado: true });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const alProcesar = async (r: PagoProcesado) => avisarPago(env, ctx, r, { landing: true });

    try {
      if (url.pathname === "/api/salud") return json({ ok: true, servicio: "sin-morralla" });
      if (url.pathname === "/webhooks/pey" && request.method === "POST") return await manejarAviso(request, env, alProcesar);
      if (url.pathname.startsWith("/device/")) {
        return await manejarDispositivo(request, env, url, async (m, c) => {
          ctx.waitUntil(
            difusor(env)
              .difundir("portal", { tipo: "credito", maquinaId: m.id, id: c.id, estado: c.estado, pulsos: c.pulsos })
              .catch((e) => log("aviso_en_vivo_fallido", { canal: "portal", mensaje: String(e) })),
          );
        });
      }
      if (url.pathname.startsWith("/api/portal/")) {
        return await manejarPortal(request, env, url, (canal) => conectar(request, env, canal), alRecuperarCon(env, ctx));
      }
      if (url.pathname.startsWith("/api/")) {
        return await manejarPublico(request, env, url, alProcesar, (canal) => conectar(request, env, canal));
      }
      return json({ error: "No encontrado" }, 404);
    } catch (error) {
      log("error", { ruta: url.pathname, mensaje: error instanceof Error ? error.message : String(error) });
      return json({ ok: false, error: "Error interno" }, 500);
    }
  },

  async scheduled(_controlador, env, ctx): Promise<void> {
    const vencidos = await vencerCreditos(env.DB, limiteVigencia(env));
    for (const c of vencidos) {
      log("credito_vencido", { maquina: c.maquina_id, credito: c.id });
      ctx.waitUntil(difusor(env).difundir("portal", { tipo: "credito", maquinaId: c.maquina_id, id: c.id, estado: c.estado, pulsos: c.pulsos }));
    }

    // Conciliación automática: si pey cobró algo cuyo aviso no llegó, se registra aquí (nunca dos veces).
    const ahora = new Date();
    try {
      const r = await recuperarFaltantes(env, new Date(ahora.getTime() - RECUPERACION_AUTOMATICA_MS), ahora, alRecuperarCon(env, ctx));
      if (r.recuperados > 0 || r.errores > 0 || r.omitidas > 0 || r.pendientes > 0 || r.sinClave > 0) log("conciliacion_automatica", { ...r });
    } catch (error) {
      log("conciliacion_fallida", { mensaje: error instanceof Error ? error.message : String(error) });
    }
  },
} satisfies ExportedHandler<Env>;
