/**
 * Prueba del PDF de un escaneo con el MISMO código que usa la app (src/pdf/escaneo-pdf.ts).
 * Ejecutar con:  npm run prueba:escaneo
 *
 * Simula un escaneo con las páginas de ejemplos/ejemplo.pdf convertidas en fotos (JPEG) y, como
 * «texto reconocido», sus líneas reales con sus posiciones. Comprueba con PyMuPDF que:
 *   - el PDF tiene una página por foto, con la proporción de la foto y tamaño A4;
 *   - el texto se puede extraer y cae en su sitio (la capa invisible coincide con la imagen);
 *   - el texto no se ve (modo de pintado invisible);
 *   - añadir el escaneo a un PDF en medio lo deja en su sitio y conserva el resto;
 *   - en un PDF firmado, la copia con páginas añadidas ya no tiene firmas (ni inválidas).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crearPdfEscaneo, insertarPaginas, type PaginaEscaneada, tamPagina } from '../src/pdf/escaneo-pdf';
import { verificarFirmas } from '../src/pdf/verificar';

const aqui = dirname(fileURLToPath(import.meta.url));
const raizEscritorio = resolve(aqui, '../..');
const salida = join(aqui, 'salida');
mkdirSync(salida, { recursive: true });
const PYTHON = process.env.PYTHON ?? join(raizEscritorio, '.venv/bin/python');
const EJEMPLO = join(raizEscritorio, 'ejemplos/ejemplo.pdf');

let fallos = 0;
function comprobar(condicion: boolean, mensaje: string) {
  console.log(`${condicion ? '  ✔' : '  ✘'} ${mensaje}`);
  if (!condicion) fallos++;
}

function python(codigo: string, ...args: string[]): string {
  return execFileSync(PYTHON, ['-c', codigo, ...args], { encoding: 'utf8' });
}

/* --- «Fotos» de las páginas y su texto ---------------------------------------------------- */
console.log('▶ Escaneo simulado de ejemplo.pdf');
const datos = JSON.parse(python(`
import json, sys, pymupdf
doc = pymupdf.open(sys.argv[1])
salida = []
for i in range(2):
    p = doc[i]
    pix = p.get_pixmap(dpi=150)
    ruta = f"{sys.argv[2]}/escaneo-{i + 1}.jpg"
    pix.save(ruta, jpg_quality=82)
    W, H = p.rect.width, p.rect.height
    lineas = []
    for b in p.get_text("dict")["blocks"]:
        for l in b.get("lines", []):
            t = "".join(s["text"] for s in l["spans"]).strip()
            if not t:
                continue
            x0, y0, x1, y1 = l["bbox"]
            lineas.append({"t": t, "x": x0 / W, "y": 1 - y1 / H, "w": (x1 - x0) / W, "h": (y1 - y0) / H})
    salida.append({"ruta": ruta, "ancho": pix.width, "alto": pix.height, "lineas": lineas})
print(json.dumps(salida))
`, EJEMPLO, salida)) as Array<{ ruta: string; ancho: number; alto: number; lineas: PaginaEscaneada['lineas'] }>;

const paginas: PaginaEscaneada[] = datos.map((d) => ({ jpg: readFileSync(d.ruta), ancho: d.ancho, alto: d.alto, lineas: d.lineas }));
// Caracteres que la fuente estándar no tiene: no deben romper nada.
paginas[1].lineas.push({ t: 'Ligadura ﬁn, griego αβγ, emoji 📄 y ő', x: 0.1, y: 0.02, w: 0.5, h: 0.015 });

const escaneo = await crearPdfEscaneo(paginas, 'Escaneo de prueba');
const rutaEscaneo = join(salida, 'escaneo.pdf');
writeFileSync(rutaEscaneo, escaneo);

const [anchoA4, altoA4] = tamPagina(datos[0].ancho, datos[0].alto);
comprobar(Math.abs(altoA4 - 841.89) < 0.5 || Math.abs(anchoA4 - 595.28) < 0.5, `página A4 con la proporción de la foto (${anchoA4.toFixed(1)} × ${altoA4.toFixed(1)} pt)`);
const [anchoTicket, altoTicket] = tamPagina(800, 2400);
comprobar(Math.abs(altoTicket - 841.89) < 0.5 && Math.abs(anchoTicket / altoTicket - 1 / 3) < 0.001, 'un tique alargado conserva su proporción');
const [anchoTarjeta, altoTarjeta] = tamPagina(2200, 1390);
comprobar(anchoTarjeta > altoTarjeta && anchoTarjeta <= 841.9 && altoTarjeta <= 595.3, 'una tarjeta apaisada va en una página apaisada');

const analisis = JSON.parse(python(`
import json, sys, pymupdf
orig = pymupdf.open(sys.argv[1])
esc = pymupdf.open(sys.argv[2])
res = {"paginas": len(esc), "titulo": esc.metadata.get("title"), "lineas": [], "visible": [], "texto2": esc[1].get_text()}
for i in range(2):
    po, pe = orig[i], esc[i]
    so, se = po.rect, pe.rect
    # Palabras de la página original, en proporción a la página, para compararlas con las del escaneo
    def palabras(p, r):
        return [(w[4], ((w[0] + w[2]) / 2) / r.width, ((w[1] + w[3]) / 2) / r.height) for w in p.get_text("words")]
    po_w, pe_w = palabras(po, so), palabras(pe, se)
    usadas, distancias, faltan = set(), [], 0
    for t, x, y in po_w:
        mejor = None
        for j, (t2, x2, y2) in enumerate(pe_w):
            if j in usadas or t2 != t:
                continue
            d = ((x - x2) ** 2 + (y - y2) ** 2) ** 0.5
            if mejor is None or d < mejor[0]:
                mejor = (d, j)
        if mejor is None:
            faltan += 1
        else:
            usadas.add(mejor[1]); distancias.append(mejor[0])
    res["lineas"].append({"palabras": len(po_w), "faltan": faltan, "max": max(distancias) if distancias else 1, "medio": sum(distancias) / max(1, len(distancias)), "aspecto": se.width / se.height, "aspecto_orig": so.width / so.height})
    # El texto no se ve: al pintar sin la imagen de fondo la página queda en blanco
    for img in pe.get_images(full=True):
        pass
    modos = set()
    for b in pe.get_texttrace():
        modos.add(b.get("type"))
    res["visible"].append(sorted(m for m in modos if m is not None))
print(json.dumps(res))
`, EJEMPLO, rutaEscaneo));

