/**
 * Prueba de la interfaz con Playwright (playwright-core):
 *  - WebKit (motor de Safari) emulando un iPhone 390×844 @3x, en claro y en oscuro;
 *  - Google Chrome del sistema en un viewport de escritorio, en claro y en oscuro.
 *
 * Recorre: bienvenida → abrir PDF → anotar (resaltar, dibujar, rectángulo, texto) →
 * deshacer/rehacer → firma manuscrita (dibujada y colocada) → importar certificado →
 * firma digital con sello visible → descarga del PDF firmado; documento de 100 páginas
 * (renderizado perezoso); PDF con contraseña; escanear (con fotos: revisar, girar, ordenar,
 * quitar, crear el PDF y añadir páginas a un documento); y funcionamiento sin conexión.
 *
 * Requisitos: `npm run build` hecho, `npx playwright-core install webkit` y Chrome instalado.
 * Uso: npm run prueba:interfaz
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright-core';

const aqui = dirname(fileURLToPath(import.meta.url));
const raizWeb = resolve(aqui, '..');
const raizEscritorio = resolve(raizWeb, '..');
const salida = join(aqui, 'salida');
const capturas = join(salida, 'capturas');
mkdirSync(capturas, { recursive: true });
const EJEMPLO = join(raizEscritorio, 'ejemplos/ejemplo.pdf');
const P12 = join(raizEscritorio, 'ejemplos/certificado_prueba.p12');
const CIEN = join(salida, 'cien_paginas.pdf');
const PROTEGIDO = join(salida, 'protegido.pdf');
const FOTO1 = join(salida, 'escaneo-1.jpg');
const FOTO2 = join(salida, 'escaneo-2.jpg');
const PUERTO = 4319;
const URL_APP = `http://127.0.0.1:${PUERTO}/`;

let fallos = 0;
const ok = (c, m) => {
  console.log(`${c ? '  ✔' : '  ✘'} ${m}`);
  if (!c) fallos++;
};

// PDF protegido con contraseña (AES-256, contraseña «1234») creado con PyMuPDF.
if (!existsSync(PROTEGIDO)) {
  execFileSync(join(raizEscritorio, '.venv/bin/python'), ['-c',
    `import pymupdf; d=pymupdf.open(${JSON.stringify(EJEMPLO)}); d.save(${JSON.stringify(PROTEGIDO)}, encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw='1234', owner_pw='propietario-1234')`]);
}
// «Fotos» de dos páginas para la prueba de escanear (las crea también la prueba de escaneo).
if (!existsSync(FOTO1) || !existsSync(FOTO2)) {
  execFileSync(join(raizEscritorio, '.venv/bin/python'), ['-c',
    `import pymupdf; d=pymupdf.open(${JSON.stringify(EJEMPLO)})\nfor i in range(2): d[i].get_pixmap(dpi=150).save(${JSON.stringify(salida)} + f"/escaneo-{i + 1}.jpg", jpg_quality=82)`]);
}
if (!existsSync(CIEN)) {
  console.log('Falta cien_paginas.pdf: ejecuta antes «npm run prueba:firma».');
  process.exit(1);
}

const servidor = spawn('npx', ['vite', 'preview', '--port', String(PUERTO), '--strictPort', '--host', '127.0.0.1'], { cwd: raizWeb, stdio: 'pipe' });
await new Promise((r, j) => {
  const t = setTimeout(() => j(new Error('El servidor no arrancó')), 20000);
  servidor.stdout.on('data', (d) => { if (String(d).includes(String(PUERTO))) { clearTimeout(t); r(); } });
});

async function abrirPdf(pagina, ruta) {
  const [selector] = await Promise.all([
    pagina.waitForEvent('filechooser'),
    pagina.getByRole('button', { name: 'Abrir un PDF' }).click(),
  ]);
  await selector.setFiles(ruta);
}

async function esperarLienzo(pagina, n = 1) {
  await pagina.waitForFunction((k) => document.querySelectorAll('canvas.lienzo-pdf').length >= k, n, { timeout: 20000 });
}

async function arrastrar(pagina, x0, y0, x1, y1, pasos = 12) {
  await pagina.mouse.move(x0, y0);
  await pagina.mouse.down();
  for (let i = 1; i <= pasos; i++) {
    await pagina.mouse.move(x0 + ((x1 - x0) * i) / pasos, y0 + ((y1 - y0) * i) / pasos + Math.sin(i) * 6);
  }
  await pagina.mouse.up();
}

async function cajaPagina(pagina, i = 0) {
  return pagina.locator('.pagina').nth(i).boundingBox();
}

/** Recuadro de los píxeles casi negros (la letra) de una zona de la pantalla, en píxeles de la captura. */
async function tinta(pagina, clip) {
  const b64 = (await pagina.screenshot({ clip })).toString('base64');
  return pagina.evaluate(async (datos) => {
    const img = new Image();
    img.src = `data:image/png;base64,${datos}`;
    await img.decode();
    const lienzo = document.createElement('canvas');
    lienzo.width = img.width;
    lienzo.height = img.height;
    const g = lienzo.getContext('2d');
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, img.width, img.height).data;
    let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        const i = (y * img.width + x) * 4;
        if (Math.max(d[i], d[i + 1], d[i + 2]) < 90) {
          x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
        }
      }
    }
    return { x0, y0, x1, y1, escala: img.width / document.documentElement.clientWidth > 1.5 ? devicePixelRatio : 1 };
  }, b64);
}

