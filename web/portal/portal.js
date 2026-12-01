// Portal del dueño: resumen del día, pagos por atender, máquinas, calcomanía e interesados.
// Todo dato del servidor se pinta como texto (nunca como HTML): los contactos vienen de un formulario público.

import { descargarPng, svgQr } from "/qr.js";

const $ = (id) => document.getElementById(id);
const pesos = new Intl.NumberFormat("es-MX", { style: "currency", currency: "MXN" });
const fechaCorta = new Intl.DateTimeFormat("es-MX", { dateStyle: "short", timeStyle: "short", timeZone: "America/Mexico_City" });
const deCentavos = (c) => pesos.format((c ?? 0) / 100);
const fecha = (iso) => (iso ? fechaCorta.format(new Date(iso)) : "—");

const ESTADOS = {
  pendiente: "Esperando a la máquina",
  entregado: "Servido",
  vencido: "No se sirvió",
  "sin-servicio": "Sin servicio",
  devuelto: "Devuelto",
};

/** Crea un elemento con propiedades e hijos; los textos se insertan como nodos de texto. */
function h(etiqueta, props = {}, ...hijos) {
  const el = document.createElement(etiqueta);
  for (const [clave, valor] of Object.entries(props)) {
    if (valor === null || valor === undefined || valor === false) continue;
    if (clave === "class") el.className = valor;
    else if (clave.startsWith("on")) el.addEventListener(clave.slice(2), valor);
    else el.setAttribute(clave, valor === true ? "" : String(valor));
  }
  for (const hijo of hijos.flat()) {
    if (hijo === null || hijo === undefined || hijo === false) continue;
    el.append(hijo instanceof Node ? hijo : String(hijo));
  }
  return el;
}

function guardado(clave, valor) {
  try {
    if (valor === undefined) return localStorage.getItem(clave) ?? "";
    localStorage.setItem(clave, valor);
  } catch {
    // Sin almacenamiento: solo se pierde la comodidad de recordar el dato.
  }
  return valor ?? "";
}

function avisar(texto, tipo = "info") {
  const aviso = h("p", { class: `aviso ${tipo}` }, texto);
  $("avisos").append(aviso);
  setTimeout(() => aviso.remove(), 5000);
}

// ---------- Sesión ----------

let clave = "";
try {
  clave = sessionStorage.getItem("sm-clave") ?? "";
} catch {
  // Sin sessionStorage: se pide la clave en cada carga.
}

class ErrorApi extends Error {}
class ClaveIncorrecta extends ErrorApi {}

async function api(ruta, { metodo = "GET", cuerpo } = {}) {
  const r = await fetch(ruta, {
    method: metodo,
    headers: { Authorization: `Bearer ${clave}`, ...(cuerpo !== undefined ? { "content-type": "application/json" } : {}) },
    body: cuerpo !== undefined ? JSON.stringify(cuerpo) : undefined,
  });
  const datos = await r.json().catch(() => ({}));
  if (r.status === 401) {
    salir("La clave no es correcta o cambió.");
    throw new ClaveIncorrecta("Clave incorrecta");
  }
  if (!r.ok) throw new ErrorApi(datos.error ?? `Error ${r.status}`);
  return datos;
}

function salir(mensaje) {
  clave = "";
  try {
    sessionStorage.removeItem("sm-clave");
  } catch {
    // Nada que borrar.
  }
  cerrarVivo();
  // Nada de lo que se mostró (contactos, claves de rastreo, tokens) queda en la página.
  datos = null;
  paginas.pagos = 1;
  paginas.atender = 1;
  tokensRecientes.clear();
  $("modo-jurado").hidden = true;
  cuadre = null;
  clearTimeout(cuadreEnCola);
  for (const id of ["cifras", "cuadre", "por-atender", "maquinas", "pagos", "contactos"]) $(id).replaceChildren();
  $("cuadre").hidden = true;
  $("panel").hidden = true;
  $("salir").hidden = true;
  $("vivo").hidden = true;
  $("entrar").hidden = false;
  const error = $("entrar-error");
  error.hidden = !mensaje;
  error.textContent = mensaje ?? "";
}

$("form-entrar").addEventListener("submit", async (e) => {
  e.preventDefault();
  clave = $("clave").value.trim();
  try {
    await cargar();
    try {
      sessionStorage.setItem("sm-clave", clave);
    } catch {
      // Se usa solo en memoria.
    }
    $("clave").value = "";
    mostrarPanel();
  } catch (error) {
    // ClaveIncorrecta ya mostró su mensaje al cerrar la sesión.
    if (!(error instanceof ClaveIncorrecta)) salir(error.message);
  }
});

