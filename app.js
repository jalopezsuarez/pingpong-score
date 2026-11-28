/**
 * Marcador de Ping Pong — Pure Vanilla JavaScript (Zero Dependencies)
 * - 50% Zona Verde (invertida 180°) + 50% Zona Roja (XL)
 * - 1 clic = +1 punto hacia delante | Doble clic = -1 punto hacia atrás
 * - Modo Audio ultrarrápido ("verde" / "rojo") con confirmación visual y sonora
 */
(() => {
  "use strict";

  const STORAGE_KEY = "pingpong_score_v1";
  const DOUBLE_CLICK_MS = 280;
  const VOICE_CONFIRM_MS = 2600;
  const MAX_SESSION_AGE_MS = 28000;

  // DOM References
  const zoneGreen = document.getElementById("zone-green");
  const zoneRed = document.getElementById("zone-red");
  const scoreGreenEl = document.getElementById("score-green");
  const scoreRedEl = document.getElementById("score-red");
  const voiceConfirmGreen = document.getElementById("voice-confirm-green");
  const voiceConfirmRed = document.getElementById("voice-confirm-red");
  const btnReset = document.getElementById("btn-reset");
  const btnAudio = document.getElementById("btn-audio");
  const audioBtnText = document.getElementById("audio-btn-text");
  const statusPill = document.getElementById("status-pill");

  // Application State
  const state = {
    green: 0,
    red: 0,
    audioActive: false,
    lastVoiceLabel: "",
  };

  // Single-click (+1) vs Double-click (-1) timers per zone
  const pendingClickTimers = {
    green: null,
    red: null,
  };

  // High-visibility voice confirmation timers per zone
  const voiceHighlightTimers = {
    green: null,
    red: null,
  };

  // Web Audio API (loud, clear confirmation chimes without external audio files)
  let audioCtx = null;
  let audioBus = null;
  let nextVoiceChimeTime = 0;

  // Screen Wake Lock sentinel so mobile screens stay awake at the table
  let wakeLockSentinel = null;

  // Speech Recognition state
  const SpeechRecognitionAPI =
    window.SpeechRecognition || window.webkitSpeechRecognition || null;
  let recognition = null;
  let isRecognitionRunning = false;
  let sessionStartedAt = 0;
  let restartTimer = null;
  let hearingTimer = null;
  let statusResetTimer = null;
  let statusLockedUntil = 0;
  const segmentCounts = new Map();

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
     Visual, Haptic & Loud Synthesized Sound Feedback
     ======================================================================== */

  function triggerPopAnimation(el, className) {
    el.classList.remove("is-popping", "is-decrementing", "is-resetting");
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

  function showVoiceZoneConfirmation(zone) {
    const isGreen = zone === "green";
    const zoneEl = isGreen ? zoneGreen : zoneRed;
    const badgeEl = isGreen ? voiceConfirmGreen : voiceConfirmRed;

    clearTimeout(voiceHighlightTimers[zone]);

    // Restart frame & badge pop cleanly even on consecutive voice points
    zoneEl.classList.remove("is-voice-scored");
    badgeEl.classList.remove("is-active");
    void zoneEl.offsetWidth;

    badgeEl.textContent = "✓ +1 AUDIO";
    zoneEl.classList.add("is-voice-scored");
    badgeEl.classList.add("is-active");

    voiceHighlightTimers[zone] = setTimeout(() => {
      zoneEl.classList.remove("is-voice-scored");
      badgeEl.classList.remove("is-active");
      voiceHighlightTimers[zone] = null;
    }, VOICE_CONFIRM_MS);
  }

  function clearAllVoiceConfirmations() {
    clearTimeout(voiceHighlightTimers.green);
    clearTimeout(voiceHighlightTimers.red);
    voiceHighlightTimers.green = null;
    voiceHighlightTimers.red = null;
    zoneGreen.classList.remove("is-voice-scored");
    zoneRed.classList.remove("is-voice-scored");
    voiceConfirmGreen.classList.remove("is-active");
    voiceConfirmRed.classList.remove("is-active");
  }

  function ensureAudioBus() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    if (!audioCtx) {
      audioCtx = new AudioContextClass();
      const compressor = audioCtx.createDynamicsCompressor();
      compressor.threshold.setValueAtTime(-14, audioCtx.currentTime);
      compressor.knee.setValueAtTime(12, audioCtx.currentTime);
      compressor.ratio.setValueAtTime(6, audioCtx.currentTime);
      compressor.attack.setValueAtTime(0.002, audioCtx.currentTime);
      compressor.release.setValueAtTime(0.15, audioCtx.currentTime);
      compressor.connect(audioCtx.destination);
      audioBus = compressor;
    }
    if (audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }
    return { ctx: audioCtx, out: audioBus || audioCtx.destination };
  }

  function scheduleDualNote(ctx, out, startAt, freq1, freq2, peakGain, totalDur) {
    const split = totalDur * 0.36;

    // Rich triangle body + bright sine harmonic so phone speakers project clearly
    const oscMain = ctx.createOscillator();
    const oscHarm = ctx.createOscillator();
    const gainMain = ctx.createGain();
    const gainHarm = ctx.createGain();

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
    gainMain.connect(out);
    gainHarm.connect(out);

    oscMain.start(startAt);
    oscHarm.start(startAt);
    oscMain.stop(startAt + totalDur + 0.01);
    oscHarm.stop(startAt + totalDur + 0.01);
  }

  function playTone(type, fromVoice = false) {
    try {
      const audio = ensureAudioBus();
      if (!audio) return;
      const { ctx, out } = audio;
      const now = ctx.currentTime;

      if (fromVoice && (type === "green" || type === "red")) {
        // Stagger chimes if "rojo verde" scores two points in the same utterance
        const startAt = Math.max(now, nextVoiceChimeTime);
        nextVoiceChimeTime = startAt + 0.24;

        if (type === "green") {
          scheduleDualNote(ctx, out, startAt, 784, 1174.66, 0.72, 0.28); // G5 -> D6
        } else {
          scheduleDualNote(ctx, out, startAt, 523.25, 784, 0.72, 0.28); // C5 -> G5
        }
        return;
      }

      if (type === "green") {
        scheduleDualNote(ctx, out, now, 784, 1046.5, 0.32, 0.14);
      } else if (type === "red") {
        scheduleDualNote(ctx, out, now, 587.33, 784, 0.32, 0.14);
      } else if (type === "decrement") {
        scheduleDualNote(ctx, out, now, 659.25, 440, 0.3, 0.15);
      } else if (type === "audio-on") {
        scheduleDualNote(ctx, out, now, 587.33, 880, 0.4, 0.18);
      } else if (type === "reset") {
        scheduleDualNote(ctx, out, now, 523.25, 329.63, 0.35, 0.2);
      }
    } catch (_) {
      // Progressive enhancement
    }
  }

  function vibrate(pattern) {
    if (typeof navigator.vibrate === "function") {
      try {
        navigator.vibrate(pattern);
      } catch (_) {}
    }
  }

  function pulseMicHearing() {
    btnAudio.classList.add("is-hearing");
    clearTimeout(hearingTimer);
    hearingTimer = setTimeout(() => {
      btnAudio.classList.remove("is-hearing");
    }, 450);
  }

  /* ========================================================================
     Status Pill Notification
     ======================================================================== */

  function getIdleAudioPrompt() {
    return state.lastVoiceLabel
      ? `Escuchando · Último: ${state.lastVoiceLabel}`
      : 'Escuchando: di «verde» o «rojo»';
  }

  function showStatus(message, variant = "default", autoHideMs = 0, lockMs = 0) {
    clearTimeout(statusResetTimer);
    if (lockMs > 0) {
      statusLockedUntil = Date.now() + lockMs;
    }

    statusPill.textContent = message;
    statusPill.className = "status-pill is-visible";
    if (variant === "green") statusPill.classList.add("status-pill--green");
    if (variant === "red") statusPill.classList.add("status-pill--red");
    if (variant === "error") statusPill.classList.add("status-pill--error");

    if (autoHideMs > 0) {
      statusResetTimer = setTimeout(() => {
        if (state.audioActive) {
          showStatus(getIdleAudioPrompt());
        } else {
          hideStatus();
        }
      }, autoHideMs);
    }
  }

  function hideStatus() {
    clearTimeout(statusResetTimer);
    statusLockedUntil = 0;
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
        state.lastVoiceLabel = `+1 VERDE (${state.green}-${state.red})`;
        showVoiceZoneConfirmation("green");
        showStatus(
          `✓ AUDIO: +1 VERDE (${state.green} - ${state.red})`,
          "green",
          2600,
          1800
        );
        vibrate([35, 40, 35]);
      } else {
        vibrate(18);
      }
      playTone("green", fromVoice);
    } else if (zone === "red") {
      state.red += 1;
      renderScores();
      saveScore();
      triggerPopAnimation(scoreRedEl, "is-popping");
      spawnRipple(zoneRed, clientX, clientY);
      if (fromVoice) {
        state.lastVoiceLabel = `+1 ROJO (${state.green}-${state.red})`;
        showVoiceZoneConfirmation("red");
        showStatus(
          `✓ AUDIO: +1 ROJO (${state.green} - ${state.red})`,
          "red",
          2600,
          1800
        );
        vibrate([35, 40, 35]);
      } else {
        vibrate(18);
      }
      playTone("red", fromVoice);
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
      playTone("decrement", false);
      vibrate([12, 24, 12]);
    } else if (zone === "red") {
      state.red = Math.max(0, state.red - 1);
      renderScores();
      saveScore();
      triggerPopAnimation(scoreRedEl, "is-decrementing");
      spawnRipple(zoneRed, clientX, clientY);
      playTone("decrement", false);
      vibrate([12, 24, 12]);
    }
  }

  function resetScores() {
    clearPendingClicks();
    clearAllVoiceConfirmations();
    state.green = 0;
    state.red = 0;
    state.lastVoiceLabel = "";
    renderScores();
    saveScore();
    triggerPopAnimation(scoreGreenEl, "is-resetting");
    triggerPopAnimation(scoreRedEl, "is-resetting");
    playTone("reset", false);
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
     Modo Audio — Ultra-Fast Continuous Voice Recognition ("verde" / "rojo")
     ======================================================================== */

  function normalizeSpeechText(text) {
    return text
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
  }

  /**
   * Extracts ordered occurrences of "green" and "red" from Spanish ASR output,
   * including common fast interim transcriptions like "ver de", "roj",
   * plurals ("verdes", "rojos") and rapid compounds ("rojoverde").
   */
  function countTargetWords(transcript) {
    const clean = normalizeSpeechText(transcript)
      .replace(/(rojos?|rojas?)(verdes?|berdes?)/g, "$1 $2")
      .replace(/(verdes?|berdes?)(rojos?|rojas?)/g, "$1 $2");

    const regex =
      /(?:^|[^a-z0-9])(verdes?|ver\s+de|berdes?|rojos?|rojas?|roj)(?=$|[^a-z0-9])/g;
    const sequence = [];
    let match;
    while ((match = regex.exec(clean)) !== null) {
      sequence.push(match[1].startsWith("r") ? "red" : "green");
    }
    return sequence;
  }

  function processWordSequence(words, prev) {
    const seen = { green: 0, red: 0 };
    let scoredAny = false;

    for (const zone of words) {
      seen[zone] += 1;
      if (seen[zone] > prev[zone]) {
        prev[zone] = seen[zone];
        incrementZone(zone, { fromVoice: true });
        scoredAny = true;
      }
    }

    return scoredAny;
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
    rec.maxAlternatives = 3;

    rec.onstart = () => {
      isRecognitionRunning = true;
      sessionStartedAt = Date.now();
      segmentCounts.clear();
      if (state.audioActive && Date.now() >= statusLockedUntil) {
        showStatus(getIdleAudioPrompt());
      }
    };

    rec.onsoundstart = () => {
      if (state.audioActive) pulseMicHearing();
    };

    rec.onspeechstart = () => {
      if (state.audioActive) pulseMicHearing();
    };

    rec.onresult = (event) => {
      if (!state.audioActive) return;
      pulseMicHearing();

      let latestInterimSnippet = "";
      let scoredInEvent = false;

      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        if (!result || !result[0]) continue;

        const prev = segmentCounts.get(i) || { green: 0, red: 0 };
        const primaryTranscript = result[0].transcript || "";
        const primaryWords = countTargetWords(primaryTranscript);

        if (processWordSequence(primaryWords, prev)) {
          scoredInEvent = true;
        } else if (
          result.isFinal &&
          prev.green === 0 &&
          prev.red === 0 &&
          result.length > 1
        ) {
          // Check alternative hypotheses if noisy room obscured top transcript
          for (let altIdx = 1; altIdx < result.length; altIdx += 1) {
            const altWords = countTargetWords(result[altIdx].transcript || "");
            if (altWords.length > 0) {
              if (processWordSequence(altWords, prev)) {
                scoredInEvent = true;
              }
              break;
            }
          }
        }

        segmentCounts.set(i, prev);

        if (!result.isFinal && primaryTranscript.trim()) {
          latestInterimSnippet = primaryTranscript.trim();
        }
      }

      // Live feedback when hearing speech that hasn't matched yet
      if (
        !scoredInEvent &&
        latestInterimSnippet &&
        Date.now() >= statusLockedUntil
      ) {
        const clipped =
          latestInterimSnippet.length > 26
            ? `…${latestInterimSnippet.slice(-26)}`
            : latestInterimSnippet;
        showStatus(`Oyendo: «${clipped}»`, "default", 1200);
      }

      // Roll over long-lived continuous streams right after a finalized phrase
      // so recognition stays low-latency throughout the entire match
      const lastResult = event.results[event.results.length - 1];
      if (
        lastResult &&
        lastResult.isFinal &&
        Date.now() - sessionStartedAt > MAX_SESSION_AGE_MS
      ) {
        try {
          rec.stop();
        } catch (_) {}
      }
    };

    rec.onerror = (event) => {
      const err = event.error;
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
      btnAudio.classList.remove("is-hearing");
      clearTimeout(restartTimer);

      if (state.audioActive && document.visibilityState !== "hidden") {
        const sessionDuration = Date.now() - sessionStartedAt;
        const restartDelay = sessionDuration < 300 ? 260 : 15;

        restartTimer = setTimeout(() => {
          if (state.audioActive && !isRecognitionRunning) {
            try {
              rec.start();
            } catch (_) {}
          }
        }, restartDelay);
      }
    };

    recognition = rec;
    return recognition;
  }

  function updateAudioButtonUI() {
    btnAudio.setAttribute("aria-pressed", state.audioActive ? "true" : "false");
    if (!state.audioActive) {
      btnAudio.classList.remove("is-hearing");
    }
    audioBtnText.textContent = state.audioActive ? "Audio: ON" : "Modo Audio";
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

      ensureAudioBus();
      playTone("audio-on", false);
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
