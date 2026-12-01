// Conciliación con pey: compara lo que pey cobró en el QR de una máquina con lo que Sin Morralla registró y decide
// qué hacer con un pago cuyo aviso no llegó. Sin tocar la base de datos, para poder probarlo solo.
//
// Fuente: GET /transaction/codi/qr/{id} (docs.pey.mx/openapi.json, versión 2026-10-20): hasta 20 transacciones por
// página, de la más reciente a la más antigua, con `nextToken` para la siguiente.

export interface TransaccionPey {
  transactionId: string;
  montoCentavos: number;
  claveRastreo: string | null;
  /** Segundos Unix en que se pagó. */
  fechaPagoSeg: number;
  /** El pago con la forma del aviso de pey, para registrarlo por el mismo camino que un aviso (normalizarPago). */
  aviso: Record<string, unknown>;
}

export interface PagoRegistrado {
  transactionId: string;
  montoCentavos: number;
  claveRastreo: string | null;
}

type Objeto = Record<string, unknown>;

function esObjeto(valor: unknown): valor is Objeto {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor);
}

function textoNoVacio(valor: unknown): string | null {
  return typeof valor === "string" && valor.trim() !== "" ? valor : null;
}

/**
 * Convierte un elemento de la lista de transacciones de un QR en una transacción pagada.
 * Regresa null si no está pagada, no es CoDi o le faltan datos: nada dudoso se recupera.
 */
export function transaccionDeQr(item: unknown, codiQrId: string): TransaccionPey | null {
  if (!esObjeto(item) || item.status !== "PAID") return null;
  if (item.paymentMethod !== undefined && item.paymentMethod !== "CODI") return null;
  const transactionId = textoNoVacio(item.id);
  if (!transactionId) return null;

  // Igual que en el aviso: solo un número o un texto decimal simple.
  const crudo = item.amount;
  const montoValido = typeof crudo === "number" || (typeof crudo === "string" && /^\s*\d+(\.\d+)?\s*$/.test(crudo));
  if (!montoValido) return null;
  const montoCentavos = Math.round(Number(crudo) * 100);
  if (!Number.isFinite(montoCentavos) || montoCentavos <= 0) return null;

  const fechaPagoSeg = Number(item.datePaid ?? item.dateCreated);
  if (!Number.isFinite(fechaPagoSeg) || fechaPagoSeg <= 0) return null;

  const metadata = esObjeto(item.metadata) ? item.metadata : {};
  return {
    transactionId,
    montoCentavos,
    claveRastreo: textoNoVacio(metadata.trackingKey),
    fechaPagoSeg,
    aviso: {
      type: "codi.qr.payment_received",
      amount: crudo,
      codiQrId,
      concept: typeof item.description === "string" ? item.description : "",
      datePaid: fechaPagoSeg,
      metadata,
      transactionId,
    },
  };
}

export interface Cuadre {
  /** true si pey y Sin Morralla tienen los mismos pagos con los mismos montos. */
  cuadra: boolean;
  sinMorralla: { pagos: number; totalCentavos: number };
  pey: { pagos: number; totalCentavos: number };
  /** Pagos que pey cobró y Sin Morralla no registró: un aviso que no llegó. Se pueden recuperar. */
  faltanEnSinMorralla: TransaccionPey[];
  /** Pagos que Sin Morralla registró y pey no reporta en el mismo periodo. */
  faltanEnPey: PagoRegistrado[];
  montosDistintos: Array<{ transactionId: string; sinMorrallaCentavos: number; peyCentavos: number }>;
  /** El mismo pago (misma clave de rastreo) con otro identificador. Señal de que los identificadores no coinciden. */
  mismaClaveOtroId: Array<{ peyId: string; registradoId: string }>;
  /**
   * false si el identificador no sirve para saber qué falta: hay pagos con la misma clave de rastreo y distinto
   * identificador, o los dos lados tienen pagos y ninguno coincide. Entonces no se recupera nada de forma automática,
   * para no registrar dos veces el mismo pago.
   */
  confiable: boolean;
  /** Por qué no es confiable, para el log y el portal: misma clave con otro id, o ningún id en común. */
  motivoNoConfiable: "misma-clave" | "sin-coincidencias" | null;
}

