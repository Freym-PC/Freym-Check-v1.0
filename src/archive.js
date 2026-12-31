const path = require('node:path');
const yauzl = require('yauzl');
const { jaccardSimilarity, normalizeText } = require('./similarity');

const MAX_ARCHIVE_BYTES = 15 * 1024 * 1024;
const MAX_ENTRY_COUNT = 1500;
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 40 * 1024 * 1024;
const MAX_SOURCE_FILES = 400;
const MAX_SOURCE_CHARS = 1_000_000;
const SOURCE_EXTENSIONS = new Set([
  '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx',
  '.vue', '.svelte', '.py', '.java', '.php', '.cs', '.go', '.rs', '.c',
  '.h', '.cpp', '.hpp', '.rb', '.swift', '.kt', '.scala', '.sql', '.json',
  '.yaml', '.yml', '.toml', '.xml', '.sh', '.ps1', '.bat', '.dart', '.ex',
  '.exs', '.erl', '.hrl', '.hs', '.lhs', '.lua', '.pl', '.r', '.m', '.mm',
  '.sol', '.groovy', '.gradle', '.clj', '.cljs', '.fs', '.fsx', '.vb',
  '.proto', '.graphql', '.gql'
]);
const EXCLUDED_DIRECTORIES = new Set(['node_modules', '.git', 'vendor', 'coverage']);
const EXCLUDED_NAMES = /(^|\.)(env|pem|key|p12|pfx|keystore)$|(^|[-_.])(secret|credential|password|token)([-_.]|$)|(^|\/)(id_rsa|id_ed25519)$/i;
const COMMON_CODE_WORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while',
  'class', 'public', 'private', 'protected', 'static', 'void', 'int', 'string',
  'new', 'this', 'true', 'false', 'null', 'none', 'undefined', 'import', 'from',
  'export', 'default', 'async', 'await', 'try', 'catch', 'throw', 'extends',
  'implements', 'interface', 'package', 'using', 'namespace', 'def', 'self'
]);

function isSafeEntryName(name) {
  if (!name || name.includes('\0') || name.includes('\\') || name.startsWith('/') ||
      name.split('/').includes('..')) return false;
  if (/^[a-zA-Z]:/.test(name)) return false;
  const normalized = path.posix.normalize(name);
  return normalized !== '..' && !normalized.startsWith('../') && normalized !== '.';
}

function isSensitivePath(name) {
  return EXCLUDED_NAMES.test(name);
}

function isExcludedSource(name) {
  const segments = name.split('/');
  return segments.some((segment) => EXCLUDED_DIRECTORIES.has(segment.toLowerCase())) ||
    isSensitivePath(name) ||
    /(^|\/)(package-lock|yarn\.lock|pnpm-lock)\./i.test(name);
}

