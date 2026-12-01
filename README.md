<p align="center">
  <img src="docs/marca/banner.png" alt="Sin Morralla — Tu máquina de siempre, ahora sin monedas. Cobra con CoDi." width="100%">
</p>

<p align="center">Un módulo que conecta las máquinas de monedas a CoDi: el pago con QR se convierte en el crédito que darían las monedas.</p>

<p align="center">
  <a href="https://sinmorralla.com"><b>Demo en vivo</b></a> ·
  <a href="https://sinmorralla.com/portal/">Portal del dueño</a> ·
  <a href="#pruébalo">Pruébalo</a> ·
  <a href="#cómo-funciona-por-dentro">Diagrama</a> ·
  <a href="firmware/README.md">Firmware</a> ·
  <a href="docs/marca/README.md">Marca</a> ·
  Hackatón México 2026
</p>

| Estado | |
|---|---|
| Software | Desplegado en Cloudflare (Worker, D1, Durable Object y cron). 69 pruebas unitarias, 49 de punta a punta y 8 de la lógica del firmware en verde |
| Pagos CoDi | QR fijo creado con el API de pey y probado con dos pagos reales al mismo QR (23 de noviembre de 2026) |
| Demo pública | **Funcionando con pagos reales.** El 24 de noviembre de 2026 su QR de $0.01, creado con el API de pey, se pagó dos veces y el garrafón se llenó en vivo |
| Hardware | **En desarrollo.** El módulo se está construyendo y probando en laboratorio con un monedero real. Su firmware ya existe: la lógica de entrega se prueba en la PC y el protocolo con el simulador |

---

## Qué es

En México hay miles de **despachadores de agua purificada** en las colonias y casi todos funcionan **solo con
monedas**. Cada vez menos gente trae morralla: el cliente que no trae monedas se va, y el dueño pierde la venta.
Cambiar la máquina por una con terminal es caro, y las terminales cobran comisión por cada venta.

**Sin Morralla** es un módulo pequeño que se conecta al monedero que la máquina ya tiene. En la máquina se pega una
**calcomanía con un QR CoDi fijo** que ya trae el precio. El cliente:

1. Abre la app de su banco, entra a CoDi y escanea la calcomanía.
2. Revisa el nombre del dueño y el monto, y paga.
3. En segundos **la máquina sirve**: para su tarjeta, el pago con QR es igual que si alguien hubiera metido las
   monedas.

La máquina no se modifica, las monedas siguen funcionando y, si un día se quita el módulo, todo queda como estaba.

**Para el dueño** hay un portal con las ventas CoDi del día en vivo, el estado de cada máquina (en línea o no), la
configuración del precio y de los pulsos, la calcomanía lista para imprimir, una lista de **pagos por atender** (los
que la máquina no pudo servir, para devolverlos desde su banco si el cliente lo pide) y el **cuadre del día con pey**:
lo que pey cobró en el QR de cada máquina contra lo que registró Sin Morralla.

**Reglas de cobro pensadas para la calle.** CoDi no da cambio: el QR trae el precio exacto y lo que se pague de más
nunca se devuelve en monedas. Así nadie puede vaciar el cambio de la máquina pagando con CoDi. Un pago se sirve **una
sola vez**, aunque pey repita el aviso o el módulo se reinicie a media entrega, y ningún pago se pierde: si no se
sirvió, aparece en el portal, y **si el aviso de pey nunca llega, Sin Morralla lo recupera consultando a pey** cada
minuto.

**Por qué CoDi y pey.** CoDi no tiene comisión para el cliente, todos los bancos lo tienen en su app y el dinero llega
por SPEI con su clave de rastreo. Con el API de pey creamos un QR fijo por máquina (`POST /codi/qr` con
`expiration: 0`) y recibimos cada pago por webhook. El 23 de noviembre comprobamos que **un mismo QR fijo acepta
varios pagos**, que era la hipótesis que hacía posible poner una calcomanía en lugar de una pantalla.

