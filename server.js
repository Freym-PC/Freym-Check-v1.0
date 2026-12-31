require('dotenv').config();

const dns = require('node:dns').promises;
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('playwright');
const pixelmatch = require('pixelmatch');
const { PNG } = require('pngjs');
const Busboy = require('busboy');
const { calculateScores, jaccardSimilarity } = require('./src/similarity');
const { MAX_ARCHIVE_BYTES, compareSourceFeatures, parseArchive } = require('./src/archive');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const MAX_BODY_BYTES = 16 * 1024;
const MAX_UPLOAD_BYTES = MAX_ARCHIVE_BYTES * 2 + 64 * 1024;
const MAX_TEXT_CHARS = 20000;
const REQUEST_TIMEOUT_MS = 20000;
const PORT = Number(process.env.PORT) || 4448;
const HOST = process.env.HOST || '127.0.0.1';
let comparisonRunning = false;
const hostValidationCache = new Map();

function isPublicAddress(address) {
  const version = net.isIP(address);
  if (version === 4) {
    const octets = address.split('.').map(Number);
    const [a, b, c] = octets;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && c === 0) return false;
    if (a === 192 && b === 0 && c === 2) return false;
    if (a === 192 && b === 88 && c === 99) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a === 255) return false;
    return true;
  }

  if (version === 6) {
    const normalized = address.toLowerCase();
    if (normalized.startsWith('::ffff:')) return false;
    const firstHextet = parseInt(normalized.split(':')[0] || '0', 16);
    return firstHextet >= 0x2000 && firstHextet <= 0x3fff &&
      !normalized.startsWith('2001:db8:');
  }
  return false;
}

async function validatePublicUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) {
    throw new Error('Introduce una URL válida de hasta 2048 caracteres.');
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Una de las URLs no tiene un formato válido.');
  }

  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Solo se permiten URLs públicas http/https, sin credenciales.');
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new Error('No se permiten direcciones locales o internas.');
  }

  if (net.isIP(hostname)) {
    if (!isPublicAddress(hostname)) {
      throw new Error('No se permiten direcciones IP privadas o reservadas.');
    }
    return url;
  }

  let addresses = hostValidationCache.get(hostname);
  if (!addresses) {
    try {
      addresses = await dns.lookup(hostname, { all: true, verbatim: true });
    } catch {
      throw new Error('No se pudo resolver el dominio. Comprueba la URL.');
    }
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      throw new Error('El dominio no resuelve exclusivamente a direcciones públicas.');
    }
    hostValidationCache.set(hostname, addresses);
  }

  return url;
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
        reject(new Error('La solicitud supera el tamaño permitido.'));
        request.destroy();
      }
    });
    request.on('end', () => {
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('La solicitud no contiene JSON válido.'));
      }
    });
    request.on('error', reject);
  });
}

