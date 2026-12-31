# Comparador de entornos web

Aplicación local para estimar la similitud entre dos páginas web públicas. Analiza una página por URL; no inicia sesión, no envía formularios y no rastrea enlaces.

## Requisitos

- Node.js 20 o posterior.
- Chromium de Playwright.
- Opcional: clave de Gemini para solicitar una interpretación adicional.

## Puesta en marcha

```powershell
npm install
npx playwright install chromium
```

Para habilitar Gemini, configura `GEMINI_API_KEY` y, si hace falta, `GEMINI_MODEL` en el entorno o en un archivo `.env` local. No pongas la clave en el código ni en el navegador.

```powershell
$env:GEMINI_API_KEY = "tu-clave"
npm start
```

Abre <http://127.0.0.1:3000>. Gemini es opcional: la comparación local funciona sin clave. Al activar Gemini en el formulario se envían a Google los títulos, encabezados, fragmentos de texto y puntuaciones para generar una explicación.

## Cómo se calcula el índice

- Visual: similitud de píxeles de capturas a 1365 × 900 (50 %).
- Texto: similitud de conjuntos de palabras normalizadas (30 %).
- Estructura: similitud de encabezados, enlaces, imágenes y conteos de elementos (20 %).

El resultado es una señal orientativa: contenido dinámico, anuncios, consentimiento de cookies y diferencias de renderizado pueden cambiar la puntuación. No constituye una prueba de copia ni una conclusión legal.

## Alcance y seguridad

Usa solo sitios para los que tengas autorización. El servidor escucha en `127.0.0.1`, valida que los destinos resuelvan a direcciones públicas, bloquea solicitudes no-GET/HEAD, impide descargas y limita el análisis a las dos páginas introducidas. No introduzcas páginas con información sensible.

## Pruebas

```powershell
npm test
```
