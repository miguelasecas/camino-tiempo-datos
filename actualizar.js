// Robot de previsiones de la app del Camino.
// Lo ejecuta GitHub Actions cada hora (ver .github/workflows/actualizar.yml):
//  1) descarga de AEMET la previsión horaria de cada municipio de municipios.json;
//  2) se queda solo con lo que usa la app;
//  3) escribe publicar/previsiones.json, que GitHub publica en la web.
// La clave de AEMET la da GitHub como variable secreta AEMET_API_KEY: no está en este archivo
// y este programa nunca la escribe en pantalla ni en ningún archivo.
// Si un municipio falla, se reutiliza su previsión anterior (si tiene menos de 12 horas).
// Además descarga los AVISOS de AEMET (Meteoalerta, públicos y sin clave) y guarda los que
// afectan a algún punto del Camino (puntos.json), con su nivel, fenómeno, horario y zona.
// HORAS PASADAS (27 nov 2026, petición de Miguel): AEMET solo da la previsión desde la hora actual,
// así que cada vez se conservan del archivo anterior las horas de HOY que ya han pasado. Así, a las
// 23:00 se puede seguir viendo lo que se preveía para las 9:00 (la última previsión hecha antes de esa hora).

const fs = require('fs');
const path = require('path');

const BASE = 'https://opendata.aemet.es/opendata/api';
const CLAVE = process.env.AEMET_API_KEY;
const URL_ANTERIOR = process.env.URL_ANTERIOR; // dirección del archivo publicado la vez anterior
const PAUSA_MS = Number(process.env.PAUSA_MS || 4000);          // 4 s: AEMET permite unas 40 consultas por minuto y cada municipio son 2 (con 3 s pedía esperar a menudo)
const HORAS_MAX_ANTERIOR = 12;  // una previsión antigua solo se reutiliza si tiene menos de esto
const MAX_FALLOS = 20;          // si fallan más municipios, no se publica (queda el archivo anterior)

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

// Pide una URL y devuelve el texto. Los caracteres de control que a veces manda AEMET se cambian por espacios.
async function pedirTexto(url, opciones) {
  const r = await fetch(url, opciones);
  const bytes = new Uint8Array(await r.arrayBuffer());
  const texto = new TextDecoder('utf-8').decode(bytes).replace(/[\u0000-\u001F]/g, ' ');
  return { estado: r.status, texto };
}

// Descarga la previsión horaria de un municipio (los dos pasos de AEMET), con reintentos si hay límite.
async function descargar(codigo) {
  const pausas = [10000, 30000, 60000];
  for (let intento = 0; ; intento++) {
    const r1 = await pedirTexto(`${BASE}/prediccion/especifica/municipio/horaria/${codigo}`, {
      headers: { api_key: CLAVE, Accept: 'application/json' },
    });
    let info = null;
    try { info = JSON.parse(r1.texto); } catch (e) {}
    const limite = r1.estado === 429 || info?.estado === 429;
    if (limite && intento < pausas.length) {
      console.log(`  ${codigo}: límite de AEMET, espero ${pausas[intento] / 1000} s`);
      await esperar(pausas[intento]);
      continue;
    }
    if (r1.estado === 401 || info?.estado === 401) throw new Error('AEMET no acepta la clave (¿caducada?)');
    if (!info?.datos) throw new Error(`sin enlace de datos (estado ${info?.estado ?? r1.estado})`);

    const r2 = await pedirTexto(info.datos);
    if (r2.estado === 429 && intento < pausas.length) {
      await esperar(pausas[intento]);
      continue;
    }
    return JSON.parse(r2.texto)[0];
  }
}

// Se queda solo con lo que usa la app, con la misma forma que manda AEMET
// (así el código de la app que lee la previsión casi no cambia).
function resumir(prev) {
  const lista = (l) => (l || []).map((x) => ({ periodo: x.periodo, value: x.value }));
  return {
    elaborado: prev.elaborado,
    prediccion: {
      dia: (prev.prediccion?.dia || []).map((d) => ({
        fecha: d.fecha,
        orto: d.orto,
        ocaso: d.ocaso,
        estadoCielo: lista(d.estadoCielo),
        temperatura: lista(d.temperatura),
        sensTermica: lista(d.sensTermica),
        precipitacion: lista(d.precipitacion),
        nieve: lista(d.nieve),
        probPrecipitacion: lista(d.probPrecipitacion),
        probNieve: lista(d.probNieve),
        probTormenta: lista(d.probTormenta),
      })),
    },
  };
}