function readMultipart(request) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let failure = null;
    const fields = {};
    const files = {};
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };
    let parser;
    try {
      parser = Busboy({
        headers: request.headers,
        limits: { fileSize: MAX_ARCHIVE_BYTES, files: 2, fields: 5, parts: 7, fieldSize: 4096 }
      });
    } catch {
      finish(new Error('El formulario multipart no es válido.'));
      return;
    }

    parser.on('field', (name, value, info) => {
      if (info.valueTruncated) failure = new Error('Un campo del formulario supera el tamaño permitido.');
      if (Object.hasOwn(fields, name)) failure = new Error('El formulario contiene campos duplicados.');
      fields[name] = value;
    });
    parser.on('file', (name, stream, info) => {
      if (!['firstZip', 'secondZip'].includes(name) || files[name]) {
        failure = new Error('El formulario contiene un archivo inesperado o duplicado.');
        stream.resume();
        return;
      }
      if (!info.filename || !info.filename.toLowerCase().endsWith('.zip')) {
        failure = new Error('Los archivos adjuntos deben tener extensión .zip.');
        stream.resume();
        return;
      }
      const chunks = [];
      let size = 0;
      stream.on('limit', () => {
        failure = new Error('Cada archivo ZIP puede pesar como máximo 15 MB.');
      });
      stream.on('data', (chunk) => {
        size += chunk.length;
        if (size <= MAX_ARCHIVE_BYTES) chunks.push(chunk);
      });
      stream.on('end', () => {
        if (!stream.truncated && !failure) files[name] = Buffer.concat(chunks);
      });
    });
    parser.on('filesLimit', () => { failure = new Error('Solo se permiten dos archivos ZIP.'); });
    parser.on('fieldsLimit', () => { failure = new Error('El formulario contiene demasiados campos.'); });
    parser.on('partsLimit', () => { failure = new Error('El formulario contiene demasiadas partes.'); });
    parser.on('error', () => finish(new Error('No se pudo leer el formulario de carga.')));
    parser.on('finish', () => {
      if (failure) finish(failure);
      else finish(null, { fields, files });
    });
    request.on('error', () => finish(new Error('Se interrumpió la carga del formulario.')));
    let receivedBytes = 0;
    request.on('data', (chunk) => {
      receivedBytes += chunk.length;
      if (receivedBytes > MAX_UPLOAD_BYTES && !failure) {
        failure = new Error('La carga completa supera el tamaño permitido.');
        request.unpipe(parser);
        parser.destroy();
        finish(failure);
        request.resume();
      }
    });
    request.pipe(parser);
  });
}

async function readRequestData(request) {
  const contentType = request.headers['content-type'] || '';
  if (contentType.toLowerCase().startsWith('multipart/form-data')) {
    return readMultipart(request);
  }
  const body = await readJson(request);
  return { fields: body && typeof body === 'object' ? body : {}, files: {} };
}

async function collectPageDetails(page) {
  const details = await page.evaluate((maxText) => {
    const clean = (value) => (value || '').replace(/\s+/g, ' ').trim();
    const text = clean(document.body?.innerText || '').slice(0, maxText);
    const headings = Array.from(document.querySelectorAll('h1,h2,h3'))
      .map((item) => clean(item.innerText)).filter(Boolean).slice(0, 100);
    const links = Array.from(document.querySelectorAll('a'))
      .map((item) => ({
        text: clean(item.innerText).slice(0, 120),
        path: (() => {
          try {
            const target = new URL(item.href, location.href);
            return target.origin === location.origin ? target.pathname : target.hostname + target.pathname;
          } catch {
            return '';
          }
        })()
      })).filter((item) => item.text || item.path).slice(0, 200);
    const images = Array.from(document.querySelectorAll('img'))
      .map((item) => ({
        alt: clean(item.alt).slice(0, 120),
        path: (() => {
          try {
            const target = new URL(item.currentSrc || item.src, location.href);
            return target.pathname;
          } catch {
            return '';
          }
        })()
      })).slice(0, 100);
    const tags = {};
    for (const tag of ['h1', 'h2', 'h3', 'a', 'img', 'button', 'form', 'nav', 'header', 'footer', 'main']) {
      tags[tag] = document.querySelectorAll(tag).length;
    }
    return { title: clean(document.title), text, headings, links, images, tags };
  }, MAX_TEXT_CHARS);

  const viewports = [
    { name: 'desktop', width: 1365, height: 900 },
    { name: 'tablet', width: 768, height: 1024 },
    { name: 'mobile', width: 390, height: 844 }
  ];
  const screenshots = {};
  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.waitForTimeout(120);
    const screenshot = await page.screenshot({ type: 'png', fullPage: false, animations: 'disabled' });
    screenshots[viewport.name] = screenshot.toString('base64');
  }
  await page.setViewportSize({ width: 1365, height: 900 });
  return { ...details, screenshots };
}

