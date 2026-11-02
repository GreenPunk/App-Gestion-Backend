#!/usr/bin/env node
'use strict';

/*
 * chequear_tasacion.js — revisión automática de una tasación comparativa
 *
 * Qué hace: recibe los datos de una tasación (inmueble, resultado, comparables, mercado) y devuelve
 *   · un semáforo (verde / amarillo / rojo) y la confianza que merece el resultado,
 *   · "banderas" con los hechos concretos que las justifican (sin texto de relleno),
 *   · escenarios alternativos (sin atípicos, por grupo de avisos) y un rango de trabajo,
 *   · preguntas para el tasador.
 *
 * No usa IA ni internet y no inventa datos: solo hace cuentas sobre lo recibido. La IA (el agente) toma
 * este resultado y lo explica. Así el costo de tokens es mínimo y los chequeos son siempre los mismos.
 *
 * Uso en consola:   node chequear_tasacion.js tasacion.json
 * Uso como módulo:  const { chequearTasacion } = require('./chequear_tasacion');
 *
 * Los umbrales son criterios de trabajo, no normas: se pueden cambiar pasando `umbrales` en la entrada.
 * Formato de entrada: ver assets/caso-travi-escobar.json.
 */

const UMBRALES = {
  min_comparables_rojo: 3,
  min_comparables_amarillo: 5,
  dias_busqueda_amarillo: 45,
  dias_busqueda_rojo: 90,
  dispersion_media: 0.35,      // (p75 - p25) / mediana de los USD/m² ajustados
  dispersion_alta: 0.6,
  hueco_relativo: 0.3,         // salto entre dos avisos consecutivos / mediana, para hablar de dos grupos
  cercania_comparable: 0.15,   // un comparable "sostiene" el resultado si está a ±15% de su USD/m²
  posicion_mercado_media: 0.15,
  posicion_mercado_alta: 0.3,
  tamano_ratio_media: 1.5,     // superficie del inmueble / superficie media ponderada de los comparables
  tamano_ratio_alta: 2.0,
  antiguedad_dif_media: 15,    // años de diferencia contra la antigüedad media ponderada de los comparables
  antiguedad_dif_alta: 30,
  peso_riesgo: 0.1,            // un comparable con 10% o más del peso ya mueve el resultado
  impacto_atipico_alta: 0.1,   // sacar el atípico cambia el valor en 10% o más
  peso_sumado_a_mano_media: 0.5,
  valor_agente_dif_media: 0.15,
  valor_agente_dif_alta: 0.3,
  conciliacion_tolerancia: 0.03,
  correlacion_min: 0.6,
};

// ── utilidades ──────────────────────────────────────────────
const num = (x) => {
  if (x === null || x === undefined || x === '') return null;
  const n = typeof x === 'string' ? parseFloat(x.replace(',', '.')) : Number(x);
  return Number.isFinite(n) ? n : null;
};
const fmtN = (n, d = 0) => (n == null ? '—' : Number(n).toLocaleString('es-AR', { minimumFractionDigits: d, maximumFractionDigits: d }));
const fmtUsd = (n) => (n == null ? '—' : 'USD ' + fmtN(Math.round(n)));
const fmtPct = (x, d = 0) => (x == null ? '—' : (x >= 0 ? '+' : '−') + fmtN(Math.abs(x) * 100, d) + '%');
const suma = (a) => a.reduce((s, v) => s + v, 0);

function percentil(ord, p) {
  if (!ord.length) return null;
  const idx = (ord.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return ord[lo] + (ord[hi] - ord[lo]) * (idx - lo);
}

function correlacion(xs, ys) {
  const n = xs.length;
  if (n < 3) return null;
  const mx = suma(xs) / n;
  const my = suma(ys) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
}

// Un link sirve si es una dirección web entera y bien formada (no se abre la página: eso lo hace la app)
function revisarLink(url) {
  if (!url || typeof url !== 'string') return { ok: false, motivo: 'no tiene link' };
  if ((url.match(/https?:/gi) || []).length > 1) return { ok: false, motivo: 'el link tiene texto pegado dos veces' };
  let u;
  try { u = new URL(url); } catch (e) { return { ok: false, motivo: 'no es una dirección web válida' }; }
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(u.hostname)) return { ok: false, motivo: `el dominio «${u.hostname}» no es válido` };
  const host = u.hostname.replace(/^www\./i, '');
  if (url.split(host).length - 1 > 1) return { ok: false, motivo: 'el dominio aparece repetido dentro del link' };
  return { ok: true };
}

