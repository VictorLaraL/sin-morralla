// Pruebas de punta a punta contra el servidor local (`npm run dev`, puerto 8787).
// Uso: npm run e2e
//
// Prepara la máquina agua-01 con un QR y un token de prueba directamente en la base local,
// y luego recorre el flujo real: aviso firmado de pey -> crédito -> ESP32 lo recoge -> confirma.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { avisoDePago, enviarAviso, enviarCuerpoFirmado, leerDevVars } from "./comun.ts";

const BASE = process.env.BASE_URL ?? "http://localhost:8787";
const vars = leerDevVars();
const SECRETO = vars.PEY_WEBHOOK_SECRET;
const QR = "QR-E2E-" + randomBytes(3).toString("hex");
const TOKEN = "token-e2e-" + randomBytes(6).toString("hex");

// Escribe directo en la base local de `wrangler dev`. El SQL va entre comillas dobles (no lleva comillas dobles).
function sql(comando: string) {
  execSync(`npx wrangler d1 execute sin-morralla --local --command "${comando}"`, {
    stdio: "ignore",
    env: { ...process.env, CI: "1" },
  });
}

// Lee filas de la base local (para revisar estados que la API no expone).
// El resultado de `wrangler d1 execute --json` es [{ results: [...] }].
function consulta(comando: string): Array<Record<string, unknown>> {
  const salida = execSync(`npx wrangler d1 execute sin-morralla --local --json --command "${comando}"`, {
    env: { ...process.env, CI: "1" },
  }).toString();
  return JSON.parse(salida)[0].results;
}

const sha256 = (t: string) => createHash("sha256").update(t).digest("hex");
const dispositivo = { Authorization: `Bearer ${TOKEN}` };

test.before(() => {
  sql(
    `UPDATE maquinas SET qr_id='${QR}', qr_monto_centavos=1300, precio_centavos=1300, requiere_boton=0, ` +
      `token_hash='${sha256(TOKEN)}' WHERE id='agua-01'; DELETE FROM creditos WHERE maquina_id='agua-01' AND estado='pendiente'; ` +
      `DELETE FROM contactos WHERE nombre LIKE 'Prueba e2e%'; ` +
      // La demo cobra $0.01; en local su QR es simulado y se vuelve a crear con ese monto.
      `UPDATE maquinas SET precio_centavos=1, qr_id=NULL, qr_string=NULL, qr_monto_centavos=NULL ` +
      `WHERE id='demo' AND (qr_id IS NULL OR qr_id LIKE 'SIMQR%');`,
  );
});

test("rechaza avisos sin firma válida", async () => {
  const r = await fetch(`${BASE}/webhooks/pey`, { method: "POST", body: JSON.stringify(avisoDePago({ montoCentavos: 1300, codiQrId: QR })) });
  assert.equal(r.status, 401);
});

test("el ESP32 sin token válido no recibe nada", async () => {
  const r = await fetch(`${BASE}/device/poll?espera=0`, { headers: { Authorization: "Bearer otro" } });
  assert.equal(r.status, 401);
});

test("sin pagos, la consulta del ESP32 termina en 204", async () => {
  const r = await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo });
  assert.equal(r.status, 204);
});

test("un pago al QR de la máquina se convierte en sus pulsos, una sola vez", async () => {
  const aviso = avisoDePago({ montoCentavos: 1300, codiQrId: QR, concepto: "Garrafón" });
  const r1 = await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, aviso, "msg_e2e_1");
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { ok: true, duplicado: false });

  // pey reintenta el mismo aviso y luego manda otro mensaje del mismo pago: ninguno crea otro crédito.
  const r2 = await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, aviso, "msg_e2e_1");
  assert.deepEqual(await r2.json(), { ok: true, duplicado: true });
  const r3 = await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, aviso, "msg_e2e_2");
  assert.deepEqual(await r3.json(), { ok: true, duplicado: true });

  const poll = await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo });
  assert.equal(poll.status, 200);
  const linea = await poll.text();
  const m = /^CREDITO (c_[0-9a-f]{12}) 13 50 50 0\n$/.exec(linea);
  assert.ok(m, `línea inesperada: ${JSON.stringify(linea)}`);

  const ack = await fetch(`${BASE}/device/ack?id=${m[1]}`, { method: "POST", headers: dispositivo });
  assert.equal(await ack.text(), "OK\n");

  const despues = await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo });
  assert.equal(despues.status, 204, "un crédito entregado no se vuelve a mandar");
});

test("la consulta larga entrega el crédito en cuanto llega el pago", async () => {
  const inicio = Date.now();
  const espera = fetch(`${BASE}/device/poll?espera=10`, { headers: dispositivo });
  await new Promise((ok) => setTimeout(ok, 1500));
  await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 1300, codiQrId: QR }));
  const r = await espera;
  assert.equal(r.status, 200);
  assert.match(await r.text(), /^CREDITO c_[0-9a-f]{12} 13 /);
  assert.ok(Date.now() - inicio < 5000, "debe llegar en segundos, no al final de la espera");
  const id = /CREDITO (\S+)/.exec(await (await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo })).text())?.[1];
  if (id) await fetch(`${BASE}/device/ack?id=${id}`, { method: "POST", headers: dispositivo });
});

test("un pago menor al precio no da servicio", async () => {
  const r = await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 500, codiQrId: QR }));
  assert.equal(r.status, 200);
  const poll = await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo });
  assert.equal(poll.status, 204);
});

test("ignora eventos que no son pagos", async () => {
  const r = await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, { type: "bank.account.updated", codiStatus: "ACTIVE" });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, ignorado: true, motivo: "no es un pago" });
});

// ---------- Correcciones de la revisión RDD de T3 ----------