$("salir").addEventListener("click", () => salir());

// ---------- Resumen ----------

let datos = null;
// El jurado entra con JURADO_TOKEN: el servidor responde rol "jurado" y rechaza cualquier cambio (403).
// Aquí solo se ocultan los controles para que la vista sea clara.
const soloLectura = () => datos?.rol === "jurado";

// Página actual de cada lista (de 5 en 5, lo más reciente primero). Se conserva en los refrescos y avisos en vivo.
const paginas = { pagos: 1, atender: 1 };

const rutaResumen = () => `/api/portal/resumen?pagos=${paginas.pagos}&atender=${paginas.atender}`;

async function cargar() {
  datos = await api(rutaResumen());
  // Si la lista se achicó (por ejemplo, al marcar el último pago de una página como devuelto), se vuelve a la última.
  const pp = datos.pagosPaginacion;
  const pa = datos.porAtenderPaginacion;
  if (paginas.pagos > pp.paginas || paginas.atender > pa.paginas) {
    paginas.pagos = Math.min(paginas.pagos, pp.paginas);
    paginas.atender = Math.min(paginas.atender, pa.paginas);
    datos = await api(rutaResumen());
  }
  pintar();
}

function pintar() {
  const fisicas = datos.maquinas.filter((m) => !m.virtual);
  const enLinea = fisicas.filter((m) => m.enLinea).length;
  const cifra = (titulo, valor, detalle) =>
    h("dl", { class: "cifra tarjeta" }, h("dt", {}, titulo), h("dd", {}, valor), detalle ? h("div", { class: "detalle" }, detalle) : null);
  $("cifras").replaceChildren(
    cifra("Ventas CoDi de hoy", deCentavos(datos.hoy.totalCentavos), `${datos.hoy.pagos} pagos`),
    cifra("Últimos 7 días", deCentavos(datos.semana.totalCentavos), `${datos.semana.pagos} pagos`),
    cifra("Máquinas en línea", `${enLinea} de ${fisicas.length}`, enLinea < fisicas.length ? "Revisa el WiFi del local" : "Todo en orden"),
    cifra("Interesados", String(datos.contactos), "desde la landing"),
  );
  $("modo-jurado").hidden = !soloLectura();
  $("bloque-contactos").hidden = soloLectura();
  pintarPorAtender();
  // Si el dueño está editando una máquina, el refresco automático no le borra lo que escribió.
  // Solo cuenta escribir en un campo (no tener un botón enfocado); "Descartar cambios" quita el resguardo.
  const caja = $("maquinas");
  const escribiendo = caja.contains(document.activeElement) && document.activeElement.matches("input, select, textarea");
  if (!escribiendo && !caja.querySelector("form[data-editando]")) pintarMaquinas();
  pintarPagos();
}

function controlesPagina(p, lista) {
  // Fragmento vacío (no null): replaceChildren convertiría null en el texto "null".
  if (p.paginas <= 1) return document.createDocumentFragment();
  const ir = async (n) => {
    paginas[lista] = n;
    try {
      await cargar();
    } catch (error) {
      avisar(error.message, "error");
    }
  };
  return h(
    "nav",
    { class: "paginacion", "aria-label": "Páginas" },
    h("button", { class: "boton secundario chico", type: "button", disabled: p.pagina <= 1, onclick: () => ir(p.pagina - 1) }, "← Más recientes"),
    h("span", {}, `Página ${p.pagina} de ${p.paginas} · ${p.total} en total`),
    h("button", { class: "boton secundario chico", type: "button", disabled: p.pagina >= p.paginas, onclick: () => ir(p.pagina + 1) }, "Anteriores →"),
  );
}

