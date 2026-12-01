import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cuadrar,
  decisionRecuperado,
  GRACIA_AVISO_MS,
  inicioEnSegundos,
  leerCobros,
  listoParaRecuperar,
  motivoNoRecuperable,
  REVISION_AUTOMATICA_MIN,
  rotarPorMinuto,
  SIN_TIEMPO,
  transaccionDeQr,
  VENTANA_SERVICIO_MS,
  type PagoRegistrado,
  type TransaccionPey,
} from "../src/core/conciliacion.ts";
import { readFileSync } from "node:fs";
import { normalizarPago } from "../src/core/pagos.ts";

// Forma del ejemplo de GET /transaction/codi/qr/{id} en docs.pey.mx/openapi.json (versión 2026-10-20).
const itemPey = {
  id: "01M85BYRNG6FAVQ1ASPHTRJ2M7",
  status: "PAID",
  amount: 13,
  amountBreakdown: { base: 13 },
  currency: "MXN",
  paymentMethod: "CODI",
  description: "Garrafón",
  dateCreated: 1795480190,
  datePaid: 1795480200,
  metadata: { clabe: "000000000000000000", bankCode: 40012, accountType: 40, trackingKey: "1234567890", externalMetadata: { maquina: "agua-01" } },
};

test("convierte una transacción pagada de pey en centavos y en un aviso que se registra por el mismo camino", () => {
  const t = transaccionDeQr(itemPey, "35fe2b8736");
  assert.ok(t);
  assert.deepEqual([t.transactionId, t.montoCentavos, t.claveRastreo, t.fechaPagoSeg], ["01M85BYRNG6FAVQ1ASPHTRJ2M7", 1300, "1234567890", 1795480200]);

  const pago = normalizarPago("recuperado:01M85BYRNG6FAVQ1ASPHTRJ2M7", t.aviso);
  assert.deepEqual(pago, {
    webhookId: "recuperado:01M85BYRNG6FAVQ1ASPHTRJ2M7",
    tipo: "qr",
    transactionId: "01M85BYRNG6FAVQ1ASPHTRJ2M7",
    montoCentavos: 1300,
    concepto: "Garrafón",
    codiQrId: "35fe2b8736",
    claveRastreo: "1234567890",
    fechaPago: new Date(1795480200 * 1000).toISOString(),
    metadata: { maquina: "agua-01" },
  });
});

test("no recupera transacciones pendientes, de tarjeta o con datos dudosos", () => {
  const qr = "35fe2b8736";
  assert.equal(transaccionDeQr({ ...itemPey, status: "PENDING" }, qr), null);
  assert.equal(transaccionDeQr({ ...itemPey, paymentMethod: "CARD" }, qr), null);
  assert.equal(transaccionDeQr({ ...itemPey, id: "" }, qr), null);
  assert.equal(transaccionDeQr({ ...itemPey, amount: null }, qr), null);
  assert.equal(transaccionDeQr({ ...itemPey, amount: "13 pesos" }, qr), null);
  assert.equal(transaccionDeQr({ ...itemPey, amount: 0 }, qr), null);
  assert.equal(transaccionDeQr({ ...itemPey, datePaid: undefined, dateCreated: undefined }, qr), null);
  assert.equal(transaccionDeQr("PAID", qr), null);
  assert.equal(transaccionDeQr(null, qr), null);
});

test("acepta el monto como texto decimal y la fecha de creación si falta la de pago", () => {
  const t = transaccionDeQr({ ...itemPey, amount: "0.01", datePaid: undefined, metadata: undefined }, "qr");
  assert.ok(t);
  assert.deepEqual([t.montoCentavos, t.fechaPagoSeg, t.claveRastreo], [1, 1795480190, null]);
});

const tx = (id: string, montoCentavos: number, claveRastreo: string | null = null): TransaccionPey => ({
  transactionId: id,
  montoCentavos,
  claveRastreo,
  fechaPagoSeg: 1795480200,
  aviso: {},
});
const reg = (id: string, montoCentavos: number, claveRastreo: string | null = null): PagoRegistrado => ({ transactionId: id, montoCentavos, claveRastreo });

