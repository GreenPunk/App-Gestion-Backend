'use strict';
/*
 * analisisTasacion.js — endpoint «Generar análisis» de Tasaciones (etapa H, Fase 16)
 *
 * Montaje (en server.js, igual que comparables.js):
 *   const { crearModuloAnalisisTasacion } = require('./analisisTasacion');
 *   app.use('/api/analisis-tasacion', crearModuloAnalisisTasacion({ SB_URL, SB_KEY, sbQuery, anthropic }));
 *
 * Dos modos (campo `entrada.proposito`): `propietario` (por defecto, texto para el propietario, nueve secciones) e `interno`
 * (posicionamiento de precio para el martillero: neutral, publicación contra publicación, escenarios por segmento sin promediar).
 *
 * El código revisa, el modelo explica: el chequeador corre acá de nuevo (no se confía en el semáforo que manda el
 * navegador) y el modelo solo recibe su resultado, sin búsquedas web. Sin dependencias nuevas.
 *
 * Seguridad: igual que el resto de la app (Comparables), el navegador manda `tenant_id` y el servidor comprueba que
 * exista en `tenants`; no hay sesión de usuario (punto 30 del plan). Tope de ANALISIS_LIMITE_HORA análisis por hora
 * y por tenant. Si más adelante la app usa sesiones de Supabase, poner ANALISIS_EXIGE_SESION=1 y el navegador
 * tendrá que mandar el token en Authorization.
 */
const crypto = require('crypto');
const express = require('express');
const { chequearTasacion } = require('./chequear_tasacion');

const MODELOS = {
  sonnet: process.env.ANALISIS_MODEL_SONNET || 'claude-sonnet-5-5',
  haiku: process.env.ANALISIS_MODEL_HAIKU || 'claude-haiku-5-5',
};
const MODELO_POR_DEFECTO = process.env.ANALISIS_MODEL_DEFAULT === 'haiku' ? 'haiku' : 'sonnet';
const LIMITE_POR_HORA = Number(process.env.ANALISIS_LIMITE_HORA || 20);
// Tope de salida. Los modelos nuevos pueden gastar parte en razonar antes de escribir; con 2500 se cortaba (stop_reason: max_tokens).
// Solo se factura lo que se usa. Se puede cambiar con la variable ANALISIS_MAX_TOKENS en Render.
const MAX_TOKENS = Number(process.env.ANALISIS_MAX_TOKENS || 8000);

// Los modelos 5.x piensan por defecto y ese pensamiento cuenta para max_tokens aunque no se muestre (era la causa del texto vacío).
// Para redactar a partir de un JSON ya calculado no hace falta: Sonnet 5.5 rechaza `disabled` (400) y se apaga con `between_tools`;
// Haiku 5.5 acepta `disabled`. Si en Render se cargan otros modelos en ANALISIS_MODEL_*, poner ANALISIS_PENSAMIENTO=default para no mandar el parámetro.
const PENSAMIENTO = process.env.ANALISIS_PENSAMIENTO === 'default' ? {} : { sonnet: { type: 'between_tools' }, haiku: { type: 'disabled' } };

const SECCIONES = ['resumen', 'que_se_comparo', 'como_leer_los_numeros', 'que_muestra_el_mercado', 'donde_queda', 'a_favor_y_en_contra', 'confiabilidad', 'precio_de_publicacion', 'proximos_pasos'];