function pintarPorAtender() {
  const caja = $("por-atender");
  if (datos.porAtender.length === 0) {
    caja.replaceChildren(h("p", { class: "vacio" }, "Nada por atender. Todos los pagos se sirvieron."));
    return;
  }
  caja.replaceChildren(
    h(
      "div",
      { class: "atender" },
      datos.porAtender.map((c) =>
        h(
          "article",
          { class: c.interrumpido ? "atender-fila tarjeta interrumpida" : "atender-fila tarjeta" },
          h(
            "div",
            {},
            h("p", { class: "monto" }, h("span", { class: "cantidad" }, deCentavos(c.monto_centavos)), ` · ${c.maquina_nombre}`),
            h("p", {}, `${c.interrumpido ? "Entrega interrumpida" : (ESTADOS[c.estado] ?? c.estado)} · ${fecha(c.fecha_pago ?? c.creado_en)}`),
            c.nota ? h("p", {}, c.nota) : null,
            c.clave_rastreo ? h("p", {}, "Clave de rastreo: ", h("code", { class: "clave" }, c.clave_rastreo)) : null,
          ),
          soloLectura()
            ? null
            : h(
            "div",
            { class: "fila-botones" },
            c.interrumpido
              ? h(
                  "button",
                  {
                    class: "boton chico",
                    type: "button",
                    onclick: async (e) => {
                      const boton = e.currentTarget;
                      if (!confirm("¿El cliente confirmó que recibió todo su llenado?")) return;
                      boton.disabled = true;
                      try {
                        await api(`/api/portal/creditos/${encodeURIComponent(c.id)}/atendido`, { metodo: "POST" });
                        avisar("Entrega revisada.", "ok");
                        await cargar();
                      } catch (error) {
                        avisar(error.message, "error");
                        boton.disabled = false;
                      }
                    },
                  },
                  "Recibió todo",
                )
              : null,
          h(
            "button",
            {
              class: "boton secundario chico",
              type: "button",
              onclick: async (e) => {
                const boton = e.currentTarget; // currentTarget vale null después del primer await
                if (!confirm(`¿Ya devolviste ${deCentavos(c.monto_centavos)} desde tu banco?`)) return;
                boton.disabled = true;
                try {
                  await api(`/api/portal/creditos/${encodeURIComponent(c.id)}/devuelto`, { metodo: "POST" });
                  avisar("Pago marcado como devuelto.", "ok");
                  await cargar();
                } catch (error) {
                  avisar(error.message, "error");
                  boton.disabled = false;
                }
              },
            },
            "Marcar devuelto",
          ),
          ),
        ),
      ),
    ),
    controlesPagina(datos.porAtenderPaginacion, "atender"),
  );
}

// ---------- Máquinas ----------

// El token del módulo se muestra una sola vez: se guarda en memoria para que sobreviva a los refrescos del panel
// hasta que el dueño confirme que ya lo copió.
const tokensRecientes = new Map();

function cajaToken(m) {
  const token = tokensRecientes.get(m.id);
  if (!token) return null;
  return h(
    "div",
    { class: "token-caja" },
    h("strong", {}, "Token del módulo: cópialo ahora, no se vuelve a mostrar."),
    h("code", {}, token),
    h(
      "div",
      { class: "fila-botones" },
      h(
        "button",
        { class: "boton chico", type: "button", onclick: () => navigator.clipboard?.writeText(token).then(() => avisar("Token copiado.", "ok")) },
        "Copiar",
      ),
      h(
        "button",
        {
          class: "boton secundario chico",
          type: "button",
          onclick: () => {
            tokensRecientes.delete(m.id);
            pintarMaquinas();
          },
        },
        "Ya lo guardé",
      ),
    ),
  );
}

function campo(etiqueta, nombre, valor, { claseEtiqueta, ...extra } = {}) {
  return h("label", { class: claseEtiqueta }, etiqueta, h("input", { name: nombre, value: valor, required: true, ...extra }));
}

