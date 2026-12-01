// Acceso a D1. Toda la lógica de "una sola vez" descansa en las llaves únicas de la base.

import type { PagoRecibido } from "../core/pagos.ts";
import type { Credito } from "../core/pulsos.ts";
import { generarId } from "../core/tokens.ts";

export interface FilaMaquina {
  id: string;
  nombre: string;
  ubicacion: string | null;
  virtual: number;
  precio_centavos: number;
  valor_pulso_centavos: number;
  pulso_ms: number;
  pausa_ms: number;
  max_pulsos: number;
  requiere_boton: number;
  token_hash: string | null;
  qr_id: string | null;
  qr_string: string | null;
  qr_monto_centavos: number | null;
  ultima_conexion: string | null;
  creado_en: string;
}

export interface FilaCredito {
  id: string;
  maquina_id: string;
  transaction_id: string | null;
  monto_centavos: number;
  pulsos: number;
  excedente_centavos: number;
  origen: "codi" | "prueba";
  estado: "pendiente" | "entregado" | "vencido" | "sin-servicio" | "devuelto";
  nota: string | null;
  creado_en: string;
  entregado_en: string | null;
  /** 1 = el módulo se reinició a media entrega y no repitió los pulsos; 2 = el dueño ya lo revisó (migrations/0003). */
  interrumpido?: number;
}

export function maquina(db: D1Database, id: string) {
  return db.prepare("SELECT * FROM maquinas WHERE id = ?").bind(id).first<FilaMaquina>();
}

export function maquinaPorQr(db: D1Database, qrId: string) {
  return db.prepare("SELECT * FROM maquinas WHERE qr_id = ?").bind(qrId).first<FilaMaquina>();
}

export function maquinaPorToken(db: D1Database, tokenHash: string) {
  return db.prepare("SELECT * FROM maquinas WHERE token_hash = ? AND virtual = 0").bind(tokenHash).first<FilaMaquina>();
}

/**
 * Latido del módulo. Escribe a lo más una vez cada 20 s para no gastar escrituras de D1 en cada consulta.
 * El portal da la máquina por desconectada tras 90 s sin latido (src/worker/portal.ts).
 */
export const LATIDO_MS = 20_000;

export async function tocarMaquina(db: D1Database, id: string, ahora: string): Promise<void> {
  const antesDe = new Date(Date.parse(ahora) - LATIDO_MS).toISOString();
  await db
    .prepare("UPDATE maquinas SET ultima_conexion = ? WHERE id = ? AND (ultima_conexion IS NULL OR ultima_conexion < ?)")
    .bind(ahora, id, antesDe)
    .run();
}

const DOS_DIAS_MS = 2 * 86_400_000;

/** Fechas entre las que otro pago con la misma clave de rastreo cuenta como el mismo pago. */
function ventanaDeClave(fechaPago: string): [string | null, string | null] {
  const ms = Date.parse(fechaPago);
  if (!Number.isFinite(ms)) return [null, null];
  return [new Date(ms - DOS_DIAS_MS).toISOString(), new Date(ms + DOS_DIAS_MS).toISOString()];
}

export interface OpcionesRegistro {
  /** 1 = el aviso no llegó y el pago se trajo consultando a pey (src/worker/conciliar.ts). */
  recuperado?: boolean;
  /** Si viene, el crédito no se manda a la máquina: queda por atender con esta nota (pago recuperado tarde). */
  noServir?: string;
}

/**
 * Registra el pago y su crédito en una sola transacción (batch de D1).
 * Si el pago ya existía (reintento de pey o aviso repetido), no se crea nada y `nuevo` es false.
 * En una máquina virtual (la demo) el crédito nace entregado: no hay hardware que lo recoja.
 */