const INSTRUCCIONES = `Sos el redactor de análisis de mercado de una inmobiliaria argentina. Recibís el resultado de una revisión automática de una tasación comparativa (semáforo, banderas, escenarios, rango, comparables) y escribís el texto que leerá el PROPIETARIO dentro del informe.

# Qué recibís y qué no
- Recibís un JSON con los hechos. Todas las cuentas ya están hechas: no recalcules, no estimes, no cites valores de mercado de memoria ni contexto macroeconómico, de obras o de zona que no esté en el JSON.
- Si el JSON trae \`precio_actual_publicacion\`, es el precio con el que hoy está publicado el inmueble (no un valor tasado por un agente): compará publicación contra publicación y no pidas fundamentos de ese número.
- Los avisos son precios de oferta. El descuento de oferta a cierre es un criterio de la inmobiliaria: se dice «se aplica un descuento del X%», nunca «el mercado descuenta X%».
- La causa de una diferencia de precios (ubicación, estado, destino) es siempre una hipótesis a confirmar, nunca un hecho.

# Tono
- Profesional y cálido a la vez: español rioplatense neutro e impersonal con cercanía («se estima», «su local», «conviene confirmar»). Sin «vos» ni «tú» directos, sin exclamaciones, sin diminutivos, sin jerga sin explicar.
- Preciso: cifras redondeadas con su unidad (USD 810.600; «unos USD 1.060.000»), cada número sale del JSON, términos técnicos explicados con los números del caso la primera vez que aparecen.
- Serio: frases cortas y concretas; sin promesas ni garantías; nunca digas que un valor «es correcto» o «es el valor de mercado».
- Favorable al cliente, sin falsear: empezá por lo que SÍ sostiene el valor según los datos (tamaño, cantidad de avisos parejos, estado, avisos cercanos al resultado) y presentá lo incierto como un paso concreto para afinar la estimación, no como una falla. Mostrá el rango completo, también el extremo alto cuando los datos lo respaldan. Lo que no corresponde: ocultar o suavizar una observación de severidad alta, inflar un valor, omitir el extremo bajo de un rango, ni usar eufemismos que cambien la conclusión («confianza baja» se dice «confianza baja»).

# Según el semáforo
- verde: valor único con su explicación; confianza alta.
- amarillo: valor con rango corto y las advertencias explicadas; confianza media.
- rojo: no hay valor único defendible. Presentá el informe como PRELIMINAR y en rango, explicá en una frase por qué, y en precio_de_publicacion NO recomiendes un precio único: explicá qué falta definir.
- No le cuentes al propietario errores de carga, links rotos ni problemas del sistema: se traducen a «datos por confirmar» o a un próximo paso.

# Salida
Respondé SOLO con un objeto JSON, sin texto antes ni después ni bloques de código, con estas claves:
- resumen (string, 3 a 5 líneas: valor o rango, confianza y motivo principal)
- que_se_comparo (string: cantidad de avisos, zona, tipo, fecha; precios de oferta y descuento)
- como_leer_los_numeros (string: mediana, rango central y USD/m² con los números del caso)
- que_muestra_el_mercado (string: forma de la muestra, grupos y avisos que se alejan, con su efecto en dólares)
- donde_queda (string: el inmueble frente a los avisos más parecidos y frente a la muestra)
- a_favor_y_en_contra (array de {"tema": string, "texto": string}: solo factores que salen de los datos; aclarar si el cálculo lo considera)
- confiabilidad (string: semáforo en palabras y los dos o tres motivos principales)
- precio_de_publicacion (string)
- proximos_pasos (array de 2 a 4 strings: acciones concretas y verificables)
Largo total de referencia: 500 a 700 palabras.`;


// ── Modo interno: posicionamiento de precio para el martillero (Fase 17) ──
const SECCIONES_INTERNO = ['donde_estamos', 'contra_los_avisos', 'por_tramo_de_superficie', 'escenarios_por_segmento', 'sensibilidad_superficie', 'que_falta_saber_para_decidir_el_segmento', 'datos_a_verificar'];
const LISTAS_INTERNO = ['escenarios_por_segmento', 'que_falta_saber_para_decidir_el_segmento', 'datos_a_verificar'];