function fichaMaquina(m) {
  // Los mensajes van como avisos flotantes: la ficha se vuelve a pintar con cada refresco del panel.
  const mostrar = (texto, tipo) => avisar(texto, tipo);

  const estado = m.virtual
    ? h("span", { class: "etiqueta" }, "Demo de la landing")
    : m.enLinea
      ? h("span", { class: "etiqueta verde" }, h("span", { class: "punto" }), "En línea")
      : h("span", { class: "etiqueta roja" }, h("span", { class: "punto" }), m.tieneToken ? "Sin conexión" : "Sin módulo");

  const formulario = h(
    "form",
    {
      oninput: (e) => {
        e.currentTarget.dataset.editando = "1";
      },
      onsubmit: async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const centavos = (nombre) => Math.round(Number(String(f.get(nombre)).replace(",", ".")) * 100);
        const config = {
          nombre: f.get("nombre"),
          ubicacion: f.get("ubicacion"),
          precioCentavos: centavos("precio"),
          valorPulsoCentavos: centavos("valorPulso"),
          pulsoMs: Number(f.get("pulsoMs")),
          pausaMs: Number(f.get("pausaMs")),
          maxPulsos: Number(f.get("maxPulsos")),
          requiereBoton: f.get("requiereBoton") === "on",
        };
        const form = e.currentTarget;
        try {
          const r = await api(`/api/portal/maquinas/${encodeURIComponent(m.id)}`, { metodo: "PUT", cuerpo: config });
          delete form.dataset.editando;
          document.activeElement?.blur();
          mostrar(r.qrDesactualizado ? "Guardado. El precio cambió: genera un QR nuevo y cambia la calcomanía." : "Guardado.", "ok");
          await cargar();
          pintarMaquinas();
        } catch (error) {
          mostrar(error.message, "error");
        }
      },
    },
    campo("Nombre", "nombre", m.nombre, { maxlength: 60, claseEtiqueta: "ancho" }),
    h("label", { class: "ancho" }, "Ubicación", h("input", { name: "ubicacion", value: m.ubicacion ?? "", maxlength: 80 })),
    campo("Precio en el QR ($)", "precio", (m.precioCentavos / 100).toFixed(2), { inputmode: "decimal", title: "0 = el cliente escribe el monto" }),
    m.virtual ? null : campo("Valor de un pulso ($)", "valorPulso", (m.valorPulsoCentavos / 100).toFixed(2), { inputmode: "decimal" }),
    m.virtual ? null : campo("Ancho del pulso (ms)", "pulsoMs", m.pulsoMs, { type: "number", min: 10, max: 500 }),
    m.virtual ? null : campo("Pausa entre pulsos (ms)", "pausaMs", m.pausaMs, { type: "number", min: 10, max: 1000 }),
    m.virtual ? null : campo("Tope de pulsos por pago", "maxPulsos", m.maxPulsos, { type: "number", min: 1, max: 500 }),
    m.virtual
      ? null
      : h(
          "label",
          { class: "casilla ancho" },
          h("input", { type: "checkbox", name: "requiereBoton", checked: m.requiereBoton }),
          "Esperar el botón «Servir con CoDi» antes de dar los pulsos",
        ),
    m.virtual ? h("input", { type: "hidden", name: "valorPulso", value: (m.valorPulsoCentavos / 100).toFixed(2) }) : null,
    m.virtual ? h("input", { type: "hidden", name: "pulsoMs", value: m.pulsoMs }) : null,
    m.virtual ? h("input", { type: "hidden", name: "pausaMs", value: m.pausaMs }) : null,
    m.virtual ? h("input", { type: "hidden", name: "maxPulsos", value: m.maxPulsos }) : null,
    h(
      "div",
      { class: "fila-botones ancho" },
      h("button", { class: "boton chico", type: "submit" }, "Guardar"),
      h(
        "button",
        {
          class: "boton secundario chico solo-editando",
          type: "button",
          onclick: () => {
            document.activeElement?.blur();
            pintarMaquinas();
          },
        },
        "Descartar cambios",
      ),
      h("span", { class: "ayuda solo-editando" }, "Cambios sin guardar: esta ficha no se actualiza sola."),
    ),
  );

  if (soloLectura()) {
    // Jurado: la configuración se ve pero no se edita; solo queda la calcomanía.
    for (const campo of formulario.elements) campo.disabled = true;
    formulario.querySelector(".fila-botones")?.remove();
    return h(
      "article",
      { class: "maquina-ficha tarjeta" },
      h(
        "header",
        {},
        h(
          "div",
          {},
          h("h3", {}, m.nombre),
          h("p", { class: "sub" }, [m.ubicacion, m.id].filter(Boolean).join(" · ")),
          h("p", { class: "sub" }, `Hoy: ${m.hoy.pagos} pagos · ${deCentavos(m.hoy.totalCentavos)}`),
        ),
        estado,
      ),
      formulario,
      m.qrString
        ? h("div", { class: "fila-botones" }, h("button", { class: "boton secundario chico", type: "button", onclick: () => abrirCalcomania(m) }, "Ver calcomanía"))
        : null,
    );
  }

  const botones = h(
    "div",
    { class: "fila-botones" },
    h(
      "button",
      {
        class: m.qrString && !m.qrDesactualizado ? "boton secundario chico" : "boton ambar chico",
        type: "button",
        onclick: async () => {
          if (m.qrString && !confirm("La calcomanía actual seguirá cobrando su monto anterior. ¿Crear un QR nuevo?")) return;
          try {
            const r = await api(`/api/portal/maquinas/${encodeURIComponent(m.id)}/qr`, { metodo: "POST" });
            avisar(r.simulado ? "QR creado (SIMULADO: modo local)." : "QR creado en pey.", "ok");
            await cargar();
          } catch (error) {
            mostrar(error.message, "error");
          }
        },
      },
      !m.qrString ? "Crear QR" : m.qrDesactualizado ? "Crear QR con el precio nuevo" : "Crear QR nuevo",
    ),
    m.qrString ? h("button", { class: "boton secundario chico", type: "button", onclick: () => abrirCalcomania(m) }, "Calcomanía") : null,
    m.virtual
      ? null
      : h(
          "button",
          {
            class: "boton secundario chico",
            type: "button",
            onclick: async () => {
              const aviso = m.tieneToken ? "El módulo dejará de cobrar hasta que le cargues el token nuevo. ¿Continuar?" : "¿Generar el token del módulo?";
              if (!confirm(aviso)) return;
              try {
                const { token } = await api(`/api/portal/maquinas/${encodeURIComponent(m.id)}/token`, { metodo: "POST" });
                tokensRecientes.set(m.id, token);
                await cargar();
              } catch (error) {
                mostrar(error.message, "error");
              }
            },
          },
          m.tieneToken ? "Cambiar token del módulo" : "Token del módulo",
        ),
  );

  let prueba = null;
  if (!m.virtual) {
    const cuantos = h("select", { "aria-label": "Pulsos de prueba" }, [1, 2, 3, 5, 10].map((n) => h("option", { value: n }, `${n} pulso${n > 1 ? "s" : ""}`)));
    prueba = h(
      "div",
      { class: "fila-botones" },
      cuantos,
      h(
        "button",
        {
          class: "boton secundario chico",
          type: "button",
          onclick: async () => {
            try {
              await api(`/api/portal/maquinas/${encodeURIComponent(m.id)}/prueba`, { metodo: "POST", cuerpo: { pulsos: Number(cuantos.value) } });
              mostrar(m.enLinea ? "Pulsos de prueba enviados: la máquina los recibe en segundos." : "Pulsos en espera: la máquina los recibe cuando se conecte.", "ok");
            } catch (error) {
              mostrar(error.message, "error");
            }
          },
        },
        "Mandar pulso de prueba",
      ),
      h("span", { class: "ayuda" }, "Sin cobro: sirve para calibrar el monedero."),
    );
  }

  return h(
    "article",
    { class: "maquina-ficha tarjeta" },
    h(
      "header",
      {},
      h(
        "div",
        {},
        h("h3", {}, m.nombre),
        h("p", { class: "sub" }, [m.ubicacion, m.id].filter(Boolean).join(" · ")),
        h("p", { class: "sub" }, `Hoy: ${m.hoy.pagos} pagos · ${deCentavos(m.hoy.totalCentavos)}`, m.ultimaConexion && !m.virtual ? ` · última conexión ${fecha(m.ultimaConexion)}` : ""),
      ),
      estado,
    ),
    formulario,
    botones,
    prueba,
    cajaToken(m),
  );
}

