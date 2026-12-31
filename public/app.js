const form = document.querySelector('#compare-form');
const statusMessage = document.querySelector('#status');
const submitButton = document.querySelector('#submit-button');
const results = document.querySelector('#results');

const scoreNames = {
  visual: 'Similitud visual',
  text: 'Contenido textual',
  structure: 'Estructura'
};

function showStatus(message, isError) {
  statusMessage.hidden = false;
  statusMessage.textContent = message;
  statusMessage.classList.toggle('error', Boolean(isError));
}

function renderScores(scores) {
  document.querySelector('#overall-score').textContent = scores.overall;
  const container = document.querySelector('#score-list');
  container.replaceChildren();
  for (const key of ['visual', 'text', 'structure']) {
    const row = document.createElement('div');
    row.className = 'score-row';
    const label = document.createElement('span');
    label.textContent = scoreNames[key];
    const bar = document.createElement('div');
    bar.className = 'bar';
    const fill = document.createElement('span');
    fill.style.width = `${scores[key]}%`;
    bar.append(fill);
    const value = document.createElement('strong');
    value.textContent = `${scores[key]}%`;
    row.append(label, bar, value);
    container.append(row);
  }
}

function renderPage(page, prefix) {
  document.querySelector(`#${prefix}-title`).textContent = page.title || 'Sin título';
  document.querySelector(`#${prefix}-image`).src = `data:image/png;base64,${page.screenshot}`;
  const link = document.querySelector(`#${prefix}-link`);
  link.href = page.url;
  link.textContent = page.url;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  results.hidden = true;
  statusMessage.hidden = true;
  submitButton.disabled = true;
  submitButton.textContent = 'Analizando…';
  showStatus('Abriendo ambas páginas y comparando su apariencia y contenido. Puede tardar unos segundos.', false);

  try {
    const response = await fetch('/api/compare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstUrl: document.querySelector('#first-url').value,
        secondUrl: document.querySelector('#second-url').value,
        authorized: document.querySelector('#authorized').checked,
        includeGemini: document.querySelector('#include-gemini').checked
      })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'No se pudo completar el análisis.');

    renderScores(data.scores);
    renderPage(data.pages[0], 'first');
    renderPage(data.pages[1], 'second');
    const geminiResult = document.querySelector('#gemini-result');
    const geminiWarning = document.querySelector('#gemini-warning');
    geminiResult.hidden = !data.geminiSummary;
    geminiWarning.hidden = !data.geminiError;
    document.querySelector('#gemini-summary').textContent = data.geminiSummary || '';
    geminiWarning.textContent = data.geminiError || '';
    results.hidden = false;
    showStatus('Comparación completada.', false);
    results.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) {
    showStatus(error.message, true);
  } finally {
    submitButton.disabled = false;
    submitButton.innerHTML = 'Comparar webs <span aria-hidden="true">→</span>';
  }
});