async function infoDoc(pagina) {
  return (await pagina.locator('.info-doc').textContent()) ?? '';
}

async function recorrido(nombre, navegador, opcionesContexto, esMovil) {
  console.log(`\n▶ ${nombre}`);
  for (const esquema of ['light', 'dark']) {
    const ctx = await navegador.newContext({ ...opcionesContexto, colorScheme: esquema, acceptDownloads: true });
    const p = await ctx.newPage();
    const errores = [];
    p.on('pageerror', (e) => errores.push(String(e)));
    p.on('console', (m) => { if (m.type() === 'error' && !/service ?worker|sw\.js/i.test(m.text())) errores.push(m.text()); });
    await p.goto(URL_APP);
    await p.getByRole('button', { name: 'Abrir un PDF' }).waitFor();
    await p.waitForTimeout(400);
    await p.screenshot({ path: join(capturas, `${nombre}-${esquema}-bienvenida.png`) });

    await abrirPdf(p, EJEMPLO);
    await esperarLienzo(p, 1);
    await p.waitForTimeout(500);
    await p.screenshot({ path: join(capturas, `${nombre}-${esquema}-editor.png`) });
    ok((await p.locator('.texto-pagina').textContent()) === '1 / 3', `${esquema}: indicador de página «1 / 3»`);
    const dpr = await p.evaluate(() => {
      const c = document.querySelector('canvas.lienzo-pdf');
      return c.width / c.getBoundingClientRect().width;
    });
    ok(dpr > (opcionesContexto.deviceScaleFactor ?? 1) * 0.9, `${esquema}: lienzo nítido (${dpr.toFixed(2)} píxeles por px CSS)`);

    if (esquema === 'dark') {
      ok(errores.length === 0, `sin errores de JavaScript (${errores.join(' | ') || 'ninguno'})`);
      await ctx.close();
      continue;
    }

    // --- Anotaciones -------------------------------------------------------------
    if (!esMovil) {
      // En escritorio la página no cabe entera a lo alto: se ajusta a la página.
      await p.getByRole('button', { name: 'Ajustar a la página' }).click();
      await p.waitForTimeout(400);
      await p.screenshot({ path: join(capturas, `${nombre}-ajustar-pagina.png`) });
    }
    const c = await cajaPagina(p, 0);
    await p.getByRole('button', { name: 'Resaltar' }).click();
    await arrastrar(p, c.x + c.width * 0.07, c.y + c.height * 0.1, c.x + c.width * 0.6, c.y + c.height * 0.135, 4);
    await p.getByRole('button', { name: 'Dibujar' }).click();
    await arrastrar(p, c.x + c.width * 0.2, c.y + c.height * 0.5, c.x + c.width * 0.7, c.y + c.height * 0.55, 20);
    await p.getByRole('button', { name: 'Rectángulo' }).click();
    await arrastrar(p, c.x + c.width * 0.15, c.y + c.height * 0.62, c.x + c.width * 0.5, c.y + c.height * 0.75, 6);
    // Texto: se escribe directamente sobre la página y se ve tal como queda
    await p.getByRole('button', { name: 'Texto' }).click();
    await p.mouse.click(c.x + c.width * 0.1, c.y + c.height * 0.3);
    const area = p.locator('.editor-texto textarea');
    ok(await area.isVisible() && await area.evaluate((t) => t === document.activeElement),
      'un toque con «Texto» abre un cuadro en ese sitio, listo para escribir');
    await p.keyboard.type('Revisado en el iPhone — ñ, á, ¿?');
    await p.keyboard.press('Enter');
    await p.keyboard.type('Segunda línea');
    await p.getByRole('button', { name: 'Letra más grande' }).click();
    ok(await area.evaluate((t) => t === document.activeElement), 'cambiar el tamaño no cierra el teclado');
    await p.screenshot({ path: join(capturas, `${nombre}-escribiendo.png`) });
    const zona = await area.boundingBox();
    const clip = { x: zona.x - 8, y: zona.y - 8, width: zona.width + 16, height: zona.height + 16 };
    await p.evaluate(() => {
      const e = document.querySelector('.editor-texto');
      Object.assign(e.style, { outline: 'none', background: 'none', boxShadow: 'none' });
      e.querySelector('.barra-texto').style.display = 'none';
      e.querySelector('textarea').style.caretColor = 'transparent';
    });
    const antes = await tinta(p, clip);
    await p.evaluate(() => { document.querySelector('.barra-texto').style.display = ''; });
    await p.getByRole('button', { name: 'Listo' }).click();
    await p.waitForTimeout(200);
    const despues = await tinta(p, clip);
    const dif = Math.max(...['x0', 'y0', 'x1', 'y1'].map((k) => Math.abs(antes[k] - despues[k]))) / antes.escala;
    ok(antes.x1 > antes.x0 && dif <= 2.5, `lo que se ve al escribir es lo que queda (diferencia ${dif.toFixed(1)} px)`);
    ok((await infoDoc(p)).includes('4 anotaciones'), `cuatro anotaciones creadas («${await infoDoc(p)}»)`);
    // Tocar el texto con «Texto» lo abre para cambiarlo; Esc lo deja como estaba
    await p.mouse.click(zona.x + 10, zona.y + 6);
    ok(await area.isVisible() && (await area.inputValue()).startsWith('Revisado'), 'tocar un texto lo abre para cambiarlo');
    await p.keyboard.type(' (no)');
    await p.keyboard.press('Escape');
    ok(!(await area.isVisible()) && !(await p.locator('.capa-anotaciones text').last().textContent()).includes('(no)'),
      'Esc cancela el cambio');
    // Arrastrar un texto añadido con «Texto» lo mueve (sin abrirlo)
    const xTexto = async () => Number(await p.locator('.capa-anotaciones text tspan').last().getAttribute('x'));
    const x0 = await xTexto();
    await arrastrar(p, zona.x + 12, zona.y + 8, zona.x + 72, zona.y + 48, 6);
    const x1 = await xTexto();
    ok(!(await area.isVisible()) && x1 - x0 > 20, `arrastrar un texto añadido lo mueve, también con «Texto» (${(x1 - x0).toFixed(0)} pt)`);
    await p.getByRole('button', { name: 'Deshacer' }).click();
    ok(Math.abs(await xTexto() - x0) < 0.5, 'deshacer lo devuelve a su sitio');
    // Un color de la barra se puede pulsar sin que se cierre el cuadro
    await p.mouse.click(zona.x + 12, zona.y + 8);
    await p.locator('.barra-texto [aria-label^="Color"]').nth(3).click();
    ok(await area.isVisible() && (await area.evaluate((t) => getComputedStyle(t).color)) === 'rgb(28, 126, 214)',
      'otro color: el texto cambia y se sigue escribiendo');
    await p.keyboard.press('Escape');
    await p.screenshot({ path: join(capturas, `${nombre}-anotaciones.png`) });
    await p.getByRole('button', { name: 'Deshacer' }).click();
    ok((await infoDoc(p)).includes('3 anotaciones'), 'deshacer elimina la última');
    await p.getByRole('button', { name: 'Rehacer' }).click();
    ok((await infoDoc(p)).includes('4 anotaciones'), 'rehacer la recupera');

    // --- Firma manuscrita ---------------------------------------------------------
    await p.getByRole('button', { name: 'Firmar', exact: true }).click();
    await p.getByRole('button', { name: /Firma manuscrita/ }).click();
    await p.getByRole('button', { name: /Nueva firma/ }).click();
    await p.getByRole('button', { name: /Dibujarla/ }).click();
    const pad = await p.locator('.pad-lienzo').boundingBox();
    await arrastrar(p, pad.x + pad.width * 0.2, pad.y + pad.height * 0.6, pad.x + pad.width * 0.8, pad.y + pad.height * 0.5, 30);
    await p.screenshot({ path: join(capturas, `${nombre}-pad-firma.png`) });
    await p.locator('.pad-firma').getByRole('button', { name: 'Guardar' }).click();
    await p.waitForTimeout(400);
    const c2 = await cajaPagina(p, 0);
    await p.mouse.click(c2.x + c2.width * 0.7, c2.y + c2.height * 0.85);
    await p.waitForTimeout(300);
    ok((await p.locator('.capa-anotaciones image').count()) === 1, 'firma manuscrita colocada en la página');
    ok(await p.locator('.seleccion .asa').isVisible(), 'la firma queda seleccionada para moverla o redimensionarla');
    // Moverla arrastrando el recuadro de selección
    const sel = await p.locator('.seleccion').boundingBox();
    await arrastrar(p, sel.x + sel.width / 2, sel.y + sel.height / 2, sel.x + sel.width / 2 - 40, sel.y + sel.height / 2 - 30, 5);
    const sel2 = await p.locator('.seleccion').boundingBox();
    ok(Math.abs(sel2.x - (sel.x - 40)) < 4, 'la firma se mueve arrastrándola');
    await p.screenshot({ path: join(capturas, `${nombre}-firma-manuscrita.png`) });
    await p.getByRole('button', { name: 'Hecho' }).click();

    // --- Firma digital con certificado ---------------------------------------------
    await p.getByRole('button', { name: 'Firmar', exact: true }).click();
    await p.getByRole('button', { name: /Firma con certificado digital/ }).click();
    const [selP12] = await Promise.all([
      p.waitForEvent('filechooser'),
      p.getByRole('button', { name: /Importar certificado/ }).click(),
    ]);
    await selP12.setFiles(P12);
    await p.locator('input[type="password"]').fill('mala');
    await p.getByRole('button', { name: 'Importar', exact: true }).click();
    await p.locator('.error-campo', { hasText: 'Contraseña incorrecta' }).waitFor();
    ok(true, 'contraseña incorrecta del .p12 detectada');
    await p.locator('input[type="password"]').fill('1234');
    await p.getByRole('button', { name: 'Importar', exact: true }).click();
    await p.locator('.ficha-cert', { hasText: 'PRUEBA ESPAÑOL' }).first().waitFor();
    ok(true, 'certificado importado: titular «PRUEBA ESPAÑOL - 00000000T» visible');
    await p.locator('input[aria-label="Motivo"]').fill('Conformidad');
    await p.locator('input[aria-label="Lugar"]').fill('Córdoba');
    await p.screenshot({ path: join(capturas, `${nombre}-opciones-firma.png`) });
    await p.getByRole('button', { name: 'Continuar' }).click();
    await p.waitForTimeout(400);
    const c3 = await cajaPagina(p, 0);
    await p.evaluate(() => document.querySelector('.visor').scrollTo(0, 0));
    await arrastrar(p, c3.x + c3.width * 0.45, c3.y + c3.height * 0.86, c3.x + c3.width * 0.95, c3.y + c3.height * 0.97, 6);
    await p.locator('input[type="password"]').fill('1234');
    await p.getByRole('button', { name: 'Firmar', exact: true }).last().click();
    await p.getByText('Documento firmado').waitFor({ timeout: 20000 });
    await p.screenshot({ path: join(capturas, `${nombre}-firmado.png`) });
    const [descarga] = await Promise.all([
      p.waitForEvent('download'),
      p.getByRole('button', { name: 'Guardar en Archivos' }).click(),
    ]);
    const destino = join(salida, `firmado_desde_interfaz_${nombre}.pdf`);
    await descarga.saveAs(destino);
    ok(descarga.suggestedFilename() === 'ejemplo_firmado.pdf', `descarga «${descarga.suggestedFilename()}»`);
    await p.locator('.aviso-firmas.bien').waitFor({ timeout: 10000 });
    ok((await p.locator('.aviso-firmas').textContent()).includes('PRUEBA ESPAÑOL'), 'aviso verde «Firmado digitalmente por…» al recargar el documento firmado');
    await p.screenshot({ path: join(capturas, `${nombre}-aviso-firma.png`) });

    // --- Compartir: sin menú del sistema (navegador de prueba) se descarga ------------
    const puedeCompartir = await p.evaluate(() => !!navigator.canShare);
    if (!puedeCompartir) {
      const [descarga2] = await Promise.all([
        p.waitForEvent('download'),
        p.locator('.boton-compartir').click(),
      ]);
      ok(descarga2.suggestedFilename() === 'ejemplo_firmado.pdf', 'Compartir sin navigator.share descarga el PDF');
    }

    // --- Recientes: el original conserva sus anotaciones pendientes -----------------
    await p.getByRole('button', { name: 'Volver al inicio' }).click();
    await p.locator('.fila-reciente').first().waitFor();
    const recientes = await p.locator('.nombre-reciente').allTextContents();
    ok(recientes[0] === 'ejemplo_firmado.pdf' && recientes.includes('ejemplo.pdf'), `recientes: ${recientes.join(', ')}`);
    await p.locator('.abrir-reciente', { hasText: /^ejemplo\.pdf/ }).click();
    await esperarLienzo(p, 1);
    await p.waitForTimeout(300);
    ok((await infoDoc(p)).includes('5 anotaciones'), `al reabrir se recuperan las anotaciones («${await infoDoc(p)}»)`);

    // --- Documento de 100 páginas -----------------------------------------------------
    await p.getByRole('button', { name: 'Volver al inicio' }).click();
    await abrirPdf(p, CIEN);
    await esperarLienzo(p, 1);
    ok((await p.locator('.texto-pagina').textContent()) === '1 / 100', 'documento de 100 páginas abierto');
    const t0 = Date.now();
    await p.evaluate(() => {
      const v = document.querySelector('.visor');
      const pag = document.querySelectorAll('.pagina')[49];
      v.scrollTop = pag.offsetTop + 20;
    });
    await p.waitForFunction(() => document.querySelector('.texto-pagina').textContent === '50 / 100');
    await p.waitForFunction(() => document.querySelector('.pagina[data-indice="49"] canvas') !== null, null, { timeout: 15000 });
    const lienzos = await p.locator('canvas.lienzo-pdf').count();
    ok(lienzos <= 9, `renderizado perezoso: ${lienzos} lienzos vivos de 100 páginas (página 50 pintada en ${Date.now() - t0} ms)`);
    const ancho0 = (await cajaPagina(p, 49)).width;
    await p.locator('.indicador-pagina').getByRole('button', { name: 'Ampliar' }).click();
    await p.waitForTimeout(300);
    const ancho1 = (await cajaPagina(p, 49)).width;
    ok(ancho1 > ancho0 * 1.2, `botón de zoom: ${Math.round(ancho0)} → ${Math.round(ancho1)} px`);
    ok((await p.locator('.texto-pagina').textContent()) === '50 / 100', 'el zoom mantiene la página actual');

    // --- PDF con contraseña -------------------------------------------------------------
    await p.getByRole('button', { name: 'Volver al inicio' }).click();
    await abrirPdf(p, PROTEGIDO);
    await p.getByText('Documento protegido').waitFor();
    await p.locator('input[type="password"]').fill('0000');
    await p.getByRole('button', { name: 'Abrir', exact: true }).click();
    await p.getByText('La contraseña no es correcta').waitFor();
    await p.locator('input[type="password"]').fill('1234');
    await p.getByRole('button', { name: 'Abrir', exact: true }).click();
    await esperarLienzo(p, 1);
    ok(true, 'PDF con contraseña: se pide, se rechaza la incorrecta y se abre con la buena');

    ok(errores.length === 0, `sin errores de JavaScript (${errores.join(' | ') || 'ninguno'})`);
    await ctx.close();
  }
}

