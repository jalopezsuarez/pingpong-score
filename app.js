/**
 * Marcador de Ping Pong — núcleo del marcador (JavaScript ES5, sin dependencias)
 *
 * - 50% zona verde (invertida 180°) + 50% zona roja (XL)
 * - 1 clic = +1 punto | doble clic = -1 punto
 * - Botón Resetear y botón Modo Audio
 *
 * COMPATIBILIDAD: este archivo está escrito a propósito en ES5 y solo usa APIs
 * presentes en Safari de iOS 12 (nada de let/const, funciones flecha, plantillas
 * de texto, optional chaining, etc.). Todo lo que necesita un navegador actual
 * —el reconocimiento de voz— vive en voice.js, que solo se descarga cuando el
 * navegador ofrece SpeechRecognition. En iOS 12 ese archivo ni se solicita.
 */
(function (win, doc) {
  "use strict";

  var STORAGE_KEY = "pingpong_score_v1";
  var DOUBLE_CLICK_MS = 280;
  var VOICE_CONFIRM_MS = 2600;
  var ZONES = ["green", "red"];

  var nav = win.navigator;

  // Versión publicada (atributo data-version de <html>): se muestra en una
  // esquina y sirve para que el navegador no reutilice un voice.js antiguo.
  var APP_VERSION = doc.documentElement.getAttribute("data-version") || "";

  function byId(id) {
    return doc.getElementById(id);
  }

  var zoneEls = { green: byId("zone-green"), red: byId("zone-red") };
  var scoreEls = { green: byId("score-green"), red: byId("score-red") };
  var confirmEls = {
    green: byId("voice-confirm-green"),
    red: byId("voice-confirm-red")
  };
  var zoneNames = { green: "verde", red: "roja" };
  var voiceNames = { green: "VERDE", red: "ROJO" };

  var btnReset = byId("btn-reset");
  var btnAudio = byId("btn-audio");
  var audioBtnText = byId("audio-btn-text");
  var statusPill = byId("status-pill");

  var state = {
    green: 0,
    red: 0,
    audioActive: false,
    lastVoiceLabel: ""
  };

  // Temporizadores por zona: clic simple (+1) frente a doble clic (-1)
  var pendingClickTimers = { green: null, red: null };
  // Temporizadores del resaltado de punto por voz
  var voiceHighlightTimers = { green: null, red: null };

  var hearingTimer = null;
  var statusResetTimer = null;
  var statusLockedUntil = 0;

  function setClass(el, name, on) {
    if (on) {
      el.classList.add(name);
    } else {
      el.classList.remove(name);
    }
  }

  /* ========================================================================
     Persistencia y pintado
     ======================================================================== */

  function isValidScore(value) {
    return typeof value === "number" && isFinite(value) &&
      Math.floor(value) === value && value >= 0;
  }

  function loadScore() {
    try {
      var raw = win.localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      var parsed = JSON.parse(raw);
      if (!parsed) return;
      if (isValidScore(parsed.green)) state.green = parsed.green;
      if (isValidScore(parsed.red)) state.red = parsed.red;
    } catch (e) {
      // Sin almacenamiento (navegación privada): se empieza en 0 - 0
    }
  }

  function saveScore() {
    try {
      win.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ green: state.green, red: state.red })
      );
    } catch (e) {
      // Almacenamiento no disponible o lleno: el marcador sigue funcionando
    }
  }

  function renderScores() {
    var i, zone, value;
    for (i = 0; i < ZONES.length; i += 1) {
      zone = ZONES[i];
      value = state[zone];
      scoreEls[zone].textContent = String(value);
      setClass(scoreEls[zone], "is-three-digits", value >= 100);
      zoneEls[zone].setAttribute(
        "aria-label",
        "Zona " + zoneNames[zone] + ": " + value +
          (value === 1 ? " punto" : " puntos") +
          ". Un clic suma, doble clic resta"
      );
    }
  }

  /* ========================================================================
     Respuesta visual, háptica y sonora
     ======================================================================== */

  function triggerPopAnimation(el, className) {
    el.classList.remove("is-popping");
    el.classList.remove("is-decrementing");
    el.classList.remove("is-resetting");
    void el.offsetWidth; // reinicia la animación aunque sea la misma clase
    el.classList.add(className);
  }

  function spawnRipple(zoneEl, clientX, clientY) {
    var rect = zoneEl.getBoundingClientRect();
    var hasPoint = typeof clientX === "number" && typeof clientY === "number" &&
      (clientX > 0 || clientY > 0);
    var ripple = doc.createElement("span");
    var removed = false;

    function removeRipple() {
      if (removed) return;
      removed = true;
      if (ripple.parentNode) ripple.parentNode.removeChild(ripple);
    }

    ripple.className = "tap-ripple";
    ripple.style.left = (hasPoint ? clientX - rect.left : rect.width / 2) + "px";
    ripple.style.top = (hasPoint ? clientY - rect.top : rect.height / 2) + "px";
    zoneEl.appendChild(ripple);

    ripple.addEventListener("animationend", removeRipple, false);
    win.setTimeout(removeRipple, 700);
  }

  function showVoiceZoneConfirmation(zone) {
    var zoneEl = zoneEls[zone];
    var badgeEl = confirmEls[zone];

    win.clearTimeout(voiceHighlightTimers[zone]);

    // Reinicia marco y píldora aunque lleguen dos puntos seguidos por voz
    zoneEl.classList.remove("is-voice-scored");
    badgeEl.classList.remove("is-active");
    void zoneEl.offsetWidth;

    zoneEl.classList.add("is-voice-scored");
    badgeEl.classList.add("is-active");

    voiceHighlightTimers[zone] = win.setTimeout(function () {
      zoneEl.classList.remove("is-voice-scored");
      badgeEl.classList.remove("is-active");
      voiceHighlightTimers[zone] = null;
    }, VOICE_CONFIRM_MS);
  }

  function clearAllVoiceConfirmations() {
    var i, zone;
    for (i = 0; i < ZONES.length; i += 1) {
      zone = ZONES[i];
      win.clearTimeout(voiceHighlightTimers[zone]);
      voiceHighlightTimers[zone] = null;
      zoneEls[zone].classList.remove("is-voice-scored");
      confirmEls[zone].classList.remove("is-active");
    }
  }

  /* ---- Sonido sintetizado (Web Audio; webkitAudioContext en iOS 12) ---- */

  var AudioContextClass = win.AudioContext || win.webkitAudioContext || null;
  var audioCtx = null;
  var audioBus = null;
  var nextVoiceChimeTime = 0;

  function getAudio() {
    var compressor;
    if (!AudioContextClass) return null;
    if (!audioCtx) {
      try {
        audioCtx = new AudioContextClass({ latencyHint: "interactive" });
      } catch (e) {
        try {
          audioCtx = new AudioContextClass();
        } catch (e2) {
          AudioContextClass = null;
          return null;
        }
      }
      try {
        compressor = audioCtx.createDynamicsCompressor();
        compressor.threshold.value = -14;
        compressor.knee.value = 12;
        compressor.ratio.value = 6;
        compressor.attack.value = 0.002;
        compressor.release.value = 0.15;
        compressor.connect(audioCtx.destination);
        audioBus = compressor;
      } catch (e3) {
        audioBus = audioCtx.destination;
      }
    }
    return audioCtx;
  }

  function resumeAudio(ctx) {
    var pending;
    if (ctx.state === "running" || typeof ctx.resume !== "function") return;
    try {
      pending = ctx.resume();
      if (pending && typeof pending.then === "function") {
        pending.then(null, function () {});
      }
    } catch (e) {
      // El contexto se reanudará en el siguiente gesto del usuario
    }
  }

  /**
   * iOS solo deja sonar el audio si el contexto se crea o reanuda dentro de un
   * gesto del usuario, y en iOS 12 además hay que arrancar una fuente en ese
   * mismo gesto. Se llama de forma síncrona desde cada toque.
   */
  function unlockAudio() {
    var ctx = getAudio();
    var source;
    if (!ctx || ctx.state === "running") return;
    resumeAudio(ctx);
    try {
      source = ctx.createBufferSource();
      source.buffer = ctx.createBuffer(1, 1, ctx.sampleRate || 44100);
      source.connect(ctx.destination);
      if (typeof source.start === "function") {
        source.start(0);
      } else {
        source.noteOn(0);
      }
    } catch (e) {
      // Sin desbloqueo: el marcador funciona igualmente, solo que en silencio
    }
  }

  function scheduleDualNote(ctx, startAt, freq1, freq2, peakGain, totalDur) {
    var split = totalDur * 0.36;

    // Cuerpo triangular + armónico senoidal para que suene claro en un móvil
    var oscMain = ctx.createOscillator();
    var oscHarm = ctx.createOscillator();
    var gainMain = ctx.createGain();
    var gainHarm = ctx.createGain();

    oscMain.type = "triangle";
    oscHarm.type = "sine";

    oscMain.frequency.setValueAtTime(freq1, startAt);
    oscMain.frequency.setValueAtTime(freq2, startAt + split);
    oscHarm.frequency.setValueAtTime(freq1 * 2, startAt);
    oscHarm.frequency.setValueAtTime(freq2 * 2, startAt + split);

    gainMain.gain.setValueAtTime(0.001, startAt);
    gainMain.gain.linearRampToValueAtTime(peakGain, startAt + 0.012);
    gainMain.gain.setValueAtTime(peakGain * 0.9, startAt + split);
    gainMain.gain.exponentialRampToValueAtTime(0.001, startAt + totalDur);

    gainHarm.gain.setValueAtTime(0.001, startAt);
    gainHarm.gain.linearRampToValueAtTime(peakGain * 0.35, startAt + 0.012);
    gainHarm.gain.exponentialRampToValueAtTime(0.001, startAt + totalDur);

    oscMain.connect(gainMain);
    oscHarm.connect(gainHarm);
    gainMain.connect(audioBus);
    gainHarm.connect(audioBus);

    oscMain.onended = function () {
      try {
        gainMain.disconnect();
        gainHarm.disconnect();
      } catch (e) {
        // Ya desconectados
      }
    };

    oscMain.start(startAt);
    oscHarm.start(startAt);
    oscMain.stop(startAt + totalDur + 0.01);
    oscHarm.stop(startAt + totalDur + 0.01);
  }

  function playTone(type, fromVoice) {
    var ctx, now, startAt;
    try {
      ctx = getAudio();
      if (!ctx) return;
      resumeAudio(ctx);
      now = ctx.currentTime;

      if (fromVoice && (type === "green" || type === "red")) {
        // Escalona los avisos si «rojo verde» puntúa dos veces seguidas
        startAt = Math.max(now, nextVoiceChimeTime);
        nextVoiceChimeTime = startAt + 0.24;
        if (type === "green") {
          scheduleDualNote(ctx, startAt, 784, 1174.66, 0.72, 0.28); // Sol5 -> Re6
        } else {
          scheduleDualNote(ctx, startAt, 523.25, 784, 0.72, 0.28); // Do5 -> Sol5
        }
        return;
      }

      if (type === "green") {
        scheduleDualNote(ctx, now, 784, 1046.5, 0.32, 0.14);
      } else if (type === "red") {
        scheduleDualNote(ctx, now, 587.33, 784, 0.32, 0.14);
      } else if (type === "decrement") {
        scheduleDualNote(ctx, now, 659.25, 440, 0.3, 0.15);
      } else if (type === "audio-on") {
        scheduleDualNote(ctx, now, 587.33, 880, 0.4, 0.18);
      } else if (type === "reset") {
        scheduleDualNote(ctx, now, 523.25, 329.63, 0.35, 0.2);
      }
    } catch (e) {
      // El sonido es una mejora: nunca debe romper el marcador
    }
  }

  function vibrate(pattern) {
    if (typeof nav.vibrate !== "function") return;
    try {
      nav.vibrate(pattern);
    } catch (e) {
      // Sin vibración
    }
  }

  function pulseMicHearing() {
    btnAudio.classList.add("is-hearing");
    win.clearTimeout(hearingTimer);
    hearingTimer = win.setTimeout(function () {
      btnAudio.classList.remove("is-hearing");
    }, 450);
  }

  /* ========================================================================
     Mensaje de estado
     ======================================================================== */

  function getIdleAudioPrompt() {
    return state.lastVoiceLabel
      ? "Escuchando · Último: " + state.lastVoiceLabel
      : "Escuchando: di «verde» o «rojo»";
  }

  function hideStatus() {
    win.clearTimeout(statusResetTimer);
    statusLockedUntil = 0;
    statusPill.className = "status-pill";
  }

  function showStatus(message, variant, autoHideMs, lockMs) {
    win.clearTimeout(statusResetTimer);
    statusLockedUntil = lockMs > 0 ? Date.now() + lockMs : 0;

    statusPill.textContent = message;
    statusPill.className =
      "status-pill is-visible" +
      (variant && variant !== "default" ? " status-pill--" + variant : "");

    if (autoHideMs > 0) {
      statusResetTimer = win.setTimeout(function () {
        if (state.audioActive) {
          showStatus(getIdleAudioPrompt());
        } else {
          hideStatus();
        }
      }, autoHideMs);
    }
  }

  function isStatusLocked() {
    return Date.now() < statusLockedUntil;
  }

  /* ========================================================================
     Acciones del marcador (+1 clic o voz, -1 doble clic, reset)
     ======================================================================== */

  function clearPendingClicks() {
    var i;
    for (i = 0; i < ZONES.length; i += 1) {
      win.clearTimeout(pendingClickTimers[ZONES[i]]);
      pendingClickTimers[ZONES[i]] = null;
    }
  }

  function incrementZone(zone, options) {
    var opts = options || {};
    var fromVoice = opts.fromVoice === true;
    var score;

    state[zone] += 1;
    renderScores();
    saveScore();
    triggerPopAnimation(scoreEls[zone], "is-popping");
    spawnRipple(zoneEls[zone], opts.clientX, opts.clientY);

    if (fromVoice) {
      score = state.green + " - " + state.red;
      state.lastVoiceLabel =
        "+1 " + voiceNames[zone] + " (" + state.green + "-" + state.red + ")";
      showVoiceZoneConfirmation(zone);
      showStatus(
        "✓ AUDIO: +1 " + voiceNames[zone] + " (" + score + ")",
        zone,
        2600,
        1800
      );
      vibrate([35, 40, 35]);
    } else {
      vibrate(18);
    }
    playTone(zone, fromVoice);
  }

  function decrementZone(zone, options) {
    var opts = options || {};
    state[zone] = Math.max(0, state[zone] - 1);
    renderScores();
    saveScore();
    triggerPopAnimation(scoreEls[zone], "is-decrementing");
    spawnRipple(zoneEls[zone], opts.clientX, opts.clientY);
    playTone("decrement", false);
    vibrate([12, 24, 12]);
  }

  function resetScores() {
    clearPendingClicks();
    clearAllVoiceConfirmations();
    state.green = 0;
    state.red = 0;
    state.lastVoiceLabel = "";
    renderScores();
    saveScore();
    triggerPopAnimation(scoreEls.green, "is-resetting");
    triggerPopAnimation(scoreEls.red, "is-resetting");
    playTone("reset", false);
    vibrate([20, 30, 20]);
    showStatus("Marcador en 0 - 0", "default", 1400);
  }

  /* ========================================================================
     Pantalla siempre encendida (Screen Wake Lock, solo navegadores actuales)
     ======================================================================== */

  var wakeLockSentinel = null;
  var wakeLockPending = false;

  function requestWakeLock() {
    var request;
    if (!nav.wakeLock || typeof nav.wakeLock.request !== "function") return;
    if (wakeLockSentinel || wakeLockPending) return;
    if (doc.visibilityState && doc.visibilityState !== "visible") return;

    wakeLockPending = true;
    try {
      request = nav.wakeLock.request("screen");
    } catch (e) {
      wakeLockPending = false;
      return;
    }
    request.then(
      function (sentinel) {
        wakeLockPending = false;
        wakeLockSentinel = sentinel;
        sentinel.addEventListener("release", function () {
          if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
        });
      },
      function () {
        wakeLockPending = false;
      }
    );
  }

  /* ========================================================================
     Modo Audio — puente con voice.js (motor de voz moderno)
     ======================================================================== */

  var VOICE_STOP_MESSAGES = {
    "not-allowed": "Permiso de micrófono denegado",
    "service-not-allowed":
      "Voz no permitida: activa el Dictado o prueba con otro navegador",
    "audio-capture": "No se detectó ningún micrófono",
    "language-not-supported": "Reconocimiento en español no disponible",
    "network": "Sin conexión con el servicio de voz",
    "unavailable": "No se pudo iniciar el reconocimiento de voz"
  };

  var voiceSupported = !!(win.SpeechRecognition || win.webkitSpeechRecognition);
  var voiceEngine = null;
  var voiceLoading = false;

  function updateAudioButtonUI() {
    btnAudio.setAttribute("aria-pressed", state.audioActive ? "true" : "false");
    if (!state.audioActive) {
      win.clearTimeout(hearingTimer);
      btnAudio.classList.remove("is-hearing");
    }
    audioBtnText.textContent = state.audioActive ? "Audio: ON" : "Modo Audio";
  }

  function markVoiceUnavailable() {
    voiceSupported = false;
    voiceEngine = null;
    btnAudio.classList.add("is-unavailable");
    btnAudio.setAttribute(
      "aria-label",
      "Modo audio por voz no disponible en este navegador"
    );
  }

  var voiceHandlers = {
    onPoint: function (zone) {
      if (state.audioActive && (zone === "green" || zone === "red")) {
        incrementZone(zone, { fromVoice: true });
      }
    },
    onActivity: function () {
      if (state.audioActive) pulseMicHearing();
    },
    onHeard: function (text) {
      var snippet = String(text || "");
      if (!state.audioActive || !snippet || isStatusLocked()) return;
      if (snippet.length > 26) {
        snippet = "…" + snippet.slice(snippet.length - 26);
      }
      showStatus("Oyendo: «" + snippet + "»", "default", 1200);
    },
    onStatus: function (code) {
      if (!state.audioActive) return;
      // En una partida por voz nadie toca la pantalla: cada vez que el
      // micrófono vuelve a escuchar se reafirma que la pantalla siga encendida.
      if (code === "listening") requestWakeLock();
      if (isStatusLocked()) return;
      if (code === "starting") {
        showStatus("Activando micrófono…");
      } else if (code === "listening") {
        showStatus(getIdleAudioPrompt());
      } else if (code === "reconnecting") {
        showStatus("Reconectando micrófono…");
      } else if (code === "stalled") {
        showStatus("El micrófono no responde · sigo intentándolo", "error");
      } else if (code === "network") {
        showStatus("Sin conexión con el servicio de voz · reintentando", "error");
      } else if (code === "downloading") {
        showStatus("Descargando reconocimiento de voz local…", "default", 3000);
      } else if (code === "local") {
        showStatus("Voz local activada: más rápida y sin red", "default", 2200);
      }
    },
    onStop: function (code) {
      state.audioActive = false;
      updateAudioButtonUI();
      showStatus(
        VOICE_STOP_MESSAGES[code] || VOICE_STOP_MESSAGES.unavailable,
        "error",
        4600
      );
    }
  };

  function loadVoiceEngine() {
    var script;
    if (!voiceSupported) {
      markVoiceUnavailable();
      return;
    }
    voiceLoading = true;
    script = doc.createElement("script");
    script.src =
      "./voice.js" + (APP_VERSION ? "?v=" + encodeURIComponent(APP_VERSION) : "");
    script.async = true;
    script.onload = function () {
      voiceLoading = false;
      try {
        if (win.PingPongVoice && typeof win.PingPongVoice.create === "function") {
          voiceEngine = win.PingPongVoice.create(voiceHandlers);
        }
      } catch (e) {
        voiceEngine = null;
      }
      // Si el navegador no entiende la sintaxis moderna de voice.js, el
      // archivo no llega a registrarse y el modo audio queda deshabilitado.
      if (!voiceEngine) markVoiceUnavailable();
    };
    script.onerror = function () {
      voiceLoading = false;
      markVoiceUnavailable();
    };
    (doc.head || doc.documentElement).appendChild(script);
  }

  function setAudioMode(enable) {
    if (!enable) {
      state.audioActive = false;
      updateAudioButtonUI();
      if (voiceEngine) voiceEngine.stop();
      showStatus("Modo audio desactivado", "default", 1200);
      return;
    }

    if (voiceLoading) {
      showStatus("Preparando el modo audio… vuelve a pulsar", "default", 2200);
      return;
    }
    if (!voiceEngine) {
      showStatus(
        "Modo audio no disponible en este navegador. Usa Chrome, Edge o Safari actualizados",
        "error",
        4600
      );
      return;
    }

    state.audioActive = true;
    updateAudioButtonUI();
    showStatus("Activando micrófono…");
    requestWakeLock();
    // start() debe ejecutarse dentro del gesto del usuario (permiso de micro)
    voiceEngine.start();
    playTone("audio-on", false);
  }

  /* ========================================================================
     Eventos (1 clic = +1, doble clic = -1)
     ======================================================================== */

  function handleZoneTap(zone, event) {
    var point = { clientX: event.clientX, clientY: event.clientY };

    unlockAudio();
    requestWakeLock();

    if (pendingClickTimers[zone] !== null) {
      win.clearTimeout(pendingClickTimers[zone]);
      pendingClickTimers[zone] = null;
      decrementZone(zone, point);
      return;
    }

    pendingClickTimers[zone] = win.setTimeout(function () {
      pendingClickTimers[zone] = null;
      incrementZone(zone, point);
    }, DOUBLE_CLICK_MS);
  }

  function bindZone(zone) {
    zoneEls[zone].addEventListener(
      "click",
      function (event) {
        handleZoneTap(zone, event);
      },
      false
    );
  }

  bindZone("green");
  bindZone("red");

  btnReset.addEventListener(
    "click",
    function (event) {
      event.stopPropagation();
      unlockAudio();
      resetScores();
    },
    false
  );

  btnAudio.addEventListener(
    "click",
    function (event) {
      event.stopPropagation();
      unlockAudio();
      setAudioMode(!state.audioActive);
    },
    false
  );

  // Atajos de teclado: flecha arriba = verde, flecha abajo = rojo
  doc.addEventListener(
    "keydown",
    function (event) {
      var key = event.key;
      var code = event.keyCode;
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      if (key === "ArrowUp" || key === "Up" || code === 38) {
        event.preventDefault();
        incrementZone("green");
      } else if (key === "ArrowDown" || key === "Down" || code === 40) {
        event.preventDefault();
        incrementZone("red");
      }
    },
    false
  );

  // Al volver a la pestaña se recupera el bloqueo de pantalla y el audio
  doc.addEventListener(
    "visibilitychange",
    function () {
      if (doc.visibilityState === "visible") requestWakeLock();
    },
    false
  );

  /* ---- Comportamiento táctil de «app» a pantalla completa ---- */

  // ¿Admite el navegador el objeto de opciones en addEventListener?
  var supportsListenerOptions = false;
  try {
    var probe = Object.defineProperty({}, "passive", {
      get: function () {
        supportsListenerOptions = true;
        return false;
      }
    });
    win.addEventListener("pingpong-probe", null, probe);
    win.removeEventListener("pingpong-probe", null, probe);
  } catch (e) {
    supportsListenerOptions = false;
  }

  function preventDefault(event) {
    if (event.cancelable !== false) event.preventDefault();
  }

  // Sin arrastre ni rebote de página, y sin zoom por pellizco (iOS ignora
  // user-scalable=no desde iOS 10, así que se bloquea por eventos).
  doc.addEventListener(
    "touchmove",
    preventDefault,
    supportsListenerOptions ? { passive: false } : false
  );
  doc.addEventListener("gesturestart", preventDefault, false);
  doc.addEventListener("gesturechange", preventDefault, false);

  // Un listener de touchstart (aunque vacío) activa los estilos :active en
  // Safari de iOS.
  doc.addEventListener(
    "touchstart",
    function () {},
    supportsListenerOptions ? { passive: true } : false
  );

  // Inicio
  if (APP_VERSION && byId("build-tag")) {
    byId("build-tag").textContent = "v" + APP_VERSION;
  }
  loadScore();
  renderScores();
  loadVoiceEngine();
})(window, document);
