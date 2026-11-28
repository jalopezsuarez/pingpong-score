/**
 * Marcador de Ping Pong — Pure Vanilla JavaScript (Zero Dependencies)
 * - 50% Zona Verde (invertida 180°) + 50% Zona Roja (XL)
 * - Conteo por toque/clic, reseteo y Modo Audio continuo ("verde" / "rojo")
 */
(() => {
  "use strict";

  const STORAGE_KEY = "pingpong_score_v1";
  const VOICE_DEBOUNCE_MS = 250;
  const DOUBLE_CLICK_MS = 280;

  // DOM References
  const zoneGreen = document.getElementById("zone-green");
  const zoneRed = document.getElementById("zone-red");
  const scoreGreenEl = document.getElementById("score-green");
  const scoreRedEl = document.getElementById("score-red");
  const btnReset = document.getElementById("btn-reset");
  const btnAudio = document.getElementById("btn-audio");
  const audioBtnText = document.getElementById("audio-btn-text");
  const statusPill = document.getElementById("status-pill");

  // Application State
  const state = {
    green: 0,
    red: 0,
    audioActive: false,
  };

  // Single-click (+1) vs Double-click (-1) timers per zone
  const pendingClickTimers = {
    green: null,
    red: null,
  };

  // AudioContext for subtle zero-dependency acoustic feedback
  let audioCtx = null;
  // WakeLock sentinel so mobile screens stay on during a match
  let wakeLockSentinel = null;

  // Speech Recognition state
  const SpeechRecognitionAPI =
    window.SpeechRecognition || window.webkitSpeechRecognition || null;
  let recognition = null;
  let isRecognitionRunning = false;
  let restartTimer = null;
  let statusResetTimer = null;
  const segmentCounts = new Map();
  const lastVoiceIncrementAt = { green: 0, red: 0 };

  /* ========================================================================
     Persistence & Rendering
     ======================================================================== */

  function loadScore() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Number.isInteger(parsed.green) && parsed.green >= 0) {
        state.green = parsed.green;
      }
      if (Number.isInteger(parsed.red) && parsed.red >= 0) {
        state.red = parsed.red;
      }
    } catch (_) {
      // Ignore storage access errors in private browsing
    }
  }

  function saveScore() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ green: state.green, red: state.red })
      );
    } catch (_) {
      // Ignore storage errors
    }
  }

  function renderScores() {
    scoreGreenEl.textContent = String(state.green);
    scoreRedEl.textContent = String(state.red);

    scoreGreenEl.classList.toggle("is-three-digits", state.green >= 100);
    scoreRedEl.classList.toggle("is-three-digits", state.red >= 100);

    zoneGreen.setAttribute(
      "aria-label",
      `Zona verde: ${state.green} ${state.green === 1 ? "punto" : "puntos"}. Un clic suma, doble clic resta`
    );
    zoneRed.setAttribute(
      "aria-label",
      `Zona roja: ${state.red} ${state.red === 1 ? "punto" : "puntos"}. Un clic suma, doble clic resta`
    );
  }

  /* ========================================================================
     Visual, Haptic & Synthesized Sound Feedback
     ======================================================================== */

  function triggerPopAnimation(el, className) {
    el.classList.remove("is-popping", "is-decrementing", "is-resetting");
    // Force reflow to restart CSS keyframe cleanly on rapid taps
    void el.offsetWidth;
    el.classList.add(className);
  }

  function spawnRipple(zoneEl, clientX, clientY) {
    const rect = zoneEl.getBoundingClientRect();
    const x =
      typeof clientX === "number" && clientX > 0
        ? clientX - rect.left
        : rect.width / 2;
    const y =
      typeof clientY === "number" && clientY > 0
        ? clientY - rect.top
        : rect.height / 2;

    const ripple = document.createElement("span");
    ripple.className = "tap-ripple";
    ripple.style.left = `${x}px`;
    ripple.style.top = `${y}px`;
    zoneEl.appendChild(ripple);

    ripple.addEventListener("animationend", () => ripple.remove(), {
      once: true,
    });
    setTimeout(() => {
      if (ripple.parentNode) ripple.remove();
    }, 650);
  }

  function flashZone(zoneEl) {
    zoneEl.classList.add("is-scoring");
    setTimeout(() => zoneEl.classList.remove("is-scoring"), 220);
  }

  function ensureAudioContext() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    if (!audioCtx) {
      audioCtx = new AudioContextClass();
    }
    if (audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function playTone(type) {
    try {
      const ctx = ensureAudioContext();
      if (!ctx) return;

      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.connect(gain);
      gain.connect(ctx.destination);

      if (type === "green") {
        osc.type = "sine";
        osc.frequency.setValueAtTime(784, now); // G5
        osc.frequency.exponentialRampToValueAtTime(1046.5, now + 0.07); // C6
        gain.gain.setValueAtTime(0.12, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
        osc.start(now);
        osc.stop(now + 0.12);
      } else if (type === "red") {
        osc.type = "sine";
        osc.frequency.setValueAtTime(587.33, now); // D5
        osc.frequency.exponentialRampToValueAtTime(784, now + 0.07); // G5
        gain.gain.setValueAtTime(0.12, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
        osc.start(now);
        osc.stop(now + 0.12);
      } else if (type === "decrement") {
        osc.type = "sine";
        osc.frequency.setValueAtTime(659.25, now); // E5
        osc.frequency.exponentialRampToValueAtTime(440, now + 0.09); // A4
        gain.gain.setValueAtTime(0.11, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
        osc.start(now);
        osc.stop(now + 0.13);
      } else if (type === "reset") {
        osc.type = "triangle";
        osc.frequency.setValueAtTime(523.25, now);
        osc.frequency.exponentialRampToValueAtTime(329.63, now + 0.14);
        gain.gain.setValueAtTime(0.11, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
        osc.start(now);
        osc.stop(now + 0.17);
      }
    } catch (_) {
      // Audio feedback is strictly progressive enhancement
    }
  }

  function vibrate(pattern) {
    if (typeof navigator.vibrate === "function") {
      try {
        navigator.vibrate(pattern);
      } catch (_) {}
    }
  }

  /* ========================================================================
     Status Pill Notification
     ======================================================================== */

  function showStatus(message, variant = "default", autoHideMs = 0) {
    clearTimeout(statusResetTimer);
    statusPill.textContent = message;
    statusPill.className = "status-pill is-visible";
    if (variant === "green") statusPill.classList.add("status-pill--green");
    if (variant === "red") statusPill.classList.add("status-pill--red");
    if (variant === "error") statusPill.classList.add("status-pill--error");

    if (autoHideMs > 0) {
      statusResetTimer = setTimeout(() => {
        if (state.audioActive) {
          showStatus('Escuchando: di «verde» o «rojo»');
        } else {
          hideStatus();
        }
      }, autoHideMs);
    }
  }

  function hideStatus() {
    clearTimeout(statusResetTimer);
    statusPill.classList.remove(
      "is-visible",
      "status-pill--green",
      "status-pill--red",
      "status-pill--error"
    );
  }

  /* ========================================================================
     Core Score Actions (+1 Single Click / Voice, -1 Double Click, Reset)
     ======================================================================== */

  function clearPendingClicks() {
    if (pendingClickTimers.green !== null) {
      clearTimeout(pendingClickTimers.green);
      pendingClickTimers.green = null;
    }
    if (pendingClickTimers.red !== null) {
      clearTimeout(pendingClickTimers.red);
      pendingClickTimers.red = null;
    }
  }

  function incrementZone(zone, options = {}) {
    const { clientX, clientY, fromVoice = false } = options;

    if (zone === "green") {
      state.green += 1;
      renderScores();
      saveScore();
      triggerPopAnimation(scoreGreenEl, "is-popping");
      spawnRipple(zoneGreen, clientX, clientY);
      if (fromVoice) {
        flashZone(zoneGreen);
        showStatus(`Voz: +1 Verde (${state.green})`, "green", 1400);
      }
      playTone("green");
      vibrate(18);
    } else if (zone === "red") {
      state.red += 1;
      renderScores();
      saveScore();
      triggerPopAnimation(scoreRedEl, "is-popping");
      spawnRipple(zoneRed, clientX, clientY);
      if (fromVoice) {
        flashZone(zoneRed);
        showStatus(`Voz: +1 Rojo (${state.red})`, "red", 1400);
      }
      playTone("red");
      vibrate(18);
    }
  }

  function decrementZone(zone, options = {}) {
    const { clientX, clientY } = options;

    if (zone === "green") {
      state.green = Math.max(0, state.green - 1);
      renderScores();
      saveScore();
      triggerPopAnimation(scoreGreenEl, "is-decrementing");
      spawnRipple(zoneGreen, clientX, clientY);
      playTone("decrement");
      vibrate([12, 24, 12]);
    } else if (zone === "red") {
      state.red = Math.max(0, state.red - 1);
      renderScores();
      saveScore();
      triggerPopAnimation(scoreRedEl, "is-decrementing");
      spawnRipple(zoneRed, clientX, clientY);
      playTone("decrement");
      vibrate([12, 24, 12]);
    }
  }

  function resetScores() {
    clearPendingClicks();
    state.green = 0;
    state.red = 0;
    renderScores();
    saveScore();
    triggerPopAnimation(scoreGreenEl, "is-resetting");
    triggerPopAnimation(scoreRedEl, "is-resetting");
    playTone("reset");
    vibrate([20, 30, 20]);
    showStatus("Marcador en 0 - 0", "default", 1400);
  }

  /* ========================================================================
     Screen Wake Lock (keeps screen awake at the ping-pong table)
     ======================================================================== */

  async function requestWakeLock() {
    if (!("wakeLock" in navigator) || wakeLockSentinel) return;
    try {
      wakeLockSentinel = await navigator.wakeLock.request("screen");
      wakeLockSentinel.addEventListener("release", () => {
        wakeLockSentinel = null;
      });
    } catch (_) {
      wakeLockSentinel = null;
    }
  }

  /* ========================================================================
     Modo Audio — Continuous Voice Recognition ("verde" / "rojo")
     ======================================================================== */

  function normalizeSpeechText(text) {
    return text
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
  }

  function countTargetWords(transcript) {
    const clean = normalizeSpeechText(transcript);
    const regex = /(?:^|[^a-z0-9])(verde|rojo|roja)(?=$|[^a-z0-9])/g;
    const sequence = [];
    let match;
    while ((match = regex.exec(clean)) !== null) {
      sequence.push(match[1] === "verde" ? "green" : "red");
    }
    return sequence;
  }

  function initSpeechRecognition() {
    if (!SpeechRecognitionAPI) return null;
    if (recognition) return recognition;

    const rec = new SpeechRecognitionAPI();
    const browserLang = navigator.language || "";
    rec.lang = browserLang.toLowerCase().startsWith("es")
      ? browserLang
      : "es-ES";
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onstart = () => {
      isRecognitionRunning = true;
      segmentCounts.clear();
      if (state.audioActive) {
        showStatus('Escuchando: di «verde» o «rojo»');
      }
    };

    rec.onresult = (event) => {
      if (!state.audioActive) return;
      const now = Date.now();

      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        if (!result || !result[0]) continue;

        const words = countTargetWords(result[0].transcript);
        let greenCount = 0;
        let redCount = 0;
        for (const w of words) {
          if (w === "green") greenCount += 1;
          else redCount += 1;
        }

        const prev = segmentCounts.get(i) || { green: 0, red: 0 };

        if (greenCount > prev.green) {
          const added = greenCount - prev.green;
          prev.green = greenCount;
          if (now - lastVoiceIncrementAt.green >= VOICE_DEBOUNCE_MS) {
            lastVoiceIncrementAt.green = now;
            for (let k = 0; k < added; k += 1) {
              incrementZone("green", { fromVoice: true });
            }
          }
        }

        if (redCount > prev.red) {
          const added = redCount - prev.red;
          prev.red = redCount;
          if (now - lastVoiceIncrementAt.red >= VOICE_DEBOUNCE_MS) {
            lastVoiceIncrementAt.red = now;
            for (let k = 0; k < added; k += 1) {
              incrementZone("red", { fromVoice: true });
            }
          }
        }

        segmentCounts.set(i, prev);
      }
    };

    rec.onerror = (event) => {
      const err = event.error;
      // Ignore benign idle/restart events during quiet rallies
      if (err === "no-speech" || err === "aborted") {
        return;
      }

      if (err === "not-allowed" || err === "service-not-allowed") {
        setAudioMode(false, {
          preserveError: "Permiso de micrófono denegado",
        });
        return;
      }

      if (err === "audio-capture") {
        setAudioMode(false, {
          preserveError: "No se detectó ningún micrófono",
        });
      }
    };

    rec.onend = () => {
      isRecognitionRunning = false;
      clearTimeout(restartTimer);

      // Keep listening continuously while Modo Audio remains active
      if (state.audioActive && document.visibilityState !== "hidden") {
        restartTimer = setTimeout(() => {
          if (state.audioActive && !isRecognitionRunning) {
            try {
              rec.start();
            } catch (_) {}
          }
        }, 160);
      }
    };

    recognition = rec;
    return recognition;
  }

  function updateAudioButtonUI() {
    btnAudio.setAttribute("aria-pressed", state.audioActive ? "true" : "false");
    audioBtnText.textContent = state.audioActive
      ? "Audio: ON"
      : "Modo Audio";
  }

  function setAudioMode(enable, options = {}) {
    clearTimeout(restartTimer);

    if (enable) {
      if (!SpeechRecognitionAPI) {
        state.audioActive = false;
        updateAudioButtonUI();
        showStatus(
          "Modo audio no soportado en este navegador (usa Chrome o Safari)",
          "error",
          3600
        );
        return;
      }

      ensureAudioContext();
      requestWakeLock();

      const rec = initSpeechRecognition();
      state.audioActive = true;
      updateAudioButtonUI();
      showStatus("Activando micrófono...");

      if (!isRecognitionRunning) {
        try {
          rec.start();
        } catch (_) {
          // Already starting
        }
      }
    } else {
      state.audioActive = false;
      updateAudioButtonUI();

      if (recognition && isRecognitionRunning) {
        try {
          recognition.stop();
        } catch (_) {}
      }

      if (options.preserveError) {
        showStatus(options.preserveError, "error", 3600);
      } else {
        showStatus("Modo audio desactivado", "default", 1200);
      }
    }
  }

  /* ========================================================================
     Event Listeners (1 clic = +1 hacia delante, doble clic = -1 hacia atrás)
     ======================================================================== */

  function handleZoneTap(zone, event) {
    requestWakeLock();
    const { clientX, clientY } = event;

    if (pendingClickTimers[zone] !== null) {
      clearTimeout(pendingClickTimers[zone]);
      pendingClickTimers[zone] = null;
      decrementZone(zone, { clientX, clientY });
      return;
    }

    pendingClickTimers[zone] = setTimeout(() => {
      pendingClickTimers[zone] = null;
      incrementZone(zone, { clientX, clientY });
    }, DOUBLE_CLICK_MS);
  }

  zoneGreen.addEventListener("click", (event) => {
    handleZoneTap("green", event);
  });

  zoneRed.addEventListener("click", (event) => {
    handleZoneTap("red", event);
  });

  btnReset.addEventListener("click", (event) => {
    event.stopPropagation();
    resetScores();
  });

  btnAudio.addEventListener("click", (event) => {
    event.stopPropagation();
    setAudioMode(!state.audioActive);
  });

  // Keyboard accessibility shortcuts
  document.addEventListener("keydown", (event) => {
    if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "ArrowUp") {
      event.preventDefault();
      incrementZone("green");
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      incrementZone("red");
    }
  });

  // Resume WakeLock & Audio Mode cleanly when returning to the tab
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      requestWakeLock();
      if (state.audioActive && recognition && !isRecognitionRunning) {
        try {
          recognition.start();
        } catch (_) {}
      }
    }
  });

  // Initialize
  loadScore();
  renderScores();
})();
