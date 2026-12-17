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
     - Smooth volume fade-in (startWithFadeIn)
     - Play / Pause / Next / Prev / Seek / Auto-advance
     - duckForVoiceNote() & unduckAfterVoiceNote() smooth audio ducking
       (rAF volume animation on Android/Desktop; Web Audio GainNode on iOS)
     - Graceful missing-file handling without console errors
     ======================================================================== */

  class AudioManager {
    constructor(playlist = [], options = {}) {
      this.playlist = Array.isArray(playlist) ? playlist.slice() : [];
      this.targetVolume = typeof options.volume === 'number' ? clamp(options.volume, 0, 1) : 1.0;
      this.duckVolume = 0.18;
      this.currentIndex = 0;
      this.isPlaying = false;
      this.isDucked = false;

      this._preDuckVolume = this.targetVolume;
      this._fadeFrameId = null;
      this._listeners = new Map();
      this._unavailable = new Set();
      this._durations = new Map();
      this._preloadedSrcs = new Map();
      this._hasLoadedSrc = false;

      // Cross-platform volume control (Web Audio GainNode used when audio.volume is read-only on iOS Safari)
      this._audioCtx = null;
      this._mediaSource = null;
      this._gainNode = null;
      this._volumeWritable = null;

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
        this._emit('timeupdate', {
          currentTime: this.getCurrentTime(),
          duration: this.getDuration(),
        });
      });

      this.audio.addEventListener('play', () => {
        this.isPlaying = true;
        this._emit('statechange', { isPlaying: true, index: this.currentIndex });
      });

      this.audio.addEventListener('pause', () => {
        this.isPlaying = false;
        this._emit('statechange', { isPlaying: false, index: this.currentIndex });
      });

      this.audio.addEventListener('ended', () => {
        this.isPlaying = false;
        this._emit('ended', { index: this.currentIndex });
        // Auto-advance to the next track smoothly
        if (this.playlist.length > 1) {
          this.next({ autoplay: true, fromAutoAdvance: true });
        } else if (this.playlist.length === 1) {
          this.seekTo(0);
          this._emit('statechange', { isPlaying: false, index: this.currentIndex });
        }
      });

      this.audio.addEventListener('error', () => {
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

    /**
     * For iOS Safari (where HTMLAudioElement.volume is read-only), route this.audio
     * through AudioContext + MediaElementAudioSourceNode + GainNode on user gesture.
     */
    _ensureWebAudioGraph() {
      if (this._isAudioVolumeWritable()) return false;

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return false;

      try {
        if (!this._audioCtx) {
          this._audioCtx = new AudioCtx();
          this._mediaSource = this._audioCtx.createMediaElementSource(this.audio);
          this._gainNode = this._audioCtx.createGain();
          this._gainNode.gain.value = 1.0;
          this._mediaSource.connect(this._gainNode);
          this._gainNode.connect(this._audioCtx.destination);
        }

        if (this._audioCtx.state === 'suspended') {
          const resumePromise = this._audioCtx.resume();
          if (resumePromise && typeof resumePromise.catch === 'function') {
            resumePromise.catch(() => {});
          }
        }
        return true;
      } catch (_) {
        // Safe fallback if Web Audio is unavailable or blocked
        this._gainNode = null;
        return false;
      }
    }

    _getCurrentLevel() {
      if (this._gainNode && this._audioCtx) {
        return clamp(this._gainNode.gain.value, 0, 1);
      }
      return clamp(this.audio.volume, 0, 1);
    }

    _setImmediateLevel(level) {
      const val = clamp(level, 0, 1);
      if (this._gainNode && this._audioCtx) {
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
      if (this._gainNode && this._audioCtx) {
        try {
          const now = this._audioCtx.currentTime;
          const current = this._gainNode.gain.value;
          this._gainNode.gain.cancelScheduledValues(now);
          this._gainNode.gain.setValueAtTime(current, now);
        } catch (_) {}
      }
    }

    _fadeVolume(from, to, durationMs, onComplete) {
      this._cancelFade();
      const startVol = clamp(from, 0, 1);
      const endVol = clamp(to, 0, 1);

      // iOS Safari Web Audio GainNode smooth linear ramp
      if (this._gainNode && this._audioCtx) {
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
          window.setTimeout(onComplete, durationMs || 0);
        }
        return;
      }

      if (!durationMs || durationMs <= 0) {
        this._setImmediateLevel(endVol);
        if (typeof onComplete === 'function') onComplete();
        return;
      }

      // Android Chrome & Desktop smooth rAF volume animation
      const startTime = performance.now();
      const step = (now) => {
        const elapsed = now - startTime;
        const t = clamp(elapsed / durationMs, 0, 1);
        const eased = 1 - Math.pow(1 - t, 3);
        const nextVol = startVol + (endVol - startVol) * eased;
        try {
          this.audio.volume = clamp(nextVol, 0, 1);
        } catch (_) {
          // Ignore read-only volume environments
        }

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
      return Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : 0;
    }

    getDuration() {
      if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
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

    setPreloadedTrackSrc(index, blobUrl) {
      if (!blobUrl || index < 0 || index >= this.playlist.length) return;
      this._preloadedSrcs.set(index, blobUrl);
      if (index === this.currentIndex && !this.isPlaying && !this._hasLoadedSrc) {
        this.audio.src = blobUrl;
        this.audio.preload = 'auto';
        this._hasLoadedSrc = true;
      }
    }

    _getTrackResolvedSrc(index) {
      const track = this.playlist[index];
      if (!track || !track.src) return '';
      return this._preloadedSrcs.get(index) || track.src;
    }

    _ensureTrackSourceAttached() {
      if (this._hasLoadedSrc && this.audio.getAttribute('src')) return true;
      const src = this._getTrackResolvedSrc(this.currentIndex);
      if (!src) return false;
      this.audio.src = src;
      this._hasLoadedSrc = true;
      return true;
    }

    loadTrack(index, { autoplay = false, fadeIn = false, fadeDuration = 900 } = {}) {
      if (this.playlist.length === 0) return false;

      const safeIndex = ((index % this.playlist.length) + this.playlist.length) % this.playlist.length;
      const track = this.playlist[safeIndex];
      const resolvedSrc = this._getTrackResolvedSrc(safeIndex);
      if (!track || !resolvedSrc) {
        this._unavailable.add(safeIndex);
        this._emit('unavailable', { index: safeIndex, track });
        return false;
      }

      this._cancelFade();
      this.currentIndex = safeIndex;
      this.audio.pause();
      this.audio.src = resolvedSrc;
      this._hasLoadedSrc = true;
      this.audio.currentTime = 0;
      this.audio.load();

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
     * Attaches audio src on demand so zero music bytes download on initial page open.
     */
    async startWithFadeIn(durationMs = 1800) {
      if (this.playlist.length === 0) return false;
      if (!this._ensureTrackSourceAttached()) return false;
      this._ensureWebAudioGraph();
      this._cancelFade();

      const normalTarget = this._gainNode ? 1.0 : this.targetVolume;
      const desiredVolume = this.isDucked ? this.duckVolume : normalTarget;
      this._setImmediateLevel(0);

      try {
        await this.audio.play();
        this._fadeVolume(0, desiredVolume, durationMs);
        return true;
      } catch (_) {
        // Handle autoplay block or missing audio cleanly without throwing
        this.isPlaying = false;
        this._setImmediateLevel(desiredVolume);
        this._emit('statechange', { isPlaying: false, index: this.currentIndex });
        return false;
      }
    }

    async play({ fadeIn = false, fadeDuration = 700 } = {}) {
      if (this.playlist.length === 0) return false;
      if (!this._ensureTrackSourceAttached()) return false;
      this._ensureWebAudioGraph();

      if (fadeIn) {
        return this.startWithFadeIn(fadeDuration);
      }

      this._cancelFade();
      const normalTarget = this._gainNode ? 1.0 : this.targetVolume;
      this._setImmediateLevel(this.isDucked ? this.duckVolume : normalTarget);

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
      this._cancelFade();
      if (!fadeOut || this.audio.paused) {
        this.audio.pause();
        return;
      }

      const startVol = this._getCurrentLevel();
      const normalTarget = this._gainNode ? 1.0 : this.targetVolume;
      this._fadeVolume(startVol, 0, fadeDuration, () => {
        this.audio.pause();
        this._setImmediateLevel(this.isDucked ? this.duckVolume : normalTarget);
      });
    }

    togglePlay() {
      if (this.isPlaying) {
        this.pause({ fadeOut: false });
      } else {
        // Gentle short fade-in for a refined tactile feel
        this.startWithFadeIn(650);
      }
    }

    selectTrack(index, { autoplay = true } = {}) {
      if (index === this.currentIndex && this.audio.src) {
        if (autoplay && !this.isPlaying) {
          this.startWithFadeIn(650);
        }
        return;
      }
      this.loadTrack(index, { autoplay, fadeIn: autoplay, fadeDuration: 650 });
    }

    next({ autoplay = this.isPlaying, fromAutoAdvance = false } = {}) {
      if (this.playlist.length === 0) return;

      // Avoid infinite loop if every single audio file is missing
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

      // Standard player UX: if past 3 seconds, restart current song first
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
      try {
        this.audio.currentTime = target;
      } catch (_) {
        // Ignore if audio is not yet seekable
      }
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
     * Smoothly ducks background music to ~18% (0.18) over 350ms while keeping it
     * playing continuously underneath the voice note (never calls .pause()).
     */
    duckForVoiceNote(targetLevel = 0.18, durationMs = 350) {
      this._ensureWebAudioGraph();
      if (this.isDucked) return;

      const duckTarget = clamp(targetLevel, 0, 1);
      const current = this._getCurrentLevel();
      const fallbackNormal = this._gainNode ? 1.0 : this.targetVolume;
      this._preDuckVolume = current > duckTarget + 0.05 ? current : fallbackNormal;
      this.isDucked = true;

      if (!this.isPlaying) return;

      this._fadeVolume(current, duckTarget, durationMs);
    }

    /**
     * Smoothly fades background music back up to its normal level over 600ms
     * once the voice note ends or is paused.
     */
    unduckAfterVoiceNote(durationMs = 600) {
      if (!this.isDucked) return;
      this.isDucked = false;

      const restoreLevel = this._gainNode ? 1.0 : clamp(this._preDuckVolume || this.targetVolume, 0, 1);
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
     - Shows frame 0 cleanly (seeks to 0.05s on loadedmetadata for iOS Safari)
     - Supports horizontal pointer drag (~60px threshold) AND simple tap
     - Starts AudioManager with fade-in synchronously inside user gesture
     - Jumps open.mp4 to 0.65s so the bow unties immediately with zero lag
     - Cross-fades cleanly onto Section 1 at currentTime >= 3.85s (or ended),
       unlocks scroll, reveals bottom player dock, and dispatches 'cardOpened'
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

    const DRAG_THRESHOLD = 60;
    const TAP_MAX_MOVE = 14;
    const VIDEO_START_OFFSET = 0.65;
    const VIDEO_HANDOFF_TIME = 3.85;

    let hasTriggered = false;
    let hasFinishedReveal = false;
    let isPointerDown = false;
    let activePointerId = null;
    let startX = 0;
    let startY = 0;
    let maxMove = 0;
    let lastSparkleTime = 0;
    let videoStartTimer = null;
    let videoTotalTimer = null;
    let hasSeekedToStart = false;

    // Keep preload="metadata" on initial load so coverVideo never competes with cover.jpg or fonts
    if (coverVideo) {
      coverVideo.muted = true;
      coverVideo.playsInline = true;
    }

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
      if (window.GannaGift && window.GannaGift.audioManager) {
        if (!window.GannaGift.audioManager.isPlaying) {
          window.GannaGift.audioManager.startWithFadeIn(1800);
        }
      } else if (audioManager && !audioManager.isPlaying) {
        audioManager.startWithFadeIn(1800);
      }
    }

    function finishCoverReveal() {
      if (hasFinishedReveal) return;
      hasFinishedReveal = true;
      window.clearTimeout(videoStartTimer);
      window.clearTimeout(videoTotalTimer);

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

    function jumpToUntieStart() {
      if (!coverVideo || hasSeekedToStart || hasFinishedReveal) return;
      if (coverVideo.readyState >= 1) {
        hasSeekedToStart = true;
        try {
          if (coverVideo.currentTime < VIDEO_START_OFFSET) {
            coverVideo.currentTime = VIDEO_START_OFFSET;
          }
        } catch (_) {}
      }
    }

    function handleVideoProgress() {
      if (!coverVideo || hasFinishedReveal) return;
      if (coverVideo.currentTime > 0.15) {
        window.clearTimeout(videoStartTimer);
      }
      if (coverVideo.currentTime >= VIDEO_HANDOFF_TIME) {
        coverVideo.removeEventListener('timeupdate', handleVideoProgress);
        finishCoverReveal();
      }
    }

    function triggerOpenSequence() {
      if (hasTriggered) {
        ensureAudioStarted();
        return;
      }
      hasTriggered = true;
      isPointerDown = false;
      activePointerId = null;

      // CRITICAL FOR MOBILE AUDIO: Start fade-in synchronously inside user gesture
      ensureAudioStarted();
      window.addEventListener('pointerup', ensureAudioStarted, { once: true });
      window.addEventListener('touchend', ensureAudioStarted, { once: true, passive: true });

      coverOverlay.classList.remove('is-dragging');
      coverOverlay.classList.add('is-playing-video');

      // Warm Section 1 letter image & backdrop while open.mp4 plays so handoff has zero flash
      document.querySelectorAll('.letter-art-img, .satin-backdrop__img').forEach((img) => {
        if (img.loading === 'lazy') img.loading = 'eager';
      });

      if (!coverVideo) {
        finishCoverReveal();
        return;
      }

      const prefersReduced =
        window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (prefersReduced) {
        finishCoverReveal();
        return;
      }

      // Ensure iOS Safari inline muted playback attributes right before play()
      coverVideo.muted = true;
      coverVideo.playsInline = true;
      coverVideo.preload = 'auto';

      // Listen for seamless handoff at 3.85s (or video end as backup)
      coverVideo.addEventListener('timeupdate', handleVideoProgress);
      coverVideo.addEventListener('ended', finishCoverReveal, { once: true });
      coverVideo.addEventListener('playing', () => {
        window.clearTimeout(videoStartTimer);
        coverOverlay.classList.add('is-video-ready');
        jumpToUntieStart();
      }, { once: true });

      // Jump to 0.65s right away if metadata is already ready
      jumpToUntieStart();

      // Call play() synchronously inside user gesture for iOS Safari
      const playPromise = coverVideo.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          // Give mobile network 2.5s startup fallback rather than instantly cutting
        });
      }

      // 2.5s startup safety fallback so video has time to start on mobile networks
      videoStartTimer = window.setTimeout(() => {
        if (!hasFinishedReveal && (coverVideo.paused || coverVideo.currentTime <= 0.15)) {
          finishCoverReveal();
        }
      }, 2500);

      // Total safety cap in case playback ever stalls mid-stream
      videoTotalTimer = window.setTimeout(() => {
        finishCoverReveal();
      }, 6000);
    }

    function handlePointerDown(e) {
      if (hasTriggered) return;
      if (e.button !== undefined && e.button !== 0) return;

      isPointerDown = true;
      activePointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      maxMove = 0;

      coverOverlay.classList.add('is-dragging');
      if (e.currentTarget && e.currentTarget.setPointerCapture) {
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch (_) {}
      }
    }

    function handlePointerMove(e) {
      if (!isPointerDown || hasTriggered) return;
      if (activePointerId !== null && e.pointerId !== activePointerId) return;

      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      maxMove = Math.max(maxMove, Math.hypot(dx, dy));

      // Gentle golden sparkle trail following the finger/pointer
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
        triggerOpenSequence();
      }
    }

    function handlePointerUp(e) {
      if (hasTriggered) {
        ensureAudioStarted();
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
      if (Math.abs(dx) >= DRAG_THRESHOLD || maxMove <= TAP_MAX_MOVE) {
        triggerOpenSequence();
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
      el.addEventListener('pointerdown', handlePointerDown);
      el.addEventListener('pointermove', handlePointerMove);
      el.addEventListener('pointerup', handlePointerUp);
      el.addEventListener('pointercancel', handlePointerCancel);
      el.addEventListener('keydown', handleKeyActivate);
    });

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
     - Smoothly pauses/resumes window.GannaGift.audioManager with zero overlap
     - Graceful missing-file handling: zero console errors + gentle gold toast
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

    // Dedicated iOS-compatible Audio instance — receives preloaded Blob URL from preloader
    const voiceAudio = new Audio();
    voiceAudio.preload = 'none';

    let resolvedVoiceSrc = VOICE_NOTE_SRC;
    let isVoicePlaying = false;
    let isDragging = false;
    let dragRatio = 0;

    function setPreloadedSrc(blobUrl) {
      if (!blobUrl) return;
      resolvedVoiceSrc = blobUrl;
      if (!isVoicePlaying) {
        voiceAudio.src = blobUrl;
        voiceAudio.preload = 'auto';
      }
    }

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
      return Number.isFinite(voiceAudio.duration) && voiceAudio.duration > 0 ? voiceAudio.duration : 0;
    }

    function duckBgMusic() {
      const mgr = (window.GannaGift && window.GannaGift.audioManager) || audioManager;
      if (mgr && typeof mgr.duckForVoiceNote === 'function') {
        mgr.duckForVoiceNote(0.18, 350);
      }
    }

    function unduckBgMusic(fadeDuration = 600) {
      const mgr = (window.GannaGift && window.GannaGift.audioManager) || audioManager;
      if (mgr && typeof mgr.unduckAfterVoiceNote === 'function') {
        mgr.unduckAfterVoiceNote(fadeDuration);
      }
    }

    function toggleVoicePlayback() {
      if (isVoicePlaying) {
        voiceAudio.pause();
        setPlayingUI(false);
        unduckBgMusic(600);
        return;
      }

      // Smoothly duck background music to 18% while keeping it playing continuously
      duckBgMusic();

      if (!voiceAudio.getAttribute('src')) {
        voiceAudio.src = resolvedVoiceSrc;
      }

      // Call play() DIRECTLY inside the user click/touch event for instant iOS Safari playback
      const playPromise = voiceAudio.play();
      setPlayingUI(true);

      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          setPlayingUI(false);
          unduckBgMusic(600);
        });
      }
    }

    // Bind Voice Audio Events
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
          try {
            voiceAudio.currentTime = dragRatio * dur;
          } catch (_) {}
        }
      };

      progressTrack.addEventListener('pointerup', finishVoiceSeek);
      progressTrack.addEventListener('pointercancel', finishVoiceSeek);

      progressTrack.addEventListener('keydown', (e) => {
        const dur = getVoiceDuration();
        if (dur <= 0) return;
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          voiceAudio.currentTime = clamp(voiceAudio.currentTime + 5, 0, dur);
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          voiceAudio.currentTime = clamp(voiceAudio.currentTime - 5, 0, dur);
        }
      });
    }

    setVoiceProgressVisual(0, 0, 0);

    return {
      setPreloadedSrc,
    };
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
     - Decodes all 10 images into memory via new Image() + img.decode()
     - Fetches open.mp4, surprise.mp3 & song1.mp3 into Blob URLs with
       real-time streaming byte progress (safe fallback if fetch blocked)
     - Awaits document.fonts.ready
     - Smoothly fills the golden SVG heart from bottom to top (0% -> 100%)
     - Safe 15s global failsafe so it never hangs on a dropped connection
     ======================================================================== */

  function initSitePreloader(audioManager, voiceController) {
    const preloaderEl = document.getElementById('site-preloader');
    const heartRect = document.getElementById('preloaderHeartRect');
    const percentEl = document.getElementById('preloaderPercent');
    const coverOverlay = document.getElementById('cover-overlay');
    const coverVideo = document.getElementById('coverVideo');

    if (!preloaderEl) {
      document.documentElement.classList.remove('is-preloader-active');
      document.body.classList.remove('is-preloader-active');
      return;
    }

    const HEART_BOTTOM_Y = 86;
    const HEART_TOP_Y = 14;
    const GLOBAL_TIMEOUT_MS = 15000;
    const PER_ASSET_TIMEOUT_MS = 12000;

    // Weighted progress map summing cleanly to 100
    const taskWeights = new Map();
    const taskProgress = new Map();

    PRELOAD_IMAGES.forEach((src) => {
      taskWeights.set(`img:${src}`, 2);
      taskProgress.set(`img:${src}`, 0);
    });
    taskWeights.set('fonts', 6);
    taskProgress.set('fonts', 0);

    taskWeights.set('video:open', 18);
    taskProgress.set('video:open', 0);

    taskWeights.set('audio:surprise', 8);
    taskProgress.set('audio:surprise', 0);

    taskWeights.set('audio:song1', 48);
    taskProgress.set('audio:song1', 0);

    let totalWeight = 0;
    taskWeights.forEach((w) => {
      totalWeight += w;
    });

    let targetPct = 0;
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
      targetPct = clamp((weightedSum / totalWeight) * 100, 0, 100);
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
      const diff = targetPct - displayedPct;
      if (diff > 0.05) {
        const step = Math.max(0.45, diff * 0.14);
        displayedPct = Math.min(targetPct, displayedPct + step);
      } else if (allWorkDone && targetPct >= 99.9) {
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

    async function fetchBlobWithProgress(url, mimeType, key) {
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
          const chunks = [];
          let receivedBytes = 0;

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              chunks.push(value);
              receivedBytes += value.byteLength;
              updateTaskProgress(key, Math.min(0.98, receivedBytes / totalBytes));
            }
          }

          window.clearTimeout(timer);
          const blob = new Blob(chunks, { type: mimeType });
          updateTaskProgress(key, 1);
          return URL.createObjectURL(blob);
        }

        const rawBlob = await response.blob();
        window.clearTimeout(timer);
        const typedBlob = rawBlob.type ? rawBlob : new Blob([rawBlob], { type: mimeType });
        updateTaskProgress(key, 1);
        return URL.createObjectURL(typedBlob);
      } catch (_) {
        window.clearTimeout(timer);
        updateTaskProgress(key, 1);
        return null;
      }
    }

    function preloadFonts() {
      if (!document.fonts || !document.fonts.ready) {
        updateTaskProgress('fonts', 1);
        return Promise.resolve();
      }
      return Promise.race([
        document.fonts.ready.catch(() => {}),
        new Promise((resolve) => window.setTimeout(resolve, 4500)),
      ]).then(() => {
        updateTaskProgress('fonts', 1);
      });
    }

    async function preloadCoverVideo() {
      const blobUrl = await fetchBlobWithProgress(COVER_VIDEO_SRC, 'video/mp4', 'video:open');
      if (blobUrl && coverVideo) {
        try {
          coverVideo.src = blobUrl;
          coverVideo.preload = 'auto';
          coverVideo.load();
          coverVideo.addEventListener(
            'loadeddata',
            () => {
              if (coverOverlay) coverOverlay.classList.add('is-video-ready');
            },
            { once: true }
          );
          await Promise.race([
            new Promise((resolve) => {
              coverVideo.addEventListener('loadedmetadata', resolve, { once: true });
              coverVideo.addEventListener('error', resolve, { once: true });
            }),
            new Promise((resolve) => window.setTimeout(resolve, 900)),
          ]);
        } catch (_) {}
      }
    }

    async function preloadVoiceNote() {
      const blobUrl = await fetchBlobWithProgress(VOICE_NOTE_SRC, 'audio/mpeg', 'audio:surprise');
      if (blobUrl && voiceController && typeof voiceController.setPreloadedSrc === 'function') {
        voiceController.setPreloadedSrc(blobUrl);
      }
    }

    async function preloadFirstSong() {
      if (!PLAYLIST[0] || !PLAYLIST[0].src) {
        updateTaskProgress('audio:song1', 1);
        return;
      }
      const blobUrl = await fetchBlobWithProgress(PLAYLIST[0].src, 'audio/mpeg', 'audio:song1');
      if (blobUrl && audioManager && typeof audioManager.setPreloadedTrackSrc === 'function') {
        audioManager.setPreloadedTrackSrc(0, blobUrl);
      }
    }

    // Safe global 15s failsafe so preloader can never hang on a dropped connection
    const globalFailsafe = window.setTimeout(() => {
      targetPct = 100;
      allWorkDone = true;
    }, GLOBAL_TIMEOUT_MS);

    const allTasks = [
      ...PRELOAD_IMAGES.map(preloadDecodedImage),
      preloadFonts(),
      preloadCoverVideo(),
      preloadVoiceNote(),
      preloadFirstSong(),
    ];

    Promise.all(allTasks).then(() => {
      window.clearTimeout(globalFailsafe);
      targetPct = 100;
      allWorkDone = true;
    });
  }

  /* ========================================================================
     Bootstrap
     ======================================================================== */

  document.addEventListener('DOMContentLoaded', () => {
    const audioManager = new AudioManager(PLAYLIST, { volume: 0.85 });

    // Expose cleanly for sections (cover reveal, voice note, etc.)
    window.audioManager = audioManager;
    window.GannaGift = {
      PLAYLIST,
      VOICE_NOTE_SRC,
      audioManager,
    };

    initMediaPlayer(audioManager);
    initSeamlessSatinBackground();
    initAmbientBokeh();
    initLetterSection();
    initCakeSection();
    const voiceController = initVoiceNoteSection(audioManager);
    initClosingSection();
    initScrollReveal();
    initCardScrollHints();

    const coverController = initOpeningCover(audioManager);
    if (coverController) {
      window.GannaGift.openCover = coverController.open;
    }

    initSitePreloader(audioManager, voiceController);
  });
})();