async function inspectPage(browser, url) {
  const context = await browser.newContext({
    viewport: { width: 1365, height: 900 },
    deviceScaleFactor: 1,
    acceptDownloads: false
  });
  const page = await context.newPage();
  page.setDefaultNavigationTimeout(REQUEST_TIMEOUT_MS);
  page.setDefaultTimeout(REQUEST_TIMEOUT_MS);

  await page.route('**/*', async (route) => {
    const request = route.request();
    const resourceType = request.resourceType();
    if (!['GET', 'HEAD'].includes(request.method()) ||
        ['media', 'font'].includes(resourceType)) {
      await route.abort();
      return;
    }
    try {
      await validatePublicUrl(request.url());
      await route.continue();
    } catch {
      await route.abort();
    }
  });

  try {
    await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: REQUEST_TIMEOUT_MS });
    await page.waitForTimeout(800);
    return await collectPageDetails(page);
  } finally {
    await context.close();
  }
}

function archiveContentType(filePath) {
  const extension = path.posix.extname(filePath).toLowerCase();
  const types = {
    '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
    '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
    '.ttf': 'font/ttf', '.otf': 'font/otf'
  };
  return types[extension] || 'application/octet-stream';
}

async function inspectArchivePage(browser, archive) {
  const context = await browser.newContext({
    viewport: { width: 1365, height: 900 },
    deviceScaleFactor: 1,
    acceptDownloads: false,
    javaScriptEnabled: false
  });
  const page = await context.newPage();
  page.setDefaultNavigationTimeout(REQUEST_TIMEOUT_MS);
  let primaryNavigationServed = false;
  await page.route('**/*', async (route) => {
    const request = route.request();
    if (!['GET', 'HEAD'].includes(request.method())) {
      await route.abort();
      return;
    }
    let url;
    try {
      url = new URL(request.url());
    } catch {
      await route.abort();
      return;
    }
    if (url.hostname !== 'zip-snapshot.invalid') {
      await route.abort();
      return;
    }
    if (request.isNavigationRequest()) {
      if (request.frame() !== page.mainFrame() || primaryNavigationServed) {
        await route.abort();
        return;
      }
      primaryNavigationServed = true;
    }
    let entryPath;
    try {
      entryPath = decodeURIComponent(url.pathname.slice(1));
    } catch {
      await route.abort();
      return;
    }
    const normalizedPath = path.posix.normalize(entryPath);
    if (normalizedPath.startsWith('../') || normalizedPath === '..') {
      await route.abort();
      return;
    }
    const contents = archive.files.get(normalizedPath);
    if (!contents) {
      await route.fulfill({ status: 404, body: 'Not found' });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: archiveContentType(normalizedPath),
      body: contents,
      headers: { 'X-Content-Type-Options': 'nosniff' }
    });
  });

  try {
    const archivePath = archive.primaryHtmlPath.split('/').map(encodeURIComponent).join('/');
    await page.goto(`http://zip-snapshot.invalid/${archivePath}`, {
      waitUntil: 'domcontentloaded',
      timeout: REQUEST_TIMEOUT_MS
    });
    await page.waitForTimeout(250);
    return await collectPageDetails(page);
  } finally {
    await context.close();
  }
}

function visualSimilarity(firstBase64, secondBase64) {
  const first = PNG.sync.read(Buffer.from(firstBase64, 'base64'));
  const second = PNG.sync.read(Buffer.from(secondBase64, 'base64'));
  const diff = new PNG({ width: first.width, height: first.height });
  const differentPixels = pixelmatch(first.data, second.data, diff.data, first.width, first.height, {
    threshold: 0.12,
    includeAA: false
  });
  const totalPixels = first.width * first.height;
  return Math.round((1 - differentPixels / totalPixels) * 100);
}