function pintarMaquinas() {
  $("maquinas").replaceChildren(...datos.maquinas.map(fichaMaquina));
}

function pintarPagos() {
  const caja = $("pagos");
  if (datos.pagosRecientes.length === 0) {
    caja.replaceChildren(h("p", { class: "vacio" }, "Aún no hay pagos."));
    return;
  }
  caja.replaceChildren(
    h(
      "table",
      {},
      h("thead", {}, h("tr", {}, ["Fecha", "Máquina", "Monto", "Resultado", "Clave de rastreo"].map((t) => h("th", { scope: "col" }, t)))),
      h(
        "tbody",
        {},
        datos.pagosRecientes.map((p) =>
          h(
            "tr",
            {},
            h("td", {}, fecha(p.fecha_pago)),
            h("td", {}, p.maquina_nombre ?? "QR sin máquina"),
            h("td", { class: "num" }, deCentavos(p.monto_centavos)),
            h(
              "td",
              {},
              p.credito_estado ? `${ESTADOS[p.credito_estado] ?? p.credito_estado}${p.pulsos ? ` · ${p.pulsos} pulsos` : ""}` : "—",
              p.recuperado ? h("span", { class: "recuperado" }, "Recuperado de pey") : null,
            ),
            h("td", { class: "clave" }, p.clave_rastreo ?? "—"),
          ),
        ),
      ),
    ),
    controlesPagina(datos.pagosPaginacion, "pagos"),
  );
}

$("ver-contactos").addEventListener("click", async () => {
  try {
    const lista = await api("/api/portal/contactos");
    $("contactos").replaceChildren(
      lista.length === 0
        ? h("p", { class: "vacio" }, "Todavía nadie deja sus datos.")
        : h(
            "table",
            {},
            h("thead", {}, h("tr", {}, ["Fecha", "Nombre", "Teléfono", "Correo", "Mensaje"].map((t) => h("th", { scope: "col" }, t)))),
            h(
              "tbody",
              {},
              lista.map((c) =>
                h("tr", {}, h("td", {}, fecha(c.creado_en)), h("td", {}, c.nombre), h("td", {}, c.telefono ?? "—"), h("td", {}, c.correo ?? "—"), h("td", {}, c.mensaje ?? "—")),
              ),
            ),
          ),
    );
  } catch (error) {
    avisar(error.message, "error");
  }
});

