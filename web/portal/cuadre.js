// Cómo se ve el cuadre del día con pey en el portal: tono, título, totales y lo que falta de cada lado.
// Sin DOM ni red, para probarlo en Node (tests/cuadre-vista.test.mjs). Lo pinta portal.js.

export const pagosTexto = (n) => `${n} ${n === 1 ? "pago" : "pagos"}`;

/** Motivos con los que el servidor dice que un pago que falta no se recupera solo (src/core/conciliacion.ts). */
export const MOTIVO = Object.freeze({ ESPERANDO_AVISO: "esperando-aviso", SIN_CLAVE: "sin-clave", NO_CONFIABLE: "no-confiable" });

/** "cada minuto" o "cada N minutos", según lo que diga el servidor; null si no lo dice. */
export function cadenciaTexto(minutos) {
  const n = Number(minutos);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n === 1 ? "cada minuto" : `cada ${n} minutos`;
}

const lista = (valor) => (Array.isArray(valor) ? valor : []);
const totales = (valor) => ({ pagos: Number(valor?.pagos) || 0, totalCentavos: Number(valor?.totalCentavos) || 0 });

/** Una máquina del cuadre con valores por omisión: una respuesta incompleta nunca rompe el panel. */
function maquinaSegura(m) {
  return {
    nombre: String(m?.nombre ?? m?.maquinaId ?? "Máquina"),
    error: m?.error ? String(m.error) : null,
    pey: totales(m?.pey),
    sinMorralla: totales(m?.sinMorralla),
    faltanEnSinMorralla: lista(m?.faltanEnSinMorralla),
    faltanEnPey: lista(m?.faltanEnPey),
    diferencias: lista(m?.montosDistintos).length + lista(m?.mismaClaveOtroId).length,
  };
}

/**
 * Resume la respuesta de GET /api/portal/cuadre, o el error al pedirla ({ error }), para pintarla.
 * Regresa null si no hay nada que mostrar (sin respuesta, o el servidor no tiene con quién conciliar).
 *
 * Tono, en el orden en que se decide:
 * 1. "sin-pey" si ninguna máquina se pudo consultar (o falló la petición).
 * 2. "falta" si pey cobró algo que Sin Morralla no tiene.
 * 3. "falta" si hay pagos que pey no reporta, o diferencias de monto o de identificador.
 * 4. "espera" si solo hay pagos recién cobrados cuyo aviso todavía puede llegar.
 * 5. "sin-pey" si alguna máquina no se pudo consultar y lo demás cuadra.
 * 6. "ok" si todo cuadra.
 *
 * Cada pago que falta trae `noRecuperable` del servidor: null si se recupera, o el motivo (MOTIVO). El servidor
 * aplica la misma regla al recuperar. Si el campo falta o trae un motivo desconocido, el pago no se ofrece para
 * recuperar y se cuenta entre los que no se recuperan solos.
 */
export function resumenCuadre(respuesta) {
  if (!respuesta) return null;
  const base = {
    revisadoEn: respuesta.revisadoEn ?? null,
    cadencia: cadenciaTexto(respuesta.revisionAutomaticaMin),
    pey: totales(null),
    sinMorralla: totales(null),
    hayDatos: false,
    faltan: [],
    soloAqui: [],
    diferencias: 0,
    recuperables: 0,
    noSeRecuperanSolos: 0,
  };
  if (respuesta.error) return { ...base, tono: "sin-pey", titulo: "No se pudo consultar a pey en este momento" };
  if (respuesta.disponible === false) return null;

  const maquinas = lista(respuesta.maquinas).map(maquinaSegura);
  const leidas = maquinas.filter((m) => !m.error);
  const pendientes = leidas.flatMap((m) => m.faltanEnSinMorralla.map((t) => ({ ...t, maquina: m.nombre })));
  const esperando = pendientes.filter((t) => t.noRecuperable === MOTIVO.ESPERANDO_AVISO);
  const faltan = pendientes.filter((t) => t.noRecuperable !== MOTIVO.ESPERANDO_AVISO);
  const recuperables = faltan.filter((t) => t.noRecuperable === null).length;
  const soloAqui = leidas.flatMap((m) => m.faltanEnPey.map((p) => ({ ...p, maquina: m.nombre })));
  const diferencias = leidas.reduce((n, m) => n + m.diferencias, 0);
  const suma = (lado) =>
    leidas.reduce((a, m) => ({ pagos: a.pagos + m[lado].pagos, totalCentavos: a.totalCentavos + m[lado].totalCentavos }), totales(null));

  let tono = "ok";
  let titulo = "Todo cuadra con pey";
  if (maquinas.length > 0 && leidas.length === 0) {
    tono = "sin-pey";
    titulo = "No se pudo consultar a pey en este momento";
  } else if (faltan.length > 0) {
    tono = "falta";
    titulo = `pey cobró ${pagosTexto(faltan.length)} que Sin Morralla no tenía`;
  } else if (soloAqui.length > 0 || diferencias > 0) {
    tono = "falta";
    titulo = "Hay diferencias con pey por revisar";
  } else if (esperando.length > 0) {
    tono = "espera";
    titulo =
      esperando.length === 1
        ? "1 pago acaba de llegar a pey; su aviso va en camino"
        : `${esperando.length} pagos acaban de llegar a pey; sus avisos van en camino`;
  } else if (leidas.length < maquinas.length) {
    tono = "sin-pey";
    titulo = "pey no respondió para alguna máquina";
  }

  return {
    ...base,
    tono,
    titulo,
    pey: suma("pey"),
    sinMorralla: suma("sinMorralla"),
    hayDatos: leidas.length > 0,
    faltan,
    soloAqui,
    diferencias,
    recuperables,
    // Todo lo que falta y no se ofrece para recuperar (sin clave, no confiable o un motivo que esta vista no conoce).
    noSeRecuperanSolos: faltan.length - recuperables,
  };
}