function redactSource(text) {
  return text
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[CERTIFICADO REDACTADO]')
    .replace(/\b(api[_-]?key|access[_-]?token|password|secret|client[_-]?secret)(\s*[:=]\s*["']?)[^"'`\s,;]+/gi, '$1$2[REDACTADO]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTADO]');
}

function sourceSamples(archive) {
  if (!archive) return [];
  return archive.sourceFeatures.excerpts.slice(0, 4).map((file) => ({
    path: file.path,
    excerpt: redactSource(file.text).slice(0, 1400)
  }));
}

async function getGeminiSummary(first, second, scores, firstArchive, secondArchive) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('Configura GEMINI_API_KEY en el entorno del servidor para usar Gemini.');
  }
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const prompt = [
    'Compara las dos implementaciones para estimar si podrían corresponder al mismo sitio.',
    'Pueden estar desarrolladas en lenguajes distintos. No afirmes que existe copia o plagio como hecho.',
    'Explica brevemente las señales observables y las limitaciones de la comparación.',
    JSON.stringify({
      first: first ? { title: first.title, headings: first.headings, excerpt: first.text.slice(0, 1800) } : null,
      second: second ? { title: second.title, headings: second.headings, excerpt: second.text.slice(0, 1800) } : null,
      firstCodeSamples: sourceSamples(firstArchive),
      secondCodeSamples: sourceSamples(secondArchive),
      measuredSimilarity: scores
    })
  ].join('\n');

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 300 }
    }),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    throw new Error(`Gemini respondió con HTTP ${response.status}. Revisa la clave y el modelo configurado.`);
  }
  const data = await response.json();
  const summary = data.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('').trim();
  if (!summary) {
    throw new Error('Gemini no devolvió un análisis.');
  }
  return summary;
}

async function compare(input, includeGemini) {
  hostValidationCache.clear();
  const [firstUrl, secondUrl, firstArchive, secondArchive] = await Promise.all([
    input.firstUrl ? validatePublicUrl(input.firstUrl) : Promise.resolve(null),
    input.secondUrl ? validatePublicUrl(input.secondUrl) : Promise.resolve(null),
    input.firstZip ? parseArchive(input.firstZip) : Promise.resolve(null),
    input.secondZip ? parseArchive(input.secondZip) : Promise.resolve(null)
  ]);
  if ((!firstUrl && !firstArchive) || (!secondUrl && !secondArchive)) {
    throw new Error('Cada entorno necesita una URL, un ZIP o ambos.');
  }
  if (firstUrl?.href === secondUrl?.href && !firstArchive && !secondArchive) {
    throw new Error('Introduce dos URLs distintas o añade al menos un ZIP.');
  }

  const hasPageSource = Boolean(
    (firstUrl || firstArchive?.primaryHtmlPath) &&
    (secondUrl || secondArchive?.primaryHtmlPath)
  );
  const sourceScore = compareSourceFeatures(firstArchive, secondArchive);
  if (!hasPageSource && sourceScore === null) {
    throw new Error('Para comparar código sin una página HTML hacen falta dos ZIP con archivos de código.');
  }

  const browser = hasPageSource ? await chromium.launch({ headless: true }) : null;
  try {
    const [firstPage, secondPage] = hasPageSource
      ? await Promise.all([
        firstUrl ? inspectPage(browser, firstUrl) : inspectArchivePage(browser, firstArchive),
        secondUrl ? inspectPage(browser, secondUrl) : inspectArchivePage(browser, secondArchive)
      ])
      : [null, null];

    let scores;
    let visualByViewport = null;
    if (hasPageSource) {
      visualByViewport = {};
      for (const viewport of ['desktop', 'tablet', 'mobile']) {
        visualByViewport[viewport] = visualSimilarity(
          firstPage.screenshots[viewport],
          secondPage.screenshots[viewport]
        );
      }
      const scoreInput = {
        visual: Math.round(
          Object.values(visualByViewport).reduce((total, value) => total + value, 0) /
          Object.keys(visualByViewport).length
        ),
        text: jaccardSimilarity(firstPage.text, secondPage.text),
        structure: jaccardSimilarity(
        [
          ...firstPage.headings.map((item) => `heading:${item.toLowerCase()}`),
          ...firstPage.links.map((item) => `link:${item.text.toLowerCase()}:${item.path}`),
          ...firstPage.images.map((item) => `image:${item.alt.toLowerCase()}:${item.path}`),
          ...Object.entries(firstPage.tags).map(([tag, count]) => `${tag}:${count}`)
        ],
        [
          ...secondPage.headings.map((item) => `heading:${item.toLowerCase()}`),
          ...secondPage.links.map((item) => `link:${item.text.toLowerCase()}:${item.path}`),
          ...secondPage.images.map((item) => `image:${item.alt.toLowerCase()}:${item.path}`),
          ...Object.entries(secondPage.tags).map(([tag, count]) => `${tag}:${count}`)
        ]
        )
      };
      if (sourceScore !== null) scoreInput.source = sourceScore;
      scores = calculateScores(scoreInput);
    } else {
      scores = calculateScores({ source: sourceScore });
    }

    let geminiSummary = null;
    let geminiError = null;
    if (includeGemini) {
      try {
        geminiSummary = await getGeminiSummary(firstPage, secondPage, scores, firstArchive, secondArchive);
      } catch (error) {
        geminiError = error.message;
      }
    }

    return {
      scores,
      visualByViewport,
      pages: hasPageSource ? [
        {
          url: firstUrl?.href || null,
          label: firstUrl?.href || `ZIP: ${firstArchive.primaryHtmlPath}`,
          title: firstPage.title,
          screenshot: firstPage.screenshots.desktop
        },
        {
          url: secondUrl?.href || null,
          label: secondUrl?.href || `ZIP: ${secondArchive.primaryHtmlPath}`,
          title: secondPage.title,
          screenshot: secondPage.screenshots.desktop
        }
      ] : [],
      archives: [firstArchive, secondArchive].map((archive) => archive ? {
        fileCount: archive.files.size,
        sourceFileCount: archive.sourceFiles.length,
        primaryHtmlPath: archive.primaryHtmlPath
      } : null),
      geminiSummary,
      geminiError
    };
  } finally {
    if (browser) await browser.close();
    hostValidationCache.clear();
  }
}

