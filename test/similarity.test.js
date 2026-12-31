const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateScores, jaccardSimilarity, normalizeText } = require('../src/similarity');
const { isPublicAddress, validatePublicUrl, visualSimilarity } = require('../server');
const { PNG } = require('pngjs');

test('normalizes text and computes a case-insensitive token similarity', () => {
  assert.deepEqual(normalizeText('Hola, MUNDO 2026!'), ['hola', 'mundo', '2026']);
  assert.equal(jaccardSimilarity('hola mundo', 'MUNDO nuevo'), 33);
});

test('returns a weighted total and handles two empty structures', () => {
  assert.deepEqual(calculateScores({ visual: 80, text: 50, structure: 100 }), {
    overall: 75,
    visual: 80,
    text: 50,
    structure: 100
  });
  assert.equal(jaccardSimilarity([], []), 100);
  assert.deepEqual(calculateScores({ source: 64 }), { overall: 64, source: 64 });
});

test('rejects invalid component scores', () => {
  assert.throws(() => calculateScores({ visual: 110, text: 50, structure: 50 }), /entre 0 y 100/);
});

test('rejects local and reserved destinations', async () => {
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicAddress('127.0.0.1'), false);
  assert.equal(isPublicAddress('10.0.0.8'), false);
  await assert.rejects(validatePublicUrl('http://127.0.0.1'), /privadas o reservadas/);
});

test('reports identical screenshots as fully similar', () => {
  const image = new PNG({ width: 2, height: 2 });
  image.data.fill(255);
  const encoded = PNG.sync.write(image).toString('base64');
  assert.equal(visualSimilarity(encoded, encoded), 100);
});
