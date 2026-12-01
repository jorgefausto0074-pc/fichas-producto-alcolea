// Cifra los PDF, los sube a la rama actualizacion-pendiente y espera el informe. No registra el token ni los PDF.

import { abrirPaquete, empaquetarIndice, sha256Hex } from './descifrar.js';
import {
  esperarRun, mensajeFallo, nuevaSolicitud, reemplazarPendiente, sanear,
} from './github.js';

export { mensajeFallo, nuevaSolicitud, sanear };

// Límite de la API de GitHub para un blob: 100 MB de JSON (el PDF va en base64, +33 %).
export const MAX_BYTES = 60 * 1024 * 1024;

/** Grupo por el nombre del archivo. La revisión lo confirma después por el contenido (casilla Aséptico). */
export function clasificarPdf(nombre) {
  const n = String(nombre || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (/no[\s_-]*aseptic/.test(n)) return 'No asépticos';
  if (/aseptic/.test(n)) return 'Asépticos';
  return '';
}

/** Fecha que lleva el nombre del informe (AAMMDD al principio, p. ej. «261130 Informe…» → 30/11/2026). */
export function fechaDeNombre(nombre) {
  const m = String(nombre || '').match(/^(\d{2})(\d{2})(\d{2})\b/);
  if (!m) return '';
  const [, aa, mm, dd] = m;
  if (+mm < 1 || +mm > 12 || +dd < 1 || +dd > 31) return '';
  return `${dd}/${mm}/20${aa}`;
}

const nombreDe = (file) => String(file?.name || 'informe.pdf').split(/[/\\]/).pop();

/**
 * Junta lo elegido (selector o arrastrar) con lo que ya había: cada grupo se queda con el último PDF.
 * Devuelve { lista, avisos }. No lee el contenido.
 */
export function juntarPdfs(previos, nuevos) {
  const avisos = [];
  const lista = [...(previos || [])];
  for (const f of [...(nuevos || [])]) {
    const nombre = nombreDe(f);
    if (!/\.pdf$/i.test(nombre) && f.type !== 'application/pdf') {
      avisos.push(`«${nombre}» no es un PDF y no se ha añadido.`);
      continue;
    }
    const grupo = clasificarPdf(nombre);
    const i = lista.findIndex((g) => nombreDe(g) === nombre || (grupo && clasificarPdf(nombreDe(g)) === grupo));
    if (i >= 0) {
      if (nombreDe(lista[i]) !== nombre) avisos.push(`«${nombre}» sustituye a «${nombreDe(lista[i])}» (mismo grupo).`);
      lista[i] = f;
    } else lista.push(f);
  }
  while (lista.length > 2) avisos.push(`Solo caben dos PDF. Se ha quitado «${nombreDe(lista.shift())}».`);
  return { lista, avisos };
}

export async function leerPdfs(files) {
  const lista = [...files];
  if (lista.length < 1 || lista.length > 2) {
    throw Object.assign(new Error('Elige uno o dos PDF: asépticos, no asépticos, o los dos.'), { code: 'pdf' });
  }
  const g = lista.map((f) => clasificarPdf(nombreDe(f)));
  if (g.length === 2 && g[0] && g[0] === g[1]) {
    throw Object.assign(new Error(`Los dos PDF parecen de ${g[0].toLowerCase()}. Elige uno de asépticos y otro de no asépticos.`), { code: 'pdf' });
  }
  const total = lista.reduce((n, f) => n + (f.size || 0), 0);
  if (total > MAX_BYTES) {
    throw Object.assign(new Error(`Los PDF ocupan ${(total / 1048576).toFixed(0)} MB y GitHub admite hasta 60 MB. Envía uno cada vez.`), { code: 'pdf' });
  }
  const salida = [];
  for (const file of lista) {
    const nombre = nombreDe(file);
    let bytes;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      throw Object.assign(new Error(`No se puede leer «${nombre}». Si está abierto en otro programa o en OneDrive sin descargar, ciérralo o descárgalo y vuelve a elegirlo.`), { code: 'pdf' });
    }
    const cabecera = new TextDecoder().decode(bytes.subarray(0, 5));
    if (cabecera !== '%PDF-') throw Object.assign(new Error(`«${nombre}» no es un PDF.`), { code: 'pdf' });
    salida.push({ nombre, bytes });
  }
  return salida;
}

/**
 * Revisión que ya está en GitHub (de esta ventana o de otra, de hoy o de otro día).
 * Solo lee la parte pública: resultado.json e informe.json (fecha y recuentos, sin datos de fichas).
 */