async function pruebaSinConexion(navegador) {
  console.log('\n▶ Sin conexión (service worker, Chrome)');
  const ctx = await navegador.newContext({ viewport: { width: 1100, height: 760 } });
  const p = await ctx.newPage();
  await p.goto(URL_APP);
  await p.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    return reg.active?.state;
  });
  // Espera a que el precache termine (el SW se activa al acabar la instalación).
  await p.waitForFunction(async () => {
    const claves = await caches.keys();
    for (const k of claves) {
      const c = await caches.open(k);
      if ((await c.keys()).length > 150) return true;
    }
    return false;
  }, null, { timeout: 30000 });
  const total = await p.evaluate(async () => {
    let n = 0;
    for (const k of await caches.keys()) n += (await (await caches.open(k)).keys()).length;
    return n;
  });
  ok(total > 150, `precache del service worker: ${total} recursos`);
  await ctx.setOffline(true);
  await p.reload();
  await p.getByRole('button', { name: 'Abrir un PDF' }).waitFor({ timeout: 10000 });
  ok(true, 'la app carga sin conexión');
  await abrirPdf(p, EJEMPLO);
  await esperarLienzo(p, 1);
  ok(true, 'sin conexión se abre y pinta un PDF (pdf.js y su worker desde la caché)');
  const peticionesExternas = [];
  p.on('request', (r) => { if (!r.url().startsWith(URL_APP) && !r.url().startsWith('blob:') && !r.url().startsWith('data:')) peticionesExternas.push(r.url()); });
  await p.reload();
  await p.waitForTimeout(500);
  ok(peticionesExternas.length === 0, `ninguna petición a otros dominios (${peticionesExternas.length})`);
  await ctx.close();
}