// ---------- Cuadre con pey ----------
// Se pide al abrir el panel, con el botón y poco después de cada pago en vivo (no en cada refresco: consulta a pey).

let cuadre = null;
let cuadreEnCola = null;
const horaCorta = new Intl.DateTimeFormat("es-MX", { timeStyle: "short", timeZone: "America/Mexico_City" });
const pagosTexto = (n) => `${n} ${n === 1 ? "pago" : "pagos"}`;

async function cargarCuadre() {
  const caja = $("cuadre");
  caja.setAttribute("aria-busy", "true");
  try {
    cuadre = await api("/api/portal/cuadre");
  } catch (error) {
    if (error instanceof ClaveIncorrecta) return;
    cuadre = { disponible: true, error: error.message, maquinas: [] };
  } finally {
    caja.removeAttribute("aria-busy");
  }
  pintarCuadre();
}

function cuadrePronto(espera = 2500) {
  clearTimeout(cuadreEnCola);
  cuadreEnCola = setTimeout(() => cargarCuadre().catch(() => {}), espera);
}

function pintarCuadre() {
  const caja = $("cuadre");
  if (!cuadre || cuadre.disponible === false) {
    caja.hidden = true;
    return;
  }
  const maquinas = cuadre.maquinas ?? [];
  const leidas = maquinas.filter((m) => !m.error);
  const faltan = leidas.flatMap((m) => m.faltanEnSinMorralla.filter((t) => !t.esperandoAviso).map((t) => ({ ...t, maquina: m.nombre })));
  const esperando = leidas.flatMap((m) => m.faltanEnSinMorralla.filter((t) => t.esperandoAviso));
  const soloAqui = leidas.flatMap((m) => m.faltanEnPey.map((p) => ({ ...p, maquina: m.nombre })));
  const distintos = leidas.reduce((n, m) => n + m.montosDistintos.length + m.mismaClaveOtroId.length, 0);
  const recuperables = leidas.filter((m) => m.confiable).reduce((n, m) => n + m.faltanEnSinMorralla.filter((t) => !t.esperandoAviso).length, 0);
  const suma = (lado) => leidas.reduce((a, m) => ({ pagos: a.pagos + m[lado].pagos, total: a.total + m[lado].totalCentavos }), { pagos: 0, total: 0 });
  const pey = suma("pey");
  const nuestro = suma("sinMorralla");

  let tono = "ok";
  let titulo = "Todo cuadra con pey";
  if (cuadre.error || (maquinas.length > 0 && leidas.length === 0)) {
    tono = "sin-pey";
    titulo = "No se pudo consultar a pey en este momento";
  } else if (faltan.length > 0) {
    tono = "falta";
    titulo = `pey cobró ${pagosTexto(faltan.length)} que Sin Morralla no tenía`;
  } else if (soloAqui.length > 0 || distintos > 0) {
    tono = "falta";
    titulo = "Hay diferencias con pey por revisar";
  } else if (esperando.length > 0) {
    tono = "espera";
    titulo = `${pagosTexto(esperando.length)} acaba de llegar a pey; su aviso va en camino`;
  } else if (leidas.length < maquinas.length) {
    tono = "sin-pey";
    titulo = "pey no respondió para alguna máquina";
  }

  const lado = (nombre, d) =>
    h("div", { class: "cuadre-lado" }, h("dt", {}, nombre), h("dd", {}, h("span", { class: "cantidad" }, deCentavos(d.total)), h("span", {}, pagosTexto(d.pagos))));

  // Lo que falta en Sin Morralla va primero: es lo que el dueño puede recuperar. Se muestran a lo más 5 renglones.
  const MAX_DETALLE = 5;
  const todas = [
    ...faltan.map((t) =>
      h(
        "li",
        {},
        h("span", { class: "cantidad" }, deCentavos(t.montoCentavos)),
        h("span", {}, `${t.maquina} · ${fecha(t.fechaPago)} · pey lo cobró y su aviso no llegó`),
        t.claveRastreo ? h("code", { class: "clave" }, t.claveRastreo) : null,
      ),
    ),
    ...soloAqui.map((p) =>
      h(
        "li",
        {},
        h("span", { class: "cantidad" }, deCentavos(p.montoCentavos)),
        h("span", {}, `${p.maquina} · registrado aquí, pero pey no lo reporta hoy`),
        p.claveRastreo ? h("code", { class: "clave" }, p.claveRastreo) : null,
      ),
    ),
  ];
  const detalle = [
    ...todas.slice(0, MAX_DETALLE),
    todas.length > MAX_DETALLE ? h("li", {}, `Y ${pagosTexto(todas.length - MAX_DETALLE)} más con diferencias.`) : null,
    distintos > 0 ? h("li", {}, `${pagosTexto(distintos)} con monto o identificador distinto en pey: revísalos antes de recuperar.`) : null,
  ].filter(Boolean);

  const revisar = h(
    "button",
    {
      class: "boton secundario chico",
      type: "button",
      onclick: async (e) => {
        const boton = e.currentTarget; // currentTarget vale null después del primer await
        boton.disabled = true;
        await cargarCuadre();
        boton.disabled = false;
      },
    },
    "Revisar con pey",
  );
  const recuperar =
    soloLectura() || recuperables === 0
      ? null
      : h(
          "button",
          {
            class: "boton chico",
            type: "button",
            onclick: async (e) => {
              const boton = e.currentTarget;
              boton.disabled = true;
              try {
                const r = await api("/api/portal/cuadre/recuperar", { metodo: "POST" });
                avisar(r.recuperados > 0 ? `Se registraron ${pagosTexto(r.recuperados)} recuperados de pey.` : "No había pagos por recuperar.", "ok");
                await cargar();
                await cargarCuadre();
              } catch (error) {
                avisar(error.message, "error");
                boton.disabled = false;
              }
            },
          },
          `Recuperar ${pagosTexto(recuperables)}`,
        );

  caja.hidden = false;
  caja.dataset.tono = tono;
  caja.replaceChildren(
    h(
      "div",
      { class: "cuadre-cabeza" },
      h("span", { class: "cuadre-icono", "aria-hidden": "true" }),
      h("div", {}, h("h2", {}, "Cuadre del día con pey"), h("p", { class: "cuadre-estado" }, titulo)),
    ),
    leidas.length > 0 ? h("dl", { class: "cuadre-lados" }, lado("Cobrado en pey", pey), lado("Registrado en Sin Morralla", nuestro)) : null,
    detalle.length > 0 ? h("ul", { class: "cuadre-detalle" }, detalle) : null,
    h(
      "div",
      { class: "cuadre-pie" },
      // La hora ya termina en "a.m."/"p.m.": se separa con un punto medio para no duplicar el punto.
      h("p", {}, `Última revisión ${horaCorta.format(new Date(cuadre.revisadoEn ?? Date.now()))} · cada minuto se revisa pey y se recupera cualquier pago cuyo aviso no llegó.`),
      h("div", { class: "fila-botones" }, recuperar, revisar),
    ),
  );
}