**La demo** de la landing es una máquina virtual con su propio QR real de **un centavo**: quien paga desde su banco ve cómo se
llena un garrafón en la página, en vivo, con el mismo camino que usaría una máquina real.

## Un cobro real

El 23 de noviembre de 2026 creamos con el API de pey un **QR fijo de $0.01 sin vencimiento** y lo pagamos **dos veces**
desde una app bancaria. Las dos operaciones se aceptaron (comisión $0.00, el banco mostró el nombre del beneficiario) y
el portal de pey registró **dos transacciones exitosas** de tipo `API_CODI_QR` para el mismo QR:

| Transacción en pey | Monto |
|---|---|
| `01M85BYRNG6FAVQ1ASPHTRJ2M7` | $0.01 |
| `01M85C200V0W5583JZB5WSC8S6` | $0.01 |

**Ya en producción (24 de noviembre de 2026).** Desde el portal de Sin Morralla se creó con el API de pey el QR de la
demo ($0.01) y se pagó dos veces desde una app bancaria. Los registros del Worker en Cloudflare muestran, para cada
pago, el aviso de pey con firma válida, el pago registrado una sola vez para la máquina demo con 1 pulso y estado
*entregado*, y la landing llenó el garrafón en vivo. No hubo errores ni avisos rechazados.

## Uso del API de pey

| Endpoint o evento | Qué hace en Sin Morralla | Archivo |
|---|---|---|
| `POST /codi/qr` | Crea el QR fijo de cada máquina: con el precio exacto o con monto 0 si la máquina tiene varios llenados; `expiration: 0` y `metadata.maquina` | [src/worker/pey.ts](src/worker/pey.ts) |
| Webhook `codi.qr.payment_received` | Avisa cada pago. Se verifica la firma (Standard Webhooks), se identifica la máquina por el IDC del QR y se registra pago y crédito en una sola transacción | [src/worker/webhook.ts](src/worker/webhook.ts), [src/core/firma.ts](src/core/firma.ts) |
| Webhook `codi.pn.payment_received` | Se acepta y se registra (cobros enviados al celular), aunque el MVP solo usa QR | [src/core/pagos.ts](src/core/pagos.ts) |
| `GET /transaction/codi/qr/{id}` | Cuadre y recuperación: cada minuto se leen los cobros del QR de cada máquina (paginados con `nextToken`) y se comparan con lo registrado. Un pago que pey cobró y cuyo aviso no llegó se registra por el mismo camino que un aviso, sin duplicar | [src/worker/conciliar.ts](src/worker/conciliar.ts), [src/core/conciliacion.ts](src/core/conciliacion.ts) |

## Cómo funciona por dentro

Un solo diagrama con el servicio, el flujo de un pago y el hardware. Los números siguen el recorrido de un pago.

```mermaid
flowchart LR
  subgraph CLIENTE["Cliente"]
    APP["App de su banco<br/>(CoDi)"]
  end

  subgraph MAQ["Máquina de agua · hardware"]
    QR["Calcomanía<br/>QR CoDi fijo con el precio"]
    ESP["Módulo Sin Morralla · en desarrollo<br/>ESP32 con WiFi<br/>memoria: en curso / hecho"]
    MON["Monedero y tarjeta<br/>de la máquina"]
    BOMBA["Bomba: sirve el agua"]
  end

  subgraph RED["Red de pagos"]
    SPEI["Banxico · SPEI"]
    PEY["pey<br/>API CoDi"]
  end

  subgraph CF["Cloudflare · Worker sin-morralla"]
    HOOK["POST /webhooks/pey<br/>firma + idempotencia"]
    D1[("D1<br/>máquinas · pagos · créditos")]
    DEV["GET /device/poll · POST /device/ack<br/>consulta larga de 25 s"]
    DO[["Durable Object Difusor<br/>WebSockets en hibernación"]]
    CRON(("Cron cada minuto"))
    WEB["Landing con la demo<br/>y portal del dueño"]
  end

  APP -->|"1 · escanea"| QR
  APP -->|"2 · paga el monto exacto"| SPEI
  SPEI --> PEY
  PEY -->|"3 · aviso firmado"| HOOK
  HOOK -->|"4 · pago y crédito, una sola vez"| D1
  HOOK -->|"5 · aviso en vivo"| DO
  DO -->|"garrafón y ventas en vivo"| WEB
  ESP -->|"6 · ¿hay créditos?"| DEV
  DEV -->|"lee pendientes"| D1
  DEV -->|"7 · CREDITO id pulsos ancho pausa botón"| ESP
  ESP -->|"8 · simula las monedas"| MON
  MON --> BOMBA
  ESP -->|"9 · confirma la entrega"| DEV
  CRON -->|"créditos no recogidos → por atender"| D1
  CRON -->|"10 · ¿cobró pey algo sin aviso?"| PEY
  WEB -->|"crear el QR de la máquina"| PEY
```

