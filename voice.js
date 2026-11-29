/**
 * Marcador de Ping Pong — motor de voz (JavaScript moderno, sin dependencias)
 *
 * app.js solo descarga este archivo cuando el navegador ofrece SpeechRecognition,
 * así que aquí se usa sintaxis y APIs actuales con libertad (el núcleo del
 * marcador sigue en ES5 para Safari de iOS 12, que nunca llega a pedirlo).
 *
 * Objetivo: escuchar «verde» / «rojo» durante toda una partida sin atascarse.
 *
 *  1. Puntúa con los resultados PROVISIONALES del reconocedor, sin esperar a
 *     que la frase se dé por terminada.
 *  2. Estrategia por plataforma. Los reconocedores de Safari (iOS/macOS) y de
 *     Chrome en Android son de «una frase»: con una sesión continua dejan de
 *     entregar resultados tras la primera frase. Ahí se abre una sesión por
 *     frase. Chromium de escritorio sí mantiene una única sesión continua.
 *  3. Ritmo de reinicio. Entre el cierre de una sesión y la siguiente se deja
 *     un respiro para que el sistema suelte el micrófono (si no, Android
 *     responde «ocupado» y Safari puede arrancar sordo). Ese respiro se
 *     aprende solo: se alarga cuando el dispositivo demuestra necesitarlo.
 *  4. Vigilante. Cada sesión usa una instancia nueva y está vigilada: si no
 *     arranca, deja de dar resultados, no se cierra o lleva demasiado tiempo
 *     muda, se desecha y se abre otra.
 *  5. Nunca se rinde a mitad de partida. Una vez que el micrófono ha
 *     funcionado, cualquier fallo (red, micrófono ocupado, interrupción) se
 *     reintenta con espera creciente hasta que vuelve. Solo se apaga si falla
 *     al encenderlo (permiso denegado, sin micrófono...).
 *  6. Reconocimiento en el dispositivo cuando existe (processLocally +
 *     SpeechRecognition.available()/install()), con sesgo hacia las dos
 *     palabras (SpeechRecognitionPhrase), y Audio Session API en Safari.
 *
 * Añade ?debug a la URL para ver en pantalla el registro del motor.
 */