function extractCodeTokens(text) {
  const withoutComments = text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1 ')
    .replace(/^\s*#.*$/gm, ' ');
  const tokens = withoutComments.match(/[\p{L}_$][\p{L}\p{N}_$]*|\d+(?:\.\d+)?|["'`][^"'`\r\n]{2,160}["'`]/gu) || [];
  return tokens.flatMap((token) => normalizeText(token.replace(/^["'`]|["'`]$/g, '')))
    .filter((token) => token.length > 1 && !COMMON_CODE_WORDS.has(token));
}

function choosePrimaryHtml(files) {
  return Array.from(files.keys())
    .filter((name) => /\.html?$/i.test(name))
    .sort((left, right) => {
      const leftDepth = left.split('/').length;
      const rightDepth = right.split('/').length;
      if (leftDepth !== rightDepth) return leftDepth - rightDepth;
      const leftIndex = /(^|\/)index\.html?$/i.test(left) ? 0 : 1;
      const rightIndex = /(^|\/)index\.html?$/i.test(right) ? 0 : 1;
      return leftIndex - rightIndex || left.localeCompare(right);
    })[0] || null;
}

function makeSourceFeatures(sourceFiles) {
  const pathFeatures = new Set();
  const codeTokens = new Set();
  const excerpts = [];
  let totalChars = 0;

  for (const file of sourceFiles) {
    const segments = file.path.toLowerCase().split('/');
    const basename = segments.pop();
    const stem = basename.slice(0, basename.length - path.posix.extname(basename).length);
    if (!['index', 'main', 'app', 'readme'].includes(stem)) pathFeatures.add(`file:${stem}`);
    for (const segment of segments) {
      if (!['src', 'app', 'public', 'assets', 'build', 'dist', 'wwwroot'].includes(segment)) {
        pathFeatures.add(`dir:${segment}`);
      }
    }

    for (const token of extractCodeTokens(file.text)) codeTokens.add(token);
    if (excerpts.length < 8 && totalChars < 24_000) {
      const excerpt = file.text.slice(0, Math.min(4448, 24_000 - totalChars));
      excerpts.push({ path: file.path, text: excerpt });
      totalChars += excerpt.length;
    }
  }

  return { pathFeatures: Array.from(pathFeatures), codeTokens: Array.from(codeTokens), excerpts };
}

function parseArchive(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_ARCHIVE_BYTES) {
    return Promise.reject(new Error('Cada ZIP debe tener contenido y pesar como máximo 15 MB.'));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let entryCount = 0;
    let totalBytes = 0;
    const files = new Map();
    const sourceFiles = [];
    let sourceChars = 0;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      try { zipfile?.close(); } catch {}
      reject(error instanceof Error ? error : new Error('No se pudo leer el ZIP.'));
    };
    let zipfile;

    yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true, decodeStrings: true }, (error, openedZip) => {
      if (error) {
        fail(new Error('El archivo no es un ZIP válido o está dañado.'));
        return;
      }
      zipfile = openedZip;
      zipfile.on('error', () => fail(new Error('El ZIP no es válido o contiene una ruta no permitida.')));
      zipfile.on('end', () => {
        if (settled) return;
        settled = true;
        if (files.size === 0) {
          reject(new Error('El ZIP no contiene archivos utilizables.'));
          return;
        }
        resolve({
          files,
          sourceFiles,
          sourceFeatures: makeSourceFeatures(sourceFiles),
          primaryHtmlPath: choosePrimaryHtml(files)
        });
      });
      zipfile.on('entry', (entry) => {
        entryCount += 1;
        if (entryCount > MAX_ENTRY_COUNT) {
          fail(new Error('El ZIP contiene demasiados archivos (máximo 1500).'));
          return;
        }
        if (!isSafeEntryName(entry.fileName)) {
          fail(new Error('El ZIP contiene una ruta de archivo no permitida.'));
          return;
        }
        if (entry.fileName.endsWith('/')) {
          zipfile.readEntry();
          return;
        }
        if (files.has(entry.fileName)) {
          fail(new Error('El ZIP contiene rutas de archivo duplicadas.'));
          return;
        }
        const unixMode = (entry.externalFileAttributes >>> 16) & 0xF000;
        if (unixMode === 0xA000 || (entry.generalPurposeBitFlag & 1) !== 0) {
          fail(new Error('El ZIP contiene enlaces simbólicos o archivos cifrados, no admitidos.'));
          return;
        }
        if (entry.uncompressedSize > MAX_ENTRY_BYTES ||
            totalBytes + entry.uncompressedSize > MAX_TOTAL_BYTES) {
          fail(new Error('El ZIP supera los límites de tamaño o compresión permitidos.'));
          return;
        }
        totalBytes += entry.uncompressedSize;

        zipfile.openReadStream(entry, (streamError, stream) => {
          if (streamError) {
            fail(new Error('No se pudo leer un archivo del ZIP.'));
            return;
          }
          const chunks = [];
          let entryBytes = 0;
          stream.on('data', (chunk) => {
            entryBytes += chunk.length;
            if (entryBytes > MAX_ENTRY_BYTES) {
              stream.destroy(new Error('Un archivo descomprimido supera el tamaño permitido.'));
              return;
            }
            chunks.push(chunk);
          });
          stream.on('error', fail);
          stream.on('end', () => {
            if (settled) return;
            const content = Buffer.concat(chunks);
            if (!isSensitivePath(entry.fileName)) files.set(entry.fileName, content);
            const extension = path.posix.extname(entry.fileName).toLowerCase();
            if (SOURCE_EXTENSIONS.has(extension) && !isExcludedSource(entry.fileName) &&
                !content.includes(0) && sourceFiles.length < MAX_SOURCE_FILES &&
                sourceChars < MAX_SOURCE_CHARS) {
              const text = content.toString('utf8').slice(0, MAX_SOURCE_CHARS - sourceChars);
              sourceFiles.push({ path: entry.fileName, text });
              sourceChars += text.length;
            }
            zipfile.readEntry();
          });
        });
      });
      zipfile.readEntry();
    });
  });
}

function compareSourceFeatures(first, second) {
  if (!first?.sourceFiles.length || !second?.sourceFiles.length) return null;
  const paths = first.sourceFeatures.pathFeatures.length || second.sourceFeatures.pathFeatures.length
    ? jaccardSimilarity(first.sourceFeatures.pathFeatures, second.sourceFeatures.pathFeatures)
    : null;
  const tokens = first.sourceFeatures.codeTokens.length || second.sourceFeatures.codeTokens.length
    ? jaccardSimilarity(first.sourceFeatures.codeTokens, second.sourceFeatures.codeTokens)
    : null;
  if (paths === null && tokens === null) return null;
  if (paths === null) return tokens;
  if (tokens === null) return paths;
  return Math.round(paths * 0.25 + tokens * 0.75);
}

module.exports = {
  MAX_ARCHIVE_BYTES,
  compareSourceFeatures,
  isSafeEntryName,
  parseArchive
};
