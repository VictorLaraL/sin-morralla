// Vista del cuadre con pey en el portal (web/portal/cuadre.js): tono, título y conteos según la respuesta.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cadenciaTexto, pagosTexto, resumenCuadre } from "../web/portal/cuadre.js";

const maquina = (extra = {}) => ({
  maquinaId: "agua-01",
  nombre: "Despachador de agua",
  pey: { pagos: 2, totalCentavos: 2600 },
  sinMorralla: { pagos: 2, totalCentavos: 2600 },
  faltanEnSinMorralla: [],
  faltanEnPey: [],
  montosDistintos: [],
  mismaClaveOtroId: [],
  ...extra,
});
const respuesta = (...maquinas) => ({ disponible: true, revisadoEn: "2026-12-01T18:00:00Z", revisionAutomaticaMin: 1, maquinas });
const falta = (id, noRecuperable) => ({ transactionId: id, montoCentavos: 1300, fechaPago: "2026-12-01T17:59:00Z", claveRastreo: "K", noRecuperable });

test("todo cuadra: tono ok y los totales de los dos lados", () => {
  const r = resumenCuadre(respuesta(maquina(), maquina({ nombre: "Demo", pey: { pagos: 1, totalCentavos: 1 }, sinMorralla: { pagos: 1, totalCentavos: 1 } })));
  assert.deepEqual([r.tono, r.titulo], ["ok", "Todo cuadra con pey"]);
  assert.deepEqual(r.pey, { pagos: 3, totalCentavos: 2601 });
  assert.equal(r.cadencia, "cada minuto");
});

test("falta: cuenta todos los faltantes, pero solo ofrece recuperar los que el servidor recuperaría", () => {
  const r = resumenCuadre(respuesta(maquina({ faltanEnSinMorralla: [falta("A", null), falta("B", "sin-clave"), falta("C", "no-confiable")] })));
  assert.deepEqual([r.tono, r.titulo], ["falta", "pey cobró 3 pagos que Sin Morralla no tenía"]);
  assert.deepEqual([r.recuperables, r.noSeRecuperanSolos], [1, 2]);
  assert.deepEqual(r.faltan.map((t) => [t.transactionId, t.maquina]), [["A", "Despachador de agua"], ["B", "Despachador de agua"], ["C", "Despachador de agua"]]);
});

test("espera: los pagos recién cobrados no cuentan como faltantes y el título concuerda en número", () => {
  const uno = resumenCuadre(respuesta(maquina({ faltanEnSinMorralla: [falta("A", "esperando-aviso")] })));
  assert.deepEqual([uno.tono, uno.titulo, uno.faltan.length], ["espera", "1 pago acaba de llegar a pey; su aviso va en camino", 0]);
  const dos = resumenCuadre(respuesta(maquina({ faltanEnSinMorralla: [falta("A", "esperando-aviso"), falta("B", "esperando-aviso")] })));
  assert.equal(dos.titulo, "2 pagos acaban de llegar a pey; sus avisos van en camino");
});

test("diferencias: pagos que pey no reporta o con otro monto o identificador", () => {
  assert.equal(resumenCuadre(respuesta(maquina({ faltanEnPey: [{ transactionId: "X", montoCentavos: 500 }] }))).titulo, "Hay diferencias con pey por revisar");
  const r = resumenCuadre(respuesta(maquina({ montosDistintos: [{ transactionId: "A" }], mismaClaveOtroId: [{ peyId: "B", registradoId: "C" }] })));
  assert.deepEqual([r.tono, r.diferencias], ["falta", 2]);
});

test("sin pey: si todas las máquinas fallan, o la petición falla", () => {
  assert.equal(resumenCuadre(respuesta({ maquinaId: "a", nombre: "A", error: "No se pudo" })).tono, "sin-pey");
  const fallo = resumenCuadre({ error: "Error 500" });
  assert.deepEqual([fallo.tono, fallo.hayDatos], ["sin-pey", false]);
  const parcial = resumenCuadre(respuesta(maquina(), { maquinaId: "b", nombre: "B", error: "No se pudo" }));
  assert.deepEqual([parcial.tono, parcial.titulo], ["sin-pey", "pey no respondió para alguna máquina"]);
});

test("una respuesta incompleta no rompe la vista", () => {
  const r = resumenCuadre({ disponible: true, maquinas: [{ maquinaId: "x" }, null] });
  assert.equal(r.tono, "ok");
  assert.deepEqual(r.pey, { pagos: 0, totalCentavos: 0 });
  assert.equal(r.cadencia, null);
});

test("un motivo desconocido o ausente no se ofrece para recuperar y se cuenta entre los que no se recuperan solos", () => {
  const r = resumenCuadre(respuesta(maquina({ faltanEnSinMorralla: [falta("A", "otro-motivo"), { ...falta("B"), noRecuperable: undefined }, falta("C", null)] })));
  assert.deepEqual([r.tono, r.recuperables, r.noSeRecuperanSolos], ["falta", 1, 2]);
});

test("sin respuesta o sin conciliación disponible no se muestra nada", () => {
  assert.equal(resumenCuadre(null), null);
  assert.equal(resumenCuadre({ disponible: false, maquinas: [] }), null);
});

test("textos de apoyo", () => {
  assert.deepEqual([pagosTexto(1), pagosTexto(2), pagosTexto(0)], ["1 pago", "2 pagos", "0 pagos"]);
  assert.deepEqual([cadenciaTexto(1), cadenciaTexto(5), cadenciaTexto(0), cadenciaTexto("x")], ["cada minuto", "cada 5 minutos", null, null]);
});