test("cuadra cuando pey y Sin Morralla tienen los mismos pagos", () => {
  const c = cuadrar([reg("A", 1300), reg("B", 1)], [tx("B", 1), tx("A", 1300)]);
  assert.equal(c.cuadra, true);
  assert.deepEqual([c.pey, c.sinMorralla], [{ pagos: 2, totalCentavos: 1301 }, { pagos: 2, totalCentavos: 1301 }]);
  assert.equal(c.confiable, true);
});

test("detecta el pago cuyo aviso no llegó y el que pey no reporta", () => {
  const c = cuadrar([reg("A", 1300), reg("SOLO-AQUI", 500)], [tx("A", 1300), tx("PERDIDO", 2200)]);
  assert.equal(c.cuadra, false);
  assert.deepEqual(c.faltanEnSinMorralla.map((t) => t.transactionId), ["PERDIDO"]);
  assert.deepEqual(c.faltanEnPey, [reg("SOLO-AQUI", 500)]);
  assert.equal(c.confiable, true);
});

test("señala montos distintos del mismo pago", () => {
  const c = cuadrar([reg("A", 1300)], [tx("A", 1200)]);
  assert.equal(c.cuadra, false);
  assert.deepEqual(c.montosDistintos, [{ transactionId: "A", sinMorrallaCentavos: 1300, peyCentavos: 1200 }]);
  assert.deepEqual(c.faltanEnSinMorralla, []);
});

test("el mismo pago con otro identificador (misma clave de rastreo) no se da por faltante y frena la recuperación", () => {
  const c = cuadrar([reg("ID-DEL-AVISO", 1300, "1234567890")], [tx("ID-DE-LA-LISTA", 1300, "1234567890"), tx("OTRO", 100)]);
  assert.deepEqual(c.mismaClaveOtroId, [{ peyId: "ID-DE-LA-LISTA", registradoId: "ID-DEL-AVISO" }]);
  assert.deepEqual(c.faltanEnPey, [], "el registrado sí está en pey, con otro identificador");
  assert.deepEqual(c.faltanEnSinMorralla.map((t) => t.transactionId), ["OTRO"]);
  assert.equal(c.confiable, false);
  assert.equal(c.cuadra, false);
});

test("si los dos lados tienen pagos y ningún identificador coincide, no se recupera nada en automático", () => {
  const c = cuadrar([reg("ID-DEL-AVISO", 1300)], [tx("ID-DE-LA-LISTA", 1300)]);
  assert.deepEqual(c.faltanEnSinMorralla.map((t) => t.transactionId), ["ID-DE-LA-LISTA"]);
  assert.equal(c.confiable, false, "sin clave de rastreo no se puede saber si es el mismo pago");

  assert.equal(cuadrar([], [tx("PERDIDO", 1300)]).confiable, true, "sin pagos registrados, el faltante sí se recupera");
  assert.equal(cuadrar([reg("A", 1300)], [tx("A", 1300), tx("PERDIDO", 1300)]).confiable, true, "con al menos una coincidencia, sí");
});

test("sin pagos en ningún lado, cuadra", () => {
  assert.equal(cuadrar([], []).cuadra, true);
});

test("no recupera un pago antes del tiempo de gracia del aviso", () => {
  const ahora = new Date("2026-12-01T18:00:00Z");
  const seg = (ms: number) => (ahora.getTime() - ms) / 1000;
  assert.equal(listoParaRecuperar(seg(GRACIA_AVISO_MS - 1000), ahora), false);
  assert.equal(listoParaRecuperar(seg(GRACIA_AVISO_MS), ahora), true);
  assert.equal(listoParaRecuperar(seg(10 * 60_000), ahora), true);
});

