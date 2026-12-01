// Conciliación automática con pey.
//
// Cada minuto (cron) y desde el portal se leen en pey los cobros del QR de cada máquina
// (GET /transaction/codi/qr/{id}) y se comparan con los pagos registrados. Un pago que pey cobró y cuyo aviso no
// llegó se registra por el mismo camino que un aviso, marcado como recuperado: si es reciente la máquina lo sirve;
// si no, queda por atender (reglas en src/core/conciliacion.ts).
//
// En local, con SIMULACION=1 y sin PEY_API_KEY, "pey" es la tabla pey_simulado (migrations/0005).

import {
  cuadrar,
  decisionRecuperado,
  inicioEnSegundos,
  leerCobros,
  motivoNoRecuperable,
  rotarPorMinuto,
  transaccionDeQr,
  type Cuadre,
  type PagoRegistrado,
  type TransaccionPey,
} from "../core/conciliacion.ts";
import { normalizarPago } from "../core/pagos.ts";
import { registrarPago, type FilaMaquina } from "./db.ts";
import { log } from "./http.ts";
import { ubicarPago, type PagoProcesado } from "./webhook.ts";

/** Cada cuánto corre la revisión automática. Debe coincidir con `triggers.crons` de wrangler.jsonc. */
export const REVISION_AUTOMATICA_MIN = 1;

/** Tope de tiempo por página pedida a pey. */
const ESPERA_PEY_MS = 8_000;

export interface LimitesLectura {
  /** Páginas de 20 cobros por QR. */
  paginasMaximas: number;
  /** Después de este tiempo ya no se empieza otra máquina: la corrida termina antes de la siguiente. */
  presupuestoMs: number;
}

/** El cron mira solo la última media hora: con 3 páginas (60 cobros por QR) basta y la corrida dura segundos. */
export const LIMITES_CRON: LimitesLectura = { paginasMaximas: 3, presupuestoMs: 25_000 };
/** El cuadre del día del portal lee más, pero también con tope. */
export const LIMITES_PORTAL: LimitesLectura = { paginasMaximas: 10, presupuestoMs: 25_000 };

const simulado = (env: Env) => !env.PEY_API_KEY && env.SIMULACION === "1";

/** true si hay con quién conciliar: pey real (API key) o el libro simulado de pey. */
export const conciliacionDisponible = (env: Env) => Boolean(env.PEY_API_KEY) || env.SIMULACION === "1";

/** pey pidió bajar el ritmo (429) o se acabó el tiempo de la corrida: no se consulta ninguna otra máquina. */
class CorridaDetenida extends Error {}

// ---------- Libro simulado de pey (solo en local) ----------

interface FilaSimulada {
  transaction_id: string;
  codi_qr_id: string;
  monto_centavos: number;
  concepto: string | null;
  clave_rastreo: string | null;
  fecha_seg: number;
  maquina_id: string | null;
}

/** La fila simulada con la misma forma que un cobro de GET /transaction/codi/qr/{id}. */
function itemSimulado(f: FilaSimulada) {
  return {
    id: f.transaction_id,
    status: "PAID",
    amount: f.monto_centavos / 100,
    paymentMethod: "CODI",
    description: f.concepto ?? "",
    dateCreated: f.fecha_seg,
    datePaid: f.fecha_seg,
    metadata: { trackingKey: f.clave_rastreo, externalMetadata: f.maquina_id ? { maquina: f.maquina_id } : {} },
  };
}

/** Apunta un cobro en el libro simulado de pey (la demo en modo simulación). */
export async function apuntarEnPeySimulado(db: D1Database, f: FilaSimulada): Promise<void> {
  await db
    .prepare(
      `INSERT INTO pey_simulado (transaction_id, codi_qr_id, monto_centavos, concepto, clave_rastreo, fecha_seg, maquina_id)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (transaction_id) DO NOTHING`,
    )
    .bind(f.transaction_id, f.codi_qr_id, f.monto_centavos, f.concepto, f.clave_rastreo, f.fecha_seg, f.maquina_id)
    .run();
}

// ---------- Lectura de pey ----------

/**
 * Pide a pey una página de cobros del QR, sin pasarse de `limiteMs` (hora en ms en que se acaba la corrida).
 * Si se acaba el tiempo en la primera página, la máquina queda pendiente (CorridaDetenida); en las siguientes se
 * regresa null y se conserva lo ya leído (lectura incompleta). Un 429 detiene la corrida; cualquier otra falla es un
 * error de esa máquina.
 */