const INSTRUCCIONES_INTERNO = `Sos un analista que asiste a un martillero. Recibís el resultado de un chequeo automático (JSON). Redactá, en español impersonal y claro, un análisis para USO INTERNO: el martillero quiere ver los precios de la zona y dónde está parado el precio actual de publicación. No tenés interés en que el precio actual salga alto ni bajo, y este texto no es para el propietario.

# Reglas
1. Usá solo números del JSON. No recalcules ni redondees de forma que cambie la lectura. Para el mercado usá \`posicionamiento.mercado_calculado\` (mínimo, máximo, antigüedad media y superficies ya calculados). No confundas el rango central (p25 a p75) con el total de avisos.
2. Compará publicación contra publicación. El valor de cierre del informe se expresa como \`publicacion_equivalente\` en cada escenario.
3. Mostrá los escenarios por segmento (\`grupos\` y \`escenarios\`) uno al lado del otro. No los promedies y no elijas uno, salvo que \`posicionamiento.segmento_elegido_por_el_tasador\` lo indique (en ese caso, decí que lo eligió el tasador).
4. Dato, interpretación y recomendación van separados. La causa de que haya dos grupos (ubicación, frente, estado, destino) es una hipótesis: la app no la conoce. Si hay \`contexto_del_tasador\`, citalo tal cual; no lo amplíes.
5. No afirmes que el precio actual es correcto, alto o bajo. Decí dónde queda en cada escenario y de qué depende la conclusión. Si la muestra no permite confirmar ni refutar el precio, decilo.
6. No digas «lo opuesto a lo habitual» ni nada sobre cómo suelen comportarse los precios si no sale de los datos. No cites valores de mercado, contexto macroeconómico ni de zona que no estén en el JSON.
7. Los avisos son precios de oferta. El descuento de oferta a cierre es un criterio de la inmobiliaria («se aplica un descuento del X%»).
8. Rentabilidad y cierres solo si vienen en el JSON (no nulos), con sus advertencias: renta bruta; alquileres pedidos, no de contrato; pocos cierres no son una mediana. Si no hay, no los menciones ni los inventes.
9. Los tramos de superficie con 1 o 2 avisos se aclaran como «pocos avisos», no como una mediana.
10. Los comparables excluidos por el tasador (\`comparables_excluidos_por_el_tasador\`) se mencionan con su motivo; si todavía pesan en el informe, decilo.
11. Los errores de carga, links rotos y datos dudosos van al final, en \`datos_a_verificar\`. Cifras con su unidad (USD 548.000; USD 1.130/m²; 13,5%).

# Salida
Respondé SOLO con un objeto JSON, sin texto antes ni después ni bloques de código, con estas claves:
- donde_estamos (string, 3 a 5 líneas: precio actual, dónde queda contra los avisos y contra el resultado del informe, y si la muestra lo confirma o no)
- contra_los_avisos (string: USD/m² y precio total del precio actual contra los avisos: ranking, mediana, mínimo y máximo)
- por_tramo_de_superficie (string: por tramo, con la cantidad de avisos de cada uno)
- escenarios_por_segmento (array de {"escenario": string, "valor_de_cierre": string, "publicacion_equivalente": string, "diferencia_con_precio_actual": string})
- sensibilidad_superficie (string: qué cambia al contar por m² cubierto en vez de homologado)
- rentabilidad (string, solo si el JSON trae rentabilidad)
- cierres (string, solo si el JSON trae cierres)
- que_falta_saber_para_decidir_el_segmento (array de strings: preguntas concretas sobre ubicación, frente, estado y destino)
- datos_a_verificar (array de strings)
- revision_tasador (string, opcional: la observación más importante de la revisión automática)
Largo total de referencia: 450 a 650 palabras.`;

const aHash = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 16);

// Extrae el objeto JSON del texto del modelo (tolera comentarios o ``` alrededor)
function leerJson(texto) {
  const t = String(texto || '');
  const ini = t.indexOf('{');
  const fin = t.lastIndexOf('}');
  if (ini < 0 || fin <= ini) return null;
  try { return JSON.parse(t.slice(ini, fin + 1)); } catch { return null; }
}

