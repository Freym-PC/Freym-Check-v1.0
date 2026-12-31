require('dotenv').config();

const dns = require('node:dns').promises;
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('playwright');
const pixelmatch = require('pixelmatch');
const { PNG } = require('pngjs');
const { calculateScores, jaccardSimilarity } = require('./src/similarity');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const MAX_BODY_BYTES = 16 * 1024;
const MAX_TEXT_CHARS = 20000;
const REQUEST_TIMEOUT_MS = 20000;
const PORT = Number(process.env.PORT) || 3000;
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

    const screenshot = await page.screenshot({ type: 'png', fullPage: false, animations: 'disabled' });
    return { ...details, screenshot: screenshot.toString('base64') };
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

async function getGeminiSummary(first, second, scores) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('Configura GEMINI_API_KEY en el entorno del servidor para usar Gemini.');
  }
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const prompt = [
    'Compara estas dos páginas web para estimar si parecen variantes del mismo sitio.',
    'No afirmes que existe copia ni plagio como hecho. Explica brevemente señales y límites.',
    JSON.stringify({
      first: { title: first.title, headings: first.headings, excerpt: first.text.slice(0, 1800) },
      second: { title: second.title, headings: second.headings, excerpt: second.text.slice(0, 1800) },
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

async function compare(firstUrl, secondUrl, includeGemini) {
  hostValidationCache.clear();
  const [first, second] = await Promise.all([
    validatePublicUrl(firstUrl),
    validatePublicUrl(secondUrl)
  ]);
  if (first.href === second.href) {
    throw new Error('Introduce dos URLs distintas.');
  }

  const browser = await chromium.launch({ headless: true });
  try {
    const [firstPage, secondPage] = await Promise.all([
      inspectPage(browser, first),
      inspectPage(browser, second)
    ]);
    const scores = calculateScores({
      visual: visualSimilarity(firstPage.screenshot, secondPage.screenshot),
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
    });

    let geminiSummary = null;
    let geminiError = null;
    if (includeGemini) {
      try {
        geminiSummary = await getGeminiSummary(firstPage, secondPage, scores);
      } catch (error) {
        geminiError = error.message;
      }
    }

    return {
      scores,
      pages: [
        { url: first.href, title: firstPage.title, screenshot: firstPage.screenshot },
        { url: second.href, title: secondPage.title, screenshot: secondPage.screenshot }
      ],
      geminiSummary,
      geminiError
    };
  } finally {
    await browser.close();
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
    if (comparisonRunning) {
      sendJson(response, 429, { error: 'Ya hay una comparación en curso. Espera a que termine.' });
      return;
    }
    comparisonRunning = true;
    try {
      const body = await readJson(request);
      if (body.authorized !== true) {
        sendJson(response, 400, { error: 'Confirma que tienes autorización para comparar ambas webs.' });
        return;
      }
      const result = await compare(body.firstUrl, body.secondUrl, body.includeGemini === true);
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

module.exports = { isPublicAddress, validatePublicUrl, visualSimilarity };