// ---------- Calcomanía ----------

let maquinaCalcomania = null;

function pintarCalcomania() {
  const m = maquinaCalcomania;
  const monto = $("cal-monto");
  const libre = !m.qrMontoCentavos;
  monto.textContent = libre ? "Escribe el monto en tu banco" : deCentavos(m.qrMontoCentavos);
  monto.classList.toggle("libre", libre);
  $("cal-qr").innerHTML = svgQr(m.qrString);
  $("cal-nombre").textContent = $("cal-beneficiario").value.trim() || "(escribe el nombre del beneficiario)";
  const telefono = $("cal-telefono").value.trim();
  $("cal-aclaraciones").textContent = telefono ? `Aclaraciones: ${telefono}` : "";
  $("cal-maquina").textContent = `Sin Morralla · ${m.id}`;
}

function abrirCalcomania(m) {
  maquinaCalcomania = m;
  $("calcomania-titulo").textContent = `Calcomanía de ${m.nombre}`;
  $("cal-beneficiario").value = guardado("sm-beneficiario");
  $("cal-telefono").value = guardado("sm-telefono");
  pintarCalcomania();
  $("dialogo-calcomania").showModal();
}

$("cal-beneficiario").addEventListener("input", (e) => {
  guardado("sm-beneficiario", e.currentTarget.value);
  pintarCalcomania();
});
$("cal-telefono").addEventListener("input", (e) => {
  guardado("sm-telefono", e.currentTarget.value);
  pintarCalcomania();
});
$("cal-imprimir").addEventListener("click", () => window.print());
$("cal-png").addEventListener("click", () => descargarPng(maquinaCalcomania.qrString, `sin-morralla-${maquinaCalcomania.id}-codi.png`));
$("cal-cerrar").addEventListener("click", () => $("dialogo-calcomania").close());

