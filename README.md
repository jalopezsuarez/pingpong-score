# Marcador de Ping Pong (`pingpong-score`)

Aplicación web **HTML + CSS + JavaScript pura sin dependencias**, diseñada para publicarse directamente en **GitHub Pages** y llevar el marcador de una partida de Ping Pong desde el móvil o tablet junto a la mesa.

## Características

- **Pantalla dividida al 50% vertical**:
  - **Zona Verde (50% superior)**: **un clic** suma `+1` punto hacia delante, **doble clic** resta `-1` punto hacia atrás, y muestra el marcador en tamaño gigante **invertido (180°)** para que el jugador del lado opuesto lo lea al derecho.
  - **Zona Roja (50% inferior)**: **un clic** suma `+1` punto hacia delante, **doble clic** resta `-1` punto hacia atrás, y muestra el marcador **XL** al derecho para el jugador cercano.
- **Botón Resetear**: devuelve ambos marcadores a `0 - 0` al instante.
- **Botón Modo Audio (activar / desactivar)**:
  - Utiliza reconocimiento de voz continuo del navegador (`Web Speech API` en español).
  - Al escuchar la palabra **«verde»** o **«rojo»**, incrementa automáticamente el punto en esa zona con confirmación visual y sonora.
- **Cero dependencias externas**: archivos estáticos puros (`index.html`, `styles.css`, `app.js`, `favicon.svg`, `manifest.webmanifest`, `.nojekyll`).
- **Persistencia local y pantalla activa**: guarda la puntuación actual en `localStorage` y mantiene la pantalla encendida mediante `Screen Wake Lock API` mientras está disponible.

## Uso local

Puedes abrir `index.html` directamente o servir la carpeta con cualquier servidor estático local (recomendado para probar el micrófono en `http://localhost`):

```bash
python3 -m http.server 8000
```

> **Nota sobre Modo Audio**: El reconocimiento de voz (`SpeechRecognition` / `webkitSpeechRecognition`) requiere contexto seguro (`HTTPS`, que GitHub Pages ofrece por defecto, o `localhost`) y un navegador compatible como **Chrome**, **Edge** o **Safari**.

## Publicar en GitHub Pages

1. Sube los archivos a la rama `main` del repositorio en GitHub.
2. Ve a **Settings → Pages** en el repositorio `jalopezsuarez/pingpong-score`.
3. En **Build and deployment → Source**, selecciona **Deploy from a branch**.
4. Elige la rama **`main`** y la carpeta **`/ (root)`**, y pulsa **Save**.
5. En unos segundos la aplicación estará disponible en:
   `https://jalopezsuarez.github.io/pingpong-score/`