const form = document.querySelector('#compare-form');
const statusMessage = document.querySelector('#status');
const submitButton = document.querySelector('#submit-button');
const results = document.querySelector('#results');

const scoreNames = {
  visual: 'Similitud visual (3 tamaños)',
  text: 'Contenido textual',
  structure: 'Estructura',
  source: 'Código fuente'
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
  for (const key of Object.keys(scores).filter((key) => key !== 'overall')) {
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
  if (page.url) {
    link.href = page.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  } else {
    link.removeAttribute('href');
    link.removeAttribute('target');
    link.removeAttribute('rel');
  }
  link.textContent = page.label;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const firstUrl = document.querySelector('#first-url').value.trim();
  const secondUrl = document.querySelector('#second-url').value.trim();
  const firstZip = document.querySelector('#first-zip').files[0];
  const secondZip = document.querySelector('#second-zip').files[0];
  if ((!firstUrl && !firstZip) || (!secondUrl && !secondZip)) {
    showStatus('Añade una URL, un ZIP o ambos para cada entorno.', true);
    return;
  }
  results.hidden = true;
  statusMessage.hidden = true;
  submitButton.disabled = true;
  submitButton.textContent = 'Analizando…';
  showStatus('Analizando las páginas y los ZIP seleccionados. Puede tardar unos segundos.', false);

  try {
    const formData = new FormData();
    formData.append('firstUrl', firstUrl);
    formData.append('secondUrl', secondUrl);
    formData.append('authorized', String(document.querySelector('#authorized').checked));
    formData.append('includeGemini', String(document.querySelector('#include-gemini').checked));
    if (firstZip) formData.append('firstZip', firstZip);
    if (secondZip) formData.append('secondZip', secondZip);
    const response = await fetch('/api/compare', {
      method: 'POST',
      body: formData
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'No se pudo completar el análisis.');

    renderScores(data.scores);
    const captures = document.querySelector('#captures');
    captures.hidden = data.pages.length !== 2;
    if (data.pages.length === 2) {
      renderPage(data.pages[0], 'first');
      renderPage(data.pages[1], 'second');
    }
    const visualDetail = document.querySelector('#visual-detail');
    visualDetail.hidden = !data.visualByViewport;
    if (data.visualByViewport) {
      visualDetail.textContent = `Puntuación visual: escritorio ${data.visualByViewport.desktop}%, tableta ${data.visualByViewport.tablet}%, móvil ${data.visualByViewport.mobile}%.`;
    }
    const archiveSummary = document.querySelector('#archive-summary');
    const archives = data.archives
      .map((archive, index) => archive ? { archive, index } : null)
      .filter(Boolean);
    archiveSummary.hidden = archives.length === 0;
    archiveSummary.textContent = archives.length
      ? `ZIP analizados: ${archives.map(({ archive, index }) => `entorno ${index + 1}: ${archive.fileCount} archivos, ${archive.sourceFileCount} archivos de código${archive.primaryHtmlPath ? `, página ${archive.primaryHtmlPath}` : ', sin HTML'}`).join(' · ')}.`
      : '';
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
