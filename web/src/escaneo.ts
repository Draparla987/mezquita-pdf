/**
 * Escanear documentos.
 *
 * En la app de iPhone se usa el escáner del sistema (el mismo de Notas y Archivos: detecta la
 * hoja, la endereza, dispara solo y deja repetir o recortar cada página) o fotos del carrete
 * (busca la hoja en cada foto y la endereza). Después se revisan las páginas —girarlas,
 * ordenarlas, quitarlas o añadir más—, se reconoce el texto en el propio iPhone para que el PDF
 * se pueda buscar y copiar, y se crea el PDF (src/pdf/escaneo-pdf.ts).
 *
 * En el navegador no hay escáner: se usan las fotos tal cual y sin reconocer el texto.
 */
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { icono, type NombreIcono } from './iconos';
import { aBase64, esNativo } from './nativo';
import { crearPdfEscaneo, type LineaTexto, type PaginaEscaneada } from './pdf/escaneo-pdf';
import { abrirHoja, abrirMenu, campo, confirmar, el, esMovil, ocupado, pintar, toast } from './ui/componentes';

/* --- Parte nativa (plugins/escaner-documentos) ------------------------------------------- */

interface PaginaNativa {
  ruta: string;
  ancho: number;
  alto: number;
}

interface PluginEscaner {
  disponible(): Promise<{ camara: boolean }>;
  escanear(): Promise<{ paginas: PaginaNativa[] }>;
  desdeFotos(): Promise<{ paginas: PaginaNativa[]; fallidas?: number }>;
  reconocerTexto(o: { datos: string }): Promise<{ lineas: LineaTexto[] }>;
  abrirAjustes(): Promise<void>;
  addListener(evento: 'procesando', fn: (d: { total: number }) => void): Promise<PluginListenerHandle>;
}

const Escaner = registerPlugin<PluginEscaner>('EscanerDocumentos');

/** ¿Se puede escanear con la cámara? (En el simulador de iPhone, no.) */
let camara = esNativo;
if (esNativo) {
  Escaner.disponible().then((r) => { camara = r.camara; }, () => { camara = false; });
}
const hayCamara = () => (esNativo ? camara : esMovil());

/* --- Páginas ----------------------------------------------------------------------------- */

export type Origen = 'camara' | 'fotos';
type Giro = 0 | 90 | 180 | 270;

interface Pagina {
  /** JPEG de la página (lado mayor ≤ 2200 px). */
  jpg: Blob;
  ancho: number;
  alto: number;
  miniatura: string;
  giro: Giro;
}

const LADO_MAX = 2200;
const LADO_MINIATURA = 360;

function aBlob(lienzo: HTMLCanvasElement, calidad: number): Promise<Blob> {
  return new Promise((resolver, rechazar) => lienzo.toBlob((b) => (b ? resolver(b) : rechazar(new Error('sin memoria para la imagen'))), 'image/jpeg', calidad));
}

async function miniatura(jpg: Blob): Promise<string> {
  const bmp = await createImageBitmap(jpg);
  try {
    const e = Math.min(1, LADO_MINIATURA / Math.max(bmp.width, bmp.height));
    const lienzo = el('canvas', { width: Math.max(1, Math.round(bmp.width * e)), height: Math.max(1, Math.round(bmp.height * e)) });
    lienzo.getContext('2d')!.drawImage(bmp, 0, 0, lienzo.width, lienzo.height);
    return URL.createObjectURL(await aBlob(lienzo, 0.8));
  } finally {
    bmp.close();
  }
}

async function nuevaPagina(jpg: Blob, ancho: number, alto: number): Promise<Pagina> {
  return { jpg, ancho, alto, miniatura: await miniatura(jpg), giro: 0 };
}

/** Foto del navegador (con su orientación aplicada) → JPEG reducido. */
async function paginaDeArchivo(archivo: File): Promise<Pagina> {
  const url = URL.createObjectURL(archivo);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const e = Math.min(1, LADO_MAX / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * e));
    const h = Math.max(1, Math.round(img.naturalHeight * e));
    const lienzo = el('canvas', { width: w, height: h });
    const ctx = lienzo.getContext('2d')!;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return await nuevaPagina(await aBlob(lienzo, 0.85), w, h);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Selector de fotos del navegador (con `capture`, abre la cámara del móvil). */