test("un aviso de pago incompleto se ignora pero dice por qué", async () => {
  const r = await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, { type: "codi.qr.payment_received", amount: 13, codiQrId: QR });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, ignorado: true, motivo: "pago incompleto" });
});

test("un aviso firmado que no es JSON da 400 y uno enorme da 413", async () => {
  assert.equal((await enviarCuerpoFirmado(`${BASE}/webhooks/pey`, SECRETO, "no soy json")).status, 400);
  assert.equal((await enviarCuerpoFirmado(`${BASE}/webhooks/pey`, SECRETO, "x".repeat(70_000))).status, 413);
});

test("si el primer aviso de un pago no tenía máquina, otro aviso del mismo pago no crea crédito", async () => {
  const transactionId = "SIMTX-SINQR-" + randomBytes(4).toString("hex");
  const r1 = await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 1300, codiQrId: "QR-AJENO", transactionId }));
  assert.deepEqual(await r1.json(), { ok: true, duplicado: false });
  const r2 = await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 1300, codiQrId: QR, transactionId }));
  assert.deepEqual(await r2.json(), { ok: true, duplicado: true });
  assert.equal((await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo })).status, 204, "no debe dar servicio");
});

test("si falta el QR, el pago se ubica por la máquina guardada en la metadata", async () => {
  // Clave de rastreo única, como la de un pago real: la base local guarda los pagos de corridas anteriores y un pago
  // con la misma clave, QR y monto cuenta como repetido (src/worker/db.ts).
  const clave = "SIM" + randomBytes(6).toString("hex").toUpperCase();
  const aviso = { ...avisoDePago({ montoCentavos: 1300, codiQrId: "QR-ANTERIOR" }), metadata: { trackingKey: clave, externalMetadata: { maquina: "agua-01" } } };
  await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, aviso);
  const linea = await (await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo })).text();
  const m = /^CREDITO (c_[0-9a-f]{12}) 13 /.exec(linea);
  assert.ok(m, `línea inesperada: ${JSON.stringify(linea)}`);
  await fetch(`${BASE}/device/ack?id=${m[1]}`, { method: "POST", headers: dispositivo });
});

test("una máquina no puede confirmar créditos de otra y confirmar dos veces no falla", async () => {
  const otro = "token-e2e-otra-" + randomBytes(6).toString("hex");
  sql(`INSERT INTO maquinas (id, nombre, virtual, precio_centavos, token_hash, creado_en) VALUES ('agua-e2e', 'Otra', 0, 1300, '${sha256(otro)}', '2026-01-01T00:00:00.000Z')`);
  try {
    await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 1300, codiQrId: QR }));
    const id = /CREDITO (\S+)/.exec(await (await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo })).text())?.[1];
    assert.ok(id);
    const ajena = await fetch(`${BASE}/device/ack?id=${id}`, { method: "POST", headers: { Authorization: `Bearer ${otro}` } });
    assert.equal(ajena.status, 404);
    assert.equal(await ajena.text(), "CREDITO DESCONOCIDO\n");
    const sigue = await (await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo })).text();
    assert.match(sigue, new RegExp(`^CREDITO ${id} `), "el crédito sigue pendiente para su máquina");
    for (let i = 0; i < 2; i++) {
      const confirmacion: Response = await fetch(`${BASE}/device/ack?id=${id}`, { method: "POST", headers: dispositivo });
      assert.equal(await confirmacion.text(), "OK\n");
    }
  } finally {
    sql(`DELETE FROM maquinas WHERE id='agua-e2e'`);
  }
});

// ---------- T4: demo en vivo, portal, contacto y cron ----------

const PORTAL = { Authorization: `Bearer ${vars.PORTAL_TOKEN}`, "content-type": "application/json" };
// Respuestas JSON de la API: en las pruebas se leen sin tipar.
const leer = async (r: Response): Promise<any> => r.json();
const limite = (ms: number) => new Promise((_, mal) => setTimeout(() => mal(new Error(`sin respuesta en ${ms} ms`)), ms));

test("la demo pública ofrece su QR en modo simulación", async () => {
  const r = await fetch(`${BASE}/api/demo`);
  assert.equal(r.status, 200);
  const d = await leer(r);
  assert.equal(d.simulacion, true);
  assert.equal(d.montoCentavos, 1, "la demo cobra un centavo");
  assert.ok(d.qrString, "la demo debe tener QR");
});