function pedirPaginaDePey(env: Env, qrId: string, limiteMs: number) {
  return async (nextToken: string | null): Promise<unknown> => {
    const sinTiempo = () => {
      if (nextToken === null) throw new CorridaDetenida("se acabó el tiempo de la corrida");
      return null;
    };
    const resta = limiteMs - Date.now();
    if (resta <= 0) return sinTiempo();
    const consulta = nextToken ? `?nextToken=${encodeURIComponent(nextToken)}` : "";
    let respuesta: Response;
    let texto: string;
    try {
      // El tope de tiempo cubre la petición y la lectura del cuerpo, que usan la misma señal.
      respuesta = await fetch(`https://api.pey.mx/transaction/codi/qr/${encodeURIComponent(qrId)}${consulta}`, {
        headers: { Authorization: `Bearer ${env.PEY_API_KEY}` },
        signal: AbortSignal.timeout(Math.min(ESPERA_PEY_MS, resta)),
      });
      texto = await respuesta.text();
    } catch (error) {
      if (Date.now() >= limiteMs) return sinTiempo();
      throw error;
    }
    if (respuesta.status === 429) throw new CorridaDetenida("pey pidió bajar el ritmo (429)");
    if (!respuesta.ok) throw new Error(`pey respondió ${respuesta.status}: ${texto.slice(0, 200)}`);
    try {
      return JSON.parse(texto);
    } catch {
      throw new Error("pey no regresó JSON");
    }
  };
}

/** Cobros pagados del QR desde `desdeSeg` (segundos Unix), según pey. */
export async function cobrosDelQr(
  env: Env,
  qrId: string,
  desdeSeg: number,
  paginasMaximas: number,
  limiteMs: number,
): Promise<{ transacciones: TransaccionPey[]; completo: boolean }> {
  if (simulado(env)) {
    const { results } = await env.DB.prepare("SELECT * FROM pey_simulado WHERE codi_qr_id = ? AND fecha_seg >= ? ORDER BY fecha_seg DESC")
      .bind(qrId, desdeSeg)
      .all<FilaSimulada>();
    const transacciones = results.map((f) => transaccionDeQr(itemSimulado(f), qrId)).filter((t): t is TransaccionPey => t !== null);
    return { transacciones, completo: true };
  }
  if (!env.PEY_API_KEY) throw new Error("Falta configurar PEY_API_KEY");
  const r = await leerCobros(pedirPaginaDePey(env, qrId, limiteMs), qrId, desdeSeg, paginasMaximas);
  // Un cobro pagado que no se pudo leer no se recupera: queda en el log para revisarlo a mano.
  if (r.irreconocibles > 0) log("cobros_pey_irreconocibles", { qrId, cuantos: r.irreconocibles });
  return r;
}

// ---------- Cuadre ----------

export interface CuadreMaquina extends Cuadre {
  maquinaId: string;
  nombre: string;
  completo: boolean;
}

async function pagosRegistrados(db: D1Database, qrId: string, desdeIso: string): Promise<PagoRegistrado[]> {
  const { results } = await db
    .prepare("SELECT transaction_id, monto_centavos, clave_rastreo FROM pagos WHERE codi_qr_id = ? AND fecha_pago >= ?")
    .bind(qrId, desdeIso)
    .all<{ transaction_id: string; monto_centavos: number; clave_rastreo: string | null }>();
  return results.map((f) => ({ transactionId: f.transaction_id, montoCentavos: f.monto_centavos, claveRastreo: f.clave_rastreo }));
}

/** Máquinas con QR: las únicas que pueden recibir pagos CoDi. */
export async function maquinasConQr(db: D1Database): Promise<Array<FilaMaquina & { qr_id: string }>> {
  const { results } = await db.prepare("SELECT * FROM maquinas WHERE qr_id IS NOT NULL ORDER BY virtual, id").all<FilaMaquina & { qr_id: string }>();
  return results;
}

/** Compara lo que pey cobró en el QR de la máquina desde `desde` con lo que Sin Morralla registró. */
export async function cuadreDeMaquina(
  env: Env,
  m: FilaMaquina & { qr_id: string },
  desde: Date,
  limites: LimitesLectura = LIMITES_PORTAL,
  limiteMs = Date.now() + limites.presupuestoMs,
): Promise<CuadreMaquina> {
  const inicio = inicioEnSegundos(desde);
  const [pey, registrados] = await Promise.all([
    cobrosDelQr(env, m.qr_id, inicio.seg, limites.paginasMaximas, limiteMs),
    pagosRegistrados(env.DB, m.qr_id, inicio.iso),
  ]);
  return { maquinaId: m.id, nombre: m.nombre, completo: pey.completo, ...cuadrar(registrados, pey.transacciones) };
}

// ---------- Recuperación ----------

