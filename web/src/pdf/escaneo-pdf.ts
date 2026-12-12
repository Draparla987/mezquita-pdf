/**
 * PDF a partir de páginas escaneadas: cada foto ocupa su página entera (del tamaño de un A4,
 * vertical u horizontal, con la proporción de la hoja) y, encima, el texto reconocido en una
 * capa invisible —como hacen los escáneres— para que el PDF se pueda buscar, seleccionar y copiar.
 */
import {
  beginText, endText, PDFDict, PDFDocument, type PDFFont, PDFName, type PDFOperator, type PDFPage, PDFRef, popGraphicsState,
  pushGraphicsState, setFontAndSize, setTextMatrix, setTextRenderingMode, showText, StandardFonts,
  TextRenderingMode,
} from 'pdf-lib';
import { NOMBRE_APP } from '../tema';

/** Línea de texto reconocida. Caja normalizada (0…1) con el origen abajo a la izquierda. */
export interface LineaTexto {
  t: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PaginaEscaneada {
  /** JPEG de la página, ya girada. */
  jpg: Uint8Array;
  ancho: number;
  alto: number;
  lineas: LineaTexto[];
}

const A4: [number, number] = [595.28, 841.89];

/** Tamaño de página en puntos: la proporción de la foto, lo más grande que quepa en un A4. */
export function tamPagina(ancho: number, alto: number): [number, number] {
  const [cajaAncho, cajaAlto] = ancho > alto ? [A4[1], A4[0]] : A4;
  const e = Math.min(cajaAncho / ancho, cajaAlto / alto);
  return [ancho * e, alto * e];
}

/** Deja solo caracteres que la fuente estándar puede escribir (WinAnsi: todo el español). */
function textoEscribible(texto: string, admitidos: Set<number>): string {
  let salida = '';
  for (const c of texto) {
    if (admitidos.has(c.codePointAt(0)!)) {
      salida += c;
      continue;
    }
    // «ﬁ» → «fi», «ő» → «o»… y, si no, un espacio para no descuadrar la línea.
    const base = c.normalize('NFKD').replace(/[̀-ͯ]/g, '');
    salida += [...base].every((b) => admitidos.has(b.codePointAt(0)!)) && base ? base : ' ';
  }
  return salida;
}

function capaDeTexto(pagina: PDFPage, fuente: PDFFont, admitidos: Set<number>, lineas: LineaTexto[], ancho: number, alto: number): void {
  const clave = pagina.node.newFontDictionary(fuente.name, fuente.ref);
  const ops: PDFOperator[] = [pushGraphicsState(), beginText(), setTextRenderingMode(TextRenderingMode.Invisible)];
  let escritas = 0;
  for (const l of lineas) {
    const texto = textoEscribible(l.t, admitidos).trim();
    if (!texto || !(l.w > 0) || !(l.h > 0)) continue;
    const altoLinea = l.h * alto;
    // La caja de Vision va de los rasgos descendentes (g, p) a las mayúsculas.
    const tam = Math.max(1, altoLinea * 0.86);
    const natural = fuente.widthOfTextAtSize(texto, tam);
    if (natural <= 0) continue;
    const estirar = (l.w * ancho) / natural;
    ops.push(
      setFontAndSize(clave, tam),
      setTextMatrix(estirar, 0, 0, 1, l.x * ancho, l.y * alto + altoLinea * 0.2),
      showText(fuente.encodeText(texto)),
    );
    escritas++;
  }
  ops.push(endText(), popGraphicsState());
  if (escritas) pagina.pushOperators(...ops);
}

/** Crea el PDF de un escaneo. */
export async function crearPdfEscaneo(paginas: PaginaEscaneada[], titulo?: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const necesitaFuente = paginas.some((p) => p.lineas.length);
  const fuente = necesitaFuente ? await doc.embedFont(StandardFonts.Helvetica) : null;
  const admitidos = new Set(fuente?.getCharacterSet() ?? []);
  for (const p of paginas) {
    const imagen = await doc.embedJpg(p.jpg);
    const [ancho, alto] = tamPagina(p.ancho, p.alto);
    const pagina = doc.addPage([ancho, alto]);
    pagina.drawImage(imagen, { x: 0, y: 0, width: ancho, height: alto });
    if (fuente && p.lineas.length) capaDeTexto(pagina, fuente, admitidos, p.lineas, ancho, alto);
  }
  if (titulo) doc.setTitle(titulo);
  doc.setCreator(NOMBRE_APP);
  doc.setProducer(NOMBRE_APP);
  return doc.save();
}

/** Deja los campos de firma copiados con las páginas sin su valor (la firma en sí). */
function quitarValoresDeFirma(doc: PDFDocument): void {
  const V = PDFName.of('V');
  for (const pagina of doc.getPages()) {
    const anotaciones = pagina.node.Annots();
    if (!anotaciones) continue;
    for (let i = 0; i < anotaciones.size(); i++) {
      const a = anotaciones.lookup(i);
      if (!(a instanceof PDFDict)) continue;
      const campo = a.has(PDFName.of('FT')) ? a : a.lookupMaybe(PDFName.of('Parent'), PDFDict);
      if (!campo || campo.lookup(PDFName.of('FT')) !== PDFName.of('Sig')) continue;
      const valor = campo.get(V);
      campo.delete(V);
      if (valor instanceof PDFRef) doc.context.delete(valor);
    }
  }
}

/**
 * Inserta las páginas de `extra` en `base` a partir de `posicion` (0 = al principio).
 * Con `sinFirmas`, el resultado es un documento nuevo hecho con copias de las páginas (como al
 * combinar): conserva el aspecto, incluido el sello visible, pero no los campos de firma, que
 * ya no serían válidos.
 */
export async function insertarPaginas(base: Uint8Array, extra: Uint8Array, posicion: number, o: { sinFirmas?: boolean } = {}): Promise<Uint8Array> {
  const original = await PDFDocument.load(base, { updateMetadata: false });
  const otro = await PDFDocument.load(extra);
  let doc = original;
  if (o.sinFirmas) {
    doc = await PDFDocument.create();
    for (const p of await doc.copyPages(original, original.getPageIndices())) doc.addPage(p);
    quitarValoresDeFirma(doc);
    const titulo = original.getTitle();
    if (titulo) doc.setTitle(titulo);
    doc.setCreator(NOMBRE_APP);
    doc.setProducer(NOMBRE_APP);
  }
  const copiadas = await doc.copyPages(otro, otro.getPageIndices());
  const desde = Math.max(0, Math.min(posicion, doc.getPageCount()));
  copiadas.forEach((p, i) => doc.insertPage(desde + i, p));
  return doc.save();
}
