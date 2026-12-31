const test = require('node:test');
const assert = require('node:assert/strict');
const { parseArchive, compareSourceFeatures, isSafeEntryName } = require('../src/archive');
const { compare, server } = require('../server');

function crc32(buffer) {
  let crc = 0xFFFFFFFF;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xEDB88320 : 0);
    }
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const [filePath, value] of Object.entries(entries)) {
    const name = Buffer.from(filePath, 'utf8');
    const contents = Buffer.from(value, 'utf8');
    const checksum = crc32(contents);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034B50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(contents.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, contents);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014B50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(contents.length, 20);
    central.writeUInt32LE(contents.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, name);
    localOffset += local.length + name.length + contents.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054B50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

test('reads page and source files from ZIP without extracting them', async () => {
  const archive = await parseArchive(makeZip({
    'site/index.html': '<h1>Example</h1>',
    'src/main.ts': 'function greet(name) { return "hello " + name; }',
    '.env': 'API_KEY=not-for-analysis'
  }));
  assert.equal(archive.primaryHtmlPath, 'site/index.html');
  assert.equal(archive.files.has('.env'), false);
  assert.equal(archive.sourceFiles.some((file) => file.path === 'src/main.ts'), true);
  assert.equal(compareSourceFeatures(archive, archive), 100);
});

test('rejects unsafe ZIP paths', async () => {
  assert.equal(isSafeEntryName('../secret.txt'), false);
  await assert.rejects(parseArchive(makeZip({ '../escape.js': 'bad path' })), /ruta no permitida/);
});

test('compares two offline page ZIPs at desktop, tablet, and mobile sizes', async () => {
  const firstZip = makeZip({ 'index.html': '<main><h1>Welcome</h1><p>Same content</p></main>' });
  const secondZip = makeZip({ 'index.html': '<main><h1>Welcome</h1><p>Same content</p></main>' });
  const result = await compare({ firstZip, secondZip }, false);
  assert.equal(result.pages.length, 2);
  assert.equal(result.scores.visual, 100);
  assert.deepEqual(result.visualByViewport, { desktop: 100, tablet: 100, mobile: 100 });
  assert.equal(result.scores.source, 100);
});

test('compares code-only ZIPs from different languages without running them', async () => {
  const firstZip = makeZip({
    'src/main.js': 'function greet(name) { return "hello " + name; }'
  });
  const secondZip = makeZip({
    'src/main.py': 'def greet(name): return "hello " + name'
  });
  const result = await compare({ firstZip, secondZip }, false);
  assert.deepEqual(result.scores, { overall: 100, source: 100 });
  assert.deepEqual(result.pages, []);
});

test('accepts multipart ZIP uploads through the comparison endpoint', async () => {
  const zip = makeZip({ 'src/main.js': 'function greet(name) { return "hello " + name; }' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try {
    const pageResponse = await fetch(`http://127.0.0.1:${address.port}/`);
    const pageMarkup = await pageResponse.text();
    assert.equal(pageResponse.status, 200);
    assert.match(pageMarkup, /id="first-zip"/);
    assert.match(pageMarkup, /id="second-zip"/);

    const form = new FormData();
    form.set('authorized', 'true');
    form.set('includeGemini', 'false');
    form.append('firstZip', new Blob([zip]), 'first.zip');
    form.append('secondZip', new Blob([zip]), 'second.zip');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/compare`, {
      method: 'POST',
      body: form
    });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(result.scores, { overall: 100, source: 100 });
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});