// Añade a la previsión nueva de un municipio las horas que ya no trae AEMET pero sí tenía el archivo anterior,
// solo para los días que siguen en la previsión nueva (al cambiar de día, lo de ayer se descarta).
const LISTAS_HORARIAS = ['estadoCielo', 'temperatura', 'sensTermica', 'precipitacion', 'nieve'];
const LISTAS_TRAMOS = ['probPrecipitacion', 'probNieve', 'probTormenta']; // tramos de 6 h: "0107", "0713"...
function conservarHorasPasadas(nuevo, viejo) {
  const diasViejos = viejo?.prediccion?.dia || [];
  if (!nuevo?.prediccion?.dia || diasViejos.length === 0) return nuevo;
  for (const dia of nuevo.prediccion.dia) {
    const anterior = diasViejos.find((d) => String(d.fecha).slice(0, 10) === String(dia.fecha).slice(0, 10));
    if (!anterior) continue;
    for (const nombre of LISTAS_HORARIAS) {
      const lista = dia[nombre] || [];
      const horas = lista.map((x) => x.periodo);
      const primera = horas.length ? horas.reduce((a, b) => (a < b ? a : b)) : '99';
      // Solo horas ANTERIORES a la primera que trae AEMET (las que ya han pasado).
      const pasadas = (anterior[nombre] || []).filter((x) => x.periodo < primera && !horas.includes(x.periodo));
      dia[nombre] = [...pasadas, ...lista].sort((a, b) => (a.periodo < b.periodo ? -1 : 1));
    }
    for (const nombre of LISTAS_TRAMOS) {
      const lista = dia[nombre] || [];
      const tramos = lista.map((x) => x.periodo);
      const faltan = (anterior[nombre] || []).filter((x) => !tramos.includes(x.periodo));
      dia[nombre] = [...faltan, ...lista].sort((a, b) => (a.periodo < b.periodo ? -1 : 1));
    }
  }
  return nuevo;
}

// ---- Avisos de AEMET (amarillo / naranja / rojo) ----
const RSS_AVISOS = 'https://www.aemet.es/documentos_d/eltiempo/prediccion/avisos/rss/CAP_AFAE_wah_RSS.xml';

// Primer valor de una etiqueta XML dentro de un texto (los avisos son XML sencillos).
function etiqueta(xml, nombre) {
  const m = xml.match(new RegExp(`<${nombre}>([\\s\\S]*?)</${nombre}>`));
  return m ? m[1].trim() : null;
}
// Valor de un <parameter>/<eventCode>/<geocode> por su valueName.
function valorDe(xml, valueName) {
  const re = new RegExp(`<valueName>${valueName}</valueName>\\s*<value>([\\s\\S]*?)</value>`);
  const m = xml.match(re);
  return m ? m[1].trim() : null;
}
// ¿Está el punto (lat, lon) dentro del polígono [[lat, lon], ...]? (método del rayo)
function dentro(lat, lon, poligono) {
  let si = false;
  for (let i = 0, j = poligono.length - 1; i < poligono.length; j = i++) {
    const [ai, oi] = poligono[i];
    const [aj, oj] = poligono[j];
    if ((oi > lon) !== (oj > lon) && lat < ((aj - ai) * (lon - oi)) / (oj - oi) + ai) si = !si;
  }
  return si;
}

// Lee un aviso CAP (bloque en español) y devuelve sus datos, o null si no se entiende.
function leerAviso(xml, puntos) {
  const info = (xml.match(/<info>[\s\S]*?<\/info>/) || [])[0];
  if (!info) return null;
  const nivel = valorDe(info, 'AEMET-Meteoalerta nivel');           // amarillo | naranja | rojo
  const fenomeno = (valorDe(info, 'AEMET-Meteoalerta fenomeno') || '').split(';'); // ["PR", "Lluvias"]
  const poligonoTxt = etiqueta(info, 'polygon');
  if (!nivel || !poligonoTxt || !['amarillo', 'naranja', 'rojo'].includes(nivel)) return null;
  const poligono = poligonoTxt.split(/\s+/).map((par) => par.split(',').map(Number));
  const afectados = puntos.filter((p) => dentro(p.lat, p.lon, poligono)).map((p) => p.orden);
  if (afectados.length === 0) return null;
  return {
    nivel,
    fenomeno: fenomeno[0] || '',
    fenomenoTexto: fenomeno[1] || '',
    zona: etiqueta(info, 'areaDesc'),
    inicio: etiqueta(info, 'onset'),
    fin: etiqueta(info, 'expires'),
    detalle: (valorDe(info, 'AEMET-Meteoalerta parametro') || '').split(';').slice(1).join(': '),
    puntos: afectados,
  };
}