/** Compara los pagos registrados con los que reporta pey para el mismo QR y periodo. */
export function cuadrar(registrados: PagoRegistrado[], pey: TransaccionPey[]): Cuadre {
  const total = (lista: Array<{ montoCentavos: number }>) => lista.reduce((suma, p) => suma + p.montoCentavos, 0);
  const porId = new Map(registrados.map((p) => [p.transactionId, p]));
  const porClave = new Map(registrados.filter((p) => p.claveRastreo).map((p) => [p.claveRastreo as string, p]));

  const faltanEnSinMorralla: TransaccionPey[] = [];
  const montosDistintos: Cuadre["montosDistintos"] = [];
  const mismaClaveOtroId: Cuadre["mismaClaveOtroId"] = [];
  const vistos = new Set<string>();
  let coincidenPorId = 0;

  for (const t of pey) {
    const registrado = porId.get(t.transactionId);
    if (registrado) {
      coincidenPorId++;
      vistos.add(registrado.transactionId);
      if (registrado.montoCentavos !== t.montoCentavos) {
        montosDistintos.push({ transactionId: t.transactionId, sinMorrallaCentavos: registrado.montoCentavos, peyCentavos: t.montoCentavos });
      }
      continue;
    }
    const mismaClave = t.claveRastreo ? porClave.get(t.claveRastreo) : undefined;
    if (mismaClave) {
      vistos.add(mismaClave.transactionId);
      mismaClaveOtroId.push({ peyId: t.transactionId, registradoId: mismaClave.transactionId });
      continue;
    }
    faltanEnSinMorralla.push(t);
  }
  const faltanEnPey = registrados.filter((p) => !vistos.has(p.transactionId));
  // Si pey y Sin Morralla tienen pagos y ningún identificador coincide, lo más probable es que la lista de pey use otro
  // identificador que el aviso (y sin clave de rastreo no se puede comprobar): recuperar duplicaría pagos.
  const sinCoincidencias = registrados.length > 0 && pey.length > 0 && coincidenPorId === 0;

  return {
    cuadra: faltanEnSinMorralla.length === 0 && faltanEnPey.length === 0 && montosDistintos.length === 0 && mismaClaveOtroId.length === 0,
    sinMorralla: { pagos: registrados.length, totalCentavos: total(registrados) },
    pey: { pagos: pey.length, totalCentavos: total(pey) },
    faltanEnSinMorralla,
    faltanEnPey,
    montosDistintos,
    mismaClaveOtroId,
    confiable: mismaClaveOtroId.length === 0 && !sinCoincidencias,
    // Con pocas ventas, un aviso recién llegado que la lista de pey todavía no muestra también apaga la recuperación
    // de esa corrida. Se acepta a propósito: es preferible esperar un minuto a registrar un pago dos veces.
    motivoNoConfiable: mismaClaveOtroId.length > 0 ? "misma-clave" : sinCoincidencias ? "sin-coincidencias" : null,
  };
}

/** El aviso normal llega en segundos: antes de este tiempo no se recupera nada, para no adelantarse al aviso. */
export const GRACIA_AVISO_MS = 45_000;

/** Un pago recuperado se sirve solo si es reciente: después, lo más probable es que el cliente ya se haya ido. */
export const VENTANA_SERVICIO_MS = 3 * 60_000;

/** true si ya pasó el tiempo de gracia del aviso y conviene recuperar el pago. */
export function listoParaRecuperar(fechaPagoSeg: number, ahora: Date): boolean {
  return ahora.getTime() - fechaPagoSeg * 1000 >= GRACIA_AVISO_MS;
}

export type MotivoNoRecuperable = "esperando-aviso" | "sin-clave" | "no-confiable";

/**
 * Por qué un pago que falta no se recupera solo, o null si sí se recupera.
 * - esperando-aviso: todavía no pasa el tiempo de gracia; el aviso normal puede llegar.
 * - sin-clave: sin clave de rastreo no hay forma de reconocer el aviso si llega después con otro identificador.
 * - no-confiable: en esta máquina los identificadores de pey no se pueden comparar con los registrados.
 */
export function motivoNoRecuperable(t: TransaccionPey, confiable: boolean, ahora: Date): MotivoNoRecuperable | null {
  if (!listoParaRecuperar(t.fechaPagoSeg, ahora)) return "esperando-aviso";
  if (!t.claveRastreo) return "sin-clave";
  if (!confiable) return "no-confiable";
  return null;
}

/**
 * La lista empezando en un punto distinto en cada corrida. Se cuenta por corridas (minutos ÷ cadencia del cron), no
 * por minutos: así, con cualquier cadencia, corridas seguidas empiezan en máquinas seguidas y, si una corrida se
 * corta (tiempo o límite de pey), en la siguiente las primeras son otras.
 */