test("un pago recuperado se sirve si es reciente; si no, queda por atender con su nota", () => {
  const ahora = new Date("2026-12-01T18:00:00Z");
  const hace = (ms: number) => new Date(ahora.getTime() - ms).toISOString();
  assert.deepEqual(decisionRecuperado(hace(60_000), ahora), { servir: true });
  assert.deepEqual(decisionRecuperado(hace(VENTANA_SERVICIO_MS), ahora), { servir: true });
  assert.deepEqual(decisionRecuperado(hace(-30_000), ahora), { servir: true }, "reloj desfasado: se toma como reciente");

  const tarde = decisionRecuperado(hace(10 * 60_000), ahora);
  assert.equal(tarde.servir, false);
  assert.match(tarde.servir ? "" : tarde.nota, /^Recuperado de pey 10 min después del pago .*Requiere devolución si el cliente la pide$/);
});

test("solo se recupera solo un pago con clave de rastreo, fuera del tiempo de gracia y en una máquina confiable", () => {
  const ahora = new Date("2026-12-01T18:00:00Z");
  const hace = (seg: number, clave: string | null = "1234567890"): TransaccionPey => ({
    ...tx("T", 1300, clave),
    fechaPagoSeg: ahora.getTime() / 1000 - seg,
  });
  assert.equal(motivoNoRecuperable(hace(60), true, ahora), null);
  assert.equal(motivoNoRecuperable(hace(5), true, ahora), "esperando-aviso");
  assert.equal(motivoNoRecuperable(hace(60, null), true, ahora), "sin-clave", "sin clave no se reconocería un aviso tardío");
  assert.equal(motivoNoRecuperable(hace(60), false, ahora), "no-confiable");
});

test("cada corrida la revisión empieza por otra máquina, sin saltarse ninguna", () => {
  const minuto = (n: number) => new Date(n * 60_000);
  assert.deepEqual(rotarPorMinuto(["a", "b", "c"], minuto(0)), ["a", "b", "c"]);
  assert.deepEqual(rotarPorMinuto(["a", "b", "c"], minuto(1)), ["b", "c", "a"]);
  assert.deepEqual(rotarPorMinuto(["a", "b", "c"], minuto(5)), ["c", "a", "b"]);
  assert.deepEqual(rotarPorMinuto(["a"], minuto(7)), ["a"]);
  assert.deepEqual(rotarPorMinuto([], minuto(7)), []);
  // Con un cron cada 5 minutos y 5 máquinas, corridas seguidas también empiezan en máquinas seguidas.
  const cinco = ["a", "b", "c", "d", "e"];
  const primeras = [0, 5, 10, 15, 20].map((m) => rotarPorMinuto(cinco, minuto(m), 5)[0]);
  assert.deepEqual(primeras, ["a", "b", "c", "d", "e"]);
});

test("la cadencia de la revisión coincide con el cron de wrangler.jsonc", () => {
  const config = readFileSync("wrangler.jsonc", "utf8") // npm test corre desde la raíz del proyecto;
  const cron = /"crons"\s*:\s*\[\s*"([^"]+)"/.exec(config)?.[1];
  const cadencia = cron === "* * * * *" ? 1 : Number(/^\*\/(\d+) \* \* \* \*$/.exec(cron ?? "")?.[1]);
  assert.equal(REVISION_AUTOMATICA_MIN, cadencia, `cron "${cron}"`);
});

test("el cuadre dice por qué no es confiable", () => {
  assert.equal(cuadrar([reg("A", 1)], [tx("A", 1)]).motivoNoConfiable, null);
  assert.equal(cuadrar([reg("X", 1, "K")], [tx("Y", 1, "K")]).motivoNoConfiable, "misma-clave");
  assert.equal(cuadrar([reg("X", 1)], [tx("Y", 1)]).motivoNoConfiable, "sin-coincidencias");
});

test("el inicio del periodo se redondea al segundo para pey y para la base", () => {
  assert.deepEqual(inicioEnSegundos(new Date("2026-12-01T18:00:00.999Z")), { seg: 1796148000, iso: "2026-12-01T18:00:00.000Z" });
});

