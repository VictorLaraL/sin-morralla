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
  listoParaRecuperar,
  transaccionDeQr,
  type Cuadre,
  type PagoRegistrado,
  type TransaccionPey,
} from "../core/conciliacion.ts";
import { normalizarPago } from "../core/pagos.ts";
import { registrarPago, type FilaMaquina } from "./db.ts";
import { log } from "./http.ts";
import { ubicarPago, type PagoProcesado } from "./webhook.ts";

const PAGINAS_MAXIMAS = 10; // 20 cobros por página: hasta 200 cobros por QR en el periodo revisado

type Objeto = Record<string, unknown>;

const esObjeto = (valor: unknown): valor is Objeto => typeof valor === "object" && valor !== null && !Array.isArray(valor);

const simulado = (env: Env) => !env.PEY_API_KEY && env.SIMULACION === "1";

/** true si hay con quién conciliar: pey real (API key) o el libro simulado de pey. */
export const conciliacionDisponible = (env: Env) => Boolean(env.PEY_API_KEY) || env.SIMULACION === "1";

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
 * Cobros pagados del QR desde `desdeSeg` (segundos Unix), según pey.
 * `completo` es false si se dejó de leer antes de llegar a esa fecha.
 */
export async function cobrosDelQr(env: Env, qrId: string, desdeSeg: number): Promise<{ transacciones: TransaccionPey[]; completo: boolean }> {
  if (simulado(env)) {
    const { results } = await env.DB.prepare("SELECT * FROM pey_simulado WHERE codi_qr_id = ? AND fecha_seg >= ? ORDER BY fecha_seg DESC")
      .bind(qrId, desdeSeg)
      .all<FilaSimulada>();
    const transacciones = results.map((f) => transaccionDeQr(itemSimulado(f), qrId)).filter((t): t is TransaccionPey => t !== null);
    return { transacciones, completo: true };
  }
  if (!env.PEY_API_KEY) throw new Error("Falta configurar PEY_API_KEY");

  const transacciones: TransaccionPey[] = [];
  let irreconocibles = 0;
  let siguiente: string | null = null;
  try {
    for (let pagina = 0; pagina < PAGINAS_MAXIMAS; pagina++) {
      const consulta = siguiente ? `?nextToken=${encodeURIComponent(siguiente)}` : "";
      const respuesta = await fetch(`https://api.pey.mx/transaction/codi/qr/${encodeURIComponent(qrId)}${consulta}`, {
        headers: { Authorization: `Bearer ${env.PEY_API_KEY}` },
        signal: AbortSignal.timeout(10_000),
      });
      const texto = await respuesta.text();
      if (!respuesta.ok) throw new Error(`pey respondió ${respuesta.status}: ${texto.slice(0, 200)}`);
      let cuerpo: unknown;
      try {
        cuerpo = JSON.parse(texto);
      } catch {
        throw new Error("pey no regresó JSON");
      }
      if (!esObjeto(cuerpo) || !Array.isArray(cuerpo.items)) throw new Error("pey regresó una lista de cobros con otra forma");

      // Vienen del más reciente al más antiguo: al pasar la fecha de inicio ya no hace falta leer más.
      let llegoAlInicio = false;
      for (const item of cuerpo.items as unknown[]) {
        const fecha = esObjeto(item) ? Number(item.datePaid ?? item.dateCreated) : NaN;
        if (Number.isFinite(fecha) && fecha < desdeSeg) {
          llegoAlInicio = true;
          continue;
        }
        const t = transaccionDeQr(item, qrId);
        if (t) transacciones.push(t);
        else if (esObjeto(item) && item.status === "PAID") irreconocibles++;
      }
      siguiente = typeof cuerpo.nextToken === "string" && cuerpo.nextToken ? cuerpo.nextToken : null;
      if (llegoAlInicio || !siguiente) return { transacciones, completo: true };
    }
    return { transacciones, completo: false };
  } finally {
    // Un cobro pagado que no se pudo leer no se recupera: queda en el log para revisarlo a mano.
    if (irreconocibles > 0) log("cobros_pey_irreconocibles", { qrId, cuantos: irreconocibles });
  }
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
export async function cuadreDeMaquina(env: Env, m: FilaMaquina & { qr_id: string }, desde: Date): Promise<CuadreMaquina> {
  const [pey, registrados] = await Promise.all([
    cobrosDelQr(env, m.qr_id, Math.floor(desde.getTime() / 1000)),
    pagosRegistrados(env.DB, m.qr_id, desde.toISOString()),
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
  /** Máquinas que no se pudieron revisar (pey falló) o que no se recuperaron por precaución. */
  errores: number;
  omitidas: number;
}

export type AlRecuperar = (r: PagoProcesado & { servido: boolean }) => Promise<void>;

/** Recupera los pagos que pey cobró desde `desde` y Sin Morralla no registró. Seguro de repetir: nunca duplica. */
export async function recuperarFaltantes(env: Env, desde: Date, ahora: Date, alRecuperar?: AlRecuperar): Promise<ResultadoRecuperacion> {
  const resultado: ResultadoRecuperacion = { revisadas: 0, recuperados: 0, porAtender: 0, errores: 0, omitidas: 0 };
  if (!conciliacionDisponible(env)) return resultado;

  for (const m of await maquinasConQr(env.DB)) {
    let cuadre: CuadreMaquina;
    try {
      cuadre = await cuadreDeMaquina(env, m, desde);
    } catch (error) {
      resultado.errores++;
      log("conciliacion_fallida", { maquina: m.id, mensaje: error instanceof Error ? error.message : String(error) });
      continue;
    }
    resultado.revisadas++;
    if (!cuadre.confiable) {
      // pey identifica el mismo pago con otro id: recuperar por id podría registrar dos veces el mismo pago.
      resultado.omitidas++;
      log("conciliacion_sin_recuperar", { maquina: m.id, motivo: "misma clave de rastreo con otro identificador", ejemplos: cuadre.mismaClaveOtroId.slice(0, 3) });
      continue;
    }

    for (const t of cuadre.faltanEnSinMorralla) {
      if (!listoParaRecuperar(t.fechaPagoSeg, ahora)) continue; // el aviso normal todavía puede llegar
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