async function pruebaEscaneo(nombre, navegador, opcionesContexto) {
  console.log(`\n▶ Escanear documentos (${nombre})`);
  const movil = !!opcionesContexto.isMobile;
  const ctx = await navegador.newContext(opcionesContexto);
  const p = await ctx.newPage();
  const errores = [];
  p.on('pageerror', (e) => errores.push(String(e)));
  p.on('console', (m) => { if (m.type() === 'error' && !/service ?worker|sw\.js/i.test(m.text())) errores.push(m.text()); });
  await p.goto(URL_APP);
  await p.getByRole('button', { name: 'Escanear documento' }).waitFor();
  await p.waitForTimeout(1600); // el módulo del escáner se carga en segundo plano

  const elegirFotos = async (abrir, rutas) => {
    const eleccion = p.waitForEvent('filechooser');
    await abrir();
    // En el móvil se pregunta «Con la cámara» o «Desde Fotos»; en el ordenador va directo a las fotos.
    if (movil) await p.getByRole('menuitem', { name: /Desde Fotos/ }).click();
    const selector = await eleccion;
    ok(selector.isMultiple(), 'desde Fotos se pueden elegir varias a la vez');
    await selector.setFiles(rutas);
  };
  const paginas = () => p.locator('.pagina-escaneo').count();

  await elegirFotos(() => p.getByRole('button', { name: 'Escanear documento' }).click(), [FOTO1, FOTO2]);
  await p.locator('.pagina-escaneo').nth(1).waitFor();
  await p.waitForTimeout(400);
  await p.screenshot({ path: join(capturas, `${nombre}-escaneo-revision.png`) });
  ok((await paginas()) === 2, 'la revisión muestra las dos páginas');
  ok(await p.getByRole('button', { name: 'Mover antes (página 1)' }).isDisabled(), 'la primera página no se puede mover antes');

  await p.getByRole('button', { name: 'Girar (página 1)' }).click();
  ok(/rotate\(90deg\)/.test(await p.locator('.pagina-escaneo img').first().getAttribute('style')), 'girar gira la miniatura');
  await p.getByRole('button', { name: 'Mover después (página 1)' }).click();
  ok(/rotate\(90deg\)/.test(await p.locator('.pagina-escaneo img').nth(1).getAttribute('style')), 'la página girada pasa a ser la segunda');

  const eleccion = p.waitForEvent('filechooser');
  await p.locator('.anadir-escaneo').getByRole('button', { name: 'Desde Fotos' }).click();
  await (await eleccion).setFiles([FOTO1]);
  await p.locator('.pagina-escaneo').nth(2).waitFor();
  ok((await paginas()) === 3, '«Desde Fotos» añade más páginas a la revisión');
  await p.getByRole('button', { name: 'Quitar (página 3)' }).click();
  ok((await paginas()) === 2, 'quitar una página');

  await p.getByRole('textbox', { name: 'Nombre del documento' }).fill('Contrato escaneado');
  await p.getByRole('button', { name: 'Crear PDF' }).click();
  await esperarLienzo(p, 1);
  await p.waitForTimeout(600);
  ok((await p.locator('.nombre-doc').textContent()) === 'Contrato escaneado.pdf', 'se abre el PDF con el nombre elegido');
  ok((await infoDoc(p)).startsWith('2 páginas'), `el PDF tiene 2 páginas («${await infoDoc(p)}»)`);
  const c1 = await cajaPagina(p, 0);
  const c2 = await cajaPagina(p, 1);
  ok(c1.height > c1.width && c2.width > c2.height, 'la primera página va vertical y la girada, apaisada');
  await p.screenshot({ path: join(capturas, `${nombre}-escaneo-pdf.png`) });

  // Añadir páginas escaneadas al documento abierto, al principio
  await elegirFotos(async () => {
    await p.getByRole('button', { name: 'Más opciones' }).click();
    await p.getByRole('menuitem', { name: /Añadir páginas escaneadas/ }).click();
  }, [FOTO2]);
  await p.locator('.pagina-escaneo').first().waitFor();
  ok(await p.getByRole('radio', { name: 'Al final' }).getAttribute('aria-checked') === 'true', 'por defecto se añaden al final');
  ok(await p.getByRole('textbox', { name: 'Nombre del documento' }).count() === 0, 'al añadir a un documento no se pide nombre');
  await p.getByRole('radio', { name: 'Al principio' }).click();
  await p.screenshot({ path: join(capturas, `${nombre}-escaneo-anadir.png`) });
  await p.getByRole('button', { name: 'Añadir al documento' }).click();
  await p.waitForFunction(() => document.querySelector('.info-doc')?.textContent?.startsWith('3 páginas'), null, { timeout: 15000 })
    .then(() => ok(true, 'se añade la página: el documento pasa a tener 3'), () => ok(false, 'se añade la página: el documento pasa a tener 3'));
  ok((await p.locator('.texto-pagina').textContent()) === '1 / 3', 'se muestra la página añadida (la primera)');
  const primera = await cajaPagina(p, 0);
  ok(primera.height > primera.width, 'la página nueva está al principio');

  // Descartar pide confirmación
  await elegirFotos(async () => {
    await p.getByRole('button', { name: 'Más opciones' }).click();
    await p.getByRole('menuitem', { name: /Añadir páginas escaneadas/ }).click();
  }, [FOTO1]);
  await p.locator('.pagina-escaneo').first().waitFor();
  await p.getByRole('button', { name: 'Descartar' }).click();
  await p.locator('.hoja').filter({ hasText: 'Se perderá la página escaneada' }).getByRole('button', { name: 'Descartar' }).click();
  await p.waitForTimeout(500);
  ok((await p.locator('.pagina-escaneo').count()) === 0 && (await infoDoc(p)).startsWith('3 páginas'), 'descartar no toca el documento');

  // Queda en Recientes
  await p.getByRole('button', { name: 'Volver al inicio' }).click();
  await p.locator('.abrir-reciente', { hasText: 'Contrato escaneado.pdf' }).waitFor({ timeout: 5000 })
    .then(() => ok(true, 'el escaneo queda en Recientes'), async () => {
      await p.screenshot({ path: join(capturas, `${nombre}-escaneo-recientes.png`) });
      ok(false, `el escaneo queda en Recientes («${(await p.locator('body').innerText()).slice(0, 300).replace(/\s+/g, ' ')}»)`);
    });
  ok(errores.length === 0, `sin errores de JavaScript (${errores.join(' | ') || 'ninguno'})`);
  await ctx.close();
}

