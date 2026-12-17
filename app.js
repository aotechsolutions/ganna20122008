/* ==========================================================================
   Ganna's Birthday Gift — Core App & Reusable AudioManager
   Zero-dependency Vanilla JavaScript
   ========================================================================== */

(() => {
  'use strict';

  /**
   * Easy-to-edit Playlist Configuration
   * Uses exact existing files verified in assets/audio/
   * You can rename titles/subtitles or add more tracks here anytime.
   */
  const PLAYLIST = [
    {
      id: 'song1',
      title: 'اللحن الأول',
      subtitle: 'موسيقى هادئة لعيد ميلادك',
      src: 'assets/audio/song1.mp3',
    },
    {
      id: 'song2',
      title: 'اللحن الثاني',
      subtitle: 'إهداء خاص إلى جنة',
      src: 'assets/audio/song2.mp3',
    },
  ];

  /**
   * Voice Note Surprise Audio Source
   * Drop assets/audio/surprise.mp3 in place anytime — loads & plays automatically with zero code changes.
   */
  const VOICE_NOTE_SRC = 'assets/audio/surprise.mp3';

  /**
   * Complete Critical Image Manifest for 100% Preloading
   */
  const PRELOAD_IMAGES = [
    'assets/images/cover.jpg',
    'assets/images/background.jpg',
    'assets/images/letter-open.jpg',
    'assets/images/memory1.jpg',
    'assets/images/memory2.jpg',
    'assets/images/cake-royal.webp',
    'assets/images/card-frame.webp',
    'assets/images/card-frame-top.webp',
    'assets/images/card-frame-mid.webp',
    'assets/images/card-frame-bottom.webp',
  ];

  const COVER_VIDEO_SRC = 'assets/video/open.mp4';

  /* ========================================================================
     Utilities
     ======================================================================== */

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const total = Math.floor(seconds);
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
  }

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  /* ========================================================================
     Reusable AudioManager
     - Normal volume: 1.0 (100%) | Duck volume: 0.30 (30%)
     - Smooth volume fade-in (startWithFadeIn)
     - Play / Pause / Next / Prev / Seek / Auto-advance
     - duckForVoiceNote() (current -> 0.30 in 350ms, never pauses)
     - unduckAfterVoiceNote() (current -> 1.0 in 600ms on voice pause/ended)
     - Android/Desktop: native <audio> with smooth rAF volume animation
     - iOS (read-only audio.volume): ONE shared AudioContext routing both
       bgSource -> bgGainNode -> destination and voiceSource -> voiceGainNode -> destination
     - Plain <audio> fallback ONLY if Web Audio API is completely unavailable
     ======================================================================== */

  class AudioManager {
    constructor(playlist = [], options = {}) {
      this.playlist = Array.isArray(playlist) ? playlist.slice() : [];
      this.targetVolume = typeof options.volume === 'number' ? clamp(options.volume, 0, 1) : 1.0;
      this.duckVolume = 0.30;
      this.currentIndex = 0;
      this.isPlaying = false;
      this.isDucked = false;

      this._preDuckVolume = this.targetVolume;
      this._fadeFrameId = null;
      this._fadeTimeoutId = null;
      this._listeners = new Map();
      this._unavailable = new Set();
      this._durations = new Map();
      this._hasLoadedSrc = false;

      // Shared iOS Web Audio Engine (AudioBufferSourceNode -> GainNode -> destination)
      this._audioCtx = null;
      this._gainNode = null;
      this._bufferSource = null;
      this._webAudioBroken = false;
      this._didSilentUnlock = false;
      this._rawBuffers = new Map();
      this._decodedBuffers = new Map();
      this._decodePromises = new Map();
      this._waOffset = 0;
      this._waStartedAt = 0;
      this._waTickId = null;
      this._waPlayToken = 0;
      this._usingWebAudio = false;
      this._volumeWritable = null;

      // Shared decoded buffer cache for Voice Note (surprise.mp3) on iOS
      this._voiceRawBuffer = null;
      this._voiceDecodedBuffer = null;
      this._voiceDecodePromise = null;

      this.audio = new Audio();
      this.audio.preload = 'none';
      this.audio.volume = this.targetVolume;

      this._bindAudioEvents();
    }

    /* Simple Event Emitter */
    on(eventName, handler) {
      if (!this._listeners.has(eventName)) {
        this._listeners.set(eventName, new Set());
      }
      this._listeners.get(eventName).add(handler);
      return () => this.off(eventName, handler);
    }

    off(eventName, handler) {
      const set = this._listeners.get(eventName);
      if (set) set.delete(handler);
    }

    _emit(eventName, payload) {
      const set = this._listeners.get(eventName);
      if (!set) return;
      set.forEach((fn) => {
        try {
          fn(payload);
        } catch (_) {
          // Keep audio playback resilient even if a listener fails
        }
      });
    }

    _bindAudioEvents() {
      this.audio.addEventListener('loadedmetadata', () => {
        if (this._usingWebAudio) return;
        if (Number.isFinite(this.audio.duration)) {
          this._durations.set(this.currentIndex, this.audio.duration);
        }
        this._unavailable.delete(this.currentIndex);
        this._emit('metadata', {
          index: this.currentIndex,
          duration: this.getDuration(),
          track: this.getCurrentTrack(),
        });
      });

      this.audio.addEventListener('timeupdate', () => {
        if (this._usingWebAudio) return;
        this._emit('timeupdate', {
          currentTime: this.getCurrentTime(),
          duration: this.getDuration(),
        });
      });

      this.audio.addEventListener('play', () => {
        if (this._usingWebAudio) return;
        this.isPlaying = true;
        this._emit('statechange', { isPlaying: true, index: this.currentIndex });
      });

      this.audio.addEventListener('pause', () => {
        if (this._usingWebAudio) return;
        this.isPlaying = false;
        this._emit('statechange', { isPlaying: false, index: this.currentIndex });
      });

      this.audio.addEventListener('ended', () => {
        if (this._usingWebAudio) return;
        this.isPlaying = false;
        this._emit('ended', { index: this.currentIndex });
        if (this.playlist.length > 1) {
          this.next({ autoplay: true, fromAutoAdvance: true });
        } else if (this.playlist.length === 1) {
          this.seekTo(0);
          this._emit('statechange', { isPlaying: false, index: this.currentIndex });
        }
      });

      this.audio.addEventListener('error', () => {
        if (this._usingWebAudio) return;
        this._cancelFade();
        this.isPlaying = false;
        this._unavailable.add(this.currentIndex);
        this._emit('statechange', { isPlaying: false, index: this.currentIndex });
        this._emit('unavailable', {
          index: this.currentIndex,
          track: this.getCurrentTrack(),
        });
      });
    }

    _isAudioVolumeWritable() {
      if (this._volumeWritable !== null) return this._volumeWritable;
      try {
        const orig = this.audio.volume;
        const probe = orig > 0.5 ? orig - 0.05 : orig + 0.05;
        this.audio.volume = probe;
        this._volumeWritable = Math.abs(this.audio.volume - probe) < 0.01;
        this.audio.volume = orig;
      } catch (_) {
        this._volumeWritable = false;
      }
      return this._volumeWritable;
    }

    _shouldUseWebAudio() {
      if (this._webAudioBroken) return false;
      return !this._isAudioVolumeWritable() && Boolean(window.AudioContext || window.webkitAudioContext);
    }

    shouldUseWebAudio() {
      return this._shouldUseWebAudio();
    }

    /**
     * Lazily initializes ONE shared AudioContext (even while suspended) so
     * audioCtx.decodeAudioData() can pre-decode song1.mp3 and surprise.mp3
     * during the preloader before the first user gesture.
     */
    _ensureSharedAudioContext() {
      if (!this._shouldUseWebAudio()) return null;
      if (this._audioCtx && this._gainNode) return this._audioCtx;

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        this._webAudioBroken = true;
        return null;
      }

      try {
        this._audioCtx = new AudioCtx();
        this._gainNode = this._audioCtx.createGain();
        this._gainNode.gain.value = this.isDucked ? this.duckVolume : this.targetVolume;
        this._gainNode.connect(this._audioCtx.destination);
        return this._audioCtx;
      } catch (_) {
        this._audioCtx = null;
        this._gainNode = null;
        this._webAudioBroken = true;
        return null;
      }
    }

    getSharedAudioContext() {
      return this._ensureSharedAudioContext();
    }

    /**
     * Must ONLY be called inside trusted user gestures (pointerdown / touchstart / click),
     * NEVER inside pointermove. Sets iOS audioSession to 'playback' and resumes the shared AudioContext.
     */
    unlockAudioContext() {
      if (typeof navigator !== 'undefined' && navigator.audioSession) {
        try {
          navigator.audioSession.type = 'playback';
        } catch (_) {}
      }

      const ctx = this._ensureSharedAudioContext();
      if (!ctx) return false;

      try {
        if (ctx.state === 'suspended') {
          const p = ctx.resume();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        }

        // One-time silent 1-sample buffer poke inside first gesture to ensure iOS WebKit unlocks cleanly
        if (!this._didSilentUnlock) {
          this._didSilentUnlock = true;
          try {
            const silentBuf = ctx.createBuffer(1, 1, 22050);
            const silentSrc = ctx.createBufferSource();
            silentSrc.buffer = silentBuf;
            silentSrc.connect(ctx.destination);
            silentSrc.start(0);
          } catch (_) {}
        }

        // Kick off decoding if raw buffers arrived earlier
        if (this._rawBuffers.has(this.currentIndex) && !this._decodedBuffers.has(this.currentIndex)) {
          this._getOrDecodeBuffer(this.currentIndex).catch(() => {});
        }
        if (this._voiceRawBuffer && !this._voiceDecodedBuffer) {
          this.getOrDecodeVoiceBuffer().catch(() => {});
        }
        return true;
      } catch (_) {
        return false;
      }
    }

    _decodeRawBuffer(ctx, rawArrayBuffer) {
      // Pass a fresh slice copy because decodeAudioData detaches its input ArrayBuffer
      const copy = rawArrayBuffer.slice(0);
      return new Promise((resolve, reject) => {
        const res = ctx.decodeAudioData(copy, resolve, reject);
        if (res && typeof res.then === 'function') {
          res.then(resolve, reject);
        }
      });
    }

    setCachedTrackArrayBuffer(index, arrayBuffer) {
      if (!arrayBuffer || index < 0 || index >= this.playlist.length) return Promise.resolve(null);
      this._rawBuffers.set(index, arrayBuffer);
      if (this._shouldUseWebAudio() && !this._decodedBuffers.has(index)) {
        return this._getOrDecodeBuffer(index).catch(() => null);
      }
      return Promise.resolve(null);
    }

    setCachedVoiceArrayBuffer(arrayBuffer) {
      if (!arrayBuffer) return Promise.resolve(null);
      this._voiceRawBuffer = arrayBuffer;
      if (this._shouldUseWebAudio() && !this._voiceDecodedBuffer) {
        return this.getOrDecodeVoiceBuffer().catch(() => null);
      }
      return Promise.resolve(null);
    }

    getDecodedVoiceBuffer() {
      return this._voiceDecodedBuffer;
    }

    getVoiceDuration() {
      return this._voiceDecodedBuffer && Number.isFinite(this._voiceDecodedBuffer.duration)
        ? this._voiceDecodedBuffer.duration
        : 0;
    }

    async getOrDecodeVoiceBuffer() {
      if (this._voiceDecodedBuffer) return this._voiceDecodedBuffer;
      if (this._voiceDecodePromise) return this._voiceDecodePromise;

      const ctx = this._ensureSharedAudioContext();
      if (!ctx) return null;

      this._voiceDecodePromise = (async () => {
        try {
          let raw = this._voiceRawBuffer;
          if (!raw) {
            const resp = await fetch(VOICE_NOTE_SRC, { cache: 'force-cache' });
            if (!resp.ok) throw new Error('Voice note fetch failed');
            raw = await resp.arrayBuffer();
            this._voiceRawBuffer = raw;
          }
          const decoded = await this._decodeRawBuffer(ctx, raw);
          this._voiceDecodedBuffer = decoded;
          this._emit('voicemetadata', {
            duration: Number.isFinite(decoded.duration) ? decoded.duration : 0,
          });
          return decoded;
        } catch (_) {
          return null;
        } finally {
          this._voiceDecodePromise = null;
        }
      })();

      return this._voiceDecodePromise;
    }

    async _getOrDecodeBuffer(index) {
      if (this._decodedBuffers.has(index)) {
        return this._decodedBuffers.get(index);
      }
      if (this._decodePromises.has(index)) {
        return this._decodePromises.get(index);
      }

      const ctx = this._ensureSharedAudioContext();
      if (!ctx) return null;

      const track = this.playlist[index];
      if (!track || !track.src) return null;

      const promise = (async () => {
        try {
          let raw = this._rawBuffers.get(index);
          if (!raw) {
            const resp = await fetch(track.src, { cache: 'force-cache' });
            if (!resp.ok) throw new Error('Track fetch failed');
            raw = await resp.arrayBuffer();
            this._rawBuffers.set(index, raw);
          }
          const decoded = await this._decodeRawBuffer(ctx, raw);
          this._decodedBuffers.set(index, decoded);
          if (Number.isFinite(decoded.duration)) {
            this._durations.set(index, decoded.duration);
          }
          if (index === this.currentIndex) {
            this._emit('metadata', {
              index,
              duration: decoded.duration,
              track: this.getCurrentTrack(),
            });
          }
          return decoded;
        } catch (_) {
          return null;
        } finally {
          this._decodePromises.delete(index);
        }
      })();

      this._decodePromises.set(index, promise);
      return promise;
    }

    _stopWebAudioSource(preserveOffset = false) {
      if (this._waTickId !== null) {
        window.clearInterval(this._waTickId);
        this._waTickId = null;
      }

      if (preserveOffset && this._usingWebAudio && this.isPlaying && this._audioCtx) {
        const dur = this.getDuration();
        const elapsed = this._waOffset + (this._audioCtx.currentTime - this._waStartedAt);
        this._waOffset = dur > 0 ? clamp(elapsed, 0, dur) : Math.max(0, elapsed);
      }

      if (this._bufferSource) {
        try {
          this._bufferSource.onended = null;
          this._bufferSource.stop();
          this._bufferSource.disconnect();
        } catch (_) {}
        this._bufferSource = null;
      }
    }

    _startWebAudioTicker() {
      if (this._waTickId !== null) {
        window.clearInterval(this._waTickId);
      }
      this._waTickId = window.setInterval(() => {
        if (!this._usingWebAudio || !this.isPlaying) {
          window.clearInterval(this._waTickId);
          this._waTickId = null;
          return;
        }
        this._emit('timeupdate', {
          currentTime: this.getCurrentTime(),
          duration: this.getDuration(),
        });
      }, 200);
    }

    _startDecodedWebAudioTrack(decoded, trackIndex, { fadeIn = false, fadeDuration = 700 } = {}) {
      if (!this._audioCtx || !this._gainNode || !decoded) return false;

      // Guarantee zero double audio: fallback HTML audio element is strictly paused
      this.audio.pause();
      this._stopWebAudioSource(false);
      this._usingWebAudio = true;

      const startOffset = clamp(this._waOffset, 0, Math.max(0, decoded.duration - 0.05));
      const source = this._audioCtx.createBufferSource();
      source.buffer = decoded;
      source.connect(this._gainNode);

      const desiredLevel = this.isDucked ? this.duckVolume : this.targetVolume;
      if (fadeIn && fadeDuration > 0) {
        this._setImmediateLevel(0);
      } else {
        this._setImmediateLevel(desiredLevel);
      }

      source.onended = () => {
        if (this._bufferSource !== source) return;
        this._bufferSource = null;
        if (this._waTickId !== null) {
          window.clearInterval(this._waTickId);
          this._waTickId = null;
        }
        this.isPlaying = false;
        this._waOffset = 0;
        this._emit('ended', { index: this.currentIndex });
        if (this.playlist.length > 1) {
          this.next({ autoplay: true, fromAutoAdvance: true });
        } else if (this.playlist.length === 1) {
          this._emit('timeupdate', { currentTime: 0, duration: this.getDuration() });
          this._emit('statechange', { isPlaying: false, index: this.currentIndex });
        }
      };

      this._bufferSource = source;
      this._waOffset = startOffset;
      this._waStartedAt = this._audioCtx.currentTime;
      source.start(0, startOffset);
      this.isPlaying = true;

      if (fadeIn && fadeDuration > 0) {
        this._fadeVolume(0, desiredLevel, fadeDuration);
      }

      this._emit('metadata', {
        index: trackIndex,
        duration: decoded.duration,
        track: this.getCurrentTrack(),
      });
      this._emit('statechange', { isPlaying: true, index: trackIndex });
      this._startWebAudioTicker();
      return true;
    }

    async _playViaWebAudio({ fadeIn = false, fadeDuration = 700 } = {}) {
      if (!this.unlockAudioContext() || !this._audioCtx || !this._gainNode) {
        return false;
      }

      const token = ++this._waPlayToken;
      const trackIndex = this.currentIndex;

      // Ensure fallback HTML audio element is strictly paused (zero double audio)
      this.audio.pause();

      // Fast synchronous path when AudioBuffer is already decoded (song1 preloaded in initSitePreloader)
      if (this._decodedBuffers.has(trackIndex)) {
        return this._startDecodedWebAudioTrack(
          this._decodedBuffers.get(trackIndex),
          trackIndex,
          { fadeIn, fadeDuration }
        );
      }

      // On-demand fetch + decode path (e.g., song2)
      const decoded = await this._getOrDecodeBuffer(trackIndex);
      if (token !== this._waPlayToken || trackIndex !== this.currentIndex) {
        return true; // Superseded cleanly by another play/pause/track action
      }
      if (!decoded) {
        this.isPlaying = false;
        this._unavailable.add(trackIndex);
        this._emit('statechange', { isPlaying: false, index: trackIndex });
        this._emit('unavailable', { index: trackIndex, track: this.getCurrentTrack() });
        return true; // Handled on Web Audio path — never trigger parallel <audio> playback on iOS
      }

      if (this._audioCtx.state === 'suspended') {
        try {
          await this._audioCtx.resume();
        } catch (_) {}
      }
      if (token !== this._waPlayToken || trackIndex !== this.currentIndex) {
        return true;
      }

      return this._startDecodedWebAudioTrack(decoded, trackIndex, { fadeIn, fadeDuration });
    }

    _getCurrentLevel() {
      if (this._usingWebAudio && this._gainNode && this._audioCtx) {
        return clamp(this._gainNode.gain.value, 0, 1);
      }
      return clamp(this.audio.volume, 0, 1);
    }

    _setImmediateLevel(level) {
      const val = clamp(level, 0, 1);
      if (this._gainNode && this._audioCtx && (this._usingWebAudio || this._shouldUseWebAudio())) {
        const now = this._audioCtx.currentTime;
        this._gainNode.gain.cancelScheduledValues(now);
        this._gainNode.gain.setValueAtTime(val, now);
        return;
      }
      try {
        this.audio.volume = val;
      } catch (_) {}
    }

    _cancelFade() {
      if (this._fadeFrameId !== null) {
        cancelAnimationFrame(this._fadeFrameId);
        this._fadeFrameId = null;
      }
      if (this._fadeTimeoutId !== null) {
        window.clearTimeout(this._fadeTimeoutId);
        this._fadeTimeoutId = null;
      }
      if (this._gainNode && this._audioCtx) {
        try {
          const now = this._audioCtx.currentTime;
          const current = clamp(this._gainNode.gain.value, 0, 1);
          this._gainNode.gain.cancelScheduledValues(now);
          this._gainNode.gain.setValueAtTime(current, now);
        } catch (_) {}
      }
    }

    _fadeVolume(from, to, durationMs, onComplete) {
      this._cancelFade();
      const startVol = clamp(from, 0, 1);
      const endVol = clamp(to, 0, 1);

      // iOS Web Audio GainNode smooth linear ramp
      if (this._usingWebAudio && this._gainNode && this._audioCtx) {
        const now = this._audioCtx.currentTime;
        const durationSec = Math.max(0, (durationMs || 0) / 1000);
        this._gainNode.gain.cancelScheduledValues(now);
        this._gainNode.gain.setValueAtTime(startVol, now);
        if (durationSec > 0) {
          this._gainNode.gain.linearRampToValueAtTime(endVol, now + durationSec);
        } else {
          this._gainNode.gain.setValueAtTime(endVol, now);
        }
        if (typeof onComplete === 'function') {
          this._fadeTimeoutId = window.setTimeout(() => {
            this._fadeTimeoutId = null;
            onComplete();
          }, durationMs || 0);
        }
        return;
      }

      if (!durationMs || durationMs <= 0) {
        this._setImmediateLevel(endVol);
        if (typeof onComplete === 'function') onComplete();
        return;
      }

      // Android Chrome & Desktop smooth rAF volume animation on <audio>
      const startTime = performance.now();
      const step = (now) => {
        const elapsed = now - startTime;
        const t = clamp(elapsed / durationMs, 0, 1);
        const eased = 1 - Math.pow(1 - t, 3);
        const nextVol = startVol + (endVol - startVol) * eased;
        try {
          this.audio.volume = clamp(nextVol, 0, 1);
        } catch (_) {}

        if (t < 1) {
          this._fadeFrameId = requestAnimationFrame(step);
        } else {
          this._fadeFrameId = null;
          if (typeof onComplete === 'function') onComplete();
        }
      };

      this._fadeFrameId = requestAnimationFrame(step);
    }

    getCurrentTrack() {
      return this.playlist[this.currentIndex] || null;
    }

    getCurrentTime() {
      if (this._usingWebAudio) {
        const dur = this.getDuration();
        if (this.isPlaying && this._audioCtx) {
          const live = this._waOffset + (this._audioCtx.currentTime - this._waStartedAt);
          return dur > 0 ? clamp(live, 0, dur) : Math.max(0, live);
        }
        return this._waOffset;
      }
      return Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : 0;
    }

    getDuration() {
      if (this._decodedBuffers.has(this.currentIndex)) {
        return this._decodedBuffers.get(this.currentIndex).duration || 0;
      }
      if (!this._usingWebAudio && Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
        return this.audio.duration;
      }
      return this._durations.get(this.currentIndex) || 0;
    }

    getKnownDuration(index) {
      return this._durations.get(index) || 0;
    }

    isTrackUnavailable(index) {
      return this._unavailable.has(index);
    }

    _ensureTrackSourceAttached() {
      if (this._hasLoadedSrc && this.audio.getAttribute('src')) return true;
      const track = this.getCurrentTrack();
      if (!track || !track.src) return false;
      this.audio.src = track.src;
      this._hasLoadedSrc = true;
      return true;
    }

    loadTrack(index, { autoplay = false, fadeIn = false, fadeDuration = 900 } = {}) {
      if (this.playlist.length === 0) return false;

      const safeIndex = ((index % this.playlist.length) + this.playlist.length) % this.playlist.length;
      const track = this.playlist[safeIndex];
      if (!track || !track.src) {
        this._unavailable.add(safeIndex);
        this._emit('unavailable', { index: safeIndex, track });
        return false;
      }

      this._waPlayToken += 1;
      this._cancelFade();
      this._stopWebAudioSource(false);
      this._waOffset = 0;
      this.isPlaying = false;

      this.currentIndex = safeIndex;
      this.audio.pause();
      if (!this._shouldUseWebAudio()) {
        this.audio.src = track.src;
        this._hasLoadedSrc = true;
        this.audio.currentTime = 0;
        this.audio.load();
      } else {
        this._hasLoadedSrc = false;
      }

      this._emit('trackchange', {
        index: this.currentIndex,
        track,
        duration: this.getKnownDuration(safeIndex),
      });

      if (autoplay) {
        if (fadeIn) {
          return this.startWithFadeIn(fadeDuration);
        }
        return this.play();
      }

      return true;
    }

    /**
     * Smoothly start playback with a gentle volume fade-in.
     * Uses shared Web Audio AudioBufferSourceNode on iOS and native <audio> on Android/Desktop.
     * Falls back to plain <audio> ONLY if Web Audio API is completely unavailable.
     */
    async startWithFadeIn(durationMs = 1800) {
      if (this.playlist.length === 0) return false;

      if (this._shouldUseWebAudio()) {
        const started = await this._playViaWebAudio({ fadeIn: true, fadeDuration: durationMs });
        if (started || this._shouldUseWebAudio()) return started;
        this._usingWebAudio = false;
      }

      // Guarantee zero double audio before touching HTMLAudioElement
      this._stopWebAudioSource(false);
      this._usingWebAudio = false;

      if (!this._ensureTrackSourceAttached()) return false;
      this._cancelFade();

      const desiredVolume = this.isDucked ? this.duckVolume : this.targetVolume;
      this._setImmediateLevel(0);

      try {
        await this.audio.play();
        this._fadeVolume(0, desiredVolume, durationMs);
        return true;
      } catch (_) {
        this.isPlaying = false;
        this._setImmediateLevel(desiredVolume);
        this._emit('statechange', { isPlaying: false, index: this.currentIndex });
        return false;
      }
    }

    async play({ fadeIn = false, fadeDuration = 700 } = {}) {
      if (this.playlist.length === 0) return false;

      if (fadeIn) {
        return this.startWithFadeIn(fadeDuration);
      }

      if (this._shouldUseWebAudio()) {
        const started = await this._playViaWebAudio({ fadeIn: false });
        if (started || this._shouldUseWebAudio()) return started;
        this._usingWebAudio = false;
      }

      // Guarantee zero double audio before touching HTMLAudioElement
      this._stopWebAudioSource(false);
      this._usingWebAudio = false;

      if (!this._ensureTrackSourceAttached()) return false;
      this._cancelFade();
      this._setImmediateLevel(this.isDucked ? this.duckVolume : this.targetVolume);

      try {
        await this.audio.play();
        return true;
      } catch (_) {
        this.isPlaying = false;
        this._emit('statechange', { isPlaying: false, index: this.currentIndex });
        if (this.audio.error) {
          this._unavailable.add(this.currentIndex);
          this._emit('unavailable', {
            index: this.currentIndex,
            track: this.getCurrentTrack(),
          });
        }
        return false;
      }
    }

    pause({ fadeOut = false, fadeDuration = 280 } = {}) {
      this._waPlayToken += 1;
      this._cancelFade();

      if (this._usingWebAudio) {
        if (!this.isPlaying) return;
        const finishWebAudioPause = () => {
          this._stopWebAudioSource(true);
          this.isPlaying = false;
          this._setImmediateLevel(this.isDucked ? this.duckVolume : this.targetVolume);
          this._emit('statechange', { isPlaying: false, index: this.currentIndex });
        };

        if (!fadeOut) {
          finishWebAudioPause();
          return;
        }
        this._fadeVolume(this._getCurrentLevel(), 0, fadeDuration, finishWebAudioPause);
        return;
      }

      if (!fadeOut || this.audio.paused) {
        this.audio.pause();
        return;
      }

      const startVol = this._getCurrentLevel();
      this._fadeVolume(startVol, 0, fadeDuration, () => {
        this.audio.pause();
        this._setImmediateLevel(this.isDucked ? this.duckVolume : this.targetVolume);
      });
    }

    togglePlay() {
      this.unlockAudioContext();
      if (this.isPlaying) {
        this.pause({ fadeOut: false });
      } else {
        this.startWithFadeIn(650);
      }
    }

    selectTrack(index, { autoplay = true } = {}) {
      this.unlockAudioContext();
      if (index === this.currentIndex && (this._hasLoadedSrc || this._decodedBuffers.has(index))) {
        if (autoplay && !this.isPlaying) {
          this.startWithFadeIn(650);
        }
        return;
      }
      this.loadTrack(index, { autoplay, fadeIn: autoplay, fadeDuration: 650 });
    }

    next({ autoplay = this.isPlaying, fromAutoAdvance = false } = {}) {
      if (this.playlist.length === 0) return;

      if (fromAutoAdvance && this._unavailable.size >= this.playlist.length) {
        return;
      }

      let candidate = (this.currentIndex + 1) % this.playlist.length;
      for (let tries = 0; tries < this.playlist.length; tries += 1) {
        if (!this._unavailable.has(candidate)) break;
        candidate = (candidate + 1) % this.playlist.length;
      }

      this.loadTrack(candidate, {
        autoplay,
        fadeIn: autoplay,
        fadeDuration: 550,
      });
    }

    prev({ autoplay = this.isPlaying } = {}) {
      if (this.playlist.length === 0) return;

      if (this.getCurrentTime() > 3) {
        this.seekTo(0);
        return;
      }

      const prevIndex = (this.currentIndex - 1 + this.playlist.length) % this.playlist.length;
      this.loadTrack(prevIndex, {
        autoplay,
        fadeIn: autoplay,
        fadeDuration: 550,
      });
    }

    seekTo(seconds) {
      const duration = this.getDuration();
      if (!Number.isFinite(seconds) || duration <= 0) return;
      const target = clamp(seconds, 0, duration);

      if (this._usingWebAudio || this._shouldUseWebAudio()) {
        this._waOffset = target;
        if (this.isPlaying) {
          this._playViaWebAudio({ fadeIn: false });
        }
        this._emit('timeupdate', {
          currentTime: target,
          duration,
        });
        return;
      }

      try {
        this.audio.currentTime = target;
      } catch (_) {}
      this._emit('timeupdate', {
        currentTime: target,
        duration,
      });
    }

    seekByRatio(ratio) {
      const duration = this.getDuration();
      if (duration <= 0) return;
      this.seekTo(clamp(ratio, 0, 1) * duration);
    }

    /**
     * Smoothly ducks background music from current level down to 30% (0.30) over 350ms
     * ONLY while surprise.mp3 is playing (NEVER calls .pause()).
     */
    duckForVoiceNote(targetLevel = 0.30, durationMs = 350) {
      const duckTarget = clamp(targetLevel, 0, 1);
      this.duckVolume = duckTarget;
      this._preDuckVolume = this.targetVolume;

      if (this.isDucked) return;
      this.isDucked = true;

      if (!this.isPlaying) {
        this._setImmediateLevel(duckTarget);
        return;
      }

      const current = this._getCurrentLevel();
      this._fadeVolume(current, duckTarget, durationMs);
    }

    /**
     * Smoothly fades background music back up to 100% (1.0) over 600ms
     * once surprise.mp3 ends or is paused.
     */
    unduckAfterVoiceNote(durationMs = 600) {
      if (!this.isDucked) return;
      this.isDucked = false;

      const restoreLevel = clamp(this._preDuckVolume || this.targetVolume, 0, 1);
      if (!this.isPlaying) {
        this._setImmediateLevel(restoreLevel);
        return;
      }

      const currentLevel = this._getCurrentLevel();
      this._fadeVolume(currentLevel, restoreLevel, durationMs);
    }
  }

  /* ========================================================================
     Floating Luxury Media Player UI Controller
     ======================================================================== */

  function initMediaPlayer(audioManager) {
    const playerDock = document.getElementById('playerDock');
    const playerCard = document.getElementById('playerCard');
    const btnPlaylist = document.getElementById('btnPlaylist');
    const btnPrev = document.getElementById('btnPrev');
    const btnPlayPause = document.getElementById('btnPlayPause');
    const btnNext = document.getElementById('btnNext');
    const btnHeart = document.getElementById('btnHeart');

    const progressTrack = document.getElementById('progressTrack');
    const timeCurrent = document.getElementById('timeCurrent');
    const timeDuration = document.getElementById('timeDuration');
    const playerStatus = document.getElementById('playerStatus');

    const playlistPopover = document.getElementById('playlistPopover');
    const playlistList = document.getElementById('playlistList');
    const playlistCount = document.getElementById('playlistCount');
    const heartBurstStage = document.getElementById('heartBurstStage');

    if (!playerCard || !progressTrack) return;

    let isDragging = false;
    let dragRatio = 0;
    let statusTimer = null;

    function showStatusHint(text, holdMs = 2600) {
      if (!playerStatus) return;
      clearTimeout(statusTimer);
      playerStatus.textContent = text;
      playerStatus.classList.add('is-visible');
      statusTimer = setTimeout(() => {
        playerStatus.classList.remove('is-visible');
      }, holdMs);
    }

    function setProgressVisual(ratio, currentSecs, totalSecs) {
      const pct = clamp(ratio, 0, 1) * 100;
      progressTrack.style.setProperty('--progress', `${pct.toFixed(3)}%`);
      progressTrack.setAttribute('aria-valuenow', String(Math.round(pct)));
      progressTrack.setAttribute('aria-valuetext', formatTime(currentSecs));

      if (timeCurrent) timeCurrent.textContent = formatTime(currentSecs);
      if (timeDuration) timeDuration.textContent = formatTime(totalSecs);
    }

    function updatePlayStateUI(isPlaying) {
      playerCard.classList.toggle('is-playing', isPlaying);
      btnPlayPause.setAttribute('aria-pressed', String(isPlaying));
      btnPlayPause.setAttribute('aria-label', isPlaying ? 'إيقاف الموسيقى مؤقتاً' : 'تشغيل الموسيقى');
      renderPlaylist();
    }

    /* Playlist Popover */
    function isPlaylistOpen() {
      return playlistPopover.classList.contains('is-open');
    }

    function setPlaylistOpen(open) {
      playlistPopover.classList.toggle('is-open', open);
      playlistPopover.setAttribute('aria-hidden', String(!open));
      btnPlaylist.setAttribute('aria-expanded', String(open));
      btnPlaylist.classList.toggle('is-active', open);
    }

    function renderPlaylist() {
      if (!playlistList) return;
      const tracks = audioManager.playlist;
      if (playlistCount) {
        const countLabel = tracks.length === 1 ? 'أغنية واحدة' : tracks.length === 2 ? 'أغنيتان' : `${tracks.length} أغانٍ`;
        playlistCount.textContent = countLabel;
      }

      playlistList.innerHTML = '';

      tracks.forEach((track, idx) => {
        const li = document.createElement('li');
        const isCurrent = idx === audioManager.currentIndex;
        const isPlayingTrack = isCurrent && audioManager.isPlaying;
        const isMissing = audioManager.isTrackUnavailable(idx);

        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'playlist-item';
        button.setAttribute('role', 'option');
        button.setAttribute('aria-selected', String(isCurrent));
        if (isCurrent) button.classList.add('is-current');
        if (isPlayingTrack) button.classList.add('is-playing');
        if (isMissing) button.classList.add('is-unavailable');

        const knownDur = audioManager.getKnownDuration(idx);
        const durText = isMissing ? 'غير متوفر' : knownDur > 0 ? formatTime(knownDur) : '';

        button.innerHTML = `
          <span class="playlist-item__meta">
            <span class="playlist-item__index">${idx + 1}</span>
            <span class="playlist-item__text">
              <span class="playlist-item__name"></span>
              <span class="playlist-item__sub"></span>
            </span>
          </span>
          <span class="playlist-item__right">
            ${isPlayingTrack ? '<span class="eq-bars" aria-hidden="true"><span></span><span></span><span></span></span>' : ''}
            <span class="playlist-item__dur"></span>
          </span>
        `;

        button.querySelector('.playlist-item__name').textContent = track.title || `أغنية ${idx + 1}`;
        button.querySelector('.playlist-item__sub').textContent = track.subtitle || '';
        button.querySelector('.playlist-item__dur').textContent = durText;

        button.addEventListener('click', () => {
          audioManager.selectTrack(idx, { autoplay: true });
          setPlaylistOpen(false);
        });

        li.appendChild(button);
        playlistList.appendChild(li);
      });
    }

    /* Romantic Floating Gold Hearts Burst */
    function spawnHeartBurst() {
      if (!heartBurstStage || !btnHeart) return;

      // Heartbeat pop on button
      btnHeart.classList.remove('is-beating');
      void btnHeart.offsetWidth;
      btnHeart.classList.add('is-beating');

      const stageRect = heartBurstStage.getBoundingClientRect();
      const btnRect = btnHeart.getBoundingClientRect();
      const originX = btnRect.left - stageRect.left + btnRect.width / 2;
      const originY = btnRect.top - stageRect.top + btnRect.height / 2;

      const count = 8;
      for (let i = 0; i < count; i += 1) {
        const heart = document.createElement('span');
        heart.className = 'floating-heart';

        const size = 11 + Math.random() * 11;
        const spreadX = (Math.random() - 0.5) * 84;
        const travelY = -(68 + Math.random() * 72);
        const rotMid = (Math.random() - 0.5) * 28;
        const rotEnd = (Math.random() - 0.5) * 44;
        const dur = 1.05 + Math.random() * 0.65;
        const delay = i * 42;
        const scale = 0.78 + Math.random() * 0.45;

        heart.style.left = `${originX - size / 2}px`;
        heart.style.top = `${originY - size / 2}px`;
        heart.style.width = `${size}px`;
        heart.style.height = `${size}px`;
        heart.style.setProperty('--hx', `${spreadX.toFixed(1)}px`);
        heart.style.setProperty('--hy', `${travelY.toFixed(1)}px`);
        heart.style.setProperty('--hrot-mid', `${rotMid.toFixed(1)}deg`);
        heart.style.setProperty('--hrot', `${rotEnd.toFixed(1)}deg`);
        heart.style.setProperty('--heart-dur', `${dur.toFixed(2)}s`);
        heart.style.setProperty('--hscale', scale.toFixed(2));
        heart.style.animationDelay = `${delay}ms`;

        heart.innerHTML = `
          <svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">
            <path
              d="M12 20.6 C11.6 20.6 11.2 20.4 10.9 20.2 C7.2 17.3 3.2 13.9 3.2 9.6 C3.2 6.7 5.4 4.5 8.1 4.5 C9.8 4.5 11.3 5.4 12 6.7 C12.7 5.4 14.2 4.5 15.9 4.5 C18.6 4.5 20.8 6.7 20.8 9.6 C20.8 13.9 16.8 17.3 13.1 20.2 C12.8 20.4 12.4 20.6 12 20.6 Z"
              fill="url(#goldHeart3D)"
            />
          </svg>
        `;

        heart.addEventListener('animationend', () => heart.remove(), { once: true });
        // Safety cleanup in case reduced-motion skips animationend
        setTimeout(() => {
          if (heart.isConnected) heart.remove();
        }, (dur * 1000) + delay + 250);

        heartBurstStage.appendChild(heart);
      }
    }

    /* Seek Bar Pointer Drag & Click */
    function getRatioFromClientX(clientX) {
      const rect = progressTrack.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      return clamp((clientX - rect.left) / rect.width, 0, 1);
    }

    progressTrack.addEventListener('pointerdown', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      isDragging = true;
      progressTrack.classList.add('is-dragging');
      if (progressTrack.setPointerCapture) {
        try {
          progressTrack.setPointerCapture(e.pointerId);
        } catch (_) {}
      }

      dragRatio = getRatioFromClientX(e.clientX);
      const duration = audioManager.getDuration();
      setProgressVisual(dragRatio, dragRatio * duration, duration);
    });

    progressTrack.addEventListener('pointermove', (e) => {
      if (!isDragging) return;
      dragRatio = getRatioFromClientX(e.clientX);
      const duration = audioManager.getDuration();
      setProgressVisual(dragRatio, dragRatio * duration, duration);
    });

    function finishDrag(e) {
      if (!isDragging) return;
      isDragging = false;
      progressTrack.classList.remove('is-dragging');
      if (progressTrack.releasePointerCapture && e && e.pointerId !== undefined) {
        try {
          progressTrack.releasePointerCapture(e.pointerId);
        } catch (_) {}
      }
      audioManager.seekByRatio(dragRatio);
    }

    progressTrack.addEventListener('pointerup', finishDrag);
    progressTrack.addEventListener('pointercancel', finishDrag);

    // Keyboard accessibility for progress slider
    progressTrack.addEventListener('keydown', (e) => {
      const duration = audioManager.getDuration();
      if (duration <= 0) return;
      const step = 5;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        audioManager.seekTo(audioManager.getCurrentTime() + step);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        audioManager.seekTo(audioManager.getCurrentTime() - step);
      }
    });

    /* Control Button Bindings */
    btnPlayPause.addEventListener('click', () => audioManager.togglePlay());
    btnPrev.addEventListener('click', () => audioManager.prev());
    btnNext.addEventListener('click', () => audioManager.next());
    btnHeart.addEventListener('click', spawnHeartBurst);

    btnPlaylist.addEventListener('click', (e) => {
      e.stopPropagation();
      setPlaylistOpen(!isPlaylistOpen());
    });

    document.addEventListener('click', (e) => {
      if (isPlaylistOpen() && playerDock && !playerDock.contains(e.target)) {
        setPlaylistOpen(false);
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isPlaylistOpen()) {
        setPlaylistOpen(false);
        btnPlaylist.focus();
      }
    });

    /* Subscribe to AudioManager Events */
    audioManager.on('statechange', ({ isPlaying }) => {
      updatePlayStateUI(isPlaying);
    });

    audioManager.on('metadata', ({ duration }) => {
      if (!isDragging) {
        const cur = audioManager.getCurrentTime();
        const ratio = duration > 0 ? cur / duration : 0;
        setProgressVisual(ratio, cur, duration);
      }
      renderPlaylist();
    });

    audioManager.on('timeupdate', ({ currentTime, duration }) => {
      if (isDragging) return;
      const ratio = duration > 0 ? currentTime / duration : 0;
      setProgressVisual(ratio, currentTime, duration);
    });

    audioManager.on('trackchange', ({ track, duration }) => {
      setProgressVisual(0, 0, duration || 0);
      renderPlaylist();
      if (track && track.title) {
        showStatusHint(track.title, 2000);
      }
    });

    audioManager.on('unavailable', () => {
      setProgressVisual(0, 0, 0);
      renderPlaylist();
      showStatusHint('الملف الصوتي غير متوفر حالياً', 3200);
    });

    // Initial UI sync
    setProgressVisual(0, 0, audioManager.getDuration());
    renderPlaylist();
  }

  /* ========================================================================
     Continuous Seamless Satin Background Flow + Ambient Gold Bokeh
     ======================================================================== */

  function initSeamlessSatinBackground() {
    const backdrop = document.getElementById('satinBackdrop');
    const img = document.getElementById('satinBackdropImg');
    if (!backdrop || !img) return;

    let ticking = false;

    function updatePosition() {
      ticking = false;
      const docHeight = document.documentElement.scrollHeight;
      const viewHeight = window.innerHeight || document.documentElement.clientHeight;
      const maxScroll = Math.max(0, docHeight - viewHeight);
      const scrollY = window.scrollY || window.pageYOffset || 0;
      const progress = maxScroll > 0 ? clamp(scrollY / maxScroll, 0, 1) : 0;

      const imgHeight = img.getBoundingClientRect().height;
      const containerHeight = backdrop.clientHeight || viewHeight;
      const maxTravel = Math.max(0, imgHeight - containerHeight);
      const offsetY = progress * maxTravel;

      img.style.transform = `translate3d(0, ${-offsetY.toFixed(2)}px, 0)`;
    }

    function requestUpdate() {
      if (!ticking) {
        ticking = true;
        requestAnimationFrame(updatePosition);
      }
    }

    window.addEventListener('scroll', requestUpdate, { passive: true });
    window.addEventListener('resize', requestUpdate, { passive: true });

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(requestUpdate);
      ro.observe(document.documentElement);
    }

    if (img.complete) {
      updatePosition();
    } else {
      img.addEventListener('load', updatePosition, { once: true });
    }

    // Recalculate once fonts/sections finish laying out
    window.addEventListener('load', updatePosition, { once: true });
  }

  function initAmbientBokeh() {
    const layer = document.getElementById('bokehLayer');
    if (!layer) return;

    const sparkles = [
      { left: 10, top: 14, size: 7, opacity: 0.55, dur: 11, delay: -2, dx: 10, dxe: -6 },
      { left: 82, top: 18, size: 11, opacity: 0.44, dur: 14, delay: -6, dx: -12, dxe: 8 },
      { left: 26, top: 29, size: 5, opacity: 0.62, dur: 9.5, delay: -1, dx: 8, dxe: -4 },
      { left: 72, top: 36, size: 8, opacity: 0.50, dur: 12.5, delay: -4, dx: -10, dxe: 6 },
      { left: 15, top: 48, size: 13, opacity: 0.36, dur: 16, delay: -9, dx: 14, dxe: -10 },
      { left: 88, top: 52, size: 6, opacity: 0.58, dur: 10.5, delay: -3, dx: -8, dxe: 5 },
      { left: 42, top: 61, size: 9, opacity: 0.42, dur: 13.5, delay: -7, dx: 9, dxe: -7 },
      { left: 64, top: 70, size: 5, opacity: 0.64, dur: 9, delay: -5, dx: -7, dxe: 6 },
      { left: 19, top: 76, size: 10, opacity: 0.48, dur: 15, delay: -11, dx: 11, dxe: -9 },
      { left: 84, top: 82, size: 12, opacity: 0.40, dur: 14.5, delay: -8, dx: -13, dxe: 7 },
      { left: 52, top: 22, size: 6, opacity: 0.52, dur: 11.5, delay: -4.5, dx: 6, dxe: -8 },
      { left: 31, top: 88, size: 7, opacity: 0.55, dur: 12, delay: -2.5, dx: 9, dxe: -5 },
      { left: 76, top: 91, size: 5, opacity: 0.60, dur: 10, delay: -6.5, dx: -6, dxe: 4 },
      { left: 8, top: 65, size: 6, opacity: 0.50, dur: 13, delay: -10, dx: 8, dxe: -6 },
      { left: 91, top: 30, size: 7, opacity: 0.46, dur: 11.8, delay: -1.5, dx: -9, dxe: 5 },
    ];

    const fragment = document.createDocumentFragment();
    sparkles.forEach((s) => {
      const el = document.createElement('span');
      el.className = 'bokeh-sparkle';
      el.style.left = `${s.left}%`;
      el.style.top = `${s.top}%`;
      el.style.width = `${s.size}px`;
      el.style.height = `${s.size}px`;
      el.style.setProperty('--sparkle-opacity', String(s.opacity));
      el.style.setProperty('--drift-x', `${s.dx}px`);
      el.style.setProperty('--drift-x-end', `${s.dxe}px`);
      el.style.animationDuration = `${s.dur}s`;
      el.style.animationDelay = `${s.delay}s`;
      fragment.appendChild(el);
    });

    layer.appendChild(fragment);
  }

  /* ========================================================================
     Full-Screen Seamless Video-Powered Cover (#cover-overlay + open.mp4)
     - #1 Priority: plays open.mp4 cleanly from 0.0s to its natural finish
     - Keeps coverVideo.src on real relative URL ('assets/video/open.mp4')
     - Primes coverVideo & AudioContext on pointerdown / touchstart (never pointermove)
     - Starts coverVideo.play() synchronously inside pointerup / touchend / click
     - Brings #coverVideo on top (opacity: 1; z-index: 3) on play and hides #coverPosterImg
       once playing / timeupdate (currentTime > 0.05) fires
     - Calls finishCoverReveal() ONLY on video 'ended' (or final 0.2s of finite duration)
     - If play() is rejected by browser, resets to interactive cover for next tap (never skips);
       only falls back to finishCoverReveal() on an actual media 'error' event
     ======================================================================== */

  function initOpeningCover(audioManager) {
    const coverOverlay = document.getElementById('cover-overlay');
    const coverVideo = document.getElementById('coverVideo');
    const ribbonHotspot = document.getElementById('ribbonHotspot');
    const ribbonHint = document.getElementById('ribbonHint');
    const sparkleStage = document.getElementById('coverSparkleStage');
    const playerDock = document.getElementById('playerDock');

    if (!coverOverlay || !ribbonHotspot) {
      document.documentElement.classList.remove('is-cover-locked');
      document.body.classList.remove('is-cover-locked');
      if (playerDock) playerDock.classList.add('is-revealed');
      return null;
    }

    const DRAG_THRESHOLD = 48;
    const TAP_MAX_MOVE = 18;

    let hasTriggered = false;
    let hasFinishedReveal = false;
    let isPointerDown = false;
    let activePointerId = null;
    let startX = 0;
    let startY = 0;
    let maxMove = 0;
    let hasMetDragThreshold = false;
    let lastSparkleTime = 0;

    function primeCoverVideo() {
      if (!coverVideo) return;
      coverVideo.muted = true;
      coverVideo.defaultMuted = true;
      coverVideo.playsInline = true;
      coverVideo.setAttribute('playsinline', '');
      coverVideo.setAttribute('webkit-playsinline', '');
      coverVideo.preload = 'auto';
    }

    primeCoverVideo();

    function spawnGoldDust(x, y, options = {}) {
      if (!sparkleStage) return;
      const dot = document.createElement('span');
      dot.className = 'gold-dust';

      const size = options.size || (4 + Math.random() * 6.5);
      const dx = options.dx !== undefined ? options.dx : (Math.random() - 0.5) * 44;
      const dy = options.dy !== undefined ? options.dy : -(16 + Math.random() * 44);
      const dur = options.dur || (0.65 + Math.random() * 0.45);

      dot.style.left = `${x - size / 2}px`;
      dot.style.top = `${y - size / 2}px`;
      dot.style.width = `${size}px`;
      dot.style.height = `${size}px`;
      dot.style.setProperty('--dx', `${dx.toFixed(1)}px`);
      dot.style.setProperty('--dy', `${dy.toFixed(1)}px`);
      dot.style.setProperty('--dust-dur', `${dur.toFixed(2)}s`);

      dot.addEventListener('animationend', () => dot.remove(), { once: true });
      window.setTimeout(() => {
        if (dot.isConnected) dot.remove();
      }, (dur * 1000) + 220);

      sparkleStage.appendChild(dot);
    }

    function ensureAudioStarted() {
      const mgr = (window.GannaGift && window.GannaGift.audioManager) || audioManager;
      if (!mgr) return;
      mgr.unlockAudioContext();
      if (!mgr.isPlaying) {
        mgr.startWithFadeIn(1800);
      }
    }

    function markVideoFramesVisible() {
      if (hasFinishedReveal) return;
      coverOverlay.classList.add('is-video-ready', 'is-video-playing-frames');
    }

    function resetCoverToInteractive() {
      if (hasFinishedReveal) return;
      hasTriggered = false;
      isPointerDown = false;
      activePointerId = null;
      hasMetDragThreshold = false;
      coverOverlay.classList.remove(
        'is-playing-video',
        'is-video-ready',
        'is-video-playing-frames',
        'is-dragging'
      );
    }

    function finishCoverReveal() {
      if (hasFinishedReveal) return;
      hasFinishedReveal = true;

      if (coverVideo) {
        coverVideo.removeEventListener('timeupdate', handleVideoProgress);
        coverVideo.removeEventListener('playing', handleVideoPlaying);
        coverVideo.removeEventListener('ended', handleVideoEnded);
        coverVideo.removeEventListener('error', handleVideoError);
      }

      // Smooth 0.55s cross-fade directly onto Section 1 (letter-open.jpg)
      coverOverlay.classList.add('is-fading-out');

      // Unlock scrolling cleanly
      document.documentElement.classList.remove('is-cover-locked');
      document.body.classList.remove('is-cover-locked');

      // Smoothly glide fixed bottom floating media player up into view
      if (playerDock) {
        playerDock.classList.add('is-revealed');
      }

      // Trigger Section 1 handwriting ink animation right on cue
      window.dispatchEvent(new CustomEvent('cardOpened'));

      // After cross-fade completes, hide overlay & pause video to save battery/GPU
      window.setTimeout(() => {
        coverOverlay.classList.add('is-opened');
        coverOverlay.setAttribute('aria-hidden', 'true');
        if (coverVideo) {
          try {
            coverVideo.pause();
          } catch (_) {}
        }
      }, 580);
    }

    function handleVideoPlaying() {
      if (hasFinishedReveal) return;
      markVideoFramesVisible();
    }

    function handleVideoProgress() {
      if (!coverVideo || hasFinishedReveal) return;
      if (coverVideo.currentTime > 0.05) {
        markVideoFramesVisible();
      }
      const dur = coverVideo.duration;
      if (Number.isFinite(dur) && dur > 1 && coverVideo.currentTime >= dur - 0.2) {
        finishCoverReveal();
      }
    }

    function handleVideoEnded() {
      finishCoverReveal();
    }

    function handleVideoError() {
      // Fall back to letter ONLY if the video fires an actual unplayable media error
      if (hasTriggered && !hasFinishedReveal) {
        finishCoverReveal();
      }
    }

    if (coverVideo) {
      coverVideo.addEventListener('playing', handleVideoPlaying);
      coverVideo.addEventListener('timeupdate', handleVideoProgress);
      coverVideo.addEventListener('ended', handleVideoEnded);
      coverVideo.addEventListener('error', handleVideoError);
    }

    function attemptVideoPlay() {
      if (!coverVideo || hasFinishedReveal) return;

      // Actual media error already present: fall back cleanly
      if (coverVideo.error) {
        finishCoverReveal();
        return;
      }

      primeCoverVideo();

      // Play cleanly from 0.0s (avoid unnecessary seek if already at 0)
      if (coverVideo.paused && coverVideo.currentTime > 0.05 && !coverVideo.ended) {
        try {
          coverVideo.currentTime = 0;
        } catch (_) {}
      }

      // Bring #coverVideo on top immediately (opacity: 1; z-index: 3;)
      coverOverlay.classList.add('is-playing-video');

      const playPromise = coverVideo.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise.then(() => {
          if (!hasFinishedReveal) {
            coverOverlay.classList.add('is-video-ready');
          }
        }).catch(() => {
          // If browser rejected play() (e.g. Low Power Mode or strict gesture rule),
          // DO NOT skip to the letter — restore cover & ribbon so next tap starts video immediately
          if (!hasFinishedReveal && coverVideo.paused) {
            resetCoverToInteractive();
          }
        });
      }
    }

    function triggerOpenSequence() {
      if (hasFinishedReveal) return;

      // Start background music synchronously inside trusted user gesture
      ensureAudioStarted();

      if (hasTriggered) {
        // If a prior drag/gesture left the video paused, start it immediately now
        if (coverVideo && coverVideo.paused) {
          attemptVideoPlay();
        }
        return;
      }

      hasTriggered = true;
      isPointerDown = false;
      activePointerId = null;
      hasMetDragThreshold = false;
      coverOverlay.classList.remove('is-dragging');

      if (!coverVideo) {
        finishCoverReveal();
        return;
      }

      attemptVideoPlay();
    }

    function handleTouchStart() {
      if (hasFinishedReveal) return;
      primeCoverVideo();
      const mgr = (window.GannaGift && window.GannaGift.audioManager) || audioManager;
      if (mgr && typeof mgr.unlockAudioContext === 'function') {
        mgr.unlockAudioContext();
      }
    }

    function handlePointerDown(e) {
      if (hasFinishedReveal) return;
      if (e.button !== undefined && e.button !== 0) return;

      // Prime coverVideo & unlock AudioContext inside pointerdown (never inside pointermove)
      primeCoverVideo();
      const mgr = (window.GannaGift && window.GannaGift.audioManager) || audioManager;
      if (mgr && typeof mgr.unlockAudioContext === 'function') {
        mgr.unlockAudioContext();
      }

      if (hasTriggered) return;

      isPointerDown = true;
      activePointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      maxMove = 0;
      hasMetDragThreshold = false;

      coverOverlay.classList.add('is-dragging');
      if (e.currentTarget && e.currentTarget.setPointerCapture) {
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch (_) {}
      }
    }

    function handlePointerMove(e) {
      if (!isPointerDown || hasTriggered || hasFinishedReveal) return;
      if (activePointerId !== null && e.pointerId !== activePointerId) return;

      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      maxMove = Math.max(maxMove, Math.hypot(dx, dy));

      // Gentle golden sparkle trail following the finger/pointer (never call play() here)
      const now = performance.now();
      if (sparkleStage && now - lastSparkleTime >= 38 && Math.abs(dx) > 6) {
        lastSparkleTime = now;
        const stageRect = sparkleStage.getBoundingClientRect();
        spawnGoldDust(e.clientX - stageRect.left, e.clientY - stageRect.top, {
          size: 4 + Math.random() * 5.5,
          dx: (dx > 0 ? 1 : -1) * (10 + Math.random() * 18),
          dy: -(12 + Math.random() * 24),
          dur: 0.65 + Math.random() * 0.35,
        });
      }

      if (Math.abs(dx) >= DRAG_THRESHOLD) {
        hasMetDragThreshold = true;
      }
    }

    function handlePointerUp(e) {
      if (hasFinishedReveal) return;
      if (hasTriggered) {
        ensureAudioStarted();
        if (coverVideo && coverVideo.paused) {
          attemptVideoPlay();
        }
        return;
      }
      if (!isPointerDown) return;
      if (activePointerId !== null && e.pointerId !== activePointerId) return;

      isPointerDown = false;
      activePointerId = null;
      coverOverlay.classList.remove('is-dragging');

      if (e.currentTarget && e.currentTarget.releasePointerCapture) {
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch (_) {}
      }

      const dx = e.clientX - startX;
      // Trigger strictly inside pointerup (trusted user gesture)
      if (hasMetDragThreshold || Math.abs(dx) >= DRAG_THRESHOLD || maxMove <= TAP_MAX_MOVE) {
        triggerOpenSequence();
      }
    }

    function handleTouchEnd() {
      if (hasFinishedReveal) return;
      if (hasTriggered) {
        ensureAudioStarted();
        if (coverVideo && coverVideo.paused) {
          attemptVideoPlay();
        }
        return;
      }
      if (hasMetDragThreshold) {
        triggerOpenSequence();
      }
    }

    function handleRibbonClick() {
      if (hasFinishedReveal) return;
      if (!hasTriggered) {
        triggerOpenSequence();
      } else {
        ensureAudioStarted();
        if (coverVideo && coverVideo.paused) {
          attemptVideoPlay();
        }
      }
    }

    function handleOverlayResumeGesture() {
      if (hasFinishedReveal) return;
      if (hasTriggered && coverVideo && coverVideo.paused) {
        ensureAudioStarted();
        attemptVideoPlay();
      }
    }

    function handlePointerCancel() {
      if (!isPointerDown || hasTriggered) return;
      isPointerDown = false;
      activePointerId = null;
      coverOverlay.classList.remove('is-dragging');
    }

    function handleKeyActivate(e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        triggerOpenSequence();
      }
    }

    [ribbonHotspot, ribbonHint].forEach((el) => {
      if (!el) return;
      el.addEventListener('touchstart', handleTouchStart, { passive: true });
      el.addEventListener('pointerdown', handlePointerDown);
      el.addEventListener('pointermove', handlePointerMove);
      el.addEventListener('pointerup', handlePointerUp);
      el.addEventListener('touchend', handleTouchEnd, { passive: true });
      el.addEventListener('click', handleRibbonClick);
      el.addEventListener('pointercancel', handlePointerCancel);
      el.addEventListener('keydown', handleKeyActivate);
    });

    // Guaranteed fallback gesture hooks on coverOverlay if video remained paused after drag
    coverOverlay.addEventListener('pointerup', handleOverlayResumeGesture);
    coverOverlay.addEventListener('touchend', handleOverlayResumeGesture, { passive: true });
    coverOverlay.addEventListener('click', handleOverlayResumeGesture);

    window.scrollTo(0, 0);

    return {
      open: triggerOpenSequence,
    };
  }

  /* ========================================================================
     Section 1: Romantic Letter Card — Handwriting Ink Reveal & Scroll Hint
     - Listens for 'cardOpened' custom event from Opening Cover
     - Animates each unbroken Arabic line right-to-left via CSS clip-path
       with a glowing gold pen-tip sparkle gliding along the writing edge
     - Draws gold heart divider outward, reveals note lines, then signs
       'AHMED OSAMA' left-to-right with metallic sheen
     - Reveals 'اسحبي لتحت' scroll prompt and auto-dismisses on scroll
     ======================================================================== */

  function initLetterSection() {
    const section = document.getElementById('section-letter');
    const ambiance = document.getElementById('letterAmbiance');
    const divider = document.getElementById('letterDivider');
    const signatureWrap = document.getElementById('letterSignatureWrap');
    const scrollHint = document.getElementById('letterScrollHint');

    if (!section) return;

    /* 1. Populate Subtle Drifting Gold Hearts & Dust Motes Around the Card */
    if (ambiance) {
      const motes = [
        { type: 'heart', left: 5, top: 8, size: 10, opacity: 0.44, dur: 14, delay: -3, dx: 7, dxe: -5, rot: 12, rote: -10 },
        { type: 'dust', left: 14, top: 4, size: 6, opacity: 0.52, dur: 12, delay: -6, dx: 10, dxe: -6 },
        { type: 'heart', left: 91, top: 12, size: 9, opacity: 0.42, dur: 15, delay: -8, dx: -8, dxe: 6, rot: -14, rote: 8 },
        { type: 'dust', left: 86, top: 26, size: 5, opacity: 0.56, dur: 11, delay: -2, dx: -6, dxe: 5 },
        { type: 'dust', left: 4, top: 38, size: 7, opacity: 0.46, dur: 13.5, delay: -5, dx: 9, dxe: -4 },
        { type: 'heart', left: 93, top: 58, size: 11, opacity: 0.38, dur: 16, delay: -10, dx: -9, dxe: 7, rot: 10, rote: -12 },
        { type: 'dust', left: 7, top: 72, size: 6, opacity: 0.50, dur: 12.5, delay: -4, dx: 8, dxe: -5 },
        { type: 'heart', left: 10, top: 86, size: 9, opacity: 0.44, dur: 14.5, delay: -7, dx: 7, dxe: -6, rot: -10, rote: 12 },
        { type: 'dust', left: 89, top: 84, size: 7, opacity: 0.48, dur: 13, delay: -1, dx: -8, dxe: 4 },
        { type: 'heart', left: 50, top: 2, size: 8, opacity: 0.36, dur: 17, delay: -9, dx: 6, dxe: -6, rot: 8, rote: -8 },
      ];

      const frag = document.createDocumentFragment();
      motes.forEach((m) => {
        const el = document.createElement('span');
        el.className = `ambient-mote ambient-mote--${m.type}`;
        el.style.left = `${m.left}%`;
        el.style.top = `${m.top}%`;
        el.style.width = `${m.size}px`;
        el.style.height = `${m.size}px`;
        el.style.setProperty('--mote-opacity', String(m.opacity));
        el.style.setProperty('--mote-dur', `${m.dur}s`);
        el.style.setProperty('--mote-dx', `${m.dx}px`);
        el.style.setProperty('--mote-dx-end', `${m.dxe}px`);
        el.style.setProperty('--mote-rot', `${m.rot || 0}deg`);
        el.style.setProperty('--mote-rot-end', `${m.rote || 0}deg`);
        el.style.animationDelay = `${m.delay}s`;

        if (m.type === 'heart') {
          el.innerHTML = `
            <svg viewBox="0 0 16 16" width="${m.size}" height="${m.size}" aria-hidden="true">
              <use href="#miniGoldHeart" />
            </svg>
          `;
        }
        frag.appendChild(el);
      });
      ambiance.appendChild(frag);
    }

    /* 2. Scroll Hint Auto-Dismissal & Tap-to-Scroll */
    let hasScrolledPast = false;

    function dismissScrollHint() {
      if (hasScrolledPast) return;
      hasScrolledPast = true;
      if (scrollHint) {
        scrollHint.classList.remove('is-visible');
        scrollHint.classList.add('is-dismissed');
      }
    }

    function checkScrollDismiss() {
      if (hasScrolledPast) return;
      const scrollY = window.scrollY || window.pageYOffset || 0;
      const rect = section.getBoundingClientRect();
      // Dismiss smoothly once the user scrolls down meaningfully past Section 1
      if (scrollY > 130 || rect.bottom < window.innerHeight * 0.58) {
        dismissScrollHint();
        window.removeEventListener('scroll', checkScrollDismiss);
      }
    }

    window.addEventListener('scroll', checkScrollDismiss, { passive: true });

    if (scrollHint) {
      scrollHint.addEventListener('click', () => {
        dismissScrollHint();
        const nextSection = document.getElementById('section-cake');
        if (nextSection) {
          nextSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    }

    /* 3. Sequential Handwriting Ink Reveal Sequence */
    let hasStarted = false;

    function animateLine(el, durationMs) {
      if (!el) return;
      el.style.setProperty('--ink-dur', `${(durationMs / 1000).toFixed(2)}s`);
      el.classList.add('is-writing');

      window.setTimeout(() => {
        el.classList.remove('is-writing');
        el.classList.add('is-written');
      }, durationMs + 40);
    }

    function revealAllImmediately() {
      section.querySelectorAll('.ink-wrap').forEach((el) => {
        el.classList.remove('is-writing');
        el.classList.add('is-written');
      });
      if (divider) divider.classList.add('is-revealed');
      if (scrollHint && !hasScrolledPast) {
        scrollHint.classList.add('is-visible');
      }
    }

    function startLetterReveal() {
      if (hasStarted) return;
      hasStarted = true;

      const prefersReduced =
        window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (prefersReduced) {
        revealAllImmediately();
        return;
      }

      // Poem Lines 1 -> 6 (Romantic readable pace, right-to-left)
      const poemSteps = [
        { step: '1', delay: 220, dur: 1080 },
        { step: '2', delay: 1180, dur: 1080 },
        { step: '3', delay: 2140, dur: 1080 },
        { step: '4', delay: 3100, dur: 980 },
        { step: '5', delay: 3980, dur: 1080 },
        { step: '6', delay: 4940, dur: 1080 },
      ];

      poemSteps.forEach(({ step, delay, dur }) => {
        const el = section.querySelector(`[data-ink-step="${step}"]`);
        window.setTimeout(() => animateLine(el, dur), delay);
      });

      // Ornate Gold Heart Divider (Draws outward from center)
      window.setTimeout(() => {
        if (divider) divider.classList.add('is-revealed');
      }, 5960);

      // Personal Message Lines 7 & 8 (Right-to-left)
      const noteSteps = [
        { step: '7', delay: 6700, dur: 1260 },
        { step: '8', delay: 7860, dur: 1040 },
      ];

      noteSteps.forEach(({ step, delay, dur }) => {
        const el = section.querySelector(`[data-ink-step="${step}"]`);
        window.setTimeout(() => animateLine(el, dur), delay);
      });

      // Signature 'AHMED OSAMA' (Smooth Left-to-Right reveal + metallic sheen)
      window.setTimeout(() => {
        animateLine(signatureWrap, 1180);
      }, 8880);

      // Scroll Hint ('اسحبي لتحت' + floating gold arrow) after signature completes
      window.setTimeout(() => {
        if (scrollHint && !hasScrolledPast) {
          scrollHint.classList.add('is-visible');
        }
      }, 10120);
    }

    // Trigger smoothly right when the Opening Cover finishes its reveal
    window.addEventListener('cardOpened', startLetterReveal, { once: true });

    // Expose helper cleanly for debugging or manual replay if needed
    if (window.GannaGift) {
      window.GannaGift.startLetterReveal = startLetterReveal;
    }
  }

  /* ========================================================================
     Section 2: Interactive Royal Birthday Cake (#section-cake)
     - 5 individually tappable candles + cake/badge blow-out
     - Smooth flame extinguish + wispy silver-ivory smoke curl
     - Champagne-gold confetti, stardust & soft white petals celebration
     - Cross-fade badge -> wish reveal + relight candles button
     ======================================================================== */

  function initCakeSection() {
    const cakeCard = document.getElementById('cakeCard');
    const candleButtons = Array.from(document.querySelectorAll('#candleHotspots .candle-btn'));
    const cakeBodyHit = document.getElementById('cakeBodyHit');
    const btnBlowBadge = document.getElementById('btnBlowBadge');
    const btnRelight = document.getElementById('btnRelightCandles');
    const celebStage = document.getElementById('cakeCelebrationStage');

    if (!cakeCard || candleButtons.length === 0) return;

    const blownState = candleButtons.map(() => false);
    const smokeTimers = candleButtons.map(() => null);
    let isCascading = false;

    function spawnCakeCelebration() {
      if (!celebStage) return;
      const rect = celebStage.getBoundingClientRect();
      const centerX = rect.width * 0.5;
      const centerY = rect.height * 0.38;

      const totalParticles = 44;
      for (let i = 0; i < totalParticles; i += 1) {
        const el = document.createElement('span');
        const roll = Math.random();
        let kind = 'confetti';
        let w = 6 + Math.random() * 5;
        let h = 9 + Math.random() * 6;

        if (roll < 0.36) {
          kind = 'stardust';
          w = 5 + Math.random() * 7;
          h = w;
        } else if (roll < 0.68) {
          kind = 'petal';
          w = 8 + Math.random() * 7;
          h = 11 + Math.random() * 7;
        }

        el.className = `celeb-particle celeb-particle--${kind}`;

        const startX = centerX + (Math.random() - 0.5) * rect.width * 0.62;
        const startY = centerY + (Math.random() - 0.5) * 70;
        const spreadX = (Math.random() - 0.5) * rect.width * 0.85;
        const burstUpY = -(45 + Math.random() * 95);
        const fallEndY = 90 + Math.random() * 190;
        const rotMid = (Math.random() - 0.5) * 180;
        const rotEnd = (Math.random() - 0.5) * 420;
        const dur = 1.7 + Math.random() * 1.25;
        const delay = Math.random() * 340;

        el.style.left = `${startX - w / 2}px`;
        el.style.top = `${startY - h / 2}px`;
        el.style.width = `${w.toFixed(1)}px`;
        el.style.height = `${h.toFixed(1)}px`;
        el.style.setProperty('--cx', `${spreadX.toFixed(1)}px`);
        el.style.setProperty('--cy', `${burstUpY.toFixed(1)}px`);
        el.style.setProperty('--cy-end', `${fallEndY.toFixed(1)}px`);
        el.style.setProperty('--cr-mid', `${rotMid.toFixed(0)}deg`);
        el.style.setProperty('--cr-end', `${rotEnd.toFixed(0)}deg`);
        el.style.setProperty('--c-dur', `${dur.toFixed(2)}s`);
        el.style.animationDelay = `${delay.toFixed(0)}ms`;

        el.addEventListener('animationend', () => el.remove(), { once: true });
        window.setTimeout(() => {
          if (el.isConnected) el.remove();
        }, (dur * 1000) + delay + 250);

        celebStage.appendChild(el);
      }
    }

    function checkAllBlownOut() {
      const allOut = blownState.every(Boolean);
      if (!allOut) return;

      cakeCard.classList.add('is-celebrating');
      spawnCakeCelebration();

      if (btnRelight) {
        btnRelight.classList.add('is-visible');
        btnRelight.setAttribute('aria-hidden', 'false');
        btnRelight.setAttribute('tabindex', '0');
      }
    }

    function blowOutCandle(index) {
      if (index < 0 || index >= blownState.length || blownState[index]) return;

      blownState[index] = true;
      const btn = candleButtons[index];
      btn.classList.add('is-blown');
      btn.classList.remove('is-smoking');
      void btn.offsetWidth;
      btn.classList.add('is-smoking');
      btn.setAttribute('aria-pressed', 'true');

      clearTimeout(smokeTimers[index]);
      smokeTimers[index] = window.setTimeout(() => {
        btn.classList.remove('is-smoking');
      }, 1850);

      checkAllBlownOut();
    }

    function blowNextLitCandle() {
      // Natural blow-out order: center outward
      const order = [2, 1, 3, 0, 4];
      const nextIdx = order.find((idx) => !blownState[idx]);
      if (nextIdx !== undefined) {
        blowOutCandle(nextIdx);
      }
    }

    function blowAllRemainingCandles() {
      if (isCascading) return;
      const remaining = [];
      for (let i = 0; i < blownState.length; i += 1) {
        if (!blownState[i]) remaining.push(i);
      }
      if (remaining.length === 0) return;

      isCascading = true;
      remaining.forEach((idx, step) => {
        window.setTimeout(() => {
          blowOutCandle(idx);
          if (step === remaining.length - 1) {
            isCascading = false;
          }
        }, step * 130);
      });
    }

    function relightAllCandles() {
      isCascading = false;
      cakeCard.classList.remove('is-celebrating');

      if (btnRelight) {
        btnRelight.classList.remove('is-visible');
        btnRelight.setAttribute('aria-hidden', 'true');
        btnRelight.setAttribute('tabindex', '-1');
      }

      candleButtons.forEach((btn, idx) => {
        clearTimeout(smokeTimers[idx]);
        blownState[idx] = false;
        btn.classList.remove('is-blown', 'is-smoking');
        btn.setAttribute('aria-pressed', 'false');
      });
    }

    // Individual candle tap handlers
    candleButtons.forEach((btn, idx) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        blowOutCandle(idx);
      });
    });

    // Tapping the cake body blows out one remaining candle at a time
    if (cakeBodyHit) {
      cakeBodyHit.addEventListener('click', () => {
        blowNextLitCandle();
      });
    }

    // Tapping the ornate badge pill blows out all remaining candles in a smooth cascade
    if (btnBlowBadge) {
      btnBlowBadge.addEventListener('click', () => {
        blowAllRemainingCandles();
      });
    }

    // Relight candles anytime
    if (btnRelight) {
      btnRelight.addEventListener('click', () => {
        relightAllCandles();
      });
    }
  }

  /* ========================================================================
     Section 3: Voice Note Surprise (#section-voice)
     - 27 vertical metallic-gold waveform bars + filigree play medallion
     - Wired to VOICE_NOTE_SRC ('assets/audio/surprise.mp3')
     - Android/Desktop: standard HTMLAudioElement + smooth rAF bg ducking (1.0 -> 0.30 in 350ms, back to 1.0 in 600ms)
     - iOS: routes voiceSource -> voiceGainNode (1.0) -> destination on the SAME shared AudioContext
       as AudioManager so bgGainNode ducks cleanly with zero OS session conflicts
     - Plain <audio> fallback ONLY if Web Audio API is completely unavailable
     ======================================================================== */

  function initVoiceNoteSection(audioManager) {
    const voicePlayer = document.getElementById('voicePlayer');
    const btnVoicePlay = document.getElementById('btnVoicePlay');
    const pillLabel = document.getElementById('voicePillLabel');
    const waveformEl = document.getElementById('voiceWaveform');
    const progressTrack = document.getElementById('voiceProgressTrack');
    const timeCurrentEl = document.getElementById('voiceTimeCurrent');
    const timeDurationEl = document.getElementById('voiceTimeDuration');

    if (!voicePlayer || !btnVoicePlay) return;

    const LABEL_IDLE = 'اضغطي تشغيل عشان تسمعيها';
    const LABEL_PLAYING = 'جاري التشغيل...';

    // Build 27 sculpted vertical metallic-gold waveform bars matching Reference #2
    const barHeights = [
      14, 18, 26, 40, 28, 56, 78, 46, 30, 52, 70, 96, 62,
      38,
      54, 82, 48, 34, 66, 88, 56, 32, 44, 26, 18, 15, 12,
    ];
    const barEls = [];

    if (waveformEl) {
      const frag = document.createDocumentFragment();
      barHeights.forEach((h, i) => {
        const bar = document.createElement('span');
        bar.className = 'wave-bar';
        bar.style.setProperty('--bar-h', `${h}%`);
        bar.style.setProperty('--bar-dur', `${(0.55 + ((i * 19) % 45) / 100).toFixed(2)}s`);
        bar.style.setProperty('--bar-delay', `${(-((i * 13) % 60) / 100).toFixed(2)}s`);
        bar.style.setProperty('--bar-min', `${(0.35 + ((i * 7) % 25) / 100).toFixed(2)}`);
        bar.style.setProperty('--bar-max', `${(1.12 + ((i * 11) % 30) / 100).toFixed(2)}`);
        barEls.push(bar);
        frag.appendChild(bar);
      });
      waveformEl.appendChild(frag);
    }

    function getAudioMgr() {
      return (window.GannaGift && window.GannaGift.audioManager) || audioManager;
    }

    function shouldUseSharedWebAudio() {
      const mgr = getAudioMgr();
      return Boolean(mgr && typeof mgr.shouldUseWebAudio === 'function' && mgr.shouldUseWebAudio());
    }

    // Standard HTML5 <audio> used ONLY on Android/Desktop (or if Web Audio API is completely unavailable)
    let voiceAudio = null;
    if (!shouldUseSharedWebAudio()) {
      voiceAudio = new Audio();
      voiceAudio.preload = 'metadata';
      voiceAudio.src = VOICE_NOTE_SRC;
    }

    // Shared Web Audio state (iOS path: voiceSource -> voiceGainNode -> ctx.destination)
    let voiceGainNode = null;
    let voiceSource = null;
    let voiceOffset = 0;
    let voiceStartedAt = 0;
    let voiceTickId = null;
    let voicePlayToken = 0;

    let isVoicePlaying = false;
    let isDragging = false;
    let dragRatio = 0;

    function setPlayingUI(playing) {
      isVoicePlaying = playing;
      voicePlayer.classList.toggle('is-playing', playing);
      btnVoicePlay.setAttribute('aria-pressed', String(playing));
      btnVoicePlay.setAttribute('aria-label', playing ? 'إيقاف الرسالة الصوتية مؤقتاً' : 'تشغيل الرسالة الصوتية');
      if (pillLabel) {
        pillLabel.textContent = playing ? LABEL_PLAYING : LABEL_IDLE;
      }
    }

    function setVoiceProgressVisual(ratio, currentSecs, totalSecs) {
      const clamped = clamp(ratio, 0, 1);
      const pct = clamped * 100;

      if (progressTrack) {
        progressTrack.style.setProperty('--v-progress', `${pct.toFixed(3)}%`);
        progressTrack.setAttribute('aria-valuenow', String(Math.round(pct)));
        progressTrack.setAttribute('aria-valuetext', formatTime(currentSecs));
      }
      if (timeCurrentEl) timeCurrentEl.textContent = formatTime(currentSecs);
      if (timeDurationEl) timeDurationEl.textContent = formatTime(totalSecs);

      const passedCount = Math.round(clamped * barEls.length);
      barEls.forEach((bar, idx) => {
        bar.classList.toggle('is-passed', idx < passedCount);
      });
    }

    function getVoiceDuration() {
      if (shouldUseSharedWebAudio()) {
        const mgr = getAudioMgr();
        return mgr && typeof mgr.getVoiceDuration === 'function' ? mgr.getVoiceDuration() : 0;
      }
      return voiceAudio && Number.isFinite(voiceAudio.duration) && voiceAudio.duration > 0
        ? voiceAudio.duration
        : 0;
    }

    function getVoiceCurrentTime() {
      if (shouldUseSharedWebAudio()) {
        const dur = getVoiceDuration();
        const mgr = getAudioMgr();
        const ctx = mgr && typeof mgr.getSharedAudioContext === 'function' ? mgr.getSharedAudioContext() : null;
        if (isVoicePlaying && ctx) {
          const live = voiceOffset + (ctx.currentTime - voiceStartedAt);
          return dur > 0 ? clamp(live, 0, dur) : Math.max(0, live);
        }
        return voiceOffset;
      }
      return voiceAudio && Number.isFinite(voiceAudio.currentTime) ? voiceAudio.currentTime : 0;
    }

    function duckBgMusic() {
      const mgr = getAudioMgr();
      if (mgr && typeof mgr.duckForVoiceNote === 'function') {
        mgr.duckForVoiceNote(0.30, 350);
      }
    }

    function unduckBgMusic(fadeDuration = 600) {
      const mgr = getAudioMgr();
      if (mgr && typeof mgr.unduckAfterVoiceNote === 'function') {
        mgr.unduckAfterVoiceNote(fadeDuration);
      }
    }

    function stopVoiceWebAudio(preserveOffset = false) {
      if (voiceTickId !== null) {
        window.clearInterval(voiceTickId);
        voiceTickId = null;
      }

      if (preserveOffset && isVoicePlaying) {
        const mgr = getAudioMgr();
        const ctx = mgr && typeof mgr.getSharedAudioContext === 'function' ? mgr.getSharedAudioContext() : null;
        if (ctx) {
          const dur = getVoiceDuration();
          const elapsed = voiceOffset + (ctx.currentTime - voiceStartedAt);
          voiceOffset = dur > 0 ? clamp(elapsed, 0, dur) : Math.max(0, elapsed);
        }
      }

      if (voiceSource) {
        try {
          voiceSource.onended = null;
          voiceSource.stop();
          voiceSource.disconnect();
        } catch (_) {}
        voiceSource = null;
      }
    }

    function startVoiceWebAudioBuffer(decoded) {
      const mgr = getAudioMgr();
      const ctx = mgr && typeof mgr.getSharedAudioContext === 'function' ? mgr.getSharedAudioContext() : null;
      if (!ctx || !decoded) return false;

      if (!voiceGainNode) {
        voiceGainNode = ctx.createGain();
        voiceGainNode.gain.value = 1.0;
        voiceGainNode.connect(ctx.destination);
      } else {
        const now = ctx.currentTime;
        voiceGainNode.gain.cancelScheduledValues(now);
        voiceGainNode.gain.setValueAtTime(1.0, now);
      }

      stopVoiceWebAudio(false);

      const dur = Number.isFinite(decoded.duration) && decoded.duration > 0 ? decoded.duration : 0;
      const startOffset = dur > 0 ? clamp(voiceOffset, 0, Math.max(0, dur - 0.05)) : 0;

      const src = ctx.createBufferSource();
      src.buffer = decoded;
      src.connect(voiceGainNode);

      src.onended = () => {
        if (voiceSource !== src) return;
        voiceSource = null;
        if (voiceTickId !== null) {
          window.clearInterval(voiceTickId);
          voiceTickId = null;
        }
        voiceOffset = 0;
        setPlayingUI(false);
        setVoiceProgressVisual(0, 0, dur);
        unduckBgMusic(600);
      };

      voiceSource = src;
      voiceOffset = startOffset;
      voiceStartedAt = ctx.currentTime;
      src.start(0, startOffset);
      setPlayingUI(true);
      setVoiceProgressVisual(dur > 0 ? startOffset / dur : 0, startOffset, dur);

      voiceTickId = window.setInterval(() => {
        if (!isVoicePlaying) {
          window.clearInterval(voiceTickId);
          voiceTickId = null;
          return;
        }
        if (isDragging) return;
        const cur = getVoiceCurrentTime();
        const total = getVoiceDuration();
        setVoiceProgressVisual(total > 0 ? cur / total : 0, cur, total);
      }, 200);

      return true;
    }

    async function playVoiceViaSharedWebAudio() {
      const mgr = getAudioMgr();
      if (!mgr) return;

      const token = ++voicePlayToken;

      // Fast synchronous path if surprise.mp3 was already decoded during preloader
      const readyBuffer = typeof mgr.getDecodedVoiceBuffer === 'function' ? mgr.getDecodedVoiceBuffer() : null;
      if (readyBuffer) {
        if (!startVoiceWebAudioBuffer(readyBuffer)) {
          setPlayingUI(false);
          unduckBgMusic(600);
        }
        return;
      }

      // On-demand decode fallback if preloader didn't finish decoding yet
      setPlayingUI(true);
      const decoded = typeof mgr.getOrDecodeVoiceBuffer === 'function'
        ? await mgr.getOrDecodeVoiceBuffer()
        : null;

      if (token !== voicePlayToken) return;
      if (!decoded) {
        setPlayingUI(false);
        unduckBgMusic(600);
        return;
      }

      const ctx = mgr.getSharedAudioContext();
      if (ctx && ctx.state === 'suspended') {
        try {
          await ctx.resume();
        } catch (_) {}
      }
      if (token !== voicePlayToken) return;

      if (!startVoiceWebAudioBuffer(decoded)) {
        setPlayingUI(false);
        unduckBgMusic(600);
      }
    }

    function seekVoiceTo(targetSeconds) {
      const dur = getVoiceDuration();
      if (!Number.isFinite(targetSeconds) || dur <= 0) return;
      const target = clamp(targetSeconds, 0, dur);

      if (shouldUseSharedWebAudio()) {
        voiceOffset = target;
        setVoiceProgressVisual(target / dur, target, dur);
        if (isVoicePlaying) {
          const mgr = getAudioMgr();
          const buf = mgr && typeof mgr.getDecodedVoiceBuffer === 'function' ? mgr.getDecodedVoiceBuffer() : null;
          if (buf) {
            startVoiceWebAudioBuffer(buf);
          }
        }
        return;
      }

      if (voiceAudio) {
        try {
          voiceAudio.currentTime = target;
        } catch (_) {}
        setVoiceProgressVisual(target / dur, target, dur);
      }
    }

    function toggleVoicePlayback() {
      const mgr = getAudioMgr();
      if (mgr && typeof mgr.unlockAudioContext === 'function') {
        mgr.unlockAudioContext();
      }

      // iOS Shared AudioContext Path
      if (shouldUseSharedWebAudio()) {
        if (isVoicePlaying) {
          voicePlayToken += 1;
          stopVoiceWebAudio(true);
          setPlayingUI(false);
          unduckBgMusic(600);
          return;
        }

        // Duck background music smoothly to 30% over 350ms while voice plays at 100%
        duckBgMusic();
        playVoiceViaSharedWebAudio();
        return;
      }

      // Android / Desktop HTMLAudioElement Path (or fallback if Web Audio is completely unavailable)
      if (!voiceAudio) {
        voiceAudio = new Audio();
        voiceAudio.preload = 'metadata';
        voiceAudio.src = VOICE_NOTE_SRC;
        bindHtmlVoiceEvents();
      }

      if (isVoicePlaying) {
        voiceAudio.pause();
        setPlayingUI(false);
        unduckBgMusic(600);
        return;
      }

      // Smoothly duck background music to 30% over 350ms while keeping it playing continuously
      duckBgMusic();

      if (!voiceAudio.getAttribute('src')) {
        voiceAudio.src = VOICE_NOTE_SRC;
      }

      // Call play() directly inside the user click/touch event
      const playPromise = voiceAudio.play();
      setPlayingUI(true);

      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          setPlayingUI(false);
          unduckBgMusic(600);
        });
      }
    }

    function bindHtmlVoiceEvents() {
      if (!voiceAudio) return;

      voiceAudio.addEventListener('loadedmetadata', () => {
        const dur = getVoiceDuration();
        setVoiceProgressVisual(0, voiceAudio.currentTime || 0, dur);
      });

      voiceAudio.addEventListener('play', () => {
        setPlayingUI(true);
        duckBgMusic();
      });

      voiceAudio.addEventListener('pause', () => {
        if (!voiceAudio.ended) {
          setPlayingUI(false);
          unduckBgMusic(600);
        }
      });

      voiceAudio.addEventListener('timeupdate', () => {
        if (isDragging) return;
        const dur = getVoiceDuration();
        const cur = Number.isFinite(voiceAudio.currentTime) ? voiceAudio.currentTime : 0;
        setVoiceProgressVisual(dur > 0 ? cur / dur : 0, cur, dur);
      });

      voiceAudio.addEventListener('ended', () => {
        setPlayingUI(false);
        setVoiceProgressVisual(0, 0, getVoiceDuration());
        voiceAudio.currentTime = 0;
        unduckBgMusic(600);
      });

      voiceAudio.addEventListener('error', () => {
        if (isVoicePlaying) {
          setPlayingUI(false);
          unduckBgMusic(600);
        }
      });
    }

    if (voiceAudio) {
      bindHtmlVoiceEvents();
    }

    // Update iOS duration display as soon as preloader decodes surprise.mp3
    const initialMgr = getAudioMgr();
    if (initialMgr && typeof initialMgr.on === 'function') {
      initialMgr.on('voicemetadata', ({ duration }) => {
        if (!isDragging && !isVoicePlaying && duration > 0) {
          setVoiceProgressVisual(0, voiceOffset, duration);
        }
      });
    }

    // Play/Pause triggers (both medallion button and gold pill label)
    btnVoicePlay.addEventListener('click', toggleVoicePlayback);
    if (pillLabel) {
      pillLabel.addEventListener('click', toggleVoicePlayback);
    }

    // Seekable Progress Bar (Click, Touch Drag & Keyboard)
    if (progressTrack) {
      const getRatio = (clientX) => {
        const rect = progressTrack.getBoundingClientRect();
        return rect.width > 0 ? clamp((clientX - rect.left) / rect.width, 0, 1) : 0;
      };

      progressTrack.addEventListener('pointerdown', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        const dur = getVoiceDuration();
        if (dur <= 0) return;

        isDragging = true;
        progressTrack.classList.add('is-dragging');
        if (progressTrack.setPointerCapture) {
          try {
            progressTrack.setPointerCapture(e.pointerId);
          } catch (_) {}
        }
        dragRatio = getRatio(e.clientX);
        setVoiceProgressVisual(dragRatio, dragRatio * dur, dur);
      });

      progressTrack.addEventListener('pointermove', (e) => {
        if (!isDragging) return;
        const dur = getVoiceDuration();
        dragRatio = getRatio(e.clientX);
        setVoiceProgressVisual(dragRatio, dragRatio * dur, dur);
      });

      const finishVoiceSeek = (e) => {
        if (!isDragging) return;
        isDragging = false;
        progressTrack.classList.remove('is-dragging');
        if (progressTrack.releasePointerCapture && e && e.pointerId !== undefined) {
          try {
            progressTrack.releasePointerCapture(e.pointerId);
          } catch (_) {}
        }
        const dur = getVoiceDuration();
        if (dur > 0) {
          seekVoiceTo(dragRatio * dur);
        }
      };

      progressTrack.addEventListener('pointerup', finishVoiceSeek);
      progressTrack.addEventListener('pointercancel', finishVoiceSeek);

      progressTrack.addEventListener('keydown', (e) => {
        const dur = getVoiceDuration();
        if (dur <= 0) return;
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          seekVoiceTo(getVoiceCurrentTime() + 5);
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          seekVoiceTo(getVoiceCurrentTime() - 5);
        }
      });
    }

    setVoiceProgressVisual(0, 0, getVoiceDuration());
  }

  /* ========================================================================
     Section 4: Final Closing Memory Card (#section-closing)
     - Realistic physical "Drop Onto the Card" photo scroll animation
       triggered once via IntersectionObserver (threshold: 0.18)
     - Interactive minimalist dark-frosted lightbox on tapping either photo
     ======================================================================== */

  function initClosingSection() {
    const closingSection = document.getElementById('section-closing');
    const photoButtons = Array.from(document.querySelectorAll('#section-closing .memory-photo-frame'));
    const lightbox = document.getElementById('photoLightbox');
    const lightboxImg = document.getElementById('photoLightboxImg');
    const lightboxClose = document.getElementById('photoLightboxClose');

    /* 1. Physical Drop-Onto-Card Reveal via IntersectionObserver */
    if (closingSection) {
      const prefersReduced =
        window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      if (prefersReduced || typeof IntersectionObserver === 'undefined') {
        closingSection.classList.add('is-landed');
      } else {
        const dropObserver = new IntersectionObserver(
          (entries) => {
            entries.forEach((entry) => {
              if (entry.isIntersecting) {
                closingSection.classList.add('is-landed');
                dropObserver.unobserve(closingSection);
              }
            });
          },
          {
            threshold: 0.18,
          }
        );
        dropObserver.observe(closingSection);
      }
    }

    /* 2. Minimalist Dark-Frosted Lightbox Modal */
    if (!lightbox || !lightboxImg || photoButtons.length === 0) return;

    let lastTriggerEl = null;

    function openLightbox(src, alt, triggerEl) {
      if (!src) return;
      lastTriggerEl = triggerEl || null;
      lightboxImg.src = src;
      lightboxImg.alt = alt || '';
      lightbox.classList.add('is-open');
      lightbox.setAttribute('aria-hidden', 'false');
      if (lightboxClose) {
        lightboxClose.focus();
      }
    }

    function closeLightbox() {
      if (!lightbox.classList.contains('is-open')) return;
      lightbox.classList.remove('is-open');
      lightbox.setAttribute('aria-hidden', 'true');
      if (lastTriggerEl && typeof lastTriggerEl.focus === 'function') {
        lastTriggerEl.focus();
      }
      lastTriggerEl = null;
    }

    photoButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const src = btn.getAttribute('data-lightbox-src');
        const alt = btn.getAttribute('data-lightbox-alt');
        openLightbox(src, alt, btn);
      });
    });

    if (lightboxClose) {
      lightboxClose.addEventListener('click', (e) => {
        e.stopPropagation();
        closeLightbox();
      });
    }

    // Tap anywhere inside the lightbox overlay to dismiss smoothly
    lightbox.addEventListener('click', closeLightbox);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && lightbox.classList.contains('is-open')) {
        closeLightbox();
      }
    });
  }

  /* ========================================================================
     Smooth GPU Scroll-Reveal (IntersectionObserver for Sections 2, 3 & 4)
     ======================================================================== */

  function initScrollReveal() {
    const targets = Array.from(document.querySelectorAll('.reveal-on-scroll'));
    if (targets.length === 0) return;

    const prefersReduced =
      window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (prefersReduced || typeof IntersectionObserver === 'undefined') {
      targets.forEach((el) => el.classList.add('is-in-view'));
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-in-view');
            observer.unobserve(entry.target);
          }
        });
      },
      {
        threshold: 0.14,
        rootMargin: '0px 0px -36px 0px',
      }
    );

    targets.forEach((el) => observer.observe(el));
  }

  /* ========================================================================
     Card Scroll Hints (Smooth Scroll Between Sections)
     ======================================================================== */

  function initCardScrollHints() {
    document.querySelectorAll('[data-scroll-target]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetId = btn.getAttribute('data-scroll-target');
        const targetEl = targetId ? document.getElementById(targetId) : null;
        if (targetEl) {
          targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    });
  }

  /* ========================================================================
     Full-Screen Real 100% Asset Preloader (#site-preloader)
     - #1 Priority: buffers #coverVideo (assets/video/open.mp4) FIRST via
       coverVideo.load() and waits for canplaythrough / readyState >= 3
       (12s generous timeout, NEVER assigns a blob: URL)
     - Decodes all 10 images into memory via new Image() + img.decode()
     - Preloads Layla Ruqaa font via document.fonts.load() + document.fonts.ready
     - Fetches song1.mp3 & surprise.mp3 (and pre-decodes on iOS shared AudioContext)
     - Smoothly fills the golden SVG heart from bottom to top (0% -> 100%)
     ======================================================================== */

  function initSitePreloader(audioManager) {
    const preloaderEl = document.getElementById('site-preloader');
    const heartRect = document.getElementById('preloaderHeartRect');
    const percentEl = document.getElementById('preloaderPercent');

    if (!preloaderEl) {
      document.documentElement.classList.remove('is-preloader-active');
      document.body.classList.remove('is-preloader-active');
      return;
    }

    const HEART_BOTTOM_Y = 86;
    const HEART_TOP_Y = 14;
    const VIDEO_PRELOAD_TIMEOUT_MS = 12000;
    const GLOBAL_TIMEOUT_MS = 18000;
    const PER_ASSET_TIMEOUT_MS = 12000;

    // Weighted progress map summing cleanly to 100 (video:open is #1 priority)
    const taskWeights = new Map();
    const taskProgress = new Map();

    taskWeights.set('video:open', 30);
    taskProgress.set('video:open', 0);

    PRELOAD_IMAGES.forEach((src) => {
      taskWeights.set(`img:${src}`, 2);
      taskProgress.set(`img:${src}`, 0);
    });
    taskWeights.set('fonts', 6);
    taskProgress.set('fonts', 0);

    taskWeights.set('audio:surprise', 8);
    taskProgress.set('audio:surprise', 0);

    taskWeights.set('audio:song1', 36);
    taskProgress.set('audio:song1', 0);

    let totalWeight = 0;
    taskWeights.forEach((w) => {
      totalWeight += w;
    });

    let realPct = 0;
    let tricklePct = 0;
    let displayedPct = 0;
    let allWorkDone = false;
    let hasStartedFadeOut = false;
    let rafId = null;

    function updateTaskProgress(key, fraction) {
      const clamped = clamp(fraction, 0, 1);
      const prev = taskProgress.get(key) || 0;
      if (clamped <= prev) return;
      taskProgress.set(key, clamped);

      let weightedSum = 0;
      taskWeights.forEach((w, k) => {
        weightedSum += w * (taskProgress.get(k) || 0);
      });
      realPct = clamp((weightedSum / totalWeight) * 100, 0, 100);
    }

    function renderHeartFill(pct) {
      const safePct = clamp(pct, 0, 100);
      if (heartRect) {
        const y = HEART_BOTTOM_Y - (safePct / 100) * (HEART_BOTTOM_Y - HEART_TOP_Y);
        heartRect.setAttribute('y', y.toFixed(2));
      }
      if (percentEl) {
        percentEl.textContent = `${Math.round(safePct)}%`;
      }
    }

    function revealSiteFromPreloader() {
      if (hasStartedFadeOut) return;
      hasStartedFadeOut = true;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }

      renderHeartFill(100);

      // Pause 350ms so the completely filled golden heart is clearly admired
      window.setTimeout(() => {
        preloaderEl.classList.add('is-fading');
        window.setTimeout(() => {
          preloaderEl.classList.add('is-done');
          preloaderEl.setAttribute('aria-hidden', 'true');
          document.documentElement.classList.remove('is-preloader-active');
          document.body.classList.remove('is-preloader-active');
        }, 620);
      }, 350);
    }

    function tickAnimation() {
      // Smooth trickle up to 92% while fetch() tasks are in flight (handles missing Content-Length on GitHub Pages)
      if (!allWorkDone) {
        tricklePct += (92 - tricklePct) * 0.015;
        if (realPct > tricklePct) {
          tricklePct = realPct;
        }
      }

      const effectiveTarget = allWorkDone ? 100 : Math.min(92, Math.max(realPct, tricklePct));
      const diff = effectiveTarget - displayedPct;

      if (diff > 0.05) {
        const step = allWorkDone ? Math.max(0.85, diff * 0.16) : Math.max(0.18, diff * 0.12);
        displayedPct = Math.min(effectiveTarget, displayedPct + step);
      } else if (allWorkDone && effectiveTarget >= 99.9) {
        displayedPct = 100;
      }

      renderHeartFill(displayedPct);

      if (allWorkDone && displayedPct >= 99.8) {
        revealSiteFromPreloader();
        return;
      }

      rafId = requestAnimationFrame(tickAnimation);
    }

    rafId = requestAnimationFrame(tickAnimation);

    /* Asset Loader Helpers */
    function preloadDecodedImage(src) {
      const key = `img:${src}`;
      return new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          updateTaskProgress(key, 1);
          resolve();
        };

        const timer = window.setTimeout(done, PER_ASSET_TIMEOUT_MS);
        const img = new Image();
        img.decoding = 'async';
        img.onload = () => {
          if (typeof img.decode === 'function') {
            img.decode().then(done).catch(done);
          } else {
            done();
          }
        };
        img.onerror = done;
        img.src = src;
      });
    }

    async function fetchArrayBufferWithProgress(url, key, keepBuffer = false) {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = window.setTimeout(() => {
        if (controller) {
          try {
            controller.abort();
          } catch (_) {}
        }
      }, PER_ASSET_TIMEOUT_MS);

      try {
        const response = await fetch(url, {
          signal: controller ? controller.signal : undefined,
          cache: 'force-cache',
        });

        if (!response.ok) {
          throw new Error('Asset fetch failed');
        }

        const totalBytes = Number(response.headers.get('content-length')) || 0;

        if (response.body && typeof response.body.getReader === 'function' && totalBytes > 0) {
          const reader = response.body.getReader();
          const chunks = keepBuffer ? [] : null;
          let receivedBytes = 0;

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              if (chunks) chunks.push(value);
              receivedBytes += value.byteLength;
              updateTaskProgress(key, Math.min(0.98, receivedBytes / totalBytes));
            }
          }

          window.clearTimeout(timer);
          updateTaskProgress(key, 1);

          if (!chunks) return null;
          const merged = new Uint8Array(receivedBytes);
          let offset = 0;
          chunks.forEach((chunk) => {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          });
          return merged.buffer;
        }

        const buf = await response.arrayBuffer();
        window.clearTimeout(timer);
        updateTaskProgress(key, 1);
        return keepBuffer ? buf : null;
      } catch (_) {
        window.clearTimeout(timer);
        updateTaskProgress(key, 1);
        return null;
      }
    }

    function preloadFonts() {
      if (!document.fonts) {
        updateTaskProgress('fonts', 1);
        return Promise.resolve();
      }
      const fontTasks = [];
      if (typeof document.fonts.load === 'function') {
        fontTasks.push(
          document.fonts.load('16px "Layla Ruqaa"').catch(() => {})
        );
      }
      if (document.fonts.ready) {
        fontTasks.push(document.fonts.ready.catch(() => {}));
      }
      if (fontTasks.length === 0) {
        updateTaskProgress('fonts', 1);
        return Promise.resolve();
      }
      return Promise.race([
        Promise.all(fontTasks),
        new Promise((resolve) => window.setTimeout(resolve, 4500)),
      ]).then(() => {
        updateTaskProgress('fonts', 1);
      });
    }

    function preloadCoverVideo() {
      const coverVideo = document.getElementById('coverVideo');
      if (!coverVideo) {
        updateTaskProgress('video:open', 1);
        return Promise.resolve();
      }

      // Keep real relative URL 'assets/video/open.mp4' (NEVER assign a blob: URL)
      coverVideo.muted = true;
      coverVideo.defaultMuted = true;
      coverVideo.playsInline = true;
      coverVideo.setAttribute('playsinline', '');
      coverVideo.setAttribute('webkit-playsinline', '');
      coverVideo.preload = 'auto';

      if (coverVideo.readyState >= 3) {
        updateTaskProgress('video:open', 1);
        return Promise.resolve();
      }

      return new Promise((resolve) => {
        let settled = false;

        const cleanup = () => {
          window.clearTimeout(timer);
          coverVideo.removeEventListener('canplaythrough', onReady);
          coverVideo.removeEventListener('canplay', onCanPlay);
          coverVideo.removeEventListener('loadeddata', onLoadedData);
          coverVideo.removeEventListener('loadedmetadata', onLoadedMeta);
          coverVideo.removeEventListener('progress', onProgress);
          coverVideo.removeEventListener('error', onDone);
        };

        const onDone = () => {
          if (settled) return;
          settled = true;
          cleanup();
          updateTaskProgress('video:open', 1);
          resolve();
        };

        const onReady = () => {
          onDone();
        };

        const onCanPlay = () => {
          updateTaskProgress('video:open', 0.9);
          if (coverVideo.readyState >= 3) {
            onDone();
          }
        };

        const onLoadedData = () => {
          updateTaskProgress('video:open', 0.65);
          if (coverVideo.readyState >= 3) {
            onDone();
          }
        };

        const onLoadedMeta = () => {
          updateTaskProgress('video:open', 0.35);
          if (coverVideo.readyState >= 3) {
            onDone();
          }
        };

        const onProgress = () => {
          try {
            if (coverVideo.readyState >= 3) {
              onDone();
              return;
            }
            const dur = coverVideo.duration;
            if (Number.isFinite(dur) && dur > 0 && coverVideo.buffered && coverVideo.buffered.length > 0) {
              const bufferedEnd = coverVideo.buffered.end(coverVideo.buffered.length - 1);
              updateTaskProgress('video:open', clamp(bufferedEnd / dur, 0, 0.96));
            }
          } catch (_) {}
        };

        const timer = window.setTimeout(onDone, VIDEO_PRELOAD_TIMEOUT_MS);

        coverVideo.addEventListener('canplaythrough', onReady);
        coverVideo.addEventListener('canplay', onCanPlay);
        coverVideo.addEventListener('loadeddata', onLoadedData);
        coverVideo.addEventListener('loadedmetadata', onLoadedMeta);
        coverVideo.addEventListener('progress', onProgress);
        coverVideo.addEventListener('error', onDone);

        // Prioritize buffering #coverVideo immediately
        try {
          coverVideo.load();
        } catch (_) {
          onDone();
        }
      });
    }

    async function preloadVoiceNote() {
      const needWebAudio = Boolean(
        audioManager && typeof audioManager.shouldUseWebAudio === 'function' && audioManager.shouldUseWebAudio()
      );
      // Warm HTTP cache on Android/Desktop; keep ArrayBuffer + pre-decode on shared AudioContext on iOS
      const arrayBuffer = await fetchArrayBufferWithProgress(VOICE_NOTE_SRC, 'audio:surprise', needWebAudio);
      if (needWebAudio && arrayBuffer && typeof audioManager.setCachedVoiceArrayBuffer === 'function') {
        await Promise.race([
          audioManager.setCachedVoiceArrayBuffer(arrayBuffer),
          new Promise((resolve) => window.setTimeout(resolve, 3500)),
        ]);
      }
    }

    async function preloadFirstSong() {
      if (!PLAYLIST[0] || !PLAYLIST[0].src) {
        updateTaskProgress('audio:song1', 1);
        return;
      }
      const needWebAudio = Boolean(
        audioManager && typeof audioManager.shouldUseWebAudio === 'function' && audioManager.shouldUseWebAudio()
      );
      // Warm HTTP cache on Android/Desktop; keep ArrayBuffer + pre-decode on shared AudioContext on iOS
      const arrayBuffer = await fetchArrayBufferWithProgress(PLAYLIST[0].src, 'audio:song1', needWebAudio);
      if (needWebAudio && arrayBuffer && typeof audioManager.setCachedTrackArrayBuffer === 'function') {
        await Promise.race([
          audioManager.setCachedTrackArrayBuffer(0, arrayBuffer),
          new Promise((resolve) => window.setTimeout(resolve, 4000)),
        ]);
      }
    }

    // Safe global 18s failsafe so preloader can never hang on a dropped connection
    const globalFailsafe = window.setTimeout(() => {
      realPct = 100;
      allWorkDone = true;
    }, GLOBAL_TIMEOUT_MS);

    // #1 Priority: start buffering #coverVideo FIRST before heavier audio downloads
    const videoReadyPromise = preloadCoverVideo();
    const headStartPromise = Promise.race([
      videoReadyPromise,
      new Promise((resolve) => window.setTimeout(resolve, 2000)),
    ]);

    const otherTasksPromise = headStartPromise.then(() =>
      Promise.all([
        ...PRELOAD_IMAGES.map(preloadDecodedImage),
        preloadFonts(),
        preloadVoiceNote(),
        preloadFirstSong(),
      ])
    );

    Promise.all([videoReadyPromise, otherTasksPromise]).then(() => {
      window.clearTimeout(globalFailsafe);
      realPct = 100;
      allWorkDone = true;
    });
  }

  /* ========================================================================
     Bootstrap
     ======================================================================== */

  document.addEventListener('DOMContentLoaded', () => {
    const audioManager = new AudioManager(PLAYLIST, { volume: 1.0 });

    // Expose cleanly for sections (cover reveal, voice note, etc.)
    window.audioManager = audioManager;
    window.GannaGift = {
      PLAYLIST,
      VOICE_NOTE_SRC,
      audioManager,
    };

    // Unlock shared iOS AudioContext synchronously on first valid user gesture (never pointermove)
    const unlockOnce = () => {
      audioManager.unlockAudioContext();
      window.removeEventListener('pointerdown', unlockOnce);
      window.removeEventListener('touchstart', unlockOnce);
      window.removeEventListener('click', unlockOnce);
    };
    window.addEventListener('pointerdown', unlockOnce, { passive: true });
    window.addEventListener('touchstart', unlockOnce, { passive: true });
    window.addEventListener('click', unlockOnce, { passive: true });

    initMediaPlayer(audioManager);
    initSeamlessSatinBackground();
    initAmbientBokeh();
    initLetterSection();
    initCakeSection();
    initVoiceNoteSection(audioManager);
    initClosingSection();
    initScrollReveal();
    initCardScrollHints();

    const coverController = initOpeningCover(audioManager);
    if (coverController) {
      window.GannaGift.openCover = coverController.open;
    }

    initSitePreloader(audioManager);
  });
})();
