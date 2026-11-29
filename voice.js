/**
 * Marcador de Ping Pong — motor de voz (JavaScript moderno, sin dependencias)
 *
 * app.js solo descarga este archivo cuando el navegador ofrece SpeechRecognition,
 * así que aquí se usa sintaxis y APIs actuales con libertad (el núcleo del
 * marcador sigue en ES5 para Safari de iOS 12, que nunca llega a pedirlo).
 *
 * Qué hace para ser rápido y no quedarse «pillado»:
 *
 *  1. Puntúa con los resultados PROVISIONALES del reconocedor, sin esperar a
 *     que la frase se dé por terminada.
 *  2. Reconocimiento en el dispositivo cuando existe (processLocally +
 *     SpeechRecognition.available()/install()): sin viaje de ida y vuelta a la
 *     red, y con sesgo hacia «verde» / «rojo» (SpeechRecognitionPhrase).
 *  3. Cada sesión de reconocimiento usa una instancia nueva y está vigilada:
 *     si no arranca, deja de dar resultados o no termina, se desecha y se abre
 *     otra. Los reinicios fallidos se reintentan con espera creciente en lugar
 *     de perderse en silencio.
 *  4. Estrategia por plataforma. Safari (iOS/macOS) y Chrome en Android no
 *     aguantan bien una sesión continua (Safari deja de entregar resultados
 *     tras la primera frase sin avisar), así que ahí se trabaja frase a frase;
 *     Chromium de escritorio sí mantiene una única sesión continua.
 *  5. Audio Session API en Safari para que micrófono y avisos sonoros convivan
 *     sin reconfigurar el audio en cada reinicio.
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
      restartDelayMs: 0,
      settleMs: 4000, // frase provisional que no avanza => sesión atascada
      settleAfterPointMs: 4000,
      afterFinalMs: Infinity, // en continuo la sesión sigue tras cada frase
      maxAgeMs: 300_000,
      endGraceMs: 500,
      lateResultMs: 0,
    },
    // Chrome en Android: frase a frase; el sistema repite el texto acumulado
    // y puede entregar el último resultado después de «end»
    android: {
      name: "android",
      continuous: false,
      cumulative: true,
      restartDelayMs: 120,
      settleMs: 2500,
      settleAfterPointMs: 1500,
      afterFinalMs: 1200,
      maxAgeMs: 60_000,
      endGraceMs: 1500,
      lateResultMs: 1500,
    },
    // Safari: frase a frase y sesión nueva en cuanto se apunta un tanto, para
    // que el siguiente punto empiece siempre con el reconocedor limpio
    webkit: {
      name: "webkit",
      continuous: false,
      cumulative: true,
      restartDelayMs: 60,
      settleMs: 1500,
      settleAfterPointMs: 700,
      afterFinalMs: 400,
      maxAgeMs: 45_000,
      endGraceMs: 1200,
      lateResultMs: 0,
    },
  };

  const profile =
    PROFILES[isWebKit ? "webkit" : isAndroid ? "android" : "desktop"];

  const TICK_MS = 200; // cadencia del vigilante
  const START_TIMEOUT_MS = 4000; // sin «start» tras haber concedido permiso
  const FIRST_START_TIMEOUT_MS = 20_000; // margen para responder al permiso
  const STALL_MS = 6000; // se detecta voz pero no llega ningún resultado
  const STALL_COOLDOWN_MS = 20_000;
  const DOWN_NOTICE_MS = 1200; // tiempo sin sesión antes de avisar en pantalla
  const HEALTHY_SESSION_MS = 1000;
  const MAX_FAILURES = 8;
  const PHRASE_BOOST = 5; // 0–10; más alto empieza a inventar coincidencias
  const LOCAL_LANGS = ["es-ES", "es-US", "es-MX"];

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
    let failures = 0; // sesiones seguidas que no han llegado a escuchar
    let lastErrorCode = "";
    let grantedOnce = false; // el permiso de micrófono ya se concedió
    let restartTimer = 0;
    let watchdog = 0;
    let downSince = 0; // desde cuándo no hay sesión escuchando
    let downReported = false;
    let lastStallAt = -Infinity;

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
        downReported = false;
      }
    }

    function spawn() {
      clearTimeout(restartTimer);
      restartTimer = 0;
      if (!active || paused || session) return;

      const mode = local.ready ? "local" : "cloud";
      const rec = new Recognition();
      const s = {
        id: (sessionCount += 1),
        rec,
        mode,
        createdAt: now(),
        startedAt: 0,
        endedAt: 0,
        lastEventAt: now(),
        lastResultAt: 0,
        speechAt: 0, // voz detectada pendiente de resultado
        finalAt: 0,
        closing: 0, // abort() solicitado por el vigilante
        ended: false,
        discarded: false,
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
        downSince = 0;
        downReported = false;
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
        beat();
        if (!s.discarded && session === s) emit("onActivity");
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
        // Arranque rechazado (p. ej. la sesión anterior aún no ha soltado el
        // micrófono): se reintenta con espera creciente
        log("start-throw", error?.name ?? String(error));
        release(s);
        registerFailure("unavailable");
      }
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

    /** Cierra la sesión actual para abrir otra limpia. */
    function recycle(s, reason) {
      if (s.closing || s.ended) return;
      log("recycle", `#${s.id}`, reason);
      s.closing = now();
      try {
        s.rec.abort();
      } catch {
        // El vigilante la soltará si «end» no llega
      }
    }

    function scheduleRestart(delayMs) {
      clearTimeout(restartTimer);
      restartTimer = 0;
      if (!active || paused) return;
      if (delayMs <= 0) {
        spawn();
      } else {
        restartTimer = setTimeout(spawn, delayMs);
      }
    }

    function registerFailure(code) {
      failures += 1;
      lastErrorCode = code || lastErrorCode;
      if (failures >= MAX_FAILURES) {
        shutdown(lastErrorCode || "unavailable");
        return;
      }
      scheduleRestart(Math.min(2000, 150 * 2 ** (failures - 1)));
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
      failures = 0;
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
    }

    /* ---------- Errores y cierre ---------- */

    function handleError(s, code) {
      if (s.discarded) return;
      s.lastEventAt = now();
      log("error", `#${s.id}`, code);

      switch (code) {
        case "aborted": // la hemos cerrado nosotros, o la pestaña perdió el foco
        case "no-speech": // silencio: se reabre sin más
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
      s.errorCode = code;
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

      const code = s.errorCode;

      if (
        code === "not-allowed" ||
        code === "service-not-allowed" ||
        code === "audio-capture" ||
        code === "language-not-supported"
      ) {
        // Definitivo la primera vez; si el micrófono ya funcionaba puede ser
        // algo pasajero (otra app lo tiene ocupado), así que se da otra
        // oportunidad antes de apagar.
        if (!grantedOnce || failures >= 1) {
          shutdown(grantedOnce && code === "not-allowed" ? "interrupted" : code);
        } else {
          registerFailure(code);
        }
        return;
      }

      if (code) {
        // «network» y similares: se reintenta con espera creciente
        if (code === "network") emit("onStatus", "network");
        registerFailure(code);
        return;
      }

      const lived = s.startedAt ? s.endedAt - s.startedAt : 0;
      const healthy =
        s.gotResult ||
        s.softError ||
        lived >= HEALTHY_SESSION_MS ||
        (s.closing && s.startedAt);

      if (!healthy) {
        registerFailure("");
        return;
      }
      failures = 0;
      scheduleRestart(profile.restartDelayMs);
    }

    /* ---------- Vigilante ---------- */

    function tick() {
      if (!active || paused) return;
      const t = now();
      const s = session;

      // Aviso solo si ya se estaba escuchando (la primera vez puede haber un
      // diálogo de permiso abierto)
      if (
        grantedOnce &&
        downSince &&
        !downReported &&
        t - downSince > DOWN_NOTICE_MS
      ) {
        downReported = true;
        emit("onStatus", "reconnecting");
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
          if (started) {
            scheduleRestart(profile.restartDelayMs);
          } else {
            registerFailure("unavailable");
          }
        }
        return;
      }

      // start() llamado pero el reconocedor no arranca
      if (!s.startedAt) {
        const limit = grantedOnce ? START_TIMEOUT_MS : FIRST_START_TIMEOUT_MS;
        if (t - s.createdAt > limit) recycle(s, "no-arranca");
        return;
      }

      const sinceResult = t - s.lastResultAt;

      if (profile.continuous) {
        // Texto provisional que no avanza ni se cierra
        if (s.pending && sinceResult > profile.settleMs) {
          recycle(s, "frase-atascada");
          return;
        }
      } else if (s.gotResult) {
        // Frase a frase: terminada la frase se abre una sesión limpia
        const limit = s.finalAt
          ? profile.afterFinalMs
          : s.points
            ? profile.settleAfterPointMs
            : profile.settleMs;
        if (sinceResult > limit) {
          recycle(s, s.finalAt ? "frase-cerrada" : "frase-en-pausa");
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
        recycle(s, "sin-resultados");
        return;
      }

      const idle = !s.pending && t - s.lastEventAt > 2500;

      // Renovación preventiva, siempre en un momento de silencio
      if (idle && t - s.startedAt > profile.maxAgeMs) {
        recycle(s, "renovar");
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
      watchdog = restartTimer = 0;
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
        restartTimer = 0;
        if (session) release(session);
        log("pausa");
      } else if (paused) {
        paused = false;
        failures = 0;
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
        failures = 0;
        lastErrorCode = "";
        downSince = 0;
        log("on", profile.name, lang, local.ready ? "local" : "cloud");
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
        watchdog = setInterval(tick, TICK_MS);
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
    profile: profile.name,
    findZones,
  };
})();