function sendJson(response, status, data) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(data));
}

function serveStatic(request, response) {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const requestedPath = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.resolve(PUBLIC_DIR, `.${requestedPath}`);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    response.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(filePath, (error, contents) => {
    if (error) {
      response.writeHead(404).end('Not found');
      return;
    }
    const contentTypes = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
    response.writeHead(200, {
      'Content-Type': contentTypes[path.extname(filePath)] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    });
    response.end(contents);
  });
}

const server = http.createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/api/health') {
    sendJson(response, 200, { ok: true, geminiConfigured: Boolean(process.env.GEMINI_API_KEY) });
    return;
  }

  if (request.method === 'POST' && request.url === '/api/compare') {
    const origin = request.headers.origin;
    if (origin && origin !== `http://${HOST}:${PORT}` && origin !== `http://localhost:${PORT}`) {
      sendJson(response, 403, { error: 'Origen de la solicitud no permitido.' });
      return;
    }
    const contentLength = Number(request.headers['content-length'] || 0);
    if (contentLength > MAX_UPLOAD_BYTES) {
      sendJson(response, 413, { error: 'La carga completa supera el tamaño permitido.' });
      return;
    }
    if (comparisonRunning) {
      sendJson(response, 429, { error: 'Ya hay una comparación en curso. Espera a que termine.' });
      return;
    }
    comparisonRunning = true;
    try {
      const { fields, files } = await readRequestData(request);
      if (fields.authorized !== true && fields.authorized !== 'true') {
        sendJson(response, 400, { error: 'Confirma que tienes autorización para comparar ambas webs.' });
        return;
      }
      const result = await compare({
        firstUrl: String(fields.firstUrl || '').trim(),
        secondUrl: String(fields.secondUrl || '').trim(),
        firstZip: files.firstZip,
        secondZip: files.secondZip
      }, fields.includeGemini === true || fields.includeGemini === 'true');
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, 400, { error: error.message || 'No se pudo completar la comparación.' });
    } finally {
      comparisonRunning = false;
    }
    return;
  }

  if (request.method === 'GET' && request.url.startsWith('/')) {
    serveStatic(request, response);
    return;
  }
  response.writeHead(405).end('Method not allowed');
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`Comparador web disponible en http://${HOST}:${PORT}`);
  });
}

module.exports = { compare, isPublicAddress, server, validatePublicUrl, visualSimilarity };