comprobar(analisis.paginas === 2, `una página por foto (${analisis.paginas})`);
comprobar(analisis.titulo === 'Escaneo de prueba', `título del documento («${analisis.titulo}»)`);
analisis.lineas.forEach((l: { palabras: number; faltan: number; max: number; medio: number; aspecto: number; aspecto_orig: number }, i: number) => {
  comprobar(l.palabras > 20 && l.faltan === 0, `página ${i + 1}: se extraen las ${l.palabras} palabras (faltan ${l.faltan})`);
  comprobar(l.medio < 0.006 && l.max < 0.02, `página ${i + 1}: cada palabra cae en su sitio (desvío medio ${(l.medio * 100).toFixed(2)} %, máximo ${(l.max * 100).toFixed(2)} %)`);
  comprobar(Math.abs(l.aspecto - l.aspecto_orig) < 0.01, `página ${i + 1}: misma proporción que la hoja`);
});
// get_texttrace: type 3 = invisible
comprobar(analisis.visible.every((m: number[]) => m.length === 1 && m[0] === 3), `el texto es invisible (modos de pintado: ${JSON.stringify(analisis.visible)})`);
comprobar(/Ligadura fin, griego/.test(analisis.texto2), 'caracteres raros: «ﬁ» pasa a «fi» y lo que no existe se omite sin romper nada');

/* --- Añadir a un documento ----------------------------------------------------------------- */
console.log('\n▶ Añadir el escaneo a un documento');
const base = readFileSync(EJEMPLO);
const conEscaneo = await insertarPaginas(base, escaneo, 1);
const rutaInsertado = join(salida, 'ejemplo_con_escaneo.pdf');
writeFileSync(rutaInsertado, conEscaneo);
const orden = JSON.parse(python(`
import json, sys, pymupdf
a, b = pymupdf.open(sys.argv[1]), pymupdf.open(sys.argv[2])
huella = lambda p: " ".join(p.get_text().split())[:120]
print(json.dumps({"n": len(b), "orden": [huella(p) for p in b], "orig": [huella(p) for p in a], "imagenes": [len(p.get_images()) for p in b]}))
`, EJEMPLO, rutaInsertado));
comprobar(orden.n === 5, `3 páginas + 2 escaneadas = ${orden.n}`);
comprobar(orden.orden[0] === orden.orig[0] && orden.orden[3] === orden.orig[1] && orden.orden[4] === orden.orig[2], 'las páginas originales siguen en su orden, alrededor del escaneo');
comprobar(orden.imagenes[1] === 1 && orden.imagenes[2] === 1, 'las páginas 2 y 3 son las escaneadas (una imagen cada una)');
comprobar(orden.orden[1] === orden.orig[0] && orden.orden[2] === orden.orig[1], 'el texto reconocido de las páginas escaneadas se lee como el original');

const alPrincipio = await insertarPaginas(base, escaneo, 0);
const alFinal = await insertarPaginas(base, escaneo, 99);
const posiciones = JSON.parse(python(`
import json, sys, pymupdf
print(json.dumps([[len(p.get_images()) for p in pymupdf.open(r)] for r in sys.argv[1:]]))
`, (writeFileSync(join(salida, 'esc_principio.pdf'), alPrincipio), join(salida, 'esc_principio.pdf')), (writeFileSync(join(salida, 'esc_final.pdf'), alFinal), join(salida, 'esc_final.pdf'))));
comprobar(JSON.stringify(posiciones[0].slice(0, 2)) === '[1,1]' && posiciones[0].length === 5, 'al principio: las dos primeras páginas son el escaneo');
comprobar(JSON.stringify(posiciones[1].slice(3)) === '[1,1]' && posiciones[1].length === 5, 'al final (posición fuera de rango): las dos últimas son el escaneo');

const FIRMADO = join(salida, 'firmado.pdf');
if (existsSync(FIRMADO)) {
  const firmado = readFileSync(FIRMADO);
  comprobar((await verificarFirmas(firmado)).length > 0, 'el PDF firmado de la prueba de firma tiene firmas');
  const copia = await insertarPaginas(firmado, escaneo, 99, { sinFirmas: true });
  writeFileSync(join(salida, 'firmado_con_escaneo.pdf'), copia);
  comprobar((await verificarFirmas(copia)).length === 0, 'la copia con páginas añadidas no tiene firmas (ni aparece ninguna como inválida)');
  const n = JSON.parse(python('import sys, pymupdf; d = pymupdf.open(sys.argv[1]); print(len(d))', join(salida, 'firmado_con_escaneo.pdf')));
  comprobar(n === 3 + 2, `la copia tiene todas las páginas (${n})`);
} else {
  console.log('  · (sin firmado.pdf: ejecuta antes «npm run prueba:firma» para probar el caso firmado)');
}

console.log(fallos ? `\n✘ ${fallos} comprobación(es) fallida(s)` : '\n✔ El PDF de los escaneos es correcto');
process.exit(fallos ? 1 : 0);