function elegirImagenes(conCamara: boolean): Promise<File[]> {
  return new Promise((resolver) => {
    const entrada = el('input', { type: 'file', accept: 'image/*', style: { position: 'fixed', left: '-1000px', top: '0', opacity: '0' } }) as HTMLInputElement;
    if (conCamara) entrada.setAttribute('capture', 'environment');
    else entrada.multiple = true;
    let resuelto = false;
    entrada.addEventListener('change', () => {
      resuelto = true;
      resolver([...(entrada.files ?? [])]);
      entrada.remove();
    });
    entrada.addEventListener('cancel', () => {
      if (!resuelto) resolver([]);
      entrada.remove();
    });
    document.body.append(entrada);
    entrada.click();
  });
}

function avisoSinPermiso(): void {
  abrirHoja({
    titulo: 'Permite usar la cámara',
    contenido: el('p.texto-hoja', {}, 'Para escanear, Mezquita PDF necesita la cámara. Actívala en Ajustes › Mezquita PDF › Cámara.'),
    botones: [
      { texto: 'Ahora no', tipo: 'secundario' },
      { texto: 'Abrir Ajustes', tipo: 'primario', accion: () => void Escaner.abrirAjustes() },
    ],
  });
}

async function capturarNativo(origen: Origen): Promise<Pagina[]> {
  const estado: { fin: ReturnType<typeof ocupado> | null } = { fin: null };
  const oyente = await Escaner.addListener('procesando', ({ total }) => {
    estado.fin ??= ocupado(total === 1 ? 'Preparando la página…' : `Preparando ${total} páginas…`);
  });
  try {
    const r = origen === 'camara' ? await Escaner.escanear() : await Escaner.desdeFotos();
    const paginas: Pagina[] = [];
    for (const p of r.paginas ?? []) {
      const jpg = await (await fetch(Capacitor.convertFileSrc(p.ruta))).blob();
      paginas.push(await nuevaPagina(jpg, p.ancho, p.alto));
    }
    const fallidas = 'fallidas' in r ? r.fallidas ?? 0 : 0;
    if (fallidas) toast(fallidas === 1 ? 'Una de las fotos no se ha podido leer.' : `${fallidas} fotos no se han podido leer.`, { tipo: 'error', segundos: 5 });
    return paginas;
  } catch (e) {
    if ((e as { code?: string }).code === 'SIN_PERMISO') avisoSinPermiso();
    else toast(`No se ha podido escanear: ${(e as Error).message ?? e}`, { tipo: 'error', segundos: 5 });
    return [];
  } finally {
    estado.fin?.();
    void oyente.remove();
  }
}

async function capturarWeb(origen: Origen): Promise<Pagina[]> {
  // Sin «await» antes de abrir el selector: Safari exige que salga del toque del usuario.
  const archivos = await elegirImagenes(origen === 'camara');
  if (!archivos.length) return [];
  const fin = ocupado('Preparando…');
  const paginas: Pagina[] = [];
  let fallidas = 0;
  try {
    await pintar();
    for (const a of archivos) {
      try {
        paginas.push(await paginaDeArchivo(a));
      } catch {
        fallidas++;
      }
    }
  } finally {
    fin();
  }
  if (fallidas) toast(fallidas === 1 ? 'Una de las imágenes no se ha podido leer.' : `${fallidas} imágenes no se han podido leer.`, { tipo: 'error', segundos: 5 });
  return paginas;
}

function capturar(origen: Origen): Promise<Pagina[]> {
  return esNativo ? capturarNativo(origen) : capturarWeb(origen);
}

/** JPEG definitivo de la página (girado si hace falta) y su texto. */
async function paginaFinal(p: Pagina): Promise<PaginaEscaneada> {
  let { jpg, ancho, alto } = p;
  if (p.giro) {
    const bmp = await createImageBitmap(p.jpg);
    try {
      const tumbada = p.giro % 180 !== 0;
      ancho = tumbada ? bmp.height : bmp.width;
      alto = tumbada ? bmp.width : bmp.height;
      const lienzo = el('canvas', { width: ancho, height: alto });
      const ctx = lienzo.getContext('2d')!;
      ctx.translate(ancho / 2, alto / 2);
      ctx.rotate((p.giro * Math.PI) / 180);
      ctx.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
      jpg = await aBlob(lienzo, 0.85);
    } finally {
      bmp.close();
    }
  }
  const bytes = new Uint8Array(await jpg.arrayBuffer());
  let lineas: LineaTexto[] = [];
  if (esNativo) {
    try {
      lineas = (await Escaner.reconocerTexto({ datos: aBase64(bytes) })).lineas ?? [];
    } catch (e) {
      console.warn('No se pudo reconocer el texto', e);
    }
  }
  return { jpg: bytes, ancho, alto, lineas };
}