function supCompDe(s) {
  const dado = num(s.supComp);
  if (dado) return dado;
  return (num(s.supCubierta) || 0) + (num(s.supSemicubierta) || 0) * 0.5 + (num(s.supDescubierta) || 0) * 0.2 + (num(s.supBalcon) || 0) * 0.33;
}

function promedioPonderado(lista, supComp) {
  if (!lista.length) return null;
  const W = suma(lista.map((c) => c.w));
  const avg = W > 0 ? suma(lista.map((c) => c.aj * c.w)) / W : suma(lista.map((c) => c.aj)) / lista.length;
  return { usd_m2: avg, valor: avg * supComp, n: lista.length };
}

const ORDEN = { alta: 3, media: 2, baja: 1 };

// ── chequeo principal ───────────────────────────────────────
function chequearTasacion(entrada, umbralesExtra) {
  const U = { ...UMBRALES, ...(entrada.umbrales || {}), ...(umbralesExtra || {}) };
  const s = entrada.sujeto || {};
  const res = entrada.resultado || {};
  const mer = entrada.mercado || null;
  const supComp = supCompDe(s);
  const valor = num(res.valor_cierre);
  const desc = (num(res.descuento_mercado_pct) || 0) / 100;
  const r = valor && supComp ? valor / supComp : null; // USD/m² del resultado

  const lista = (entrada.comparables || []).map((c) => ({
    ...c,
    aj: num(c.usd_m2_ajustado),
    w: (num(c.peso_pct) || 0) / 100,
    sup: num(c.supComp),
    ant: num(c.antiguedad),
    precioN: num(c.precio),
  }));
  const conDato = lista.filter((c) => c.aj > 0);
  const banderas = [];
  const bandera = (codigo, severidad, audiencia, titulo, hechos, que_hacer) =>
    banderas.push({ codigo, severidad, audiencia, titulo, hechos, que_hacer });

  // Peso: si ninguno trae peso, se reparte parejo
  if (conDato.length && suma(conDato.map((c) => c.w)) === 0) conDato.forEach((c) => { c.w = 1 / conDato.length; });
  const Wtot = suma(conDato.map((c) => c.w)) || 1;

  // 0. cantidad de comparables
  if (conDato.length < U.min_comparables_rojo) {
    bandera('POCOS_COMPARABLES', 'alta', 'tasador', 'Hay muy pocos comparables',
      [`Solo ${conDato.length} comparable(s) con USD/m² calculado.`],
      'No emitir un valor único: ampliar la búsqueda o presentar solo un orden de magnitud.');
  } else if (conDato.length < U.min_comparables_amarillo) {
    bandera('POCOS_COMPARABLES', 'media', 'tasador', 'Pocos comparables',
      [`${conDato.length} comparables con USD/m² calculado (lo cómodo es 5 o más).`],
      'Presentar el valor con un rango y aclarar la cantidad de avisos.');
  }

  // 1. valor del agente
  const va = num(res.valor_agente);
  if (va != null && valor) {
    const razon = va / valor;
    if (razon < 0.01 || razon > 100) {
      const x1000 = va * 1000;
      const plausible = Math.abs(x1000 / valor - 1) <= 0.5;
      bandera('VALOR_AGENTE_MAGNITUD', 'alta', 'tasador', 'El valor sugerido por el agente parece mal cargado',
        [`El agente cargó ${fmtUsd(va)} y el cálculo da ${fmtUsd(valor)} (el valor del agente es ${fmtN(razon * 100, 2)}% del calculado).`,
          plausible ? `Si fueran miles de dólares (${fmtUsd(x1000)}), quedaría ${fmtPct(x1000 / valor - 1)} contra el cálculo.` : 'Ni multiplicado por mil queda en un rango razonable.'],
        'Confirmar con el agente el número exacto antes de imprimir el informe. Una diferencia de ese tamaño casi seguro es un error de tipeo (faltan ceros).');
    } else {
      const dif = va / valor - 1;
      if (Math.abs(dif) >= U.valor_agente_dif_media) {
        bandera('VALOR_AGENTE_DIFERENTE', Math.abs(dif) >= U.valor_agente_dif_alta ? 'alta' : 'media', 'tasador',
          'El agente y el cálculo no coinciden',
          [`Valor del agente ${fmtUsd(va)} contra cálculo ${fmtUsd(valor)} (${fmtPct(dif)}).`],
          'Pedir al agente en qué se basó; si hay una razón concreta (ubicación, estado), registrarla en el informe.');
      }
    }
  }

  // 2. estadística de los comparables y dispersión
  const ords = conDato.map((c) => c.aj).sort((a, b) => a - b);
  const med = percentil(ords, 0.5);
  const p25 = percentil(ords, 0.25);
  const p75 = percentil(ords, 0.75);
  const dispersion = med ? (p75 - p25) / med : null;
  if (dispersion != null && conDato.length >= 4) {
    if (dispersion >= U.dispersion_media) {
      bandera('DISPERSION', dispersion >= U.dispersion_alta ? 'alta' : 'media', 'tasador', 'Los comparables están muy dispersos',
        [`USD/m² ajustado entre ${fmtN(ords[0])} y ${fmtN(ords[ords.length - 1])}; la mitad central va de ${fmtN(p25)} a ${fmtN(p75)} (mediana ${fmtN(med)}).`,
          `La mitad central abarca el ${fmtN(dispersion * 100)}% de la mediana; como criterio de trabajo, hasta 35% se considera una muestra razonablemente pareja.`],
        'Entender qué diferencia a los avisos caros de los baratos antes de promediarlos.');
    }
  }

  // 3. atípicos que igual pesan en el cálculo
  const atipicos = conDato.filter((c) => c.atipico);
  const sinAtip = conDato.filter((c) => !c.atipico);
  const base = promedioPonderado(conDato, supComp);
  const sinAtipEsc = sinAtip.length && atipicos.length ? promedioPonderado(sinAtip, supComp) : null;
  for (const a of atipicos) {
    const impacto = sinAtipEsc && valor ? sinAtipEsc.valor / valor - 1 : null;
    const hechos = [
      `${a.nombre}: ${fmtUsd(a.precioN)}, ${fmtN(a.sup)} m² comp., ${fmtN(num(a.usd_m2))} USD/m² publicado (${fmtN(a.aj)} ajustado).`,
      `La propia app lo marca como «precio atípico» y lo deja afuera de las estadísticas de mercado, pero en la tasación pesa ${fmtN(a.w / Wtot * 100)}%.`,
    ];
    if (a.dato_incompleto) hechos.push('Además es un aviso con dato incompleto.');
    if (impacto != null) hechos.push(`Sin ese aviso el valor sería ${fmtUsd(sinAtipEsc.valor)} (${fmtPct(impacto)} contra el calculado).`);
    const sev = a.w / Wtot >= U.peso_riesgo && impacto != null && Math.abs(impacto) >= U.impacto_atipico_alta ? 'alta'
      : a.w / Wtot >= U.peso_riesgo ? 'media' : 'baja';
    bandera('ATIPICO_EN_EL_CALCULO', sev, 'tasador', `Un comparable atípico influye en el resultado: ${a.nombre}`, hechos,
      'Revisar el aviso (¿galpón, terreno, error de carga?). Si no es comparable, sacarlo del cálculo; si lo es, explicar por qué vale tan poco.');
  }

  // 4. grupos de avisos y hueco donde cae el resultado
  let grupos = null;
  const base2 = sinAtip.length >= 5 ? sinAtip : null;
  if (base2) {
    const ord = [...base2].sort((a, b) => a.aj - b.aj);
    const m2 = percentil(ord.map((c) => c.aj), 0.5);
    let mejor = null;
    for (let i = 0; i < ord.length - 1; i++) {
      const salto = ord[i + 1].aj - ord[i].aj;
      if (!mejor || salto > mejor.salto) mejor = { i, salto };
    }
    if (mejor && m2 && mejor.salto / m2 >= U.hueco_relativo && mejor.i + 1 >= 2 && ord.length - (mejor.i + 1) >= 2) {
      const bajo = ord.slice(0, mejor.i + 1);
      const alto = ord.slice(mejor.i + 1);
      const resumirGrupo = (g, nombre) => {
        const p = promedioPonderado(g, supComp);
        const sups = g.map((c) => c.sup).filter((x) => x != null);
        const ants = g.map((c) => c.ant).filter((x) => x != null);
        return {
          nombre, n: g.length, comparables: g.map((c) => c.nombre),
          usd_m2_desde: Math.min(...g.map((c) => c.aj)), usd_m2_hasta: Math.max(...g.map((c) => c.aj)),
          usd_m2_ponderado: Math.round(p.usd_m2), valor_implicado: Math.round(p.valor),
          sup_min: sups.length ? Math.min(...sups) : null, sup_max: sups.length ? Math.max(...sups) : null,
          sup_media: sups.length ? Math.round(suma(sups) / sups.length) : null,
          antiguedad_media: ants.length ? Math.round(suma(ants) / ants.length) : null,
          peso_pct: Math.round(suma(g.map((c) => c.w)) / Wtot * 100),
        };
      };
      grupos = { bajo: resumirGrupo(bajo, 'bajo'), alto: resumirGrupo(alto, 'alto'), corte_entre: [ord[mejor.i].aj, ord[mejor.i + 1].aj] };
      const difT = (g) => (g.sup_media != null ? Math.abs(supComp - g.sup_media) / supComp : Infinity);
      const difA = (g) => (g.antiguedad_media != null && num(s.antiguedad) != null ? Math.abs(num(s.antiguedad) - g.antiguedad_media) : Infinity);
      grupos.mas_parecido_por_tamano = difT(grupos.bajo) <= difT(grupos.alto) ? 'bajo' : 'alto';
      grupos.mas_parecido_por_antiguedad = difA(grupos.bajo) === Infinity && difA(grupos.alto) === Infinity ? null
        : difA(grupos.bajo) <= difA(grupos.alto) ? 'bajo' : 'alto';
      const enHueco = r != null && r > ord[mejor.i].aj && r < ord[mejor.i + 1].aj;
      if (enHueco) {
        bandera('RESULTADO_EN_EL_HUECO', 'alta', 'tasador', 'El resultado cae entre dos grupos de avisos, donde no hay ningún comparable',
          [`Hay dos grupos: ${grupos.bajo.n} avisos de ${fmtN(grupos.bajo.usd_m2_desde)} a ${fmtN(grupos.bajo.usd_m2_hasta)} USD/m² (${fmtN(grupos.bajo.sup_min)} a ${fmtN(grupos.bajo.sup_max)} m²) y ${grupos.alto.n} avisos de ${fmtN(grupos.alto.usd_m2_desde)} a ${fmtN(grupos.alto.usd_m2_hasta)} USD/m² (${fmtN(grupos.alto.sup_min)} a ${fmtN(grupos.alto.sup_max)} m²).`,
            `El resultado es ${fmtN(r)} USD/m²: queda en el medio, y ninguno de los avisos está cerca.`,
            `Con el grupo bajo el valor sería ${fmtUsd(grupos.bajo.valor_implicado)}; con el grupo alto, ${fmtUsd(grupos.alto.valor_implicado)}.`,
            `Por tamaño, el inmueble se parece más al grupo ${grupos.mas_parecido_por_tamano}${grupos.mas_parecido_por_antiguedad ? ` y por antigüedad al grupo ${grupos.mas_parecido_por_antiguedad}` : ''}.`],
          'El promedio mezcla dos segmentos distintos (por ejemplo, ubicación sobre avenida contra calle secundaria, o locales chicos contra grandes). Definir a cuál pertenece el inmueble y tasar con ese grupo, o presentar el rango.');
      }
    }
  }
  // cercanía: aunque no haya dos grupos claros, ¿algún comparable está cerca del resultado?
  if (r != null && conDato.length) {
    const masCerca = conDato.reduce((m, c) => (Math.abs(c.aj - r) < Math.abs(m.aj - r) ? c : m));
    const dist = Math.abs(masCerca.aj - r) / r;
    if (dist > U.cercania_comparable && !banderas.some((b) => b.codigo === 'RESULTADO_EN_EL_HUECO')) {
      bandera('NINGUN_COMPARABLE_CERCA', 'media', 'tasador', 'Ningún comparable sostiene el resultado',
        [`El resultado es ${fmtN(r)} USD/m² y el aviso más cercano (${masCerca.nombre}) está a ${fmtN(dist * 100)}% (${fmtN(masCerca.aj)} USD/m²).`],
        'Un promedio puede no coincidir con ningún caso real. Mostrar en el informe qué avisos están arriba y cuáles abajo.');
    }
  }

  // 5. posición contra el mercado (estadísticas de la búsqueda)
  if (mer && num(mer.mediana_usd_m2) && r != null) {
    const medAj = num(mer.mediana_usd_m2) * (1 - desc);
    const dif = r / medAj - 1;
    if (Math.abs(dif) >= U.posicion_mercado_media) {
      bandera('POSICION_VS_MERCADO', Math.abs(dif) >= U.posicion_mercado_alta ? 'alta' : 'media', 'tasador',
        `El resultado queda ${dif < 0 ? 'por debajo' : 'por encima'} de la mediana del mercado`,
        [`Mediana de los avisos: ${fmtN(mer.mediana_usd_m2)} USD/m² (${fmtN(medAj)} con el descuento de ${fmtN(desc * 100)}%).`,
          `Resultado: ${fmtN(r)} USD/m² (${fmtPct(dif, 1)} contra esa mediana).`],
        dif < 0 ? 'Entender qué rebaja el valor: ¿comparables pequeños o atípicos que arrastran el promedio, o diferencias reales del inmueble?'
          : 'Entender qué sube el valor y si el inmueble lo justifica.');
    }
  }
  if (mer && mer.precio && valor) {
    // Un valor de cierre se compara con los precios de publicación ya descontados (publicado × (1 − descuento))
    const f = 1 - desc;
    const pp25 = num(mer.precio.p25), pp75 = num(mer.precio.p75), pmed = num(mer.precio.mediana);
    if (pp75 != null && valor > pp75 * f) {
      bandera('VALOR_TOTAL_ALTO_VS_AVISOS', 'media', 'tasador', 'En dólares totales, el valor supera a la mayoría de los avisos',
        [`Valor de cierre estimado ${fmtUsd(valor)}. El 75% de los avisos se publica por menos de ${fmtUsd(pp75)} (${fmtUsd(pp75 * f)} una vez aplicado el descuento de ${fmtN(desc * 100)}%, que es lo comparable con un valor de cierre); mediana publicada ${fmtUsd(pmed)}.`,
          'Un valor de cierre por encima de casi todos los avisos es una señal para revisar, salvo que el inmueble sea claramente más grande o mejor.'],
        'Comparar el inmueble contra los avisos más caros y confirmar que justifica estar ahí.');
    } else if (pp25 != null && valor < pp25 * f) {
      bandera('VALOR_TOTAL_BAJO_VS_AVISOS', 'media', 'tasador', 'En dólares totales, el valor queda por debajo de la mayoría de los avisos',
        [`Valor de cierre estimado ${fmtUsd(valor)}. El 25% de los avisos se publica por menos de ${fmtUsd(pp25)} (${fmtUsd(pp25 * f)} con el descuento de ${fmtN(desc * 100)}%).`],
        'Confirmar que el inmueble es claramente menor o peor que los avisos.');
    }
  }

  // 6. tamaño y antigüedad contra los comparables
  const conSup = conDato.filter((c) => c.sup > 0);
  let tamanoRatio = null;
  if (conSup.length >= 3 && supComp) {
    const Ws = suma(conSup.map((c) => c.w)) || 1;
    const supMedia = suma(conSup.map((c) => c.sup * c.w)) / Ws;
    tamanoRatio = supComp / supMedia;
    const mayorQueTodos = supComp > Math.max(...conSup.map((c) => c.sup));
    const menorQueTodos = supComp < Math.min(...conSup.map((c) => c.sup));
    if (tamanoRatio >= U.tamano_ratio_media || tamanoRatio <= 1 / U.tamano_ratio_media || mayorQueTodos || menorQueTodos) {
      const hechos = [`Superficie comparable del inmueble: ${fmtN(supComp)} m²; media ponderada de los comparables: ${fmtN(supMedia)} m² (el inmueble es ${fmtN(tamanoRatio, 1)} veces).`,
        `Comparables entre ${fmtN(Math.min(...conSup.map((c) => c.sup)))} y ${fmtN(Math.max(...conSup.map((c) => c.sup)))} m².`];
      const x = conSup.filter((c) => !c.atipico);
      const rho = x.length >= 5 ? correlacion(x.map((c) => c.sup), x.map((c) => c.aj)) : null;
      if (rho != null && Math.abs(rho) >= U.correlacion_min) {
        hechos.push(`En esta muestra, a mayor superficie ${rho > 0 ? 'mayor' : 'menor'} USD/m² (correlación ${fmtN(rho, 2)}). ${rho > 0 ? 'Es lo opuesto a lo habitual, y suele indicar que los avisos grandes son otro segmento (mejor ubicación o estado), no que el tamaño suba el precio.' : 'Coincide con lo habitual: los inmuebles grandes pagan menos por m².'}`);
      }
      bandera('TAMANO_FUERA_DE_MUESTRA', tamanoRatio >= U.tamano_ratio_alta || tamanoRatio <= 1 / U.tamano_ratio_alta ? 'alta' : 'media', 'tasador',
        mayorQueTodos ? 'El inmueble es más grande que todos los comparables' : menorQueTodos ? 'El inmueble es más chico que todos los comparables' : 'El inmueble tiene un tamaño bastante distinto al de los comparables',
        hechos, 'El precio por m² no se traslada en línea recta entre tamaños muy distintos: dar más peso a los avisos de superficie parecida.');
    }
  }
  const conAnt = conDato.filter((c) => c.ant != null);
  let antComps = null;
  if (conAnt.length >= 3 && num(s.antiguedad) != null) {
    const Wa = suma(conAnt.map((c) => c.w)) || 1;
    antComps = suma(conAnt.map((c) => c.ant * c.w)) / Wa;
    const dif = num(s.antiguedad) - antComps;
    if (Math.abs(dif) >= U.antiguedad_dif_media) {
      bandera('ANTIGUEDAD_DISTINTA', Math.abs(dif) >= U.antiguedad_dif_alta ? 'alta' : 'media', 'tasador',
        `El inmueble es ${dif > 0 ? 'bastante más antiguo' : 'bastante más nuevo'} que los comparables`,
        [`Antigüedad del inmueble: ${fmtN(num(s.antiguedad))} años; media ponderada de los comparables: ${fmtN(antComps, 1)} años (${fmtN(Math.abs(dif), 1)} años de diferencia).`],
        `Confirmar que los factores de calificación ya descuentan ${dif > 0 ? 'la antigüedad' : 'lo nuevo'}; si no, el valor ${dif > 0 ? 'puede estar sobrevaluado' : 'puede estar subvaluado'}.`);
    }
  }

  // 7. calidad de la evidencia
  const linksMalos = lista.map((c) => ({ c, v: revisarLink(c.link) })).filter((x) => !x.v.ok);
  for (const { c, v } of linksMalos) {
    const w = c.w / Wtot;
    bandera('LINK_INVALIDO', w >= U.peso_riesgo ? 'alta' : 'media', 'tasador', `El link de «${c.nombre}» no sirve`,
      [`${v.motivo}.`, `Ese aviso pesa ${fmtN(w * 100)}% en el cálculo (${fmtUsd(c.precioN)}, ${fmtN(c.aj)} USD/m² ajustado).`],
      'Corregir el link y confirmar que el aviso existe y trae esos datos. Sin link verificable, un comparable no debería sostener el valor.');
  }
  const aMano = conDato.filter((c) => c.sumado_a_mano);
  if (conDato.length && suma(aMano.map((c) => c.w)) / Wtot >= U.peso_sumado_a_mano_media) {
    bandera('EVIDENCIA_CARGADA_A_MANO', 'media', 'tasador', 'La mayor parte del cálculo se apoya en avisos cargados a mano',
      [`${aMano.length} de ${conDato.length} comparables los sumó el tasador sin que la app leyera la publicación (${fmtN(suma(aMano.map((c) => c.w)) / Wtot * 100)}% del peso).`],
      'Comprobar uno por uno que precio, superficie y estado coinciden con lo que dice la publicación.');
  }
  for (const c of conDato) {
    if (c.ant != null && c.ant <= 3 && /regular|malo|refaccion/i.test(c.estado || '')) {
      const esElMasCaro = Math.max(...conDato.map((x) => num(x.usd_m2) || 0)) === num(c.usd_m2);
      bandera('DATO_CONTRADICTORIO', 'media', 'tasador', `Datos contradictorios en «${c.nombre}»`,
        [`Antigüedad ${fmtN(c.ant)} año(s) pero estado «${c.estado}»; ${esElMasCaro ? 'es el aviso de mayor precio por m²' : 'su precio por m² es'} (${fmtN(num(c.usd_m2))} USD/m²).`],
        'Revisar el aviso: puede haber un error en la antigüedad o en el estado.');
    }
    const terreno = num(c.terreno);
    const cub = num(c.supCubierta);
    if (terreno && cub && Math.abs(terreno - cub) / terreno < 0.02) {
      bandera('CUBIERTA_IGUAL_A_TERRENO', 'baja', 'tasador', `«${c.nombre}»: cubierta igual al terreno`,
        [`Superficie cubierta ${fmtN(cub)} m² y terreno ${fmtN(terreno)} m²: es un lote ocupado al 100%, o un dato repetido.`],
        'Verificar si el aviso mezcla los dos datos.');
    }
    if (c.dato_incompleto && !c.atipico && c.w / Wtot >= U.peso_riesgo) {
      bandera('DATO_INCOMPLETO_CON_PESO', 'media', 'tasador', `«${c.nombre}» tiene datos incompletos y pesa ${fmtN(c.w / Wtot * 100)}%`,
        ['La similitud de un aviso incompleto puede salir más alta de lo que sería con todos los datos.'], 'Completar el dato faltante o bajarle el peso.');
    }
  }

  // 8. antigüedad de la búsqueda
  if (mer && mer.fecha_busqueda && entrada.fecha_informe) {
    const dias = Math.round((new Date(entrada.fecha_informe) - new Date(mer.fecha_busqueda)) / 86400000);
    if (Number.isFinite(dias) && dias >= U.dias_busqueda_amarillo) {
      bandera('BUSQUEDA_VIEJA', dias >= U.dias_busqueda_rojo ? 'alta' : 'media', 'tasador', 'La búsqueda de avisos es vieja',
        [`La búsqueda tiene ${dias} días.`], 'Repetir la búsqueda: los precios de oferta cambian.');
    }
  }

  // 9. coherencia interna (para quien desarrolla la app, no para el cliente)
  if (base && valor) {
    const dif = base.valor / valor - 1;
    if (Math.abs(dif) > 0.02) {
      bandera('NO_REPRODUCE_EL_PROMEDIO', 'baja', 'desarrollo', 'El valor no se reproduce con los pesos y USD/m² del informe',
        [`Promedio ponderado de los USD/m² ajustados × ${fmtN(supComp)} m² = ${fmtUsd(base.valor)}; el informe dice ${fmtUsd(valor)} (${fmtPct(dif, 1)}).`], 'Revisar el cálculo (calcTas) o el redondeo.');
    }
  }
  const noConcilian = conDato.map((c) => {
    const usd = num(c.usd_m2);
    const f = num(c.factor_pct);
    if (!usd || f == null) return null;
    const esp = usd * (1 + f / 100) * (1 - desc);
    return { nombre: c.nombre, esperado: Math.round(esp), informe: c.aj, dif: esp / c.aj - 1 };
  }).filter((x) => x && Math.abs(x.dif) > U.conciliacion_tolerancia);
  if (noConcilian.length) {
    bandera('FACTOR_NO_CONCILIA', 'baja', 'desarrollo', 'Con el factor mostrado no se reproduce el USD/m² ajustado de algunos comparables',
      noConcilian.map((x) => `${x.nombre}: USD/m² × (1 + factor) × (1 − descuento) da ${fmtN(x.esperado)}; el informe muestra ${fmtN(x.informe)} (${fmtPct(x.dif, 1)}).`),
      'Ver si el cálculo aplica otro ajuste que el informe no muestra, o si la columna «Factor» se muestra mal.');
  }
  const pub = num(res.precio_publicacion), m10 = num(res.margen10), m20 = num(res.margen20);
  if (pub && valor && m10) {
    const sobreCierre = Math.abs(m10 / (valor * 1.1) - 1) < 0.005;
    const sobrePub = Math.abs(m10 / (pub * 1.1) - 1) < 0.005;
    if (sobreCierre && !sobrePub) {
      bandera('MARGENES_SOBRE_OTRA_BASE', 'media', 'desarrollo', 'Los márgenes +10% y +20% se calculan sobre el valor de cierre, no sobre el precio de publicación sugerido',
        [`Precio de publicación sugerido ${fmtUsd(pub)}; +10% = ${fmtUsd(m10)}${m20 ? `; +20% = ${fmtUsd(m20)}` : ''}.`,
          `El +10% es ${fmtN((m10 / pub - 1) * 100, 1)}% sobre el precio sugerido: en la tabla parecen tres precios de publicación casi iguales y es confuso.`],
        'Definir cuál es el precio recomendado y calcular los márgenes sobre ese mismo precio, o explicarlo en el texto.');
    }
  }

  // ── escenarios y rango ────────────────────────────────────
  const escenarios = [];
  if (base) escenarios.push({ nombre: 'Resultado del informe', usd_m2: Math.round(r || base.usd_m2), valor: Math.round(valor || base.valor) });
  if (sinAtipEsc) escenarios.push({ nombre: 'Sin los comparables atípicos', usd_m2: Math.round(sinAtipEsc.usd_m2), valor: Math.round(sinAtipEsc.valor), cantidad: sinAtipEsc.n });
  if (grupos) {
    escenarios.push({ nombre: 'Solo el grupo de avisos más baratos', usd_m2: grupos.bajo.usd_m2_ponderado, valor: grupos.bajo.valor_implicado, cantidad: grupos.bajo.n });
    escenarios.push({ nombre: 'Solo el grupo de avisos más caros', usd_m2: grupos.alto.usd_m2_ponderado, valor: grupos.alto.valor_implicado, cantidad: grupos.alto.n });
  }
  if (mer && num(mer.valor_por_mediana_con_descuento)) escenarios.push({ nombre: 'Mediana de todos los avisos, con descuento', valor: Math.round(num(mer.valor_por_mediana_con_descuento)) });

  let rango = null;
  const centroValor = valor || (base && base.valor);
  if (grupos) {
    rango = { bajo: grupos.bajo.valor_implicado, alto: grupos.alto.valor_implicado, criterio: 'entre el valor del grupo de avisos más baratos y el del grupo más caro' };
  } else if (sinAtip.length >= 3 && p25 != null) {
    const o = sinAtip.map((c) => c.aj).sort((a, b) => a - b);
    rango = { bajo: Math.round(percentil(o, 0.25) * supComp), alto: Math.round(percentil(o, 0.75) * supComp), criterio: 'mitad central de los USD/m² ajustados (sin atípicos) por la superficie del inmueble' };
  }
  if (rango && centroValor) rango.ancho_relativo = Number(((rango.alto - rango.bajo) / centroValor).toFixed(2));

  // ── semáforo ──────────────────────────────────────────────
  banderas.sort((a, b) => ORDEN[b.severidad] - ORDEN[a.severidad]);
  const delTasador = banderas.filter((b) => b.audiencia === 'tasador');
  const semaforo = delTasador.some((b) => b.severidad === 'alta') ? 'rojo' : delTasador.some((b) => b.severidad === 'media') ? 'amarillo' : 'verde';
  const confianza = { rojo: 'baja', amarillo: 'media', verde: 'alta' }[semaforo];
  const formato = semaforo === 'rojo' || (rango && rango.ancho_relativo > 0.35) ? 'rango' : 'valor_unico';

  // preguntas concretas para el tasador (derivadas de las banderas)
  const preguntas = [];
  const hay = (c) => banderas.some((b) => b.codigo === c);
  if (hay('VALOR_AGENTE_MAGNITUD')) preguntas.push(`¿Cuál es el valor sugerido por el agente? Figura ${fmtUsd(va)}.`);
  if (hay('RESULTADO_EN_EL_HUECO') && grupos) preguntas.push(`¿El inmueble se parece más a los avisos de ${fmtN(grupos.alto.usd_m2_desde)}–${fmtN(grupos.alto.usd_m2_hasta)} USD/m² o a los de ${fmtN(grupos.bajo.usd_m2_desde)}–${fmtN(grupos.bajo.usd_m2_hasta)}? ¿Qué los diferencia (ubicación, frente, estado, destino)?`);
  for (const a of atipicos) preguntas.push(`¿Qué es «${a.nombre}»? Sale a ${fmtN(num(a.usd_m2))} USD/m²: ¿es comparable o hay un error de carga?`);
  for (const { c } of linksMalos) preguntas.push(`¿Cuál es el link correcto de «${c.nombre}»?`);
  if (hay('ANTIGUEDAD_DISTINTA')) preguntas.push('¿Los factores de calificación ya descuentan la antigüedad del inmueble?');

  const similitudPond = conDato.length ? suma(conDato.map((c) => (num(c.similitud_pct) || 0) * c.w)) / Wtot : null;
  return {
    semaforo,
    confianza,
    formato_recomendado: formato,
    resumen: {
      inmueble: `${s.tipologia || ''} ${fmtN(supComp, 0)} m² comparables`.trim(),
      valor_cierre: valor, precio_publicacion: pub, usd_m2_resultado: r != null ? Math.round(r) : null,
      descuento_mercado_pct: desc * 100,
      comparables: conDato.length,
      usd_m2_ajustado: { min: ords[0] ?? null, p25: p25 != null ? Math.round(p25) : null, mediana: med != null ? Math.round(med) : null, p75: p75 != null ? Math.round(p75) : null, max: ords[ords.length - 1] ?? null },
      dispersion_relativa: dispersion != null ? Number(dispersion.toFixed(2)) : null,
      tamano_relativo: tamanoRatio != null ? Number(tamanoRatio.toFixed(2)) : null,
      antiguedad_media_comparables: antComps != null ? Number(antComps.toFixed(1)) : null,
      similitud_media_ponderada_pct: similitudPond != null ? Math.round(similitudPond) : null,
    },
    banderas,
    grupos,
    escenarios,
    rango_de_trabajo: rango,
    preguntas_para_el_tasador: preguntas,
    comparables: lista.map((c) => ({
      nombre: c.nombre, precio: c.precioN, sup: c.sup, usd_m2_ajustado: c.aj, peso_pct: Math.round(c.w * 100), antiguedad: c.ant, estado: c.estado || null,
      grupo: c.atipico ? 'atípico' : grupos ? (grupos.bajo.comparables.includes(c.nombre) ? 'bajo' : grupos.alto.comparables.includes(c.nombre) ? 'alto' : null) : null,
    })),
    umbrales_usados: U,
  };
}

module.exports = { chequearTasacion, revisarLink, UMBRALES };

if (require.main === module) {
  const fs = require('fs');
  const arg = process.argv[2];
  const texto = arg && arg !== '-' ? fs.readFileSync(arg, 'utf8') : fs.readFileSync(0, 'utf8');
  const salida = chequearTasacion(JSON.parse(texto));
  const compacto = process.argv.includes('--compacto');
  if (compacto) delete salida.umbrales_usados;
  process.stdout.write(JSON.stringify(salida, null, compacto ? 0 : 2) + '\n');
}
