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

function calculateScores(input) {
  const scores = {};
  for (const name of ['visual', 'text', 'structure', 'source']) {
    if (input[name] !== undefined) scores[name] = input[name];
  }
  const hasWeb = ['visual', 'text', 'structure'].every((name) => scores[name] !== undefined);
  const hasPartialWeb = ['visual', 'text', 'structure'].some((name) => scores[name] !== undefined) && !hasWeb;
  const hasSource = scores.source !== undefined;
  if ((!hasWeb && !hasSource) || hasPartialWeb) {
    throw new Error('Se necesita una puntuación completa de página o código fuente.');
  }
  for (const [name, score] of Object.entries(scores)) {
    if (!Number.isFinite(score) || score < 0 || score > 100) {
      throw new Error(`La puntuación ${name} debe estar entre 0 y 100.`);
    }
  }
  if (!hasWeb) return { overall: scores.source, ...scores };

  const weights = hasSource
    ? { visual: 0.4, text: 0.25, structure: 0.15, source: 0.2 }
    : { visual: 0.5, text: 0.3, structure: 0.2 };
  const overall = Object.entries(weights)
    .reduce((total, [name, weight]) => total + scores[name] * weight, 0);
  return {
    overall: Math.round(overall),
    ...scores
  };
}

module.exports = { calculateScores, jaccardSimilarity, normalizeText };