**Qué pasa en cada paso**

1. **El cliente escanea** la calcomanía con la app de su banco. El QR ya trae el precio (o monto libre).
2. **Paga.** CoDi mueve el dinero por SPEI a la cuenta del dueño, sin comisión para el cliente.
3. **pey avisa al Worker** con un webhook firmado. El Worker verifica la firma HMAC con el secreto de pey (rechaza
   firmas inválidas o avisos de más de 5 minutos) y lee el monto, el IDC del QR y la clave de rastreo.
4. **Registro único.** Pago y crédito se guardan en una sola transacción de D1 con el `transactionId` como llave: si pey
   reintenta o repite el aviso, no se crea un segundo crédito. El crédito se calcula con el precio y el valor del pulso
   de la máquina: si alguien paga menos que el precio, el pago queda **por atender** en lugar de servirse.
5. **En vivo.** El Durable Object `Difusor` reparte el evento a la landing (canal `demo`) y al portal (canal `portal`)
   con WebSockets en hibernación: mientras nadie habla, no consume.
6. **El módulo pregunta** con una consulta larga de hasta 25 s; el Worker revisa D1 cada segundo y responde en cuanto
   hay crédito, así que la máquina reacciona en 1 a 2 segundos sin mantener nada despierto.
7. **El Worker responde** una línea de texto con el crédito, el ancho y la pausa del pulso, y si hay que esperar el
   botón "Servir con CoDi".
8. **El módulo simula las monedas.** Antes guarda el crédito como *en curso* y después como *hecho*, en memoria no
   volátil. Para la tarjeta de la máquina es igual que si alguien hubiera metido las monedas, y la máquina sirve.
9. **Confirma la entrega.** Si se perdió la confirmación, el Worker vuelve a mandar el crédito, el módulo lo reconoce
   como *hecho* y solo confirma. Si se fue la luz a media entrega, no repite pulsos: confirma como *parcial* y el pago
   aparece en el portal. Un cron vence cada minuto los créditos que ninguna máquina recogió en 10 minutos.
10. **Cuadre con pey.** El mismo cron lee en pey los cobros del QR de cada máquina. Si pey cobró algo cuyo aviso no
    llegó, lo registra marcado como *recuperado*: si el pago tiene menos de 3 minutos la máquina lo sirve; si no,
    queda por atender, porque el cliente ya se fue. El portal muestra el cuadre del día y un botón para recuperar al
    momento.

## Pruébalo

### En línea

