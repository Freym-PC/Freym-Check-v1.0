# Comparador de entornos web

Aplicación local para estimar similitudes entre dos entornos. Para cada entorno admite una URL pública, un ZIP o ambos. No inicia sesión, no envía formularios ni rastrea enlaces.

Desarrollado por Freym PC mediante Copilot y Visual Studio Code en 2026.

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

Abre <http://127.0.0.1:4448>. En cada entorno puedes indicar la URL y/o adjuntar su ZIP:

- Un ZIP de una página descargada se muestra como una captura web sin conexión. Se usa el HTML `index.html` más cercano a la raíz, o el HTML más cercano si no existe uno con ese nombre.
- Un ZIP de código fuente se compara con otro ZIP usando rutas y tokens de código, sin ejecutar ni extraer los archivos al disco. Se admiten varios lenguajes; el análisis es léxico, no una comparación de AST ni una prueba de equivalencia funcional. Si el ZIP no contiene HTML, hace falta un ZIP de código para ambos entornos.
- Si ambos ZIP contienen HTML, se comparan también las páginas capturadas. Si los ZIP solo contienen código, se calcula el índice de código.
- Puedes añadir URLs junto a los ZIP: las URLs se usan para la comparación visual y los ZIP para la señal de código cuando hay uno por cada entorno.

Gemini es opcional: la comparación local funciona sin clave. Al marcar el análisis de Gemini se envían a Google títulos, encabezados, fragmentos de página, puntuaciones y hasta cuatro fragmentos breves por ZIP, con una redacción básica de secretos. No subas código confidencial.

## Cómo se calcula el índice

- Visual: media de similitud de píxeles en escritorio, tableta y móvil.
- Texto: similitud de conjuntos de palabras normalizadas.
- Estructura: similitud de encabezados, enlaces, imágenes y conteos de elementos.
- Código (cuando hay ZIP con archivos de código en ambos lados): nombres/rutas de archivos y tokens normalizados, independiente del lenguaje.

Sin ZIP en ambos lados, las ponderaciones son: visual 50 %, texto 30 % y estructura 20 %. Con comparación de código: visual 40 %, texto 25 %, estructura 15 % y código 20 %. Si solo hay ZIP de código sin páginas HTML, el resultado refleja únicamente el código.

El resultado es una señal orientativa: contenido dinámico, anuncios, consentimiento de cookies y diferencias de renderizado pueden cambiar la puntuación. Los HTML incluidos en ZIP se renderizan con JavaScript desactivado y sin solicitudes externas, por lo que una web dinámica puede verse distinta a la URL publicada. No constituye una prueba de copia ni una conclusión legal.

## Alcance y seguridad

Usa solo sitios para los que tengas autorización. El servidor escucha en `127.0.0.1`, valida que los destinos resuelvan a direcciones públicas, bloquea solicitudes no-GET/HEAD, impide descargas y limita el análisis a las páginas introducidas. Cada ZIP puede pesar hasta 15 MB, con un máximo de 1500 entradas y 40 MB descomprimidos. No se admiten rutas inseguras, enlaces simbólicos ni archivos cifrados. No subas secretos ni información sensible.

## Pruebas

```powershell
npm test
```

## Créditos y referencias

- **Desarrollo y mantenimiento:** Freym PC ([perfil de GitHub](https://github.com/Freym-PC), [repositorio](https://github.com/Freym-PC/Freym-Check-v1.0)).
- **Herramienta de asistencia:** GitHub Copilot, asistente de IA de GitHub para ayudar a escribir, entender y revisar código. Se cita como herramienta, no como coautor humano ni titular del proyecto; la responsabilidad del proyecto corresponde a Freym PC. [Qué es GitHub Copilot](https://docs.github.com/en/copilot/get-started/about-github-copilot).

## Licencia

Este proyecto se distribuye bajo la licencia Apache-2.0. Consulta el archivo [LICENSE](./LICENSE) para ver sus términos, incluidos los relativos a patentes. Las dependencias de terceros conservan sus propias licencias.