export interface ResultadoRecuperacion {
  /** Máquinas cuyo QR se revisó en pey. */
  revisadas: number;
  /** Pagos registrados ahora porque su aviso no llegó. */
  recuperados: number;
  /** De esos, cuántos quedaron por atender por llegar tarde. */
  porAtender: number;
  /** Máquinas que no se pudieron revisar (pey falló). */
  errores: number;
  /** Máquinas donde no se recuperó nada por precaución (identificadores de pey no comparables). */
  omitidas: number;
  /** Máquinas que se quedaron sin revisar en esta corrida (pey pidió bajar el ritmo o se acabó el tiempo). */
  pendientes: number;
  /** Cobros de pey sin clave de rastreo que no se recuperaron solos (se cuentan aquí, no uno por uno en el log). */
  sinClave: number;
}

export type AlRecuperar = (r: PagoProcesado & { servido: boolean }) => Promise<void>;

/** Recupera los pagos que pey cobró desde `desde` y Sin Morralla no registró. Seguro de repetir: nunca duplica. */
export async function recuperarFaltantes(
  env: Env,
  desde: Date,
  ahora: Date,
  alRecuperar?: AlRecuperar,
  limites: LimitesLectura = LIMITES_CRON,
): Promise<ResultadoRecuperacion> {
  const resultado: ResultadoRecuperacion = { revisadas: 0, recuperados: 0, porAtender: 0, errores: 0, omitidas: 0, pendientes: 0, sinClave: 0 };
  if (!conciliacionDisponible(env)) return resultado;

  // Cada minuto se empieza por otra máquina: si una corrida se corta, la siguiente revisa primero a las que faltaron.
  const maquinas = rotarPorMinuto(await maquinasConQr(env.DB), ahora, REVISION_AUTOMATICA_MIN);
  const limiteMs = Date.now() + limites.presupuestoMs;
  for (const [i, m] of maquinas.entries()) {
    let cuadre: CuadreMaquina;
    try {
      cuadre = await cuadreDeMaquina(env, m, desde, limites, limiteMs);
    } catch (error) {
      if (error instanceof CorridaDetenida) {
        resultado.pendientes = maquinas.length - i;
        log("conciliacion_detenida", { maquina: m.id, motivo: error.message });
        break;
      }
      resultado.errores++;
      log("conciliacion_fallida", { maquina: m.id, mensaje: error instanceof Error ? error.message : String(error) });
      continue;
    }
    resultado.revisadas++;
    if (!cuadre.confiable) {
      // pey identifica los pagos con otro id: recuperar por id podría registrar dos veces el mismo pago.
      if (cuadre.faltanEnSinMorralla.length > 0) {
        resultado.omitidas++;
        log("conciliacion_sin_recuperar", {
          maquina: m.id,
          motivo: cuadre.motivoNoConfiable,
          faltan: cuadre.faltanEnSinMorralla.length,
          ejemplos: cuadre.mismaClaveOtroId.slice(0, 3),
        });
      }
      continue;
    }

    for (const t of cuadre.faltanEnSinMorralla) {
      const motivo = motivoNoRecuperable(t, cuadre.confiable, ahora);
      if (motivo === "sin-clave") resultado.sinClave++;
      if (motivo) continue;
      const pago = normalizarPago(`recuperado:${t.transactionId}`, t.aviso, ahora);
      if (!pago) continue;
      const { destino, credito } = await ubicarPago(env.DB, pago);
      const decision = decisionRecuperado(pago.fechaPago, ahora);
      const r = await registrarPago(env.DB, pago, destino && credito ? { maquina: destino, credito } : null, ahora.toISOString(), {
        recuperado: true,
        noServir: decision.servir ? undefined : decision.nota,
      });
      if (!r.nuevo) continue; // el aviso llegó mientras tanto

      resultado.recuperados++;
      const servido = decision.servir && r.credito !== null && r.credito.estado !== "sin-servicio";
      if (r.credito?.estado === "vencido") resultado.porAtender++;
      log("pago_recuperado", {
        transactionId: pago.transactionId,
        maquina: destino?.id ?? null,
        montoCentavos: pago.montoCentavos,
        estado: r.credito?.estado ?? "sin-maquina",
      });
      if (alRecuperar) {
        try {
          await alRecuperar({ maquina: destino, credito: r.credito, montoCentavos: pago.montoCentavos, fechaPago: pago.fechaPago, servido });
        } catch (error) {
          log("aviso_en_vivo_fallido", { transactionId: pago.transactionId, mensaje: error instanceof Error ? error.message : String(error) });
        }
      }
    }
  }
  return resultado;
}