export async function revisionPendiente(gh) {
  const pendiente = await gh.pendiente();
  if (!pendiente) return null;
  const leer = async (n) => {
    try { return JSON.parse(new TextDecoder().decode(await gh.bajar(pendiente, n))); } catch (err) { if (err?.code === 'sin-asset') return null; throw err; }
  };
  const resultado = await leer('resultado.json');
  const informe = await leer('informe.json');
  const subida = gh.fechaPendiente ? await gh.fechaPendiente(pendiente).catch(() => '') : '';
  return {
    pendiente,
    subida,
    lista: !!(resultado?.ok && resultado.modo === 'revisar' && informe),
    resultado,
    generado: informe?.generado || '',
    resumen: informe?.resumen || null,
    base: informe?.base_sha256_datos_enc || '',
  };
}

/** Registro visible de la última actualización, a partir de formato.json (público, sin datos de fichas). */
export function registroPublicacion(formato) {
  if (!formato) return null;
  const pub = formato.publicacion || {};
  const nombres = pub.pdfs || formato.fuentes || [];
  return {
    pdfs: nombres.map((nombre) => ({ nombre, grupo: clasificarPdf(nombre), fecha: fechaDeNombre(nombre) })),
    datos: formato.datos_generados || '',
    publicado: pub.fecha || formato.generado || '',
    por: pub.por || '',
    via: pub.via || '',
  };
}

export async function cifrarEntrada(password, archivos) {
  const meta = [];
  const partes = [];
  let offset = 0;
  for (const archivo of archivos) {
    const sha256 = await sha256Hex(archivo.bytes);
    meta.push({ nombre: archivo.nombre, offset, longitud: archivo.bytes.length, sha256 });
    partes.push(archivo.bytes);
    offset += archivo.bytes.length;
  }
  const blob = new Uint8Array(offset);
  let o = 0;
  for (const parte of partes) {
    blob.set(parte, o);
    o += parte.length;
  }
  return empaquetarIndice(password, { tipo: 'entrada', archivos: meta }, blob);
}

export async function subirRevision(gh, { password, archivos, solicitud }) {
  const { enc, formato } = await cifrarEntrada(password, archivos);
  const json = new TextEncoder().encode(JSON.stringify(formato));
  const pendiente = await reemplazarPendiente(gh, [
    { nombre: 'entrada.enc', bytes: enc },
    { nombre: 'entrada.json', bytes: json },
  ]);
  await gh.dispatch('revisar', solicitud);
  return pendiente;
}

export async function informeDeRelease(gh, password) {
  const pendiente = await gh.pendiente();
  if (!pendiente) throw new Error('No está la actualización pendiente.');
  let resultado = null;
  try {
    resultado = JSON.parse(new TextDecoder().decode(await gh.bajar(pendiente, 'resultado.json')));
  } catch (err) {
    if (err?.code !== 'sin-asset') throw err;
  }
  const enc = await gh.bajar(pendiente, 'informe.enc');
  const formato = JSON.parse(new TextDecoder().decode(await gh.bajar(pendiente, 'informe.json')));
  const paquete = await abrirPaquete(password, formato, enc);
  if (paquete.doc?.tipo !== 'pendiente' && paquete.indice?.tipo !== 'pendiente') {
    throw new Error('El informe no es válido.');
  }
  return {
    cambios: paquete.cambios,
    doc: paquete.doc,
    resultado,
    pendiente,
  };
}

export async function seguir(gh, {
  solicitud, desde, esperar, intervalo, limite, progreso,
}) {
  return esperarRun(gh, {
    solicitud, desde, esperar, intervalo, limite, progreso,
  });
}

export async function leerResultado(gh) {
  const pendiente = await gh.pendiente();
  if (!pendiente) return null;
  try {
    return JSON.parse(new TextDecoder().decode(await gh.bajar(pendiente, 'resultado.json')));
  } catch (err) {
    if (err?.code === 'sin-asset') return null;
    throw err;
  }
}

export async function descartar(gh) {
  await gh.borrarPendiente();
}

/** Identificador de la ejecución de publicar con quién aprueba («<id> · <nombre>»); el CI lo guarda en formato.json. */
export function solicitudConQuien(solicitud, quien = '') {
  const nombre = String(quien || '').replace(/[^\p{L}\p{N} .,'()ºª-]/gu, '').trim().slice(0, 80);
  return nombre ? `${solicitud} · ${nombre}` : solicitud;
}

export async function aprobar(gh, solicitud) {
  await gh.dispatch('aplicar', solicitud);
}