/* --- Revisión ------------------------------------------------------------------------------ */

export interface ResultadoEscaneo {
  pdf: Uint8Array;
  /** Nombre de archivo (con .pdf). */
  nombre: string;
  paginas: number;
  /** Dónde añadirlas en el documento abierto (0 = al principio). */
  posicion: number;
}

export interface OpcionesEscaneo {
  titulo: string;
  textoBoton: string;
  iconoBoton?: NombreIcono;
  /** Muestra el campo «Nombre» (para un PDF nuevo). */
  pedirNombre?: boolean;
  /** Documento abierto: se pregunta dónde van las páginas. `actual` empieza en 0. */
  documento?: { total: number; actual: number };
  /** Recibe el PDF. Devuelve false para dejar la hoja abierta. */
  alTerminar: (r: ResultadoEscaneo) => unknown | Promise<unknown>;
}

function nombrePorDefecto(): string {
  const f = new Date();
  const d = (n: number) => String(n).padStart(2, '0');
  return `Escaneo ${d(f.getDate())}-${d(f.getMonth() + 1)}-${f.getFullYear()} ${d(f.getHours())}.${d(f.getMinutes())}`;
}

function nombreArchivo(nombre: string): string {
  const limpio = nombre.replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim() || nombrePorDefecto();
  return /\.pdf$/i.test(limpio) ? limpio : `${limpio}.pdf`;
}

const plural = (n: number, s: string, p = `${s}s`) => `${n} ${n === 1 ? s : p}`;