async function descargarAvisos(puntos) {
  const rss = await (await fetch(RSS_AVISOS)).text();
  const enlaces = [...rss.matchAll(/<link>(https?:[^<]+\.xml)<\/link>/g)].map((m) => m[1]);
  const avisos = [];
  const vistos = new Set();
  for (const url of enlaces) {
    try {
      const r = await fetch(url);
      const xml = new TextDecoder('utf-8').decode(new Uint8Array(await r.arrayBuffer()));
      const aviso = leerAviso(xml, puntos);
      if (!aviso) continue;
      const clave = `${aviso.zona}|${aviso.fenomeno}|${aviso.inicio}|${aviso.nivel}`;
      if (!vistos.has(clave)) { vistos.add(clave); avisos.push(aviso); }
    } catch (e) {
      console.log(`  aviso no leído (${url.split('/').pop()}): ${e.message}`);
    }
    await esperar(200);
  }
  console.log(`Avisos: ${enlaces.length} en España, ${avisos.length} afectan al Camino.`);
  return avisos;
}

async function leerAnterior() {
  if (!URL_ANTERIOR) return null;
  try {
    const r = await fetch(URL_ANTERIOR, { cache: 'no-store' });
    return r.ok ? await r.json() : null;
  } catch (e) {
    return null;
  }
}

async function main() {
  if (!CLAVE) throw new Error('Falta el secreto AEMET_API_KEY en GitHub');
  const { municipios } = JSON.parse(fs.readFileSync(path.join(__dirname, 'municipios.json'), 'utf8'));
  const anterior = await leerAnterior();
  const ahora = Date.now();

  const resultado = {};
  const fallos = [];
  for (const [n, m] of municipios.entries()) {
    try {
      const nuevo = resumir(await descargar(m.codigo));
      conservarHorasPasadas(nuevo, anterior?.municipios?.[m.codigo]);
      resultado[m.codigo] = { ...nuevo, descargado: new Date().toISOString() };
    } catch (e) {
      const viejo = anterior?.municipios?.[m.codigo];
      const edadHoras = viejo ? (ahora - Date.parse(viejo.descargado)) / 3600000 : Infinity;
      if (edadHoras < HORAS_MAX_ANTERIOR) resultado[m.codigo] = viejo;
      fallos.push(`${m.codigo} ${m.municipio}: ${e.message}${edadHoras < HORAS_MAX_ANTERIOR ? ' (uso la anterior)' : ''}`);
      if (/clave/.test(e.message)) break; // con la clave mal no tiene sentido seguir
    }
    if ((n + 1) % 20 === 0) console.log(`${n + 1} de ${municipios.length} municipios`);
    await esperar(PAUSA_MS);
  }

  if (fallos.length > 0) console.log(`Fallos (${fallos.length}):\n  ` + fallos.join('\n  '));
  if (fallos.length > MAX_FALLOS || Object.keys(resultado).length === 0) {
    throw new Error(`Demasiados fallos (${fallos.length}): no publico nada y se queda el archivo anterior`);
  }

  // Avisos: si falla su descarga, no se pierde la previsión (se publican sin avisos nuevos).
  let avisos = [];
  try {
    const { puntos } = JSON.parse(fs.readFileSync(path.join(__dirname, 'puntos.json'), 'utf8'));
    avisos = await descargarAvisos(puntos);
  } catch (e) {
    console.log('Avisos: no se pudieron descargar (' + e.message + ')');
    avisos = anterior?.avisos ?? [];
  }

  const salida = {
    actualizado: new Date().toISOString(),
    fuente: 'AEMET (Agencia Estatal de Meteorología)',
    municipios: resultado,
    avisos,
  };
  const carpeta = path.join(__dirname, 'publicar');
  fs.mkdirSync(carpeta, { recursive: true });
  fs.writeFileSync(path.join(carpeta, 'previsiones.json'), JSON.stringify(salida));
  // Política de privacidad de la app (la pide Google Play): se publica tal cual junto a las previsiones.
  const politica = path.join(__dirname, 'privacidad.html');
  if (fs.existsSync(politica)) fs.copyFileSync(politica, path.join(carpeta, 'privacidad.html'));
  fs.writeFileSync(path.join(carpeta, 'index.html'),
    '<!doctype html><meta charset="utf-8"><title>Previsiones Camino</title>' +
    `<p>Previsión del tiempo para la app del Camino. Fuente: AEMET. Actualizado: ${salida.actualizado}</p>`);
  const kb = Math.round(fs.statSync(path.join(carpeta, 'previsiones.json')).size / 1024);
  console.log(`Listo: ${Object.keys(resultado).length} municipios, ${kb} KB.`);
}

main().catch((e) => {
  console.log('ERROR: ' + e.message);
  process.exit(1); // GitHub marca la ejecución como fallida y avisa por correo
});