async function pruebaPellizco(navegador) {
  console.log('\n▶ Pellizco con dos dedos (eventos táctiles reales vía CDP, Chrome móvil)');
  const ctx = await navegador.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  await p.goto(URL_APP);
  await abrirPdf(p, EJEMPLO);
  await esperarLienzo(p, 1);
  const cdp = await ctx.newCDPSession(p);
  const antes = (await cajaPagina(p, 0)).width;
  const cx = 195, cy = 380;
  const toque = (type, d) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: type === 'touchEnd' ? [] : [{ x: cx - d, y: cy, id: 1 }, { x: cx + d, y: cy, id: 2 }],
  });
  await toque('touchStart', 40);
  for (let d = 45; d <= 100; d += 5) await toque('touchMove', d);
  await toque('touchEnd', 100);
  await p.waitForTimeout(500);
  const despues = (await cajaPagina(p, 0)).width;
  ok(despues > antes * 2.2, `el pellizco amplía la página: ${Math.round(antes)} → ${Math.round(despues)} px (×${(despues / antes).toFixed(2)})`);
  await p.waitForFunction(() => {
    const c = document.querySelector('.pagina[data-indice="0"] canvas');
    return c && c.width / c.getBoundingClientRect().width > 2.5;
  }, null, { timeout: 10000 }).then(() => ok(true, 'tras el pellizco la página se vuelve a pintar nítida'), () => ok(false, 'tras el pellizco la página se vuelve a pintar nítida'));
  await ctx.close();
}

try {
  const wk = await webkit.launch();
  await recorrido('iphone-webkit', wk, {
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  }, true);
  await pruebaEscaneo('iphone-webkit', wk, {
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  });
  await wk.close();
  const ch = await chromium.launch({ channel: 'chrome' });
  await recorrido('escritorio-chrome', ch, { viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 }, false);
  await pruebaEscaneo('escritorio-chrome', ch, { viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 });
  await pruebaPellizco(ch);
  await pruebaSinConexion(ch);
  await ch.close();
} catch (e) {
  console.error(e);
  fallos++;
} finally {
  servidor.kill();
}
console.log(fallos ? `\n✘ ${fallos} comprobación(es) fallida(s)` : '\n✔ Todas las comprobaciones de interfaz han pasado');
process.exit(fallos ? 1 : 0);