function hojaRevision(iniciales: Pagina[], o: OpcionesEscaneo): void {
  const paginas = [...iniciales];
  const rejilla = el('ol.rejilla-escaneo', { 'aria-label': 'Páginas escaneadas' });
  const resumen = el('p.resumen-escaneo', { 'aria-live': 'polite' });
  const nombre = el('input', { type: 'text', value: nombrePorDefecto(), autocomplete: 'off', enterkeyhint: 'done', 'aria-label': 'Nombre del documento' }) as HTMLInputElement;

  // Dónde se añaden (si hay un documento abierto)
  let posicion = o.documento?.total ?? 0;
  let selectorPosicion: HTMLElement | null = null;
  if (o.documento) {
    const { total, actual } = o.documento;
    const opciones: [string, number][] = [['Al principio', 0]];
    if (actual + 1 < total) opciones.push([`Tras la pág. ${actual + 1}`, actual + 1]);
    opciones.push(['Al final', total]);
    const grupo = el('div.segmentos', { role: 'radiogroup', 'aria-label': 'Dónde se añaden' });
    const marcar = () => grupo.querySelectorAll<HTMLButtonElement>('.segmento').forEach((b) => b.setAttribute('aria-checked', String(Number(b.dataset.valor) === posicion)));
    for (const [texto, valor] of opciones) {
      grupo.append(el('button.segmento', { type: 'button', role: 'radio', 'data-valor': String(valor), onclick: () => { posicion = valor; marcar(); } }, texto));
    }
    marcar();
    selectorPosicion = el('div.campo', {}, el('span.campo-etiqueta', {}, 'Dónde se añaden'), grupo);
  }

  const pintarRejilla = () => {
    rejilla.replaceChildren();
    paginas.forEach((p, i) => {
      const accion = (nombreIcono: NombreIcono, etiqueta: string, fn: () => void, deshabilitado = false) =>
        el('button.boton-icono', { type: 'button', 'aria-label': `${etiqueta} (página ${i + 1})`, title: etiqueta, html: icono(nombreIcono, 19), disabled: deshabilitado, onclick: fn });
      rejilla.append(el('li.pagina-escaneo', {},
        el('div.marco-escaneo', {},
          el('img', { src: p.miniatura, alt: `Página ${i + 1}`, draggable: 'false', style: { transform: `rotate(${p.giro}deg)` } }),
          el('span.numero-escaneo', { 'aria-hidden': 'true' }, String(i + 1)),
        ),
        el('div.acciones-escaneo', {},
          accion('izquierda', 'Mover antes', () => mover(i, -1), i === 0),
          accion('girar', 'Girar', () => { p.giro = ((p.giro + 90) % 360) as Giro; pintarRejilla(); }),
          accion('derecha', 'Mover después', () => mover(i, 1), i === paginas.length - 1),
          accion('papelera', 'Quitar', () => quitar(i)),
        ),
      ));
    });
    resumen.textContent = paginas.length ? plural(paginas.length, 'página') : 'No queda ninguna página: escanea o añade alguna.';
    const principal = hoja.pie.querySelector<HTMLButtonElement>('#boton-escaneo');
    if (principal) principal.disabled = !paginas.length;
  };

  const mover = (i: number, paso: number) => {
    const j = i + paso;
    if (j < 0 || j >= paginas.length) return;
    [paginas[i], paginas[j]] = [paginas[j], paginas[i]];
    pintarRejilla();
  };

  const quitar = (i: number) => {
    const [p] = paginas.splice(i, 1);
    URL.revokeObjectURL(p.miniatura);
    pintarRejilla();
  };

  const anadir = async (origen: Origen) => {
    const nuevas = await capturar(origen);
    if (!nuevas.length) return;
    paginas.push(...nuevas);
    pintarRejilla();
    rejilla.lastElementChild?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  const terminar = async () => {
    if (!paginas.length) return false;
    const fin = ocupado('Preparando el PDF…');
    try {
      await pintar();
      const listas: PaginaEscaneada[] = [];
      for (let i = 0; i < paginas.length; i++) {
        if (esNativo) fin.texto(paginas.length === 1 ? 'Reconociendo el texto…' : `Reconociendo el texto · página ${i + 1} de ${paginas.length}`);
        listas.push(await paginaFinal(paginas[i]));
      }
      fin.texto('Creando el PDF…');
      const titulo = nombre.value.trim() || nombrePorDefecto();
      const pdf = await crearPdfEscaneo(listas, titulo.replace(/\.pdf$/i, ''));
      fin();
      return await o.alTerminar({ pdf, nombre: nombreArchivo(titulo), paginas: listas.length, posicion });
    } catch (e) {
      console.error(e);
      toast(`No se ha podido crear el PDF: ${(e as Error).message}`, { tipo: 'error', segundos: 6 });
      return false;
    } finally {
      fin();
    }
  };

  const botonesAnadir = el('div.anadir-escaneo', {},
    hayCamara() ? el('button.boton.secundario', { type: 'button', html: `${icono('camara', 20)}<span>Escanear más</span>`, onclick: () => void anadir('camara') }) : null,
    el('button.boton.secundario', { type: 'button', html: `${icono('imagen', 20)}<span>Desde Fotos</span>`, onclick: () => void anadir('fotos') }),
  );

  const hoja = abrirHoja({
    titulo: o.titulo,
    subtitulo: 'Revisa las páginas: puedes girarlas, cambiarlas de orden, quitarlas o añadir más.',
    clase: 'hoja-ancha hoja-escaneo',
    cerrable: false,
    contenido: [
      rejilla,
      botonesAnadir,
      resumen,
      el('div.formulario', {}, o.pedirNombre ? campo('Nombre', nombre) : null, selectorPosicion),
    ],
    botones: [
      {
        texto: 'Descartar', tipo: 'secundario',
        accion: async () => paginas.length === 0 || confirmar('Descartar el escaneo',
          paginas.length === 1 ? 'Se perderá la página escaneada.' : `Se perderán las ${paginas.length} páginas escaneadas.`, 'Descartar', true),
      },
      { texto: o.textoBoton, tipo: 'primario', icono: o.iconoBoton, id: 'boton-escaneo', accion: terminar },
    ],
    alCerrar: () => paginas.forEach((p) => URL.revokeObjectURL(p.miniatura)),
  });
  nombre.addEventListener('keydown', (e) => { if (e.key === 'Enter') nombre.blur(); });
  pintarRejilla();
}

/* --- Entrada ------------------------------------------------------------------------------- */

/** Escanea (cámara o fotos) y abre la hoja de revisión. */
export async function escanear(origen: Origen, o: OpcionesEscaneo): Promise<void> {
  const paginas = await capturar(origen);
  if (paginas.length) hojaRevision(paginas, o);
}

/** «Con la cámara» o «Desde Fotos». Sin cámara (simulador, ordenador) va directo a las fotos. */
export function menuEscanear(ancla: HTMLElement, o: OpcionesEscaneo): void {
  if (!hayCamara()) {
    void escanear('fotos', o);
    return;
  }
  abrirMenu(ancla, 'Escanear', [
    { texto: 'Con la cámara', icono: 'camara', detalle: 'Detecta la hoja, la endereza y dispara sola', accion: () => void escanear('camara', o) },
    { texto: 'Desde Fotos', icono: 'imagen', detalle: 'Recorta la hoja de una foto que ya tengas', accion: () => void escanear('fotos', o) },
  ]);
}