(() => {
  "use strict";

  const Recognition =
    globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
  if (!Recognition) return;

  /* ========================================================================
     Perfil de plataforma
     ======================================================================== */

  const ua = navigator.userAgent;
  const isAndroid =
    navigator.userAgentData?.platform === "Android" || /Android/i.test(ua);
  const isAppleTouch =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  // En iOS todos los navegadores son WebKit; en macOS solo Safari
  const isWebKit =
    isAppleTouch ||
    (/Safari\//.test(ua) && !/Chrom(?:e|ium)|Edg|OPR|Android/.test(ua));

  const PROFILES = {
    // Chrome / Edge de escritorio: una sola sesión continua y estable
    desktop: {
      name: "desktop",
      continuous: true,
      cumulative: false,
      paceMs: 50, // respiro entre sesiones
      settleMs: 4000, // frase provisional que no avanza => sesión atascada
      settleAfterPointMs: 4000,
      afterFinalMs: Infinity, // en continuo la sesión sigue tras cada frase
      maxAgeMs: 300_000, // renovación preventiva (solo en silencio)
      hardAgeMs: 600_000, // tope aunque no haya silencio
      endGraceMs: 600, // espera a «end» tras abort()
      lateResultMs: 0,
      learnsFromSilence: false,
    },
    // Chrome en Android: frase a frase. El sistema corta solo tras unos
    // segundos de silencio, repite el texto acumulado y puede entregar el
    // último resultado después de «end». Si se reabre demasiado pronto
    // responde «not-allowed» (reconocedor ocupado).
    android: {
      name: "android",
      continuous: false,
      cumulative: true,
      paceMs: 300,
      settleMs: 2500,
      settleAfterPointMs: 2000,
      afterFinalMs: 1500,
      maxAgeMs: 20_000,
      hardAgeMs: 45_000,
      endGraceMs: 1500,
      lateResultMs: 1500,
      learnsFromSilence: false,
    },
    // Safari: frase a frase. No avisa cuando una sesión arranca sorda, así
    // que el respiro también se alarga si la sesión abierta tras un punto no
    // llega a oír nada.
    webkit: {
      name: "webkit",
      continuous: false,
      cumulative: true,
      paceMs: 500,
      settleMs: 2000,
      settleAfterPointMs: 1600,
      afterFinalMs: 800,
      maxAgeMs: 45_000,
      hardAgeMs: 60_000,
      endGraceMs: 1500,
      lateResultMs: 0,
      learnsFromSilence: true,
    },
  };

  const profile =
    PROFILES[isWebKit ? "webkit" : isAndroid ? "android" : "desktop"];

  const VERSION = "2.1";
  const TICK_MS = 200; // cadencia del vigilante
  const START_TIMEOUT_MS = 6000; // sin «start» tras haber concedido permiso
  const FIRST_START_TIMEOUT_MS = 20_000; // margen para responder al permiso
  const STALL_MS = 6000; // se detecta voz pero no llega ningún resultado
  const STALL_COOLDOWN_MS = 20_000;
  const HEALTHY_SESSION_MS = 1000; // una sesión que dura menos y no oye, falló
  const DOWN_NOTICE_MS = 1500; // sin sesión: aviso «reconectando»
  const DOWN_STALLED_MS = 15_000; // sin sesión: aviso «no responde»
  const DEEP_RESTART_MS = 1000; // respiro largo tras desechar una sesión muda
  const PACE_MAX_MS = 2000;
  const PACE_SILENT_MAX_MS = 1300; // tope cuando se aprende sin señal de error
  const PACE_STEP_MS = 400;
  const PACE_LEARN_WINDOW_MS = 3000; // recuperaciones más largas son un corte
  const BUSY_RETRY_MS = 200; // reintentos cortos mientras se afina el ritmo
  const BACKOFF_BASE_MS = 500;
  const BACKOFF_FACTOR = 1.6;
  const BACKOFF_MAX_MS = 6000;
  const BACKOFF_LONG_MS = 15_000; // cortes de más de dos minutos
  const LONG_OUTAGE_MS = 120_000;
  const FIRST_ATTEMPTS = 3; // intentos al encender antes de rendirse
  const MAX_RESULTS = 150; // tope de frases acumuladas en una sesión continua
  const PHRASE_BOOST = 5; // 0–10; más alto empieza a inventar coincidencias
  const LOCAL_LANGS = ["es-ES", "es-US", "es-MX"];

  // Al encender, estos errores significan que no hay nada que hacer
  const HARD_CODES = new Set([
    "not-allowed",
    "service-not-allowed",
    "audio-capture",
    "language-not-supported",
  ]);
  // «Micrófono aún ocupado»: indican que se reabrió demasiado pronto
  const BUSY_CODES = new Set(["not-allowed", "audio-capture", ""]);

  const now = () => performance.now();

  /* ========================================================================
     Registro de diagnóstico opcional (?debug)
     ======================================================================== */

  const DEBUG = new URLSearchParams(location.search).has("debug");
  const debugLines = [];
  let debugEl = null;

  function log(...parts) {
    if (!DEBUG) return;
    const line = `${(now() / 1000).toFixed(2)}s ${parts.join(" ")}`;
    console.debug("[voz]", line);
    debugLines.push(line);
    if (debugLines.length > 12) debugLines.shift();
    if (!debugEl) {
      debugEl = document.createElement("pre");
      debugEl.className = "voice-debug";
      document.body.append(debugEl);
    }
    debugEl.textContent = debugLines.join("\n");
  }

  /* ========================================================================
     Detección de «verde» / «rojo» en el texto reconocido
     ======================================================================== */

  const stripAccents = (text) =>
    text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");

  const squash = (text) => stripAccents(text).replace(/\s+/g, " ").trim();

  // Incluye lo que el reconocedor suele escribir al vuelo: «ver de», «berde»,
  // «roj», plurales y femeninos.
  const KEYWORDS =
    /(?:^|[^\p{L}\p{N}])(verdes?|berdes?|ver\s+de|rojos?|rojas?|roj)(?=$|[^\p{L}\p{N}])/gu;

  /** Devuelve, en orden, las zonas nombradas en el texto. */
  function findZones(transcript) {
    const clean = stripAccents(transcript)
      // dichas muy seguidas llegan pegadas: «rojoverde»
      .replace(/(roj[oa]s?)(verdes?|berdes?)/g, "$1 $2")
      .replace(/(verdes?|berdes?)(roj[oa]s?)/g, "$1 $2");
    return Array.from(clean.matchAll(KEYWORDS), (match) =>
      match[1].startsWith("r") ? "red" : "green"
    );
  }

  /* ========================================================================
     Motor
     ======================================================================== */

  function createVoiceScorer(handlers = {}) {
    const emit = (name, ...args) => {
      try {
        handlers[name]?.(...args);
      } catch (error) {
        console.error(error);
      }
    };

    let active = false; // el usuario tiene el modo audio encendido
    let paused = false; // pestaña oculta: no se escucha
    let session = null; // sesión de reconocimiento en curso
    let sessionCount = 0;
    let grantedOnce = false; // el permiso de micrófono ya se concedió
    let listened = false; // el micrófono ha llegado a escuchar en esta activación
    let watchdog = 0;
    let restartTimer = 0;
    let restartVia = 0; // respiro (ms) con el que se abrirá la próxima sesión
    let lastStallAt = -Infinity;

    // Fallos seguidos y corte en curso
    let failures = 0;
    let busyTries = 0; // de ellos, reintentos cortos por «micrófono ocupado»
    let lastErrorCode = "";
    let outageSince = 0;
    let downSince = 0; // desde cuándo no hay sesión escuchando
    let downStage = 0; // avisos ya dados en este corte

    // Respiro entre sesiones, aprendido para este dispositivo
    let pace = profile.paceMs;
    let paceProven = false; // ya se ha oído algo en una sesión abierta a este ritmo
    let lastGoodEndAt = 0; // cierre de la última sesión sana
    let lastSessionHeard = false; // la sesión anterior llegó a oír algo

    let lang = /^es-[a-z]{2}$/i.test(navigator.language ?? "")
      ? navigator.language
      : "es-ES";

    // Reconocimiento en el dispositivo (Chrome/Edge 139+ de escritorio)
    const local = {
      supported:
        "processLocally" in Recognition.prototype &&
        typeof Recognition.available === "function",
      ready: false,
      busy: false,
      announced: false,
      lang: "",
    };

    // Sesgo contextual hacia las dos palabras del marcador. Solo en local: el
    // servicio en red de Chromium lo rechaza («phrases-not-supported») y
    // cierra la sesión.
    const phraseSupport = {
      local: typeof globalThis.SpeechRecognitionPhrase === "function",
      cloud: false,
    };

    /* ---------- Reconocimiento local: disponibilidad e instalación ---------- */

    /**
     * Averigua si hay reconocimiento en el dispositivo y, si falta el paquete
     * de idioma, lo instala. Solo se llama al encender el modo audio, porque
     * install() exige un gesto del usuario. `onProbed` se invoca en cuanto se
     * sabe si la primera sesión puede ser ya local; la instalación, si hace
     * falta, sigue en segundo plano y el vigilante cambia a local al acabar.
     */
    async function prepareLocal(onProbed) {
      let installable = "";

      if (local.supported && !local.ready && !local.busy) {
        local.busy = true;
        try {
          for (const candidate of new Set([lang, ...LOCAL_LANGS])) {
            const status = await Recognition.available({
              langs: [candidate],
              processLocally: true,
            });
            log("local", candidate, status);
            if (status === "available") {
              local.lang = candidate;
              local.ready = true;
              break;
            }
            if (status === "downloadable" || status === "downloading") {
              installable = candidate;
              break;
            }
          }
        } catch (error) {
          log("local-error", error?.name ?? String(error));
        }
        if (!installable) local.busy = false;
      }

      onProbed();
      if (!installable) return;

      const notice = setTimeout(() => {
        if (active) emit("onStatus", "downloading");
      }, 700);
      try {
        const installed = await Recognition.install({
          langs: [installable],
          processLocally: true,
        });
        log("install", installable, String(installed));
        if (installed) {
          local.lang = installable;
          local.ready = true;
        }
      } catch (error) {
        // Sin gesto válido, sin red o instalación rechazada: se sigue en red
        log("install-error", error?.name ?? String(error));
      } finally {
        clearTimeout(notice);
        local.busy = false;
      }
    }

    /* ---------- Audio Session API (Safari 16.4+) ---------- */

    function setAudioSession(on) {
      const audioSession = navigator.audioSession;
      if (!audioSession) return;
      try {
        // Reproducción y captura a la vez: los avisos sonoros no cortan el
        // micrófono ni se reconfigura el audio en cada reinicio
        audioSession.type = on ? "play-and-record" : "auto";
      } catch {
        // Tipo no admitido por esta versión
      }
    }

    /* ---------- Ciclo de vida de una sesión ---------- */

    function markDown() {
      if (!downSince) {
        downSince = now();
        downStage = 0;
      }
    }

    function setPace(ms, why) {
      const next = Math.min(PACE_MAX_MS, Math.round(ms));
      if (next <= pace) return;
      pace = next;
      log("ritmo", `${pace}ms`, why);
    }

    function spawn() {
      clearTimeout(restartTimer);
      restartTimer = 0;
      const viaPace = restartVia;
      restartVia = 0;
      if (!active || paused || session) return;

      const mode = local.ready ? "local" : "cloud";
      const rec = new Recognition();
      const s = {
        id: (sessionCount += 1),
        rec,
        mode,
        viaPace, // abierta con el respiro normal (0 = primera, reintento o respiro largo)
        afterHeard: lastSessionHeard, // la sesión anterior sí oía
        createdAt: now(),
        startedAt: 0,
        endedAt: 0,
        lastEventAt: now(),
        lastResultAt: 0,
        speechAt: 0, // voz detectada pendiente de resultado
        finalAt: 0,
        closing: 0, // abort() solicitado por el vigilante
        deep: false, // al cerrarse, la siguiente espera el respiro largo
        ended: false,
        discarded: false,
        heard: false, // ha oído algo (sonido, voz o texto)
        gotResult: false,
        pending: false, // hay texto provisional sin cerrar
        errorCode: "",
        softError: false,
        windowStart: 0, // primer resultado de la frase en curso
        awarded: { green: 0, red: 0 }, // puntos ya dados en esa frase
        points: 0,
      };

      rec.lang = mode === "local" ? local.lang : lang;
      rec.continuous = profile.continuous;
      rec.interimResults = true;
      rec.maxAlternatives = 3;

      try {
        if (mode === "local") rec.processLocally = true;
        if (phraseSupport[mode]) {
          rec.phrases = ["verde", "rojo"].map(
            (word) => new globalThis.SpeechRecognitionPhrase(word, PHRASE_BOOST)
          );
        }
      } catch (error) {
        phraseSupport[mode] = false;
        log("phrases-error", error?.name ?? String(error));
      }

      rec.onstart = () => {
        if (s.discarded) return;
        s.startedAt = s.lastEventAt = now();
        grantedOnce = true;
        log("start", `#${s.id}`, s.mode, rec.lang);
        if (session !== s) return;
        listened = true;

        // Arranque logrado tras uno o más rechazos por «ocupado»: el respiro
        // que ha hecho falta pasa a ser el ritmo de este dispositivo.
        if (failures > 0 && BUSY_CODES.has(lastErrorCode) && lastGoodEndAt) {
          const needed = s.createdAt - lastGoodEndAt;
          if (needed <= PACE_LEARN_WINDOW_MS) {
            setPace(needed, "micrófono ocupado");
            paceProven = true;
          }
        }

        downSince = 0;
        downStage = 0;
        emit("onStatus", "listening", s.mode);
        if (s.mode === "local" && !local.announced) {
          local.announced = true;
          emit("onStatus", "local");
        }
      };

      // Latido: cualquier evento demuestra que la sesión sigue viva
      const beat = () => {
        if (!s.discarded) s.lastEventAt = now();
      };
      const onSound = () => {
        if (s.discarded) return;
        beat();
        markHeard(s);
        if (session === s) emit("onActivity");
      };

      rec.onaudiostart = beat;
      rec.onsoundstart = onSound; // cualquier sonido (también la pelota)
      rec.onspeechstart = () => {
        onSound();
        // Voz detectada: a partir de aquí debe llegar algún resultado
        if (!s.discarded) s.speechAt ||= s.lastEventAt;
      };
      rec.onspeechend = () => {
        beat();
        s.speechAt = 0; // el reconocedor da la frase por terminada
      };
      rec.onsoundend = beat;
      rec.onaudioend = beat;
      rec.onnomatch = beat;
      rec.onresult = (event) => handleResult(s, event);
      rec.onerror = (event) => handleError(s, event.error);
      rec.onend = () => handleEnd(s);

      session = s;
      markDown();

      try {
        rec.start();
      } catch (error) {
        // Arranque rechazado (la sesión anterior aún no ha soltado el micro)
        log("start-throw", error?.name ?? String(error));
        release(s);
        fail("");
      }
    }

    /** La sesión ha oído algo: el ritmo con el que se abrió funciona. */
    function markHeard(s) {
      s.heard = true;
      if (!paceProven && s.viaPace >= pace) paceProven = true;
    }

    /** Desengancha una sesión sin esperar a que el navegador la cierre. */
    function release(s) {
      s.discarded = true;
      if (session === s) session = null;
      const { rec } = s;
      rec.onstart = rec.onaudiostart = rec.onsoundstart = rec.onspeechstart = null;
      rec.onspeechend = rec.onsoundend = rec.onaudioend = rec.onnomatch = null;
      rec.onresult = rec.onerror = rec.onend = null;
      try {
        rec.abort();
      } catch {
        // Nunca llegó a arrancar
      }
    }

    /**
     * Cierra la sesión actual para abrir otra limpia. Con `deep`, la siguiente
     * espera el respiro largo: se usa cuando la sesión se desecha por muda.
     */
    function recycle(s, reason, deep = false) {
      if (s.closing || s.ended) return;
      log("recycle", `#${s.id}`, reason);
      s.closing = now();
      s.deep = deep;
      try {
        s.rec.abort();
      } catch {
        // El vigilante la soltará si «end» no llega
      }
    }

    function scheduleRestart(delayMs, viaPace = 0) {
      clearTimeout(restartTimer);
      restartTimer = 0;
      restartVia = viaPace;
      if (!active || paused) return;
      if (delayMs <= 0) {
        spawn();
      } else {
        restartTimer = setTimeout(spawn, delayMs);
      }
    }

    /** Abre la siguiente sesión tras una que terminó bien. */
    function restartAfter(s) {
      failures = 0;
      busyTries = 0;
      outageSince = 0;
      lastGoodEndAt = now();
      lastSessionHeard = s.heard;
      if (s.deep) {
        scheduleRestart(Math.max(pace, DEEP_RESTART_MS));
      } else {
        scheduleRestart(pace, pace);
      }
    }

    /** Una sesión no ha llegado a escuchar: se reintenta con espera creciente. */
    function fail(code) {
      failures += 1;
      lastErrorCode = code;
      outageSince ||= now();

      if (!listened) {
        // Fallo al encender: no tiene sentido insistir
        const limit = HARD_CODES.has(code) ? 2 : FIRST_ATTEMPTS;
        if (failures >= limit) {
          shutdown(code || "unavailable");
          return;
        }
      }
      // A partir de aquí el micrófono ya funcionó: se insiste hasta que vuelva

      if (code === "network") emit("onStatus", "network");

      // «Ocupado» justo después de una sesión sana: se reabrió demasiado
      // pronto. Se reintenta a pasos cortos para medir cuánto respiro hace
      // falta de verdad (lo aprende onstart) sin pasarse.
      const sinceGoodEnd = lastGoodEndAt ? now() - lastGoodEndAt : Infinity;
      if (BUSY_CODES.has(code) && sinceGoodEnd < PACE_LEARN_WINDOW_MS) {
        busyTries += 1;
        scheduleRestart(BUSY_RETRY_MS);
        return;
      }

      // Cualquier otro fallo, o un «ocupado» que dura: es un corte. La espera
      // crece hasta un tope y se sigue insistiendo.
      const cap =
        now() - outageSince > LONG_OUTAGE_MS ? BACKOFF_LONG_MS : BACKOFF_MAX_MS;
      const step = Math.max(0, failures - busyTries - 1);
      const backoff = BACKOFF_BASE_MS * BACKOFF_FACTOR ** step;
      scheduleRestart(Math.max(pace, Math.min(cap, backoff)));
    }

    /* ---------- Resultados ---------- */

    function joinPiece(text, piece) {
      // Android repite en cada resultado todo lo dicho hasta el momento
      if (profile.cumulative && text && squash(piece).startsWith(squash(text))) {
        return piece;
      }
      return text ? `${text} ${piece}` : piece;
    }

    function windowText(results, from, to) {
      let text = "";
      for (let i = from; i < to; i += 1) {
        text = joinPiece(text, results[i]?.[0]?.transcript ?? "");
      }
      return text;
    }

    /** Da los puntos que aún no se habían dado en la frase en curso. */
    function award(s, zones) {
      const seen = { green: 0, red: 0 };
      let scored = 0;
      for (const zone of zones) {
        seen[zone] += 1;
        if (seen[zone] > s.awarded[zone]) {
          s.awarded[zone] = seen[zone];
          s.points += 1;
          scored += 1;
          log("punto", zone, `#${s.id}`);
          emit("onPoint", zone);
        }
      }
      return scored;
    }

    /** Con ruido, la palabra puede estar solo en una hipótesis alternativa. */
    function awardFromAlternatives(s, results) {
      for (let i = s.windowStart; i < results.length; i += 1) {
        const result = results[i];
        for (let alt = 1; alt < (result?.length ?? 0); alt += 1) {
          const zones = findZones(result[alt]?.transcript ?? "");
          if (zones.length) return award(s, zones);
        }
      }
      return 0;
    }

    function handleResult(s, event) {
      if (!active || s.discarded) return;
      const t = now();
      const isLate = s.ended && t - s.endedAt <= profile.lateResultMs;
      if (session !== s && !isLate) return;

      s.lastEventAt = s.lastResultAt = t;
      s.speechAt = 0;
      s.gotResult = true;
      markHeard(s);
      emit("onActivity");

      const { results } = event;
      let firstPending = -1;
      for (let i = s.windowStart; i < results.length; i += 1) {
        if (!results[i]?.isFinal) {
          firstPending = i;
          break;
        }
      }
      const allFinal = firstPending < 0;

      // Todo lo no cerrado se lee como UNA frase: el reconocedor va moviendo
      // palabras entre sus tramos provisionales y contarlas por tramo las
      // duplicaría.
      const text = windowText(results, s.windowStart, results.length);
      let scored = award(s, findZones(text));

      if (allFinal) {
        s.finalAt = t;
        if (!scored && s.awarded.green + s.awarded.red === 0) {
          scored = awardFromAlternatives(s, results);
        }
      }

      if (profile.continuous) {
        if (allFinal) {
          // Frase cerrada: la siguiente empieza de cero
          s.windowStart = results.length;
          s.awarded = { green: 0, red: 0 };
        } else if (firstPending > s.windowStart) {
          // Parte cerrada y parte aún provisional: se descuenta lo ya cerrado
          const closed = windowText(results, s.windowStart, firstPending);
          for (const zone of findZones(closed)) {
            s.awarded[zone] = Math.max(0, s.awarded[zone] - 1);
          }
          s.windowStart = firstPending;
        }
      }

      s.pending = !allFinal && text.trim() !== "";
      if (!scored && s.pending && session === s) emit("onHeard", text.trim());

      // Una sesión continua no debe acumular frases sin límite: se renueva
      // justo al cerrar una frase, que es cuando menos se nota.
      if (
        profile.continuous &&
        allFinal &&
        session === s &&
        (results.length >= MAX_RESULTS || t - s.startedAt > profile.hardAgeMs)
      ) {
        recycle(s, "tope");
      }
    }

    /* ---------- Errores y cierre ---------- */

    function handleError(s, code) {
      if (s.discarded) return;
      s.lastEventAt = now();
      log("error", `#${s.id}`, code);

      switch (code) {
        case "aborted": // la hemos cerrado nosotros, o la pestaña perdió el foco
        case "no-speech": // silencio: se reabre sin más
        case "no-match":
        case "bad-grammar":
          return;
        case "phrases-not-supported":
          phraseSupport[s.mode] = false;
          s.softError = true;
          return;
        case "language-not-supported":
          if (s.mode === "local") {
            // El paquete local falla: se sigue con el servicio en red
            local.ready = false;
            local.supported = false;
            s.softError = true;
            return;
          }
          if (lang !== "es-ES") {
            lang = "es-ES";
            s.softError = true;
            return;
          }
          break;
        default:
      }
      s.errorCode = code || "unavailable";
    }

    function handleEnd(s) {
      if (s.ended || s.discarded) return;
      s.ended = true;
      s.endedAt = now();
      log("end", `#${s.id}`, s.errorCode);
      if (session !== s) return;
      session = null;
      markDown();
      if (!active) return;

      if (s.errorCode) {
        fail(s.errorCode);
        return;
      }

      const lived = s.startedAt ? s.endedAt - s.startedAt : 0;
      const healthy =
        s.gotResult ||
        s.softError ||
        lived >= HEALTHY_SESSION_MS ||
        (s.closing && s.startedAt);

      if (healthy) {
        restartAfter(s);
      } else {
        fail(""); // murió nada más abrirse
      }
    }

    /* ---------- Vigilante ---------- */

    function tick() {
      if (!active || paused) return;
      const t = now();
      const s = session;

      // Avisos de corte, solo si el micrófono ya había funcionado (al
      // encender puede haber un diálogo de permiso abierto)
      if (listened && downSince) {
        const down = t - downSince;
        if (downStage < 1 && down > DOWN_NOTICE_MS + pace) {
          downStage = 1;
          emit("onStatus", "reconnecting");
        } else if (downStage < 2 && down > DOWN_STALLED_MS) {
          downStage = 2;
          emit("onStatus", "stalled");
        }
      }

      if (!s) {
        if (!restartTimer) scheduleRestart(0);
        return;
      }

      // abort() pedido y «end» no llega: se suelta la sesión y se abre otra
      if (s.closing) {
        if (t - s.closing > profile.endGraceMs) {
          log("forzado", `#${s.id}`);
          const started = s.startedAt > 0;
          release(s);
          markDown();
          if (started) {
            s.deep = true; // no se sabe cuándo suelta el micro: respiro largo
            restartAfter(s);
          } else {
            fail("");
          }
        }
        return;
      }

      // start() llamado pero el reconocedor no arranca
      if (!s.startedAt) {
        const limit = grantedOnce ? START_TIMEOUT_MS : FIRST_START_TIMEOUT_MS;
        if (t - s.createdAt > limit) recycle(s, "no-arranca", true);
        return;
      }

      // Lleva un rato escuchando: los fallos anteriores quedan atrás
      if (failures && t - s.startedAt > HEALTHY_SESSION_MS) {
        failures = 0;
        busyTries = 0;
        outageSince = 0;
      }

      const sinceResult = t - s.lastResultAt;

      if (profile.continuous) {
        // Texto provisional que no avanza ni se cierra
        if (s.pending && sinceResult > profile.settleMs) {
          recycle(s, "frase-atascada");
          return;
        }
      } else if (s.gotResult) {
        // Frase a frase: lo normal es que el navegador cierre la sesión al
        // acabar la frase; si no lo hace, se cierra desde aquí.
        const limit = s.finalAt
          ? profile.afterFinalMs
          : s.points
            ? profile.settleAfterPointMs
            : profile.settleMs;
        if (sinceResult > limit) {
          recycle(s, s.finalAt ? "frase-cerrada" : "frase-en-pausa");
          return;
        }
        // Charla sin pausas: la sesión no debe alargarse indefinidamente
        if (t - s.startedAt > profile.hardAgeMs && sinceResult > 400) {
          recycle(s, "tope");
          return;
        }
      }

      // Se oye voz pero no llega ningún resultado
      if (
        s.speechAt &&
        t - s.speechAt > STALL_MS &&
        t - lastStallAt > STALL_COOLDOWN_MS
      ) {
        lastStallAt = t;
        recycle(s, "sin-resultados", true);
        return;
      }

      const idle = !s.pending && t - s.lastEventAt > 2500;

      // Renovación preventiva en silencio: acota el tiempo que una sesión
      // puede pasar sorda sin que nada lo delate.
      if (idle && t - s.startedAt > profile.maxAgeMs) {
        if (
          profile.learnsFromSilence &&
          s.viaPace &&
          s.afterHeard &&
          !s.heard &&
          !paceProven &&
          pace < PACE_SILENT_MAX_MS
        ) {
          // La anterior oía; esta, abierta al ritmo normal, no ha oído nada en
          // toda su vida: puede que arrancase antes de que el sistema soltara
          // el micrófono. (Si es solo que nadie habló, el coste es pequeño y
          // está acotado.)
          setPace(Math.min(PACE_SILENT_MAX_MS, pace + PACE_STEP_MS), "sesión muda");
        }
        recycle(s, "renovar", true);
        return;
      }

      // El paquete local acaba de quedar listo: se cambia en silencio
      if (idle && s.mode === "cloud" && local.ready) {
        recycle(s, "a-local");
      }
    }

    /* ---------- Encendido y apagado ---------- */

    function halt() {
      active = false;
      paused = false;
      clearInterval(watchdog);
      clearTimeout(restartTimer);
      watchdog = restartTimer = restartVia = 0;
      downSince = 0;
      if (session) release(session);
      setAudioSession(false);
    }

    function shutdown(code) {
      log("apagado", code);
      halt();
      emit("onStop", code);
    }

    document.addEventListener("visibilitychange", () => {
      if (!active) return;
      if (document.hidden) {
        // En segundo plano el navegador corta el micrófono de todos modos
        paused = true;
        clearTimeout(restartTimer);
        restartTimer = restartVia = 0;
        if (session) release(session);
        log("pausa");
      } else if (paused) {
        paused = false;
        failures = 0;
        busyTries = 0;
        outageSince = 0;
        downSince = 0;
        log("reanudar");
        spawn();
      }
    });

    return {
      get active() {
        return active;
      },
      get profile() {
        return profile.name;
      },
      /** Debe llamarse dentro de un gesto del usuario (permiso de micrófono). */
      start() {
        if (active) return;
        active = true;
        paused = document.hidden;
        listened = false;
        failures = 0;
        busyTries = 0;
        lastErrorCode = "";
        outageSince = 0;
        downSince = 0;
        downStage = 0;
        restartVia = 0;
        pace = profile.paceMs;
        paceProven = false;
        lastGoodEndAt = 0;
        lastSessionHeard = false;
        log("on", `v${VERSION}`, profile.name, lang);
        setAudioSession(true);
        emit("onStatus", "starting");
        if (local.supported && !local.ready) {
          // Chromium: saber si hay reconocimiento local lleva milisegundos y
          // evita abrir una sesión en red para cambiarla al instante. Si la
          // consulta se retrasa, el vigilante abre la sesión igualmente.
          prepareLocal(spawn);
        } else {
          spawn();
        }
        if (active) watchdog = setInterval(tick, TICK_MS);
      },
      stop() {
        if (!active) return;
        log("off");
        halt();
      },
    };
  }

  globalThis.PingPongVoice = {
    create: createVoiceScorer,
    version: VERSION,
    profile: profile.name,
    findZones,
  };
})();