// ---------- En vivo ----------

let ws = null;
let intento = 0;
let reintento = null;
let recarga = null;

function marcarVivo(enVivo) {
  const vivo = $("vivo");
  vivo.hidden = false;
  vivo.classList.toggle("en-vivo", enVivo);
  vivo.classList.toggle("sin-conexion", !enVivo);
  vivo.lastElementChild.textContent = enVivo ? "En vivo" : "Reconectando…";
}

function recargarPronto() {
  clearTimeout(recarga);
  recarga = setTimeout(() => cargar().catch(() => {}), 400);
}

async function conectarVivo() {
  if (!clave) return;
  clearTimeout(reintento);
  const viejo = ws;
  ws = null; // su evento close ya no reconecta
  viejo?.close();
  try {
    // El WebSocket se abre con un boleto de 60 s: la clave del portal nunca va en la URL.
    const { boleto } = await api("/api/portal/boleto", { metodo: "POST" });
    ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/portal/en-vivo?boleto=${encodeURIComponent(boleto)}`);
  } catch {
    if (clave) reintento = setTimeout(conectarVivo, Math.min(30_000, 1000 * 2 ** intento++));
    return;
  }
  const este = ws;
  let latido;
  este.addEventListener("open", () => {
    if (ws !== este) return este.close();
    intento = 0;
    marcarVivo(true);
    latido = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send("ping"), 30_000);
  });
  este.addEventListener("message", (m) => {
    if (ws !== este || m.data === "pong") return;
    let evento;
    try {
      evento = JSON.parse(m.data);
    } catch {
      return;
    }
    if (evento.tipo === "pago") {
      const donde = evento.maquinaNombre ? ` en ${evento.maquinaNombre}` : "";
      const monto = deCentavos(evento.montoCentavos);
      avisar(evento.recuperado ? `Pago de ${monto}${donde}, recuperado de pey (su aviso no llegó).` : `Pago de ${monto}${donde}.`);
      cuadrePronto();
    }
    if (evento.tipo === "credito" && evento.estado === "vencido") avisar("Un pago no se sirvió: revisa «Pagos por atender».", "error");
    recargarPronto();
  });
  este.addEventListener("close", () => {
    clearInterval(latido);
    if (!clave || ws !== este) return;
    marcarVivo(false);
    reintento = setTimeout(conectarVivo, Math.min(30_000, 1000 * 2 ** intento++));
  });
}

function cerrarVivo() {
  clearTimeout(reintento);
  const abierto = ws;
  ws = null;
  abierto?.close();
}

// El estado "en línea" de las máquinas depende del latido: se refresca cada 30 s.
setInterval(() => {
  if (clave && document.visibilityState === "visible") cargar().catch(() => {});
}, 30_000);

// ---------- Inicio ----------

function mostrarPanel() {
  $("entrar").hidden = true;
  $("panel").hidden = false;
  $("salir").hidden = false;
  conectarVivo();
  cargarCuadre().catch(() => {});
}

if (clave) cargar().then(mostrarPanel, () => {});

// ---------- Barra lateral: marca la sección que se está viendo ----------

const enlacesSeccion = [...document.querySelectorAll(".secciones a[data-seccion]")];

function marcarSeccion(id) {
  for (const a of enlacesSeccion) {
    const activo = a.dataset.seccion === id;
    a.classList.toggle("activa", activo);
    if (activo) a.setAttribute("aria-current", "location");
    else a.removeAttribute("aria-current");
  }
}

for (const a of enlacesSeccion) a.addEventListener("click", () => marcarSeccion(a.dataset.seccion));

// La última sección puede no llegar a la franja que observa el espía si la página no baja lo suficiente:
// al tocar el final de la página se marca la última sección visible.
addEventListener(
  "scroll",
  () => {
    if (innerHeight + scrollY < document.documentElement.scrollHeight - 4) return;
    const visibles = enlacesSeccion.filter((a) => a.offsetParent !== null);
    const ultima = visibles.at(-1);
    if (ultima) marcarSeccion(ultima.dataset.seccion);
  },
  { passive: true },
);

if ("IntersectionObserver" in window && enlacesSeccion.length > 0) {
  const espia = new IntersectionObserver(
    (entradas) => {
      const visible = entradas.find((e) => e.isIntersecting);
      if (visible) marcarSeccion(visible.target.id);
    },
    { rootMargin: "-15% 0px -70% 0px" },
  );
  for (const a of enlacesSeccion) {
    const destino = document.getElementById(a.dataset.seccion);
    if (destino) espia.observe(destino);
  }
}
