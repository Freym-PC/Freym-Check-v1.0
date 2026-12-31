function normalizeText(value) {
  return String(value || '').toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
}

function jaccardSimilarity(first, second) {
  const left = new Set((Array.isArray(first) ? first : normalizeText(first)).map(String));
  const right = new Set((Array.isArray(second) ? second : normalizeText(second)).map(String));
  if (left.size === 0 && right.size === 0) return 100;
  let intersection = 0;
  for (const item of left) {
    if (right.has(item)) intersection += 1;
  }
  return Math.round((intersection / (left.size + right.size - intersection)) * 100);
}

function calculateScores({ visual, text, structure }) {
  const normalized = { visual, text, structure };
  for (const [name, score] of Object.entries(normalized)) {
    if (!Number.isFinite(score) || score < 0 || score > 100) {
      throw new Error(`La puntuación ${name} debe estar entre 0 y 100.`);
    }
  }
  return {
    overall: Math.round(visual * 0.5 + text * 0.3 + structure * 0.2),
    visual,
    text,
    structure
  };
}

module.exports = { calculateScores, jaccardSimilarity, normalizeText };