test("un pago a la demo llega en vivo a la landing por WebSocket", async () => {
  const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/demo/en-vivo`);
  await new Promise((ok, mal) => {
    ws.addEventListener("open", () => ok(null));
    ws.addEventListener("error", () => mal(new Error("no abrió el WebSocket")));
  });
  const evento = new Promise<Record<string, unknown>>((ok) => {
    ws.addEventListener("message", (m) => ok(JSON.parse(String(m.data))));
  });
  const antes = await leer(await fetch(`${BASE}/api/demo`));
  const r = await fetch(`${BASE}/api/demo/simular`, { method: "POST" });
  assert.equal(r.status, 200);
  const e = (await Promise.race([evento, limite(5000)])) as Record<string, unknown>;
  assert.equal(e.tipo, "pago");
  assert.equal(e.montoCentavos, antes.montoCentavos);
  ws.close();
  const despues = await leer(await fetch(`${BASE}/api/demo`));
  assert.equal(despues.pagosHoy, antes.pagosHoy + 1);
});

test("el portal exige su clave", async () => {
  assert.equal((await fetch(`${BASE}/api/portal/resumen`)).status, 401);
  assert.equal((await fetch(`${BASE}/api/portal/resumen`, { headers: { Authorization: "Bearer otra" } })).status, 401);
  const r = await fetch(`${BASE}/api/portal/resumen`, { headers: PORTAL });
  assert.equal(r.status, 200);
  const d = await leer(r);
  assert.deepEqual(d.maquinas.map((m: { id: string }) => m.id).sort(), ["agua-01", "demo"]);
});

test("el portal valida la configuración de la máquina", async () => {
  const malo = await fetch(`${BASE}/api/portal/maquinas/agua-01`, {
    method: "PUT",
    headers: PORTAL,
    body: JSON.stringify({ nombre: "Despachador", ubicacion: "", precioCentavos: 1300, valorPulsoCentavos: 100, pulsoMs: 5, pausaMs: 50, maxPulsos: 50, requiereBoton: false }),
  });
  assert.equal(malo.status, 400);
  assert.match((await leer(malo)).error, /ancho del pulso/);
  const bueno = await fetch(`${BASE}/api/portal/maquinas/agua-01`, {
    method: "PUT",
    headers: PORTAL,
    body: JSON.stringify({ nombre: "Despachador de agua", ubicacion: "Banco de pruebas", precioCentavos: 1300, valorPulsoCentavos: 100, pulsoMs: 50, pausaMs: 50, maxPulsos: 50, requiereBoton: false }),
  });
  assert.equal(bueno.status, 200);
});

test("el portal genera el token del módulo y manda un pulso de prueba", async () => {
  const t = await fetch(`${BASE}/api/portal/maquinas/agua-01/token`, { method: "POST", headers: PORTAL });
  assert.equal(t.status, 200);
  const { token } = await leer(t);
  assert.match(token, /^[A-Za-z0-9_-]{32}$/);
  const nuevo = { Authorization: `Bearer ${token}` };
  assert.equal((await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo })).status, 401, "el token anterior deja de servir");

  const p = await fetch(`${BASE}/api/portal/maquinas/agua-01/prueba`, { method: "POST", headers: PORTAL, body: JSON.stringify({ pulsos: 2 }) });
  assert.equal(p.status, 201);
  const poll = await fetch(`${BASE}/device/poll?espera=0`, { headers: nuevo });
  const m = /^CREDITO (c_[0-9a-f]{12}) 2 50 50 0\n$/.exec(await poll.text());
  assert.ok(m);
  await fetch(`${BASE}/device/ack?id=${m[1]}`, { method: "POST", headers: nuevo });
});

test("un pago que la máquina no recoge vence y aparece por atender", async () => {
  const transactionId = "SIMTX-VENCE-" + randomBytes(4).toString("hex");
  await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 1300, codiQrId: QR, transactionId }));
  const id = String(consulta(`SELECT id FROM creditos WHERE transaction_id='${transactionId}'`)[0]?.id);
  sql(`UPDATE creditos SET creado_en='2020-01-01T00:00:00.000Z' WHERE id='${id}'`);
  const cron = await fetch(`${BASE}/__scheduled?cron=*+*+*+*+*`);
  assert.equal(cron.status, 200);
  const d = await leer(await fetch(`${BASE}/api/portal/resumen`, { headers: PORTAL }));
  const vencido = d.porAtender.find((c: { id: string }) => c.id === id);
  assert.equal(vencido?.estado, "vencido");

  const dev = await fetch(`${BASE}/api/portal/creditos/${id}/devuelto`, { method: "POST", headers: PORTAL });
  assert.equal(dev.status, 200);
  const d2 = await leer(await fetch(`${BASE}/api/portal/resumen`, { headers: PORTAL }));
  assert.equal(d2.porAtender.some((c: { id: string }) => c.id === id), false);
});

test("el formulario de contacto guarda interesados e ignora bots", async () => {
  const ok = await fetch(`${BASE}/api/contacto`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ nombre: "Prueba e2e", telefono: "5512345678", mensaje: "Tengo una purificadora" }),
  });
  assert.equal(ok.status, 200);
  const malo = await fetch(`${BASE}/api/contacto`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nombre: "" }) });
  assert.equal(malo.status, 400);
  const bot = await fetch(`${BASE}/api/contacto`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ nombre: "Bot", telefono: "1", sitio: "http://spam" }),
  });
  assert.equal(bot.status, 200, "al bot se le responde igual, pero no se guarda");
  const lista = await leer(await fetch(`${BASE}/api/portal/contactos`, { headers: PORTAL }));
  assert.ok(lista.some((c: { nombre: string }) => c.nombre === "Prueba e2e"));
  assert.equal(lista.some((c: { nombre: string }) => c.nombre === "Bot"), false);
});

// ---------- Correcciones de la revisión RDD de T4 ----------

async function tokenNuevo() {
  const t = await leer(await fetch(`${BASE}/api/portal/maquinas/agua-01/token`, { method: "POST", headers: PORTAL }));
  return { Authorization: `Bearer ${t.token}` };
}

function abreWebSocket(url: string) {
  return new Promise<boolean>((ok) => {
    const ws = new WebSocket(url);
    ws.addEventListener("open", () => {
      ws.close();
      ok(true);
    });
    ws.addEventListener("error", () => ok(false));
  });
}

test("el WebSocket del portal pide un boleto de corta vida, no la clave maestra", async () => {
  const ws = BASE.replace(/^http/, "ws");
  assert.equal(await abreWebSocket(`${ws}/api/portal/en-vivo?token=${encodeURIComponent(vars.PORTAL_TOKEN)}`), false);
  assert.equal((await fetch(`${BASE}/api/portal/boleto`, { method: "POST" })).status, 401);
  const { boleto } = await leer(await fetch(`${BASE}/api/portal/boleto`, { method: "POST", headers: PORTAL }));
  assert.equal(await abreWebSocket(`${ws}/api/portal/en-vivo?boleto=${encodeURIComponent(boleto)}`), true);
});

test("un cuerpo JSON que no es objeto da 400, no 500", async () => {
  const put = await fetch(`${BASE}/api/portal/maquinas/agua-01`, { method: "PUT", headers: PORTAL, body: "null" });
  assert.equal(put.status, 400);
  const contacto = await fetch(`${BASE}/api/contacto`, { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
  assert.equal(contacto.status, 400);
});

test("el pulso de prueba exige un número de pulsos válido", async () => {
  const cuerpos = ["", "{malo", "null", '{"pulsos":true}', '{"pulsos":[2]}', '{"pulsos":0}', '{"pulsos":21}'];
  for (const cuerpo of cuerpos) {
    const r = await fetch(`${BASE}/api/portal/maquinas/agua-01/prueba`, { method: "POST", headers: PORTAL, body: cuerpo });
    assert.equal(r.status, 400, `con ${cuerpo}`);
  }
});

test("un pulso de prueba vencido no aparece como pago por devolver", async () => {
  const p = await leer(await fetch(`${BASE}/api/portal/maquinas/agua-01/prueba`, { method: "POST", headers: PORTAL, body: '{"pulsos":1}' }));
  sql(`UPDATE creditos SET creado_en='2020-01-01T00:00:00.000Z' WHERE id='${p.id}'`);
  await fetch(`${BASE}/__scheduled?cron=*+*+*+*+*`);
  const d = await leer(await fetch(`${BASE}/api/portal/resumen`, { headers: PORTAL }));
  assert.equal(d.porAtender.some((c: { id: string }) => c.id === p.id), false);
  assert.equal((await fetch(`${BASE}/api/portal/creditos/${p.id}/devuelto`, { method: "POST", headers: PORTAL })).status, 404);
});

test("si la máquina entrega un crédito ya devuelto, el ACK se acepta y queda anotado", async () => {
  const modulo = await tokenNuevo();
  await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 1300, codiQrId: QR }));
  const id = /CREDITO (\S+)/.exec(await (await fetch(`${BASE}/device/poll?espera=0`, { headers: modulo })).text())?.[1];
  assert.ok(id);
  sql(`UPDATE creditos SET creado_en='2020-01-01T00:00:00.000Z' WHERE id='${id}'`);
  await fetch(`${BASE}/__scheduled?cron=*+*+*+*+*`);
  assert.equal((await fetch(`${BASE}/api/portal/creditos/${id}/devuelto`, { method: "POST", headers: PORTAL })).status, 200);
  const ack = await fetch(`${BASE}/device/ack?id=${id}`, { method: "POST", headers: modulo });
  assert.equal(ack.status, 200);
  assert.equal(await ack.text(), "OK\n");
  const [fila] = consulta(`SELECT estado, nota FROM creditos WHERE id='${id}'`);
  assert.equal(fila.estado, "devuelto");
  assert.match(String(fila.nota), /entregó después/);
});

test("después de consultar, el portal ve la máquina en línea", async () => {
  const modulo = await tokenNuevo();
  sql(`UPDATE maquinas SET ultima_conexion=NULL WHERE id='agua-01'`);
  assert.equal((await fetch(`${BASE}/device/poll?espera=0`, { headers: modulo })).status, 204);
  const d = await leer(await fetch(`${BASE}/api/portal/resumen`, { headers: PORTAL }));
  assert.equal(d.maquinas.find((m: { id: string }) => m.id === "agua-01")?.enLinea, true);
});

test("el formulario de contacto limita envíos repetidos y cuerpos enormes", async () => {
  const enviar = () =>
    fetch(`${BASE}/api/contacto`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nombre: "Prueba e2e límite", telefono: "5512345678" }),
    });
  const estados: number[] = [];
  for (let i = 0; i < 6; i++) estados.push((await enviar()).status);
  assert.ok(estados.includes(429), `estados: ${estados.join(", ")}`);
  const enorme = await fetch(`${BASE}/api/contacto`, { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(10_000) });
  assert.equal(enorme.status, 413);
});

// ---------- Correcciones de la revisión RDD de la corrección de T4 ----------

test("el ACK de un crédito sin servicio (nunca se mandó) da 404", async () => {
  const modulo = await tokenNuevo();
  const transactionId = "SIMTX-MENOS-" + randomBytes(4).toString("hex");
  await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 500, codiQrId: QR, transactionId }));
  const [fila] = consulta(`SELECT id, estado FROM creditos WHERE transaction_id='${transactionId}'`);
  assert.equal(fila.estado, "sin-servicio");
  const ack = await fetch(`${BASE}/device/ack?id=${fila.id}`, { method: "POST", headers: modulo });
  assert.equal(ack.status, 404);
});

// ---------- T7: entregas interrumpidas (corte de luz a media entrega) ----------

test("si el módulo avisa que la entrega se interrumpió, el pago queda por atender", async () => {
  const modulo = await tokenNuevo();
  const transactionId = "SIMTX-CORTE-" + randomBytes(4).toString("hex");
  await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 1300, codiQrId: QR, transactionId }));
  const id = /CREDITO (\S+)/.exec(await (await fetch(`${BASE}/device/poll?espera=0`, { headers: modulo })).text())?.[1];
  assert.ok(id);
  const ack = await fetch(`${BASE}/device/ack?id=${id}&parcial=1`, { method: "POST", headers: modulo });
  assert.equal(await ack.text(), "OK\n");
  assert.equal((await fetch(`${BASE}/device/poll?espera=0`, { headers: modulo })).status, 204, "no se vuelve a mandar");
  const d = await leer(await fetch(`${BASE}/api/portal/resumen`, { headers: PORTAL }));
  const fila = d.porAtender.find((c: { id: string }) => c.id === id);
  assert.equal(fila?.estado, "entregado");
  assert.equal(fila?.interrumpido, 1);
  assert.equal((await fetch(`${BASE}/api/portal/creditos/${id}/devuelto`, { method: "POST", headers: PORTAL })).status, 200);
});

// ---------- Correcciones de la revisión RDD del firmware ----------

test("una entrega interrumpida se puede cerrar como atendida sin registrar una devolución", async () => {
  const modulo = await tokenNuevo();
  await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 1300, codiQrId: QR }));
  const id = /CREDITO (\S+)/.exec(await (await fetch(`${BASE}/device/poll?espera=0`, { headers: modulo })).text())?.[1];
  assert.ok(id);
  await fetch(`${BASE}/device/ack?id=${id}&parcial=1`, { method: "POST", headers: modulo });
  const r = await fetch(`${BASE}/api/portal/creditos/${id}/atendido`, { method: "POST", headers: PORTAL });
  assert.equal(r.status, 200);
  const d = await leer(await fetch(`${BASE}/api/portal/resumen`, { headers: PORTAL }));
  assert.equal(d.porAtender.some((c: { id: string }) => c.id === id), false);
  const [fila] = consulta(`SELECT estado FROM creditos WHERE id='${id}'`);
  assert.equal(fila.estado, "entregado", "no se registra una devolución que no ocurrió");
  assert.equal((await fetch(`${BASE}/api/portal/creditos/${id}/atendido`, { method: "POST", headers: PORTAL })).status, 404, "solo una vez");
});

test("solo las entregas interrumpidas se cierran como atendidas", async () => {
  const transactionId = "SIMTX-MENOS2-" + randomBytes(4).toString("hex");
  await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 500, codiQrId: QR, transactionId }));
  const [fila] = consulta(`SELECT id FROM creditos WHERE transaction_id='${transactionId}'`);
  assert.equal((await fetch(`${BASE}/api/portal/creditos/${fila.id}/atendido`, { method: "POST", headers: PORTAL })).status, 404);
});

test("un ACK tardío de un crédito ya vencido lo pasa a entregado y sale de por atender", async () => {
  const modulo = await tokenNuevo();
  const transactionId = "SIMTX-TARDE-" + randomBytes(4).toString("hex");
  await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 1300, codiQrId: QR, transactionId }));
  const id = String(consulta(`SELECT id FROM creditos WHERE transaction_id='${transactionId}'`)[0]?.id);
  sql(`UPDATE creditos SET creado_en='2020-01-01T00:00:00.000Z' WHERE id='${id}'`);
  await fetch(`${BASE}/__scheduled?cron=*+*+*+*+*`);
  assert.equal(consulta(`SELECT estado FROM creditos WHERE id='${id}'`)[0].estado, "vencido");
  const ack = await fetch(`${BASE}/device/ack?id=${id}`, { method: "POST", headers: modulo });
  assert.equal(await ack.text(), "OK\n");
  assert.equal(consulta(`SELECT estado FROM creditos WHERE id='${id}'`)[0].estado, "entregado");
  const d = await leer(await fetch(`${BASE}/api/portal/resumen`, { headers: PORTAL }));
  assert.equal(d.porAtender.some((c: { id: string }) => c.id === id), false);
});

test("un pago de un centavo a la demo cuenta como servido y no queda por atender", async () => {
  assert.equal((await fetch(`${BASE}/api/demo/simular`, { method: "POST" })).status, 200);
  const [credito] = consulta(`SELECT id, estado, pulsos, nota FROM creditos WHERE maquina_id='demo' ORDER BY creado_en DESC LIMIT 1`);
  assert.equal(credito.estado, "entregado");
  assert.equal(credito.pulsos, 1);
  assert.equal(credito.nota, null);
  const d = await leer(await fetch(`${BASE}/api/portal/resumen`, { headers: PORTAL }));
  assert.equal(d.porAtender.some((c: { id: string }) => c.id === credito.id), false);
});

// ---------- Modo jurado: solo lectura ----------

const JURADO = { Authorization: `Bearer ${vars.JURADO_TOKEN}`, "content-type": "application/json" };

test("el jurado ve el resumen en solo lectura y con las claves de rastreo enmascaradas", async () => {
  await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 1300, codiQrId: QR }));
  const r = await fetch(`${BASE}/api/portal/resumen`, { headers: JURADO });
  assert.equal(r.status, 200);
  const d = await leer(r);
  assert.equal(d.rol, "jurado");
  assert.ok(d.pagosRecientes.length > 0);
  for (const p of [...d.pagosRecientes, ...d.porAtender]) {
    if (p.clave_rastreo !== null) assert.match(p.clave_rastreo, /^••••.{0,4}$/, `clave sin enmascarar: ${p.clave_rastreo}`);
  }
  const dueno = await leer(await fetch(`${BASE}/api/portal/resumen`, { headers: PORTAL }));
  assert.equal(dueno.rol, "dueño");
  assert.ok(dueno.pagosRecientes.some((p: { clave_rastreo: string | null }) => p.clave_rastreo?.startsWith("SIM")), "el dueño ve la clave completa");
});

test("el jurado no puede cambiar nada ni ver a los interesados", async () => {
  const config = JSON.stringify({ nombre: "Despachador de agua", ubicacion: "", precioCentavos: 1300, valorPulsoCentavos: 100, pulsoMs: 50, pausaMs: 50, maxPulsos: 50, requiereBoton: false });
  const intentos: Array<[string, string, string?]> = [
    ["PUT", "/api/portal/maquinas/agua-01", config],
    ["POST", "/api/portal/maquinas/agua-01/qr"],
    ["POST", "/api/portal/maquinas/agua-01/token"],
    ["POST", "/api/portal/maquinas/agua-01/prueba", '{"pulsos":1}'],
    ["POST", "/api/portal/creditos/c_000000000000/devuelto"],
    ["POST", "/api/portal/creditos/c_000000000000/atendido"],
    ["GET", "/api/portal/contactos"],
  ];
  for (const [metodo, ruta, cuerpo] of intentos) {
    const r = await fetch(`${BASE}${ruta}`, { method: metodo, headers: JURADO, body: cuerpo });
    assert.equal(r.status, 403, `${metodo} ${ruta}`);
  }
});

test("el jurado también recibe el portal en vivo", async () => {
  const r = await fetch(`${BASE}/api/portal/boleto`, { method: "POST", headers: JURADO });
  assert.equal(r.status, 200);
  const { boleto } = await leer(r);
  assert.equal(await abreWebSocket(`${BASE.replace(/^http/, "ws")}/api/portal/en-vivo?boleto=${encodeURIComponent(boleto)}`), true);
});

// ---------- Paginación de 5 en 5 (lo más reciente primero) ----------

test("los últimos pagos se ven de 5 en 5, del más reciente al más antiguo", async () => {
  for (let i = 0; i < 6; i++) await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 1300 + i, codiQrId: QR }));
  const p1 = await leer(await fetch(`${BASE}/api/portal/resumen?pagos=1`, { headers: PORTAL }));
  const p2 = await leer(await fetch(`${BASE}/api/portal/resumen?pagos=2`, { headers: PORTAL }));
  assert.equal(p1.pagosRecientes.length, 5);
  assert.equal(p1.pagosPaginacion.pagina, 1);
  assert.ok(p1.pagosPaginacion.total >= 6);
  assert.equal(p1.pagosPaginacion.paginas, Math.ceil(p1.pagosPaginacion.total / 5));
  assert.equal(p1.pagosRecientes[0].monto_centavos, 1305, "el más reciente va primero");
  const fechas = p1.pagosRecientes.map((p: { fecha_pago: string }) => p.fecha_pago);
  assert.deepEqual([...fechas].sort().reverse(), fechas, "ordenados del más reciente al más antiguo");
  assert.equal(p2.pagosPaginacion.pagina, 2);
  assert.ok(p2.pagosRecientes[0].fecha_pago <= p1.pagosRecientes[4].fecha_pago);
  const ids = new Set([...p1.pagosRecientes, ...p2.pagosRecientes].map((p: { transaction_id: string }) => p.transaction_id));
  assert.equal(ids.size, p1.pagosRecientes.length + p2.pagosRecientes.length, "sin repetidos entre páginas");
});

test("los pagos por atender se ven de 5 en 5, del más reciente al más antiguo", async () => {
  for (let i = 0; i < 6; i++) await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 500 + i, codiQrId: QR }));
  const a1 = await leer(await fetch(`${BASE}/api/portal/resumen?atender=1`, { headers: PORTAL }));
  const a2 = await leer(await fetch(`${BASE}/api/portal/resumen?atender=2`, { headers: PORTAL }));
  assert.equal(a1.porAtender.length, 5);
  assert.equal(a1.porAtender[0].monto_centavos, 505, "el más reciente va primero");
  assert.ok(a1.porAtenderPaginacion.total >= 6);
  assert.equal(a2.porAtenderPaginacion.pagina, 2);
  const ids = new Set([...a1.porAtender, ...a2.porAtender].map((c: { id: string }) => c.id));
  assert.equal(ids.size, a1.porAtender.length + a2.porAtender.length, "sin repetidos entre páginas");
});

test("una página inválida en el resumen se toma como la primera", async () => {
  const d = await leer(await fetch(`${BASE}/api/portal/resumen?pagos=abc&atender=-3`, { headers: PORTAL }));
  assert.equal(d.pagosPaginacion.pagina, 1);
  assert.equal(d.porAtenderPaginacion.pagina, 1);
  assert.ok(d.pagosRecientes.length <= 5 && d.porAtender.length <= 5);
});

// ---------- Conciliación con pey ----------

// QR propio para estas pruebas: así el cuadre solo ve sus pagos y no los avisos sueltos de las pruebas anteriores.
const QR_CUADRE = "QR-CUADRE-" + randomBytes(3).toString("hex");

/** Apunta un cobro en el libro simulado de pey sin mandar su aviso: un aviso que se perdió. */
function cobroSinAviso(o: { montoCentavos?: number; haceSeg: number; claveRastreo?: string | null }) {
  const transactionId = "SIMTX-PERDIDO-" + randomBytes(4).toString("hex");
  const clave = o.claveRastreo === undefined ? "SIMRK" + randomBytes(4).toString("hex") : o.claveRastreo;
  const fecha = Math.floor(Date.now() / 1000) - o.haceSeg;
  sql(
    `INSERT INTO pey_simulado (transaction_id, codi_qr_id, monto_centavos, concepto, clave_rastreo, fecha_seg, maquina_id) ` +
      `VALUES ('${transactionId}', '${QR_CUADRE}', ${o.montoCentavos ?? 1300}, 'Garrafón', ${clave === null ? "NULL" : `'${clave}'`}, ${fecha}, 'agua-01')`,
  );
  return { transactionId, clave };
}

type CuadreMaquinaE2e = {
  maquinaId: string;
  confiable: boolean;
  faltanEnSinMorralla: Array<{ transactionId: string; claveRastreo: string | null; noRecuperable: string | null }>;
  faltanEnPey: Array<{ transactionId: string; claveRastreo: string | null }>;
  mismaClaveOtroId: Array<{ peyId: string; registradoId: string }>;
};

async function cuadreDe(maquinaId: string, encabezados: Record<string, string> = PORTAL): Promise<CuadreMaquinaE2e> {
  const d = await leer(await fetch(`${BASE}/api/portal/cuadre`, { headers: encabezados }));
  assert.equal(d.disponible, true);
  const m = d.maquinas.find((x: { maquinaId: string }) => x.maquinaId === maquinaId);
  assert.ok(m, `sin cuadre para ${maquinaId}`);
  return m;
}

const recuperar = async () => leer(await fetch(`${BASE}/api/portal/cuadre/recuperar`, { method: "POST", headers: PORTAL }));

/** Recoge y confirma el crédito pendiente de agua-01, si hay, para que no estorbe a la siguiente prueba. */
async function recogerPendiente() {
  const id = /CREDITO (\S+)/.exec(await (await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo })).text())?.[1];
  if (id) await fetch(`${BASE}/device/ack?id=${id}`, { method: "POST", headers: dispositivo });
}

test("un pago cuyo aviso no llegó se recupera de pey y la máquina lo sirve si es reciente", async () => {
  sql(
    `UPDATE maquinas SET token_hash='${sha256(TOKEN)}', qr_id='${QR_CUADRE}', precio_centavos=1300, requiere_boton=0 WHERE id='agua-01'; ` +
      `DELETE FROM creditos WHERE maquina_id='agua-01' AND estado='pendiente'`,
  );
  const { transactionId } = cobroSinAviso({ haceSeg: 60 });

  const antes = await cuadreDe("agua-01");
  assert.deepEqual(
    antes.faltanEnSinMorralla.filter((t) => t.transactionId === transactionId).map((t) => t.noRecuperable),
    [null],
    "el cuadre lo muestra como faltante",
  );

  const r = await recuperar();
  assert.equal(r.ok, true);
  assert.ok(r.recuperados >= 1);
  const [pago] = consulta(`SELECT recuperado, webhook_id FROM pagos WHERE transaction_id='${transactionId}'`);
  assert.deepEqual([pago?.recuperado, pago?.webhook_id], [1, `recuperado:${transactionId}`]);

  const poll = await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo });
  const m = /^CREDITO (c_[0-9a-f]{12}) 13 50 50 0\n$/.exec(await poll.text());
  assert.ok(m, "la máquina recibe sus pulsos");
  await fetch(`${BASE}/device/ack?id=${m[1]}`, { method: "POST", headers: dispositivo });

  // Si el aviso llega después, no se registra ni se sirve otra vez.
  const tarde = await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 1300, codiQrId: QR_CUADRE, transactionId }));
  assert.deepEqual(await tarde.json(), { ok: true, duplicado: true });
  assert.equal((await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo })).status, 204);

  const despues = await cuadreDe("agua-01");
  assert.equal(despues.faltanEnSinMorralla.some((t) => t.transactionId === transactionId), false);
  assert.equal((await recuperar()).recuperados, 0, "repetir la recuperación no duplica nada");
});

test("un pago recuperado tarde queda por atender y la máquina no lo sirve", async () => {
  const { transactionId } = cobroSinAviso({ haceSeg: 10 * 60 });
  await recuperar();
  const [credito] = consulta(`SELECT estado, nota FROM creditos WHERE transaction_id='${transactionId}'`);
  assert.equal(credito?.estado, "vencido");
  assert.match(String(credito?.nota), /^Recuperado de pey 10 min después del pago/);
  assert.equal((await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo })).status, 204, "no se manda a la máquina");
});

test("un pago dentro del tiempo de gracia no se recupera: su aviso todavía puede llegar", async () => {
  const { transactionId } = cobroSinAviso({ haceSeg: 5 });
  await recuperar();
  assert.equal(consulta(`SELECT 1 AS hay FROM pagos WHERE transaction_id='${transactionId}'`).length, 0);
  const c = await cuadreDe("agua-01");
  assert.deepEqual(c.faltanEnSinMorralla.filter((t) => t.transactionId === transactionId).map((t) => t.noRecuperable), ["esperando-aviso"]);

  const aviso = await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, avisoDePago({ montoCentavos: 1300, codiQrId: QR_CUADRE, transactionId }));
  assert.deepEqual(await aviso.json(), { ok: true, duplicado: false });
  const [pago] = consulta(`SELECT recuperado FROM pagos WHERE transaction_id='${transactionId}'`);
  assert.equal(pago?.recuperado, 0);
  await recogerPendiente();
});

test("el cron de cada minuto recupera los pagos cuyo aviso no llegó", async () => {
  const { transactionId } = cobroSinAviso({ haceSeg: 90 });
  assert.equal((await fetch(`${BASE}/__scheduled?cron=*+*+*+*+*`)).status, 200);
  const [pago] = consulta(`SELECT recuperado FROM pagos WHERE transaction_id='${transactionId}'`);
  assert.equal(pago?.recuperado, 1);
  const poll = await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo });
  const m = /^CREDITO (c_[0-9a-f]{12}) 13 /.exec(await poll.text());
  assert.ok(m);
  await fetch(`${BASE}/device/ack?id=${m[1]}`, { method: "POST", headers: dispositivo });
});

test("si pey da otro identificador para un pago con la misma clave de rastreo, no se recupera nada y el cuadre lo señala", async () => {
  const clave = "SIMRK-MISMA-" + randomBytes(3).toString("hex");
  const aviso = avisoDePago({ montoCentavos: 1300, codiQrId: QR_CUADRE });
  aviso.metadata.trackingKey = clave;
  await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, aviso);
  const otroId = cobroSinAviso({ haceSeg: 60, claveRastreo: clave });
  const perdido = cobroSinAviso({ haceSeg: 60 });
  try {
    const r = await recuperar();
    assert.ok(r.omitidas >= 1);
    assert.equal(consulta(`SELECT 1 AS hay FROM pagos WHERE transaction_id IN ('${otroId.transactionId}', '${perdido.transactionId}')`).length, 0);
    const c = await cuadreDe("agua-01");
    assert.equal(c.confiable, false);
    assert.ok(c.mismaClaveOtroId.some((x) => x.peyId === otroId.transactionId && x.registradoId === aviso.transactionId));
  } finally {
    sql(`DELETE FROM pey_simulado WHERE transaction_id IN ('${otroId.transactionId}', '${perdido.transactionId}')`);
    await recogerPendiente();
  }
});

test("si el aviso llega tarde con otro identificador pero la misma clave de rastreo, no se sirve dos veces", async () => {
  const { transactionId, clave } = cobroSinAviso({ haceSeg: 60 });
  await recuperar();
  const poll = await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo });
  const m = /^CREDITO (c_[0-9a-f]{12}) 13 /.exec(await poll.text());
  assert.ok(m, "el pago recuperado se sirve");
  await fetch(`${BASE}/device/ack?id=${m[1]}`, { method: "POST", headers: dispositivo });

  const aviso = avisoDePago({ montoCentavos: 1300, codiQrId: QR_CUADRE, transactionId: "ID-DEL-AVISO-" + randomBytes(3).toString("hex") });
  aviso.metadata.trackingKey = String(clave);
  const r = await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, aviso);
  assert.deepEqual(await r.json(), { ok: true, duplicado: true });
  assert.equal(consulta(`SELECT 1 AS hay FROM pagos WHERE transaction_id='${aviso.transactionId}'`).length, 0);
  assert.equal((await fetch(`${BASE}/device/poll?espera=0`, { headers: dispositivo })).status, 204, "la máquina no recibe otro crédito");
  assert.ok(consulta(`SELECT 1 AS hay FROM pagos WHERE transaction_id='${transactionId}'`).length === 1);
});

test("un cobro de pey sin clave de rastreo se muestra en el cuadre, pero no se recupera solo", async () => {
  const { transactionId } = cobroSinAviso({ haceSeg: 60, claveRastreo: null });
  try {
    const r = await recuperar();
    assert.equal(r.ok, true);
    assert.equal(consulta(`SELECT 1 AS hay FROM pagos WHERE transaction_id='${transactionId}'`).length, 0);
    const c = await cuadreDe("agua-01");
    assert.deepEqual(c.faltanEnSinMorralla.filter((t) => t.transactionId === transactionId).map((t) => t.noRecuperable), ["sin-clave"]);
  } finally {
    sql(`DELETE FROM pey_simulado WHERE transaction_id='${transactionId}'`);
  }
});

test("la misma clave de rastreo en otro día cuenta como otro pago", async () => {
  const clave = "SIMRK-DIA-" + randomBytes(3).toString("hex");
  const antier = avisoDePago({ montoCentavos: 1300, codiQrId: QR_CUADRE });
  antier.metadata.trackingKey = clave;
  antier.datePaid = Math.floor(Date.now() / 1000) - 3 * 86_400;
  assert.deepEqual(await (await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, antier)).json(), { ok: true, duplicado: false });
  await recogerPendiente();

  const hoy = avisoDePago({ montoCentavos: 1300, codiQrId: QR_CUADRE });
  hoy.metadata.trackingKey = clave;
  assert.deepEqual(await (await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, hoy)).json(), { ok: true, duplicado: false });
  await recogerPendiente();
});

test("una clave de rastreo en blanco no hace pasar por repetido a otro pago", async () => {
  for (let i = 0; i < 2; i++) {
    const aviso = avisoDePago({ montoCentavos: 1300, codiQrId: QR_CUADRE });
    aviso.metadata.trackingKey = "   ";
    assert.deepEqual(await (await enviarAviso(`${BASE}/webhooks/pey`, SECRETO, aviso)).json(), { ok: true, duplicado: false });
    await recogerPendiente();
  }
});

test("el jurado ve el cuadre con las claves enmascaradas, pero no puede recuperar pagos", async () => {
  const sinAviso = cobroSinAviso({ haceSeg: 3 });
  try {
    const c = await cuadreDe("agua-01", JURADO);
    assert.ok(c.faltanEnSinMorralla.length + c.faltanEnPey.length > 0);
    for (const t of [...c.faltanEnSinMorralla, ...c.faltanEnPey]) {
      if (t.claveRastreo !== null) assert.match(t.claveRastreo, /^••••.{0,4}$/, `clave sin enmascarar: ${t.claveRastreo}`);
    }
    assert.equal((await fetch(`${BASE}/api/portal/cuadre/recuperar`, { method: "POST", headers: JURADO })).status, 403);
  } finally {
    sql(`DELETE FROM pey_simulado WHERE transaction_id='${sinAviso.transactionId}'`);
  }
});

test("el pago simulado de la demo también queda en el libro de pey y cuadra", async () => {
  assert.equal((await fetch(`${BASE}/api/demo/simular`, { method: "POST" })).status, 200);
  const [pago] = consulta(`SELECT transaction_id FROM pagos WHERE maquina_id='demo' ORDER BY recibido_en DESC LIMIT 1`);
  const transactionId = String(pago?.transaction_id);
  const c = await cuadreDe("demo");
  assert.equal(c.faltanEnSinMorralla.some((t) => t.transactionId === transactionId), false);
  assert.equal(c.faltanEnPey.some((t) => t.transactionId === transactionId), false);
});