function validarSecciones(o, interno = false) {
  if (!o || typeof o !== 'object') return 'la respuesta no es un objeto';
  const lista = interno ? SECCIONES_INTERNO : SECCIONES;
  for (const k of lista) if (o[k] == null || o[k] === '') return `falta «${k}»`;
  if (interno) {
    for (const k of LISTAS_INTERNO) if (!Array.isArray(o[k])) return `«${k}» debe ser una lista`;
    return null;
  }
  if (!Array.isArray(o.a_favor_y_en_contra)) return '«a_favor_y_en_contra» debe ser una lista';
  if (!Array.isArray(o.proximos_pasos)) return '«proximos_pasos» debe ser una lista';
  return null;
}

// Todas las cifras (≥ 1000) del texto deben salir de los datos, con redondeo de hasta 1,5%.
// No bloquea: devuelve advertencias para que el tasador revise.
function numerosDe(valor, acc = []) {
  if (valor == null) return acc;
  if (typeof valor === 'number') { if (Number.isFinite(valor)) acc.push(Math.abs(valor)); return acc; }
  if (typeof valor === 'string') {
    for (const m of valor.matchAll(/\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:,\d+)?/g)) acc.push(aNumero(m[0]));
    return acc;
  }
  if (Array.isArray(valor)) { valor.forEach((v) => numerosDe(v, acc)); return acc; }
  if (typeof valor === 'object') Object.values(valor).forEach((v) => numerosDe(v, acc));
  return acc;
}
const aNumero = (s) => parseFloat(String(s).replace(/\./g, '').replace(',', '.'));
function cifrasAjenas(secciones, chequeo, entrada) {
  const fuente = numerosDe([chequeo, entrada]).filter((n) => n >= 100);
  const texto = JSON.stringify(secciones);
  const ajenas = new Set();
  for (const m of texto.matchAll(/\d{1,3}(?:\.\d{3})+(?:,\d+)?/g)) {
    const n = aNumero(m[0]);
    if (n < 1000) continue;
    const ok = fuente.some((f) => Math.abs(f - n) / n <= 0.015) || (n >= 1000 && n <= 3000 && fuente.some((f) => Math.abs(f - n) <= 1));
    if (!ok) ajenas.add(m[0]);
  }
  return [...ajenas];
}

const usoPorTenant = new Map(); // tenant → [timestamps]
function dentroDelLimite(clave) {
  const ahora = Date.now();
  const l = (usoPorTenant.get(clave) || []).filter((t) => ahora - t < 3600000);
  if (l.length >= LIMITE_POR_HORA) { usoPorTenant.set(clave, l); return false; }
  l.push(ahora); usoPorTenant.set(clave, l); return true;
}

