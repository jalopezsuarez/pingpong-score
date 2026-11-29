# Marcador de Ping Pong (`pingpong-score`)

Aplicación web **HTML + CSS + JavaScript pura sin dependencias**, diseñada para publicarse directamente en **GitHub Pages** y llevar el marcador de una partida de Ping Pong desde el móvil o tablet junto a la mesa.

## Características

- **Pantalla dividida al 50% vertical**:
  - **Zona Verde (50% superior)**: **un clic** suma `+1` punto, **doble clic** resta `-1` punto, y muestra el marcador en tamaño gigante **invertido (180°)** para que el jugador del lado opuesto lo lea al derecho.
  - **Zona Roja (50% inferior)**: **un clic** suma `+1` punto, **doble clic** resta `-1` punto, y muestra el marcador **XL** al derecho para el jugador cercano.
- **Botón Resetear**: devuelve ambos marcadores a `0 - 0` al instante.
- **Botón Modo Audio (activar / desactivar)**: al decir **«verde»** o **«rojo»** suma el punto en esa zona, con confirmación visual y sonora.
- **Cero dependencias externas**: solo archivos estáticos.
- **Persistencia local**: la puntuación se guarda en `localStorage`.

## Compatibilidad

| Parte | Navegadores | Cómo está hecho |
| --- | --- | --- |
| **Marcador** (toques, reset, sonidos, persistencia) | **Safari de iOS 12** en adelante y cualquier navegador actual | `app.js` en **ES5** y CSS sin `clamp()`, `min()/max()`, `inset`, `gap` en flexbox ni `dvh` |
| **Modo Audio** | Chrome y Edge (escritorio y Android), Safari 14.5+ | `voice.js` en JavaScript moderno; solo se descarga si el navegador tiene `SpeechRecognition` |

En iOS 12 no existe reconocimiento de voz en el navegador: el botón **Modo Audio** aparece atenuado y, al tocarlo, lo explica. El resto del marcador funciona igual.

Notas para dispositivos antiguos:

- iOS 12 no tiene API para mantener la pantalla encendida. Para una partida larga, pon **Ajustes → Pantalla y brillo → Bloqueo automático → Nunca**. En navegadores actuales se usa `Screen Wake Lock`.
- Con **Compartir → Añadir a pantalla de inicio** el marcador se abre a pantalla completa, sin las barras de Safari.
- Los sonidos usan Web Audio (`webkitAudioContext` en iOS 12) y se desbloquean con el primer toque. En iPhone no suenan con el interruptor de silencio activado.

## Modo Audio

El reconocimiento usa la **Web Speech API** del navegador y está pensado para escuchar durante toda la partida sin atascarse:

- **Puntúa con resultados provisionales**: no espera a que el reconocedor dé la frase por terminada.
- **Estrategia por plataforma**: los reconocedores de Safari y de Chrome en Android son de «una frase» y, con una sesión continua, dejan de entregar resultados tras la primera. Ahí se abre una sesión por frase. Chrome / Edge de escritorio mantienen una única sesión continua.
- **Ritmo de reinicio que se aprende**: entre una sesión y la siguiente se deja un respiro para que el sistema suelte el micrófono (si no, Android responde «ocupado» y Safari puede arrancar sordo). Si el dispositivo demuestra necesitar más, el respiro se alarga solo.
- **Vigilante de sesión**: cada sesión usa una instancia nueva; si no arranca, se queda sin dar resultados, no se cierra o lleva demasiado tiempo muda, se desecha y se abre otra.
- **No se rinde a mitad de partida**: una vez que el micrófono ha funcionado, cualquier corte (red, micrófono ocupado por otra app, una llamada) se reintenta con espera creciente hasta que vuelve, avisando en pantalla. Solo se apaga si falla al encenderlo (permiso denegado, sin micrófono, sin red).
- **Reconocimiento en el dispositivo** cuando el navegador lo ofrece (Chrome / Edge de escritorio recientes): `processLocally`, `SpeechRecognition.available()` e `install()`, con **sesgo contextual** hacia «verde» y «rojo» (`SpeechRecognitionPhrase`). La primera vez el navegador puede descargar el paquete de voz en español; mientras tanto se usa el servicio en red.
- **Audio Session API** en Safari para que el micrófono y los avisos sonoros convivan.

Requisitos: contexto seguro (`HTTPS`, que GitHub Pages ofrece por defecto, o `localhost`) y permiso de micrófono. Si en iPhone / iPad el marcador avisa de que la voz no está permitida, activa **Ajustes → General → Teclado → Activar dictado**.

Límites que dependen del navegador y no de esta página:

- En **Safari y Android** hay un instante sin escucha (en torno a un segundo) cada vez que se cierra una frase, y en Android también tras unos segundos de silencio. Si el punto se canta justo en ese instante, hay que repetirlo. Algunos Android suenan un pitido cada vez que el micrófono se reabre.
- Si la pantalla se apaga, el navegador corta el micrófono. La página mantiene la pantalla encendida con `Screen Wake Lock`; en dispositivos sin esa API (iOS anterior a 16.4) hay que poner el bloqueo automático en «Nunca».

### Diagnóstico

- La **versión publicada** se ve en la esquina inferior derecha (por ejemplo `v2.1`). Si no aparece, el navegador está mostrando una versión anterior.
- Añade `?debug` a la URL (por ejemplo `https://jalopezsuarez.github.io/pingpong-score/?debug`) para ver en pantalla el registro del motor de voz: perfil detectado, sesiones abiertas, errores del reconocedor, cambios de ritmo y cada punto concedido.

## Archivos

| Archivo | Contenido |
| --- | --- |
| `index.html` | Marcado de la pantalla |
| `styles.css` | Estilos (compatibles con iOS 12) |
| `app.js` | Núcleo del marcador en ES5 |
| `voice.js` | Motor de voz moderno, cargado bajo demanda |
| `favicon.svg`, `apple-touch-icon.png`, `manifest.webmanifest`, `.nojekyll` | Iconos y metadatos |

## Uso local

Sirve la carpeta con cualquier servidor estático (necesario para probar el micrófono en `http://localhost`):

```bash
python3 -m http.server 8000
```

## Publicar en GitHub Pages

1. Sube los archivos a la rama `main` del repositorio en GitHub.
2. Ve a **Settings → Pages** en el repositorio `jalopezsuarez/pingpong-score`.
3. En **Build and deployment → Source**, selecciona **Deploy from a branch**.
4. Elige la rama **`main`** y la carpeta **`/ (root)`**, y pulsa **Save**.
5. En unos segundos la aplicación estará disponible en:
   `https://jalopezsuarez.github.io/pingpong-score/`

Al cambiar el código, sube el número de versión en `index.html` (atributo `data-version` y los `?v=` de `styles.css` y `app.js`) para que los navegadores no sigan usando los archivos antiguos.