// ---------- Lectura paginada de pey (con páginas falsas) ----------

const DESDE = 1795480000;
const cobro = (id: string, seg: number, extra: Record<string, unknown> = {}) => ({ ...itemPey, id, datePaid: seg, dateCreated: seg, ...extra });

function paginas(...lista: Array<{ items: unknown[]; nextToken: string | null }>) {
  const pedidas: Array<string | null> = [];
  const pedir = async (token: string | null) => {
    pedidas.push(token);
    return lista[pedidas.length - 1];
  };
  return { pedir, pedidas };
}

test("lee varias páginas con nextToken hasta que se acaban", async () => {
  const p = paginas({ items: [cobro("C", DESDE + 30), cobro("B", DESDE + 20)], nextToken: "t2" }, { items: [cobro("A", DESDE + 10)], nextToken: null });
  const r = await leerCobros(p.pedir, "qr", DESDE, 10);
  assert.deepEqual(r.transacciones.map((t) => t.transactionId), ["C", "B", "A"]);
  assert.deepEqual(p.pedidas, [null, "t2"]);
  assert.deepEqual([r.completo, r.irreconocibles], [true, 0]);
});

test("deja de pedir páginas al pasar el inicio del periodo", async () => {
  const p = paginas({ items: [cobro("B", DESDE + 5), cobro("VIEJO", DESDE - 1)], nextToken: "t2" }, { items: [cobro("MAS-VIEJO", DESDE - 100)], nextToken: null });
  const r = await leerCobros(p.pedir, "qr", DESDE, 10);
  assert.deepEqual(r.transacciones.map((t) => t.transactionId), ["B"]);
  assert.deepEqual(p.pedidas, [null], "no pide la segunda página");
  assert.equal(r.completo, true);
});

test("con el tope de páginas, avisa que la lectura quedó incompleta", async () => {
  const p = paginas({ items: [cobro("B", DESDE + 5)], nextToken: "t2" }, { items: [cobro("A", DESDE + 4)], nextToken: "t3" });
  const r = await leerCobros(p.pedir, "qr", DESDE, 2);
  assert.deepEqual(r.transacciones.map((t) => t.transactionId), ["B", "A"]);
  assert.equal(r.completo, false);
});

test("cuenta los cobros pagados que no se pueden leer y no los recupera", async () => {
  const p = paginas({ items: [cobro("", DESDE + 5), cobro("P", DESDE + 4, { status: "PENDING" }), cobro("OK", DESDE + 3)], nextToken: null });
  const r = await leerCobros(p.pedir, "qr", DESDE, 10);
  assert.deepEqual(r.transacciones.map((t) => t.transactionId), ["OK"]);
  assert.equal(r.irreconocibles, 1, "el pendiente no cuenta; el pagado sin id sí");
});

test("si se acaba el tiempo a media lectura, se conserva lo leído y queda incompleta", async () => {
  const p = paginas({ items: [cobro("B", DESDE + 5)], nextToken: "t2" });
  const pedir = async (token: string | null) => (token === null ? p.pedir(token) : SIN_TIEMPO);
  const r = await leerCobros(pedir, "qr", DESDE, 10);
  assert.deepEqual(r.transacciones.map((t) => t.transactionId), ["B"]);
  assert.equal(r.completo, false);
});

test("una página con otra forma es un error, no una lista vacía", async () => {
  for (const cuerpo of [{ data: [] }, "texto", null, undefined, 42, { items: "no" }]) {
    await assert.rejects(leerCobros(async () => cuerpo, "qr", DESDE, 10), /otra forma/);
  }
  // SIN_TIEMPO no es una página: deja la lectura incompleta, sin inventar cobros. Un `null` de pey sí es un error.
  assert.deepEqual(await leerCobros(async () => SIN_TIEMPO, "qr", DESDE, 10), { transacciones: [], completo: false, irreconocibles: 0 });
});