Abre la **[demo en vivo](https://sinmorralla.com)**. La tarjeta "Demo en vivo" muestra el QR
real de $0.01 de la máquina virtual:

1. Abre la app de tu banco, entra a CoDi y escanea el QR.
2. Revisa el beneficiario y el monto de **$0.01**, y paga. Es un pago real con CoDi, procesado por pey.
3. En segundos la página dice "¡Pago recibido!", la máquina recibe su pulso y **el garrafón se llena**. El contador de
   pagos de hoy sube para todos los que tengan la página abierta.

> Mientras pey aprueba la cuenta CoDi propia del proyecto, el QR de la demo cobra a la cuenta de pruebas "Pruebas Pey"
> del portal de pey, así que tu banco mostrará el nombre de su titular como beneficiario.

**Portal del dueño en modo jurado.** Abre el [portal](https://sinmorralla.com/portal/) con la
clave de solo lectura que viene en la entrega del proyecto. Verás las ventas del día y de la semana, las máquinas, los
pagos por atender y la calcomanía imprimible, tal como los ve el dueño, pero sin poder cambiar nada. Deja el portal
abierto, paga el QR de la demo y verás llegar el pago en vivo.

### En tu computadora (3 minutos)

Requisitos: Node.js 22.18 o más reciente.

```bash
git clone https://github.com/VictorLaraL/sin-morralla.git
cd sin-morralla
npm install
cp .dev.vars.example .dev.vars    # modo SIMULACION=1: no necesita llaves de pey
npm run dev                        # http://localhost:8787
```

- **Landing:** abre <http://localhost:8787> y presiona **Simular pago de $0.01**. El botón manda un aviso **firmado** al
  mismo `/webhooks/pey` que usa pey, así que recorre el camino completo: firma, D1, Durable Object y garrafón. En modo
  local todo lo simulado dice **SIMULADO**.
- **Portal:** abre <http://localhost:8787/portal/> con la clave `PORTAL_TOKEN` de tu `.dev.vars`. Ahí puedes crear el
  QR (simulado en local), cambiar el precio, generar el token del módulo, mandar un pulso de prueba e imprimir la
  calcomanía.
- **Una máquina simulada:** genera el token del módulo en el portal y en otra terminal corre
  `npm run simular:maquina -- --token <token>`. Luego manda un pago a su QR con
  `npm run simular:pago -- --qr <IDC del QR> --monto 13`: la máquina simulada recibe 13 pulsos y confirma.
- **Pruebas:**

```bash
npm test          # 69 pruebas unitarias: firma, lectura del aviso, pulsos, validaciones, boletos, cuadre con pey y su vista
npm run e2e       # 49 pruebas de punta a punta contra npm run dev (en otra terminal)
npm run typecheck # tipos de TypeScript contra los bindings de Cloudflare
npm run test:firmware  # 8 pruebas de la entrega en dos fases del ESP32 (necesita g++, clang++ o Visual Studio Build Tools)
```

Las pruebas de punta a punta cubren, entre otras cosas: avisos sin firma rechazados, un pago que llega dos veces y se
sirve una, la consulta larga que entrega en segundos, pagos menores al precio que no dan servicio, el ACK de un crédito
ajeno, créditos que vencen y aparecen por atender, entregas interrumpidas y cómo se cierran, el WebSocket del portal
con boleto, el límite del formulario de contacto y el cuadre con pey: pagos cuyo aviso no llegó que se recuperan (y se
sirven solo si son recientes), el tiempo de gracia del aviso y que nada se registre dos veces.

### El módulo de hardware (en desarrollo)

Es la pieza que estamos construyendo ahora: un módulo con ESP32 y WiFi que se conecta al monedero de la máquina, sin
cambiar su tarjeta. Cada vez que llega un pago con QR, el módulo **simula el pago con monedas**: la tarjeta recibe el
mismo crédito que darían las monedas y sirve como siempre. Las monedas siguen funcionando igual y, si se quita el
módulo, la máquina queda como estaba.

Hoy se prueba en laboratorio con un monedero real. El firmware y su protocolo con el Worker están en
[firmware/](firmware/README.md); su lógica de entrega se prueba en la PC con `npm run test:firmware`.

## Seguridad y reglas de cobro

| Riesgo | Cómo se cubre |
|---|---|
| Avisos de pago falsos | Firma HMAC-SHA256 de Standard Webhooks con comparación en tiempo constante; ventana de 5 minutos; cuerpo de máximo 64 KB |
| Servir dos veces un pago | `transactionId` como llave única; pago y crédito en un solo batch de D1; el módulo guarda *en curso* y *hecho* |
| Vaciar el cambio de la máquina | CoDi nunca devuelve monedas; lo pagado de más queda anotado, no se entrega |
| Pagos que no se sirven | Vencen a los 10 minutos y aparecen en "Pagos por atender" con su clave de rastreo |
| Un aviso de pey que nunca llega | Cada minuto se leen en pey los cobros de cada QR (con tope de páginas y de tiempo, y alto ante un 429). Se espera 45 s al aviso normal. Nada se registra dos veces: ni con la misma llave de transacción ni con la misma clave de rastreo SPEI en el mismo QR, monto y fecha (±2 días). Solo se recupera solo un cobro con clave de rastreo, y nada en una máquina donde los identificadores de pey no se pueden comparar |
| Un módulo robado o clonado | Token por máquina guardado como SHA-256; se cambia desde el portal y el anterior deja de servir |
| Clave del portal expuesta | Solo viaja en el encabezado `Authorization`; el WebSocket usa un boleto firmado de 60 s |
| Acceso del jurado | Clave aparte de solo lectura (`JURADO_TOKEN`): ve ventas y máquinas, cualquier cambio responde 403, las claves de rastreo salen recortadas y no ve a los interesados |
| Calcomanía pegada encima | La calcomanía pide verificar el nombre del beneficiario que muestra el banco antes de pagar |
| Datos de interesados | El portal pinta todo como texto (sin HTML); el formulario tiene campo trampa y límite de 5 envíos por hora por huella de IP |

## Arquitectura y código

Todo corre en una cuenta de Cloudflare: **Worker** con archivos estáticos, **D1** (SQLite), un **Durable Object**,
**cron** y **secretos**. Sin servidores que administrar.

| Ruta | Qué hay |
|---|---|
| [src/core/](src/core) | Lógica pura, sin Cloudflare, con pruebas: firma de avisos, lectura del pago, cálculo de pulsos, protocolo del módulo, validaciones, tokens y boletos |
| [src/worker/](src/worker) | El Worker: webhook de pey, API del módulo, API pública de la demo, API del portal, difusor en vivo y cron |
| [migrations/](migrations) | Esquema de D1 |
| [web/](web) | Landing con la demo, portal del dueño y dibujo del QR (sin frameworks) |
| [firmware/](firmware) | Módulo ESP32 |
| [herramientas/](herramientas) | Simuladores de pago y de máquina, y las pruebas de punta a punta |
| [docs/](docs) | Plan del software y textos de la entrega |
| [docs/marca/](docs/marca/README.md) y [brand/](brand) | Identidad de marca v2: logo, colores, tipografías y tono; archivos vectoriales del logo |
| [odd/tasks/](odd/tasks) | Bitácora del desarrollo: especificación, tareas, evidencia de pruebas y revisiones |

**Cómo se construyó.** Cada tarea empezó con pruebas que fallaban (RED) antes del código (GREEN). Cada tramo de commits
pasó por una revisión de riesgo, confiabilidad y resiliencia con gentle-ai; las advertencias se atendieron con pruebas
en commits propios. La bitácora con citas, evidencia y resultados está en
[odd/tasks/sin-morralla-mvp.md](odd/tasks/sin-morralla-mvp.md).

### Desplegarlo en tu cuenta

```bash
npx wrangler d1 create sin-morralla          # copia el database_id a wrangler.jsonc
npx wrangler secret put PORTAL_TOKEN         # clave larga para el portal
npx wrangler secret put PEY_API_KEY          # llave del API de pey
npx wrangler secret put PEY_WEBHOOK_SECRET   # secreto whsec_… del webhook en el portal de pey
npx wrangler secret put JURADO_TOKEN         # opcional: clave de solo lectura para el jurado
npm run deploy                               # aplica las migraciones remotas y publica
```

En el portal de pey registra el webhook `https://<tu-worker>.workers.dev/webhooks/pey`. Luego entra al portal de Sin
Morralla, crea el QR de la máquina demo y el de cada máquina, e imprime sus calcomanías.

## Componentes previos

Para cumplir con la declaración de código previo de las bases:

- **Prototipo propio anterior al hackatón** (carpeta `hackaton-mexico-2026`, del mismo autor, no publicada): de ahí se
  adaptaron la idea de la verificación de avisos de pey, el cálculo de pulsos, la primera versión del firmware y los
  simuladores. En este repositorio se reescribieron para Cloudflare (Worker, D1, Durable Object) y se ampliaron.
- **Todo el código de este repositorio** se escribió a partir del 23 de noviembre de 2026. Su historia empieza en el
  commit `f1714e5` (documentación) y `5a8a4f2` (estructura).
- **Terceros:** [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 1.4.4 (MIT, incluido en
  `web/vendor`) para dibujar el QR; `standardwebhooks` solo en pruebas, para comprobar la firma contra la librería
  oficial; Wrangler y TypeScript como herramientas.

## Limitaciones conocidas

- **Hardware en desarrollo.** El módulo se está construyendo y probando en laboratorio con un monedero real; todavía no
  se instala en una máquina. La lógica de entrega del firmware ya se prueba en la PC y su protocolo con el simulador.
- **Cuenta CoDi de pruebas en la demo.** Mientras pey aprueba la cuenta propia del proyecto, el QR de la demo cobra a
  la cuenta "Pruebas Pey", así que el banco muestra el nombre de su titular y no el de Sin Morralla.
- **Un solo cliente.** El portal es de un dueño; la multitenencia es el siguiente paso.
- **QR sin monto sin probar.** Se probó el QR con monto fijo; el de monto libre (para máquinas con varios llenados)
  falta.
- **Sin devoluciones automáticas.** pey no ofrece devoluciones por API: el dueño devuelve desde su banco y lo marca en
  el portal.
- **Certificado sin fijar en el módulo** durante el piloto (ver firmware/README.md).
- **Costo de la consulta larga.** Cada máquina conectada hace una lectura de D1 por segundo (unas 86 mil al día). Para
  una flota grande, el siguiente paso es un Durable Object por máquina que avise al módulo por WebSocket.

## Impacto

- **Para el dueño:** vende a quien no trae monedas, sin cambiar la máquina ni pagar comisión de terminal, y ve sus
  ventas en tiempo real. Menos efectivo que contar, cambiar y cuidar.
- **Para el cliente:** compra agua aunque no traiga morralla, con la app que ya tiene.
- **Para CoDi:** lleva los pagos digitales a un lugar donde hoy solo hay monedas, con un costo de entrada bajo (el
  material del módulo cuesta entre $700 y $1,500 por máquina en el piloto).
- **Escala:** el mismo módulo sirve para cualquier máquina que funcione con monedas: juegos montables, masajeadores,
  lavanderías y autolavados.

## Siguientes pasos

1. Terminar el prototipo del módulo en laboratorio (en curso) y probarlo con un monedero real.
2. Piloto en un despachador de agua real con un dueño que ya aceptó probarlo.
3. Un portal por dueño, cada uno cobrando a su propia cuenta CoDi.
4. Más allá del cobro: cada máquina conectada, con los datos de su operación al alcance del dueño.

## Equipo

[VictorLaraL](https://github.com/VictorLaraL)

## Licencia

**Software propietario. Todos los derechos reservados.** Este repositorio no es de código abierto: es público solo para
que el jurado de la Hackatón México 2026 pueda evaluarlo. Nadie puede usar, copiar, modificar, desplegar ni distribuir
el código, la documentación, los diseños, el nombre ni el logo de Sin Morralla sin autorización escrita de su autor.
Los términos completos están en [LICENSE](LICENSE). Los componentes de terceros conservan sus propias licencias.

CoDi® es una marca registrada de Banco de México. Sin Morralla no está afiliado a Banco de México.
