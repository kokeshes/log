// docs/audio.js
// THE WIRED - always-on hum/noise (iOS-safe)
// window.WiredAudio: start(), stop(), bootSound(), saveSound(), errorSound(), staticNoise(), burst(), calm(), set({volume,tone})
//
// iOS Silent Mode:
// Audio Session API + HTML5 Audio media bridge.
// 音量・音質・既存の効果音は維持。
// 外部音声ファイルの追加は不要。
// iPhone実機では未検証。iOSの自動再生制限とメディア音量には従う。
// WebKit: https://bugs.webkit.org/show_bug.cgi?id=251532

(() => {
  const API = {};
  let ac = null;

  let master = null;
  let clip = null;
  let post = null;

  let humOsc = null;
  let humGain = null;

  let noiseSrc = null;
  let noiseGain = null;

  let lp = null;
  let hp = null;

  let started = false;
  let unlocked = false;

  // params (UI sends 0..1)
  let _vol = 0.26;
  let _tone = 0.36;

  /* =========================
     iOS SILENT MODE SUPPORT
  ========================= */

  const isIOS =
    /iPad|iPhone|iPod/i.test(navigator.userAgent) ||
    (
      navigator.platform === "MacIntel" &&
      navigator.maxTouchPoints > 1
    );

  let mediaBridge = null;
  let mediaBridgeURL = null;

  function configurePlayback() {
    try {
      if ("audioSession" in navigator) {
        navigator.audioSession.type = "playback";
      }
    } catch (e) {
      console.warn("[WIRED AUDIO] AudioSession:", e);
    }
  }

  // Generate a silent WAV for HTML5 media playback.
  function makeSilentWav() {
    const sampleRate = 22050;
    const samples = sampleRate * 2;
    const dataSize = samples * 2;

    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    function writeString(offset, str) {
      for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    }

    writeString(0, "RIFF");
    view.setUint32(4, 36 + dataSize, true);
    writeString(8, "WAVE");

    writeString(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);

    writeString(36, "data");
    view.setUint32(40, dataSize, true);

    return new Blob([buffer], {
      type: "audio/wav"
    });
  }

  function ensureMediaBridge() {
    if (!isIOS || mediaBridge) return;

    try {
      mediaBridgeURL = URL.createObjectURL(
        makeSilentWav()
      );

      mediaBridge = new Audio();

      mediaBridge.src = mediaBridgeURL;
      mediaBridge.loop = true;
      mediaBridge.preload = "auto";

      // Do not mute the media element itself.
      // Its PCM source is already silent.
      mediaBridge.muted = false;
      mediaBridge.volume = 1;

      mediaBridge.playsInline = true;
      mediaBridge.setAttribute("playsinline", "");
      mediaBridge.setAttribute("webkit-playsinline", "");

      mediaBridge.setAttribute("aria-hidden", "true");

      mediaBridge.load();
    } catch (e) {
      console.warn("[WIRED AUDIO] Media bridge:", e);

      if (mediaBridgeURL) {
        URL.revokeObjectURL(mediaBridgeURL);
      }

      mediaBridgeURL = null;
      mediaBridge = null;
    }
  }

  function startMediaBridge() {
    if (!isIOS) return Promise.resolve(true);

    ensureMediaBridge();

    if (!mediaBridge) {
      return Promise.resolve(false);
    }

    try {
      if (!mediaBridge.paused) {
        return Promise.resolve(true);
      }

      // Must be called directly from a user gesture
      // when iOS autoplay restrictions apply.
      return Promise.resolve(mediaBridge.play())
        .then(() => true)
        .catch(() => false);
    } catch {
      return Promise.resolve(false);
    }
  }

  // Configure playback before creating AudioContext.
  configurePlayback();

  /* =========================
     HELPERS
  ========================= */

  const clamp01 = (v) => Math.max(0, Math.min(1, v));

  function makeSoftClipper(ctx, amount = 0.65) {
    const n = 1024;
    const shaper = ctx.createWaveShaper();
    const curve = new Float32Array(n);

    const k = 1 + amount * 14;

    for (let i = 0; i < n; i++) {
      const x = (i * 2) / (n - 1) - 1;
      curve[i] = Math.tanh(k * x) / Math.tanh(k);
    }

    shaper.curve = curve;
    shaper.oversample = "4x";

    return shaper;
  }

  function ensure() {
    if (ac) return;

    // iOS: set playback category before AudioContext creation.
    configurePlayback();

    ac = new (
      window.AudioContext ||
      window.webkitAudioContext
    )();

    // master -> clip -> post -> filters -> destination

    master = ac.createGain();
    master.gain.value = 0.0;

    clip = makeSoftClipper(ac, 0.60);

    post = ac.createGain();
    post.gain.value = 0.92;

    hp = ac.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = 60;

    lp = ac.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 1600;

    master.connect(clip);
    clip.connect(post);
    post.connect(hp);
    hp.connect(lp);
    lp.connect(ac.destination);

    // hum
    humOsc = ac.createOscillator();
    humOsc.type = "sine";
    humOsc.frequency.value = 50;

    humGain = ac.createGain();
    humGain.gain.value = 0.06;

    humOsc.connect(humGain);
    humGain.connect(master);

    // noise buffer
    const buf = ac.createBuffer(
      1,
      ac.sampleRate * 2,
      ac.sampleRate
    );

    const arr = buf.getChannelData(0);

    for (let i = 0; i < arr.length; i++) {
      arr[i] = (Math.random() * 2 - 1) * 0.48;
    }

    noiseSrc = ac.createBufferSource();
    noiseSrc.buffer = buf;
    noiseSrc.loop = true;

    noiseGain = ac.createGain();
    noiseGain.gain.value = 0.045;

    noiseSrc.connect(noiseGain);
    noiseGain.connect(master);

    applyParams();
  }

  function applyParams() {
    if (!ac) return;

    const targetVol = clamp01(_vol);
    const t = clamp01(_tone);

    const lpHz = 900 + t * 3000;
    const hpHz = 35 + (1 - t) * 140;

    try {
      lp.frequency.setTargetAtTime(
        lpHz,
        ac.currentTime,
        0.04
      );

      hp.frequency.setTargetAtTime(
        hpHz,
        ac.currentTime,
        0.04
      );
    } catch {}

    try {
      humGain.gain.value = 0.05 + targetVol * 0.10;
    } catch {}
  }

  async function unlock() {
    configurePlayback();
    ensure();

    // iOS may report "interrupted" instead of "suspended".
    try {
      if (
        ac.state === "suspended" ||
        ac.state === "interrupted"
      ) {
        await ac.resume();
      }
    } catch {}

    // Do not mark audio as unlocked unless it is running.
    unlocked = ac.state === "running";
  }

  function fadeTo(vol, ms = 160) {
    if (!ac || !master) return;

    const t = ac.currentTime;

    master.gain.cancelScheduledValues(t);

    master.gain.setTargetAtTime(
      vol,
      t,
      ms / 1000
    );
  }

  function startLoop() {
    if (started) return;

    ensure();

    started = true;

    try {
      humOsc.start();
    } catch {}

    try {
      noiseSrc.start();
    } catch {}

    hp.frequency.value = 70;
    lp.frequency.value = 1600;
    noiseGain.gain.value = 0.05;

    const base = 0.22 + clamp01(_vol) * 0.50;

    fadeTo(base, 220);
  }

  function blip(freq = 880, dur = 0.05, gain = 0.08) {
    if (!ac) return;

    const o = ac.createOscillator();
    const g = ac.createGain();

    o.type = "square";
    o.frequency.value = freq;
    g.gain.value = gain;

    o.connect(g);
    g.connect(master);

    const t = ac.currentTime;

    o.start(t);
    o.stop(t + dur);
  }

  /* =========================
     PUBLIC API
  ========================= */

  API.set = ({ volume, tone } = {}) => {
    if (typeof volume === "number") {
      _vol = volume;
    }

    if (typeof tone === "number") {
      _tone = tone;
    }

    applyParams();

    if (ac && started) {
      const base = 0.22 + clamp01(_vol) * 0.50;

      fadeTo(base, 120);
    }
  };

  API.start = async () => {
    // Reapply the playback category before each start.
    configurePlayback();

    // Start HTML5 media playback before the first await.
    // This preserves the current user activation.
    startMediaBridge();

    await unlock();

    startLoop();

    API.set({
      volume: _vol,
      tone: _tone
    });
  };

  API.stop = () => {
    fadeTo(0.0, 220);

    // Release the HTML5 media bridge.
    try {
      mediaBridge?.pause();
    } catch {}
  };

  API.bootSound = async () => {
    await API.start();

    try {
      blip(520, 0.05, 0.08);
      blip(760, 0.05, 0.07);
    } catch {}
  };

  API.errorSound = async () => {
    await API.start();

    try {
      blip(170, 0.08, 0.11);
    } catch {}

    if (!ac) return;

    lp.frequency.setTargetAtTime(
      900,
      ac.currentTime,
      0.04
    );

    noiseGain.gain.setTargetAtTime(
      0.18,
      ac.currentTime,
      0.04
    );

    setTimeout(() => {
      if (!ac) return;

      lp.frequency.setTargetAtTime(
        1600,
        ac.currentTime,
        0.08
      );

      noiseGain.gain.setTargetAtTime(
        0.07,
        ac.currentTime,
        0.08
      );
    }, 260);
  };

  API.saveSound = async () => {
    await API.start();

    try {
      blip(980, 0.05, 0.09);
    } catch {}

    if (!ac) return;

    lp.frequency.setTargetAtTime(
      3000,
      ac.currentTime,
      0.04
    );

    noiseGain.gain.setTargetAtTime(
      0.22,
      ac.currentTime,
      0.05
    );

    setTimeout(() => {
      if (!ac) return;

      lp.frequency.setTargetAtTime(
        1600,
        ac.currentTime,
        0.09
      );

      noiseGain.gain.setTargetAtTime(
        0.07,
        ac.currentTime,
        0.10
      );
    }, 320);
  };

  API.staticNoise = async () => {
    await API.start();

    if (!ac) return;

    noiseGain.gain.setTargetAtTime(
      0.11,
      ac.currentTime,
      0.08
    );
  };

  API.burst = async () => {
    await API.start();

    if (!ac) return;

    noiseGain.gain.setTargetAtTime(
      0.28,
      ac.currentTime,
      0.03
    );

    setTimeout(() => {
      if (!ac) return;

      noiseGain.gain.setTargetAtTime(
        0.11,
        ac.currentTime,
        0.08
      );
    }, 180);
  };

  API.calm = async () => {
    await API.start();

    if (!ac) return;

    noiseGain.gain.setTargetAtTime(
      0.04,
      ac.currentTime,
      0.14
    );

    setTimeout(() => {
      if (!ac) return;

      noiseGain.gain.setTargetAtTime(
        0.11,
        ac.currentTime,
        0.20
      );
    }, 420);
  };

  /* =========================
     DEBUG
  ========================= */

  API.__ac = () => ac;

  API.__status = () => ({
    ios: isIOS,
    contextState: ac?.state ?? "uninitialized",
    started,
    unlocked,
    volume: _vol,
    tone: _tone,
    audioSession:
      navigator.audioSession?.type ?? "unsupported",
    mediaBridge:
      mediaBridge
        ? mediaBridge.paused
          ? "paused"
          : "playing"
        : "uninitialized"
  });

  window.WiredAudio = API;

  /* =========================
     MOBILE AUDIO UNLOCK
  ========================= */

  const gestureEvents = [
    "pointerdown",
    "pointerup",
    "touchstart",
    "touchend",
    "click",
    "keydown"
  ];

  const unlockOnce = async () => {
    try {
      configurePlayback();

      // Both play() and resume() must be invoked
      // before yielding the current user gesture.
      await API.start();

      const mediaReady =
        !isIOS ||
        (
          mediaBridge &&
          !mediaBridge.paused &&
          mediaBridge.readyState >= 2
        );

      // Keep gesture listeners until audio is actually
      // running and the media bridge has started.
      if (ac?.state === "running" && mediaReady) {
        for (const event of gestureEvents) {
          document.removeEventListener(
            event,
            unlockOnce,
            true
          );
        }
      }
    } catch (e) {
      console.warn("[WIRED AUDIO] Unlock:", e);
    }
  };

  for (const event of gestureEvents) {
    document.addEventListener(
      event,
      unlockOnce,
      {
        passive: true,
        capture: true
      }
    );
  }

  /* =========================
     iOS AUDIO RECOVERY
  ========================= */

  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.visibilityState !== "visible") {
        return;
      }

      configurePlayback();

      if (!isIOS || !started) return;

      // Retry on the next user gesture if playback
      // was interrupted while the PWA was hidden.
      if (
        ac?.state !== "running" ||
        !mediaBridge ||
        mediaBridge.paused
      ) {
        for (const event of gestureEvents) {
          document.addEventListener(
            event,
            unlockOnce,
            {
              passive: true,
              capture: true
            }
          );
        }
      }
    }
  );

  /* =========================
     AUTOSTART
  ========================= */

  setTimeout(() => {
    API.start().catch(() => {});
  }, 600);

})();