export async function registrarPago(
  db: D1Database,
  pago: PagoRecibido,
  destino: { maquina: FilaMaquina; credito: Credito } | null,
  ahora: string,
  opciones: OpcionesRegistro = {},
): Promise<{ nuevo: boolean; credito: FilaCredito | null }> {
  const sentencias = [
    db
      .prepare(
        // Un pago se registra una sola vez: por su transactionId y, además, por su clave de rastreo SPEI en el mismo QR,
        // con el mismo monto y pagado con no más de 2 días de diferencia (una clave se repite entre bancos o días, no
        // en el mismo QR, monto y fecha). Así, si un pago se recuperó de pey con un identificador y su aviso llega
        // tarde con otro, el aviso cuenta como repetido y la máquina no sirve dos veces (src/worker/conciliar.ts).
        `INSERT INTO pagos (transaction_id, webhook_id, tipo, maquina_id, codi_qr_id, monto_centavos, concepto, clave_rastreo, fecha_pago, recibido_en, recuperado)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM pagos WHERE clave_rastreo = ? AND codi_qr_id IS ? AND monto_centavos = ? AND transaction_id <> ?
             AND fecha_pago BETWEEN ? AND ?
         )
         ON CONFLICT (transaction_id) DO NOTHING`,
      )
      .bind(
        pago.transactionId,
        pago.webhookId,
        pago.tipo,
        destino?.maquina.id ?? null,
        pago.codiQrId,
        pago.montoCentavos,
        pago.concepto,
        pago.claveRastreo,
        pago.fechaPago,
        ahora,
        opciones.recuperado ? 1 : 0,
        // Sin clave de rastreo (NULL, o solo espacios) la comparación nunca coincide y solo cuenta el transactionId.
        pago.claveRastreo?.trim() ? pago.claveRastreo : null,
        pago.codiQrId,
        pago.montoCentavos,
        pago.transactionId,
        // normalizarPago siempre da una fecha ISO en UTC; si algún día no se pudiera leer, la regla de la clave no
        // aplica (BETWEEN con NULL no coincide) y el pago se registra solo por su transactionId.
        ...ventanaDeClave(pago.fechaPago),
      ),
  ];

  let credito: FilaCredito | null = null;
  if (destino) {
    const { maquina: m, credito: c } = destino;
    const virtual = m.virtual === 1;
    // Un pago recuperado tarde no se sirve: el cliente ya se fue. En la demo no hay máquina, así que no aplica.
    const noServir = c.pulsos > 0 && !virtual && opciones.noServir ? opciones.noServir : null;
    credito = {
      id: generarId("c"),
      maquina_id: m.id,
      transaction_id: pago.transactionId,
      monto_centavos: pago.montoCentavos,
      pulsos: c.pulsos,
      excedente_centavos: c.excedenteCentavos,
      origen: "codi",
      estado: c.pulsos === 0 ? "sin-servicio" : noServir ? "vencido" : virtual ? "entregado" : "pendiente",
      nota: noServir ?? c.nota,
      creado_en: ahora,
      entregado_en: virtual && c.pulsos > 0 ? ahora : null,
    };
    sentencias.push(
      db
        .prepare(
          // Solo si el pago se acaba de guardar con este mismo aviso: si el primer aviso de un pago llegó sin
          // máquina, un aviso posterior no debe crear un crédito que nadie registró ni avisó.
          `INSERT INTO creditos (id, maquina_id, transaction_id, monto_centavos, pulsos, excedente_centavos, origen, estado, nota, creado_en, entregado_en)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM pagos WHERE transaction_id = ? AND webhook_id = ? AND recibido_en = ? AND maquina_id IS ?)
           ON CONFLICT (transaction_id) DO NOTHING`,
        )
        .bind(
          credito.id,
          credito.maquina_id,
          credito.transaction_id,
          credito.monto_centavos,
          credito.pulsos,
          credito.excedente_centavos,
          credito.origen,
          credito.estado,
          credito.nota,
          credito.creado_en,
          credito.entregado_en,
          pago.transactionId,
          pago.webhookId,
          ahora,
          m.id,
        ),
    );
  }

  const resultados = await db.batch(sentencias);
  const nuevo = resultados[0].meta.changes === 1;
  return { nuevo, credito: nuevo ? credito : null };
}