export function rotarPorMinuto<T>(lista: T[], ahora: Date, cadenciaMin = 1): T[] {
  if (lista.length < 2) return [...lista];
  const corrida = Math.floor(ahora.getTime() / 60_000 / Math.max(1, cadenciaMin));
  const inicio = corrida % lista.length;
  return [...lista.slice(inicio), ...lista.slice(0, inicio)];
}

/** Inicio de un periodo redondeado al segundo: pey filtra en segundos y la base en ISO, así ambos ven lo mismo. */
export function inicioEnSegundos(desde: Date): { seg: number; iso: string } {
  const seg = Math.floor(desde.getTime() / 1000);
  return { seg, iso: new Date(seg * 1000).toISOString() };
}

/** Cada cuánto corre la revisión automática. Debe coincidir con `triggers.crons` de wrangler.jsonc (lo prueba un test). */
export const REVISION_AUTOMATICA_MIN = 1;

/** Lo que regresa quien pide páginas cuando ya no hay tiempo para otra. Distinto de cualquier respuesta de pey. */
export const SIN_TIEMPO: unique symbol = Symbol("sin-tiempo");

/**
 * Pide una página de GET /transaction/codi/qr/{id} (`items` y `nextToken`, o null si no hay más). Si regresa
 * SIN_TIEMPO, se conserva lo leído y la lectura queda incompleta. Cualquier otra cosa sin `items` es un error.
 */
export type PedirPagina = (nextToken: string | null) => Promise<unknown>;

export interface CobrosLeidos {
  transacciones: TransaccionPey[];
  /** false si se dejó de leer (tope de páginas o de tiempo) antes de llegar al inicio del periodo. */
  completo: boolean;
  /** Cobros pagados que no se pudieron leer: no se recuperan; quedan para revisarlos a mano. */
  irreconocibles: number;
}

/**
 * Lee los cobros pagados de un QR desde `desdeSeg`, página por página. pey los da del más reciente al más antiguo,
 * así que al pasar la fecha de inicio ya no hace falta pedir más. Una página con otra forma es un error.
 */
export async function leerCobros(pedirPagina: PedirPagina, qrId: string, desdeSeg: number, paginasMaximas: number): Promise<CobrosLeidos> {
  const leidos: CobrosLeidos = { transacciones: [], completo: false, irreconocibles: 0 };
  let siguiente: string | null = null;
  for (let pagina = 0; pagina < paginasMaximas; pagina++) {
    const cuerpo = await pedirPagina(siguiente);
    if (cuerpo === SIN_TIEMPO) return leidos; // sin tiempo para otra página: lo leído sirve, incompleto
    if (!esObjeto(cuerpo) || !Array.isArray(cuerpo.items)) throw new Error("pey regresó una lista de cobros con otra forma");

    let llegoAlInicio = false;
    for (const item of cuerpo.items as unknown[]) {
      const fecha = esObjeto(item) ? Number(item.datePaid ?? item.dateCreated) : NaN;
      if (Number.isFinite(fecha) && fecha < desdeSeg) {
        llegoAlInicio = true;
        continue;
      }
      const t = transaccionDeQr(item, qrId);
      if (t) leidos.transacciones.push(t);
      else if (esObjeto(item) && item.status === "PAID") leidos.irreconocibles++;
    }
    siguiente = typeof cuerpo.nextToken === "string" && cuerpo.nextToken ? cuerpo.nextToken : null;
    if (llegoAlInicio || !siguiente) {
      leidos.completo = true;
      return leidos;
    }
  }
  return leidos;
}

/**
 * Decide si un pago recuperado se manda a la máquina. Si no, regresa la nota con la que queda por atender.
 * Un pago con fecha en el futuro (relojes desfasados) se toma como reciente.
 */
export function decisionRecuperado(fechaPagoIso: string, ahora: Date): { servir: true } | { servir: false; nota: string } {
  const transcurrido = ahora.getTime() - Date.parse(fechaPagoIso);
  if (!(transcurrido > VENTANA_SERVICIO_MS)) return { servir: true };
  const minutos = Math.round(transcurrido / 60_000);
  return {
    servir: false,
    nota: `Recuperado de pey ${minutos} min después del pago (su aviso no llegó): la máquina no lo sirvió. Requiere devolución si el cliente la pide`,
  };
}