function crearModuloAnalisisTasacion({ anthropic, SB_URL, SB_KEY, sbQuery, registrarConsumo }) {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const router = express.Router();
  router.use(express.json({ limit: '1mb' }));

  async function verificarSesion(req) {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token) return null;
    const r = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${token}` } });
    if (!r.ok) return null;
    return r.json();
  }

  router.post('/generar', async (req, res) => {
    try {
      if (process.env.ANALISIS_EXIGE_SESION === '1') {
        const user = await verificarSesion(req);
        if (!user || !user.id) return res.status(401).json({ error: 'Sesión no válida' });
      }
      const tenantId = req.body?.tenant_id;
      if (!tenantId || !UUID_RE.test(tenantId)) return res.status(400).json({ error: 'Falta tenant_id' });
      const filas = await sbQuery('tenants', `id=eq.${tenantId}&select=id`);
      if (!Array.isArray(filas) || !filas.length) return res.status(403).json({ error: 'Tenant desconocido' });
      if (!dentroDelLimite(String(tenantId))) return res.status(429).json({ error: `Límite de ${LIMITE_POR_HORA} análisis por hora alcanzado` });

      const entrada = req.body?.entrada;
      if (!entrada || !Array.isArray(entrada.comparables) || !entrada.resultado) return res.status(400).json({ error: 'Faltan los datos de la tasación' });

      const clave = MODELOS[req.body?.modelo] ? req.body.modelo : MODELO_POR_DEFECTO;
      const interno = entrada.proposito === 'interno';
      const chequeo = chequearTasacion(entrada);
      const datos = { ...chequeo };
      delete datos.umbrales_usados;
      datos.banderas = datos.banderas.filter((b) => b.audiencia === 'tasador');   // lo de «desarrollo» no va al modelo
      datos.inmueble = entrada.sujeto;
      datos.mercado = entrada.mercado;

      const pedido = {
        model: MODELOS[clave], max_tokens: MAX_TOKENS,
        system: interno ? INSTRUCCIONES_INTERNO : INSTRUCCIONES,
        messages: [{ role: 'user', content: 'Datos de la revisión (JSON):\n' + JSON.stringify(datos) }],
      };
      let msg;
      try {
        msg = await anthropic.messages.create(PENSAMIENTO[clave] ? { ...pedido, thinking: PENSAMIENTO[clave] } : pedido);
      } catch (e) {
        // Si el modelo configurado en Render no acepta ese parámetro de pensamiento, se reintenta sin él (una sola vez)
        if (PENSAMIENTO[clave] && e?.status === 400 && /thinking/i.test(String(e?.message || ''))) {
          console.warn('[analisis-tasacion] el modelo rechazó el parámetro thinking; se reintenta sin él:', String(e.message).slice(0, 200));
          msg = await anthropic.messages.create(pedido);
        } else throw e;
      }
      const texto = (msg.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      const secciones = leerJson(texto);
      const falla = validarSecciones(secciones, interno);
      const uso = { input_tokens: msg.usage?.input_tokens || 0, output_tokens: msg.usage?.output_tokens || 0 };
      if (registrarConsumo) { try { registrarConsumo({ tenantId, modelo: MODELOS[clave], ...uso, origen: 'analisis-tasacion' }); } catch { /* no frena */ } }
      if (falla && msg.stop_reason === 'max_tokens') {
        console.warn('[analisis-tasacion] respuesta cortada por max_tokens (' + MAX_TOKENS + ') | salida:', uso.output_tokens, '| inicio:', texto.slice(0, 200));
        return res.status(502).json({ error: 'El modelo no alcanzó a terminar el análisis. Probá de nuevo.', detalle: `respuesta cortada por el límite de ${MAX_TOKENS} tokens` });
      }
      if (falla) {
        console.warn('[analisis-tasacion] respuesta inválida:', falla, '| stop_reason:', msg.stop_reason, '| inicio:', texto.slice(0, 200));
        return res.status(502).json({ error: 'No pude interpretar la respuesta del modelo. Probá de nuevo.', detalle: falla });
      }
      const limpias = {};
      const clavesSalida = interno ? [...SECCIONES_INTERNO, 'rentabilidad', 'cierres', 'revision_tasador'] : SECCIONES;
      for (const k of clavesSalida) if (secciones[k] != null && secciones[k] !== '') limpias[k] = secciones[k];
      const ajenas = cifrasAjenas(limpias, chequeo, entrada);
      res.json({
        secciones: limpias, modo: interno ? 'interno' : 'propietario', modelo: MODELOS[clave], uso, semaforo: chequeo.semaforo, hash_servidor: aHash(entrada),
        advertencias: ajenas.length ? [`cifras que no salen de los datos: ${ajenas.join(', ')}`] : [],
      });
    } catch (e) {
      console.error('[analisis-tasacion]', e);
      res.status(500).json({ error: 'No se pudo generar el análisis', detalle: String(e?.message || e) });
    }
  });

  return router;
}

module.exports = { crearModuloAnalisisTasacion, INSTRUCCIONES, INSTRUCCIONES_INTERNO, SECCIONES_INTERNO, leerJson, validarSecciones, cifrasAjenas, SECCIONES };