/** El crédito pendiente más antiguo de la máquina que todavía no vence. */
export function creditoPendiente(db: D1Database, maquinaId: string, noAntesDe: string) {
  return db
    .prepare(
      "SELECT * FROM creditos WHERE maquina_id = ? AND estado = 'pendiente' AND creado_en >= ? ORDER BY creado_en LIMIT 1",
    )
    .bind(maquinaId, noAntesDe)
    .first<FilaCredito>();
}

/** Marca como vencidos los créditos pendientes que la máquina no recogió a tiempo. */
export async function vencerCreditos(db: D1Database, antesDe: string): Promise<FilaCredito[]> {
  const r = await db
    .prepare(
      `UPDATE creditos SET estado = 'vencido',
         nota = CASE origen
           WHEN 'codi' THEN 'La máquina no lo recogió a tiempo: requiere devolución si el cliente la pide'
           ELSE 'Pulso de prueba que la máquina no recogió'
         END
       WHERE estado = 'pendiente' AND creado_en < ? RETURNING *`,
    )
    .bind(antesDe)
    .all<FilaCredito>();
  return r.results;
}

/** Pulsos de prueba desde el portal (sin pago). */
export async function crearCreditoPrueba(db: D1Database, m: FilaMaquina, pulsos: number, ahora: string): Promise<FilaCredito> {
  const c: FilaCredito = {
    id: generarId("c"),
    maquina_id: m.id,
    transaction_id: null,
    monto_centavos: pulsos * m.valor_pulso_centavos,
    pulsos,
    excedente_centavos: 0,
    origen: "prueba",
    estado: "pendiente",
    nota: "Pulso de prueba desde el portal",
    creado_en: ahora,
    entregado_en: null,
  };
  await db
    .prepare(
      `INSERT INTO creditos (id, maquina_id, transaction_id, monto_centavos, pulsos, excedente_centavos, origen, estado, nota, creado_en)
       VALUES (?, ?, NULL, ?, ?, 0, 'prueba', 'pendiente', ?, ?)`,
    )
    .bind(c.id, c.maquina_id, c.monto_centavos, c.pulsos, c.nota, c.creado_en)
    .run();
  return c;
}

/** Marca un crédito como entregado. Se acepta aunque ya hubiera vencido: la máquina sí lo entregó. */
export async function entregarCredito(
  db: D1Database,
  id: string,
  maquinaId: string,
  ahora: string,
  interrumpido = false,
): Promise<{ resultado: "entregado"; credito: FilaCredito } | { resultado: "ya-entregado" | "desconocido" }> {
  const credito = await db
    .prepare(
      `UPDATE creditos SET estado = 'entregado', entregado_en = ?, interrumpido = ?,
         nota = CASE WHEN ? = 1
           THEN 'La entrega se interrumpió (corte de luz o reinicio del módulo): confirma con el cliente si recibió todo'
           ELSE nota END
       WHERE id = ? AND maquina_id = ? AND estado IN ('pendiente', 'vencido') RETURNING *`,
    )
    .bind(ahora, interrumpido ? 1 : 0, interrumpido ? 1 : 0, id, maquinaId)
    .first<FilaCredito>();
  if (credito) return { resultado: "entregado", credito };
  // Un crédito devuelto que la máquina entrega tarde: se acepta para que el módulo no reintente, y se anota.
  const tardio = await db
    .prepare(
      `UPDATE creditos SET nota = 'La máquina lo entregó después de marcarse como devuelto: el cliente recibió servicio y devolución',
         entregado_en = ? WHERE id = ? AND maquina_id = ? AND estado = 'devuelto' AND entregado_en IS NULL RETURNING id`,
    )
    .bind(ahora, id, maquinaId)
    .first();
  if (tardio) return { resultado: "ya-entregado" };
  // Solo un crédito ya entregado (o devuelto y anotado) cuenta como confirmación repetida. "pendiente" y "vencido" los
  // cubre el primer UPDATE; "sin-servicio" nunca se manda a la máquina, así que su ACK es desconocido.
  const previo = await db
    .prepare("SELECT 1 FROM creditos WHERE id = ? AND maquina_id = ? AND estado IN ('entregado', 'devuelto')")
    .bind(id, maquinaId)
    .first();
  return { resultado: previo ? "ya-entregado" : "desconocido" };
}
