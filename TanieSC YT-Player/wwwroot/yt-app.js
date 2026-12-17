/* =========================================================================
   PLAYER PAGE SCRIPT (yt-app.js)
   =========================================================================

   WHAT THIS FILE IS:
     The JavaScript "brain" of the player page that runs inside WebView2.
     The C# app (MainWindow) can't play YouTube videos directly, so it
     hosts a small embedded browser (WebView2) that loads this page.
     This file does two jobs:

       1. RECEIVES COMMANDS from C# (play, pause, seek, change pitch, etc.)
          via the `window.ytp.*` API defined at the bottom.

       2. REPORTS BACK to C# (state changes, playhead position, errors,
          log messages) via `window.chrome.webview.postMessage(...)`.

   ARCHITECTURE (non-MSE mode):
     YouTube streams are split into a video-only track and an audio-only
     track. This page plays them in two elements simultaneously:
        <video>  → plays the picture (muted, since audio is separate)
        <audio>  → plays the sound through a Web Audio graph

     The Web Audio graph routes the audio through an AudioWorklet
     (pitch-shifter-worklet-edit.js) that runs the SoundTouch DSP,
     enabling independent pitch shifting while the <audio> element's
     .playbackRate handles tempo natively.

   THE MESSAGE PROTOCOL (JSON objects sent to C#):
     { type: "ready" }                         page loaded
     { type: "state",  state: {...} }          status changed
     { type: "time",   position, duration, ... } playhead moved
     { type: "error",  message }               something failed
     { type: "log",    message }               debug info
   ========================================================================= */

(function () {
    'use strict';
    // "use strict" enables modern JavaScript error-checking (catches
    // typos, silent failures, dangerous patterns). Doesn't change
    // behavior for correct code, but makes broken code fail loudly.

    // =====================================================================
    // PLAYER STATE CONSTANTS
    // =====================================================================
    // The possible states the player can be in. Think of these like a
    // traffic light — at any moment the player is in exactly ONE state.
    // Both this JS file and the C# side track the current state so they
    // can react to changes (e.g., "show spinner when buffering").
    var PLAYER_STATE = {
        IDLE: 'idle',           // nothing loaded
        LOADING: 'loading',     // resolving/starting a track
        READY: 'ready',         // loaded, waiting for play
        PLAYING: 'playing',     // actively playing
        PAUSED: 'paused',       // user paused
        BUFFERING: 'buffering', // temporary stall (network hiccup)
        SEEKING: 'seeking',     // user scrubbed the timeline
        ENDED: 'ended',         // reached the end
        ERROR: 'error'          // something failed
    };

    // =====================================================================
    // PLAYER STATE — the single source of truth
    // =====================================================================
    // This object holds ALL the mutable state the page tracks. Every
    // property here is reported to C# in snapshots (see snapshot() below).
    // Keeping it all in one place makes it easy to save/restore and
    // to serialize for messaging.
    var playerState = {
        status: PLAYER_STATE.IDLE,
        trackId: null,           // YouTube video ID of the current track
        title: '', author: '',   // display info
        duration: 0, position: 0,
        paused: true, muted: false,
        readyState: 0, networkState: 0, buffered: 0,
        tempo: 1.0,              // 1.0 = normal speed
        pitchSemitones: 0,       // -12..+12 semitones (coarse)
        pitchScale: 1.0,         // 0.5..2.0 ratio (fine)
        volume: 1.0,             // 0.0..1.0
        audioOffsetMs: 0,        // reserved (not currently used)
        errorMessage: null,
        lastChange: 0            // timestamp of last state change
    };

    // =====================================================================
    // DOM ELEMENT REFERENCES
    // =====================================================================
    // Cached references to the two media elements. Populated by init().
    // Caching avoids repeated lookups — document.getElementById is slow
    // if called thousands of times per second.
    var videoEl = null, audioEl = null;

    // Handle for the setInterval that polls playhead position.
    // Stored here so it can be cancelled on page unload.
    var timePollerId = null;

    // =====================================================================
    // WEB AUDIO GRAPH STATE
    // =====================================================================
    // These variables track the pieces of the audio-processing pipeline:
    //
    //   <audio> element → mediaSrc → pitchNode (worklet) → speakers
    //
    // If any of these is null, the audio either plays directly through
    // the element (bypassing the graph) or pitch shifting is unavailable.
    var audioCtx      = null;      // the AudioContext (the "engine")
    var mediaSrc      = null;      // wraps the <audio> element
    var pitchNode     = null;      // the AudioWorklet node (does the DSP)
    var workletReady  = false;     // true once the pitch-shifter loaded
    var workletFailed = false;     // true if we know pitch shift won't work

    // ── Voice search state ──
    var voiceRecognition = null;
    var voiceActive      = false;

    // ── Drift-recovery state (fix A) ─────────────────────────────────────
    // null when idle, or { ahead, behind, audioAhead, startedAt } while we
    // are actively pausing one element to let the other catch up.
    var _driftRecovery = null;

    // ── Audio stall state (fix B) ────────────────────────────────────────
    // setTimeout id for the grace window after an audio 'waiting' event;
    // cleared on 'playing'.  _pausedByAudioStall records whether we own the
    // current pause of the video element, so we know to undo it.
    var _audioStallTimer      = null;
    var _pausedByAudioStall   = false;

    // True from the moment a new track starts loading until video actually
    // begins playing. During this window the audio element WILL fire
    // 'waiting'/'stalled' — that's initial buffering, not a mid-playback
    // stall, and we must not pause the video (which would interrupt the
    // still-pending videoEl.play() promise).
    var _loadingNewTrack = false;

    // Stall-recovery throttle: prevents hammering C# with reconnect requests
    // if multiple 'stalled' events arrive in quick succession.
    var _stallRecoveryAt     = 0;
    var _stallRecoveryActive = false;
    var _stallRetryCount     = 0;


    // =====================================================================
    // HELPER FUNCTIONS
    // =====================================================================

    /**
     * Send a message to the C# host via WebView2's message channel.
     * The C# side (PlayerBridge.cs) subscribes to WebView2's
     * WebMessageReceived event and will dispatch this to the right
     * handler based on the "type" field.
     *
     * Wrapped in try/catch because the channel doesn't exist when the
     * page is loaded in a normal browser (for testing) — in that case
     * the message is just dropped.
     */
    function post(obj) {
        try {
            if (window.chrome && window.chrome.webview)
                window.chrome.webview.postMessage(JSON.stringify(obj));
        } catch (_) {}
    }

    /** Send a debug/info log message. Shows up in player.log on the C# side. */
    function log(m)  { post({ type: 'log',   message: m }); }

    /** Send a fatal error message. Shows up as a dialog / status message. */
    function fail(m) { post({ type: 'error', message: m }); }

    /**
     * Build a JSON-friendly copy of the current player state.
     * Called whenever the state changes and whenever C# asks for it.
     *
     * We build this rather than send playerState directly because:
     *   • playerState might contain non-serializable fields in the future.
     *   • We want to control exactly what's exposed — the workletReady
     *     and workletFailed flags, for example, are informational only
     *     and shouldn't be settable from outside.
     */
    function snapshot() {
        return {
            status: playerState.status, trackId: playerState.trackId,
            title: playerState.title, author: playerState.author,
            duration: playerState.duration, position: playerState.position,
            paused: playerState.paused, muted: playerState.muted,
            readyState: playerState.readyState, networkState: playerState.networkState,
            buffered: playerState.buffered, tempo: playerState.tempo,
            pitchSemitones: playerState.pitchSemitones,
            pitchScale: playerState.pitchScale,
            volume: playerState.volume, audioOffsetMs: playerState.audioOffsetMs,
            workletReady:  workletReady,
            workletFailed: workletFailed,
            errorMessage: playerState.errorMessage, lastChange: playerState.lastChange
        };
    }

    /**
     * Change the player's state and notify the C# host.
     *
     * @param next  the new state (from PLAYER_STATE constants)
     * @param extra optional object of additional properties to set
     *              on playerState at the same time (e.g., { paused: true })
     *
     * Optimization: if the state is already `next` and no extra
     * properties were provided, do nothing — avoids spamming C# with
     * duplicate messages.
     */
    function setState(next, extra) {
        if (playerState.status === next && !extra) return;
        playerState.status = next;
        playerState.lastChange = performance.now();
        if (extra) for (var k in extra)
            if (Object.prototype.hasOwnProperty.call(extra, k))
                playerState[k] = extra[k];
        post({ type: 'state', state: snapshot() });
    }

    /** Show or hide the "nothing playing" splash screen. */
    function setPlaceholderVisible(v) {
        var el = document.getElementById('placeholder');
        if (el) v ? el.classList.remove('hidden') : el.classList.add('hidden');
    }

    /** Update the bottom-of-screen title/subtitle overlay. */
    function setHud(title, sub) {
        var t = document.getElementById('title');
        var s = document.getElementById('sub');
        if (t) t.textContent = title || '';
        if (s) s.textContent = sub   || '';
    }

    /**
     * Show a small popup notification that fades in for a few seconds.
     * Creates the element lazily if it doesn't exist in the HTML yet.
     * Reusing a single element means overlapping toast calls just
     * replace the message rather than stacking.
     */
    var toastEl = null, toastTimer = 0;
    function toast(msg, ms) {
        ms = ms || 2600;
        if (!toastEl) {
            toastEl = document.getElementById('toast') || document.createElement('div');
            if (!toastEl.id) toastEl.id = 'toast';
            if (!toastEl.parentNode) document.body.appendChild(toastEl);
        }
        toastEl.textContent = msg;
        toastEl.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { toastEl.classList.remove('show'); }, ms);
    }

    // =====================================================================
    // GRAPH LATENCY (fix C)
    // =====================================================================
    function getGraphLatency() {
    if (!workletReady || !audioCtx) return 0.0;
    var ctx = (audioCtx.baseLatency   || 0)
            + (audioCtx.outputLatency || 0);
    var st  = 0.246;   // SoundTouch pipeline (0.121) + ring pre-roll (0.125)
    return ctx + st;
    }

    // The audio you HEAR is delayed relative to audioEl.currentTime by:
    //   • audioCtx.baseLatency      — the browser's minimum scheduling buffer
    //   • audioCtx.outputLatency    — the device / driver buffer
    //   • the SoundTouch pipeline   — one sequence window (~121 ms @ 48 kHz)
    // Hard-coding 0.15 s was close but not close enough: on many machines
    // the true value is 0.18–0.25 s, so `perceived` was systematically over-
    // estimated and the drift corrector never settled.  Compute it instead.
    //function getGraphLatency() {
    //    if (!workletReady || !audioCtx) return 0.0;
    //    var ctx = (audioCtx.baseLatency   || 0)
    //            + (audioCtx.outputLatency || 0);
    //    var st  = 0.121;
    //    return ctx + st;
    //}

    // Seconds of data buffered AHEAD of the element's current playhead.
    // Returns 0 when currentTime is outside every buffered range (just after
    // a seek, or playback has passed the buffer).
    function bufferedSecondsAhead(el) {
        try {
            var b = el.buffered, t = el.currentTime;
            for (var i = 0; i < b.length; i++) {
                var start = b.start(i), end = b.end(i);
                if (t >= start && t <= end) return end - t;
            }
        } catch (_) {}
        return 0;
    }

    // =====================================================================
    // DRIFT RECOVERY (fix A)
    // =====================================================================
    // When two independent media elements drift apart by more than ~2 s the
    // old code did `audioEl.currentTime = …`, which flushes the network
    // buffer and forces a fresh CDN fetch — that is exactly what produced
    // the multi-second silence.  Instead we PAUSE whichever element is ahead
    // and let the other catch up at 1× speed.  The one exception is a 10 s
    // safety timeout (audio permanently wedged); only then do we allow a
    // seek as a last resort.
    function beginDriftRecovery(drift) {
        if (_driftRecovery) return;

        var audioAhead = drift > 0;
        var ahead      = audioAhead ? audioEl  : videoEl;
        var behind     = audioAhead ? videoEl  : audioEl;

        _driftRecovery = {
            ahead:      ahead,
            behind:     behind,
            audioAhead: audioAhead,
            startedAt:  performance.now()
        };

        log('drift recovery START: ' + (audioAhead ? 'audio' : 'video') +
            ' ahead by ' + Math.abs(drift).toFixed(2) + 's — pausing ' +
            (audioAhead ? 'audio' : 'video'));

        try { ahead.pause(); } catch (_) {}
        setState(PLAYER_STATE.BUFFERING);
    }

    function updateDriftRecovery() {
        var rec     = _driftRecovery;
        var elapsed = performance.now() - rec.startedAt;

        // Safety valve: 10 s is an eternity in audio terms; if we're still
        // recovering after that, the lagging element is wedged.  Fall back
        // to the seek we were trying to avoid.
        if (elapsed > 10_000) {
            log('drift recovery TIMEOUT after ' + (elapsed / 1000).toFixed(1) +
                's — falling back to seek');
            try { audioEl.currentTime = videoEl.currentTime + getGraphLatency(); } catch (_) {}
            try { audioEl.playbackRate = playerState.tempo; } catch (_) {}
            try { rec.ahead.play(); } catch (_) {}
            _driftRecovery = null;
            setState(PLAYER_STATE.PLAYING);
            return;
        }

        var gap       = Math.abs(rec.ahead.currentTime - rec.behind.currentTime);
        var bufAhead  = bufferedSecondsAhead(rec.behind);

        // Three conditions to resume:
        //   1. lagging element has caught up to <150 ms
        //   2. lagging element has ≥0.75 s of buffer ahead (won't re-stall)
        //   3. paused element has enough data to resume smoothly
        if (gap > 0.15)                                     return;
        if (rec.behind.readyState < 3 || bufAhead < 0.75)   return;
        if (rec.ahead.readyState  < 3)                      return;

        log('drift recovery DONE in ' + (elapsed / 1000).toFixed(2) +
            's (final gap ' + (gap * 1000).toFixed(0) + 'ms)');

        _driftRecovery = null;
        setState(PLAYER_STATE.PLAYING);
        try { rec.ahead.play(); } catch (_) {}
    }


    // =====================================================================
    // WEB AUDIO GRAPH SETUP
    // =====================================================================
    // This is what enables pitch shifting. The <audio> element alone can
    // only change tempo (via playbackRate, with preservesPitch = true).
    // To shift pitch independently, we route the element's output through
    // a Web Audio graph containing an AudioWorklet that runs SoundTouch.
    //
    // THE FLOW:
    //     <audio> ──► MediaElementSource ──► pitchNode ──► destination
    //                                         (worklet)
    //
    // FAILURE MODES (all handled):
    //   • Web Audio not available (old browser)
    //   • AudioWorklet not available (insecure origin or old browser)
    //   • Worklet file fails to load (404 or JS error)
    //   • Worklet init fails (bad processor code)
    //
    // In any failure case, we set workletFailed = true and let the
    // <audio> element play directly (audio works, pitch shift is disabled).
    // The user sees a message but can still enjoy the player.
    function setupAudioGraph() {
        if (!audioEl) return;

        // Keep tempo working even if Web Audio never comes up.
        // "preservesPitch" tells the <audio> element to time-stretch
        // when playbackRate ≠ 1, rather than pitching up/down like a tape.
        audioEl.preservesPitch = true;

        // ---- Create the AudioContext ----
        // The "context" is the audio engine — think of it as the mixing
        // board that connects sources to speakers. Only one is needed
        // per page.
        try {
            audioCtx = new (window.AudioContext || window.webkitAudioContext)();
            log('AudioContext created, state=' + audioCtx.state);
        } catch (e) {
            log('Web Audio unavailable: ' + e.message);
            audioCtx = null;
            workletFailed = true;    // no graph ⇒ no pitch shift
            post({ type: 'state', state: snapshot() });
            return;                  // <audio> stays in the direct-playback path
        }

        // Try an immediate resume – harmless if it fails. Browsers start
        // AudioContexts in "suspended" state until a user gesture (or a
        // launch flag, which our WebView2 sets). If already running, no-op.
        audioCtx.resume().catch(function () {});

        // ---- Check if AudioWorklet is available ----
        // AudioWorklet requires a "secure context" (https or 127.0.0.1).
        // Our page is served from http://127.0.0.1 via the proxy, so it
        // IS secure. But some edge cases exist (older Chromium, insecure
        // iframe), so we check.
        if (!audioCtx.audioWorklet) {
            workletFailed = true;
            log('AudioWorklet unavailable — tempo only, pitch shift disabled');
            post({ type: 'state', state: snapshot() });
            return;
        }

        // ---- Load the pitch-shifter worklet ----
        // addModule() fetches the worklet JS file and registers the
        // processor named 'pitch-shifter'. The .then() runs when it's ready,
        // .catch() runs if loading failed.
        audioCtx.audioWorklet
            .addModule('/pitch-shifter-worklet-edit.js')
            .then(function () {
                // The processor is registered. Create a node instance
                // that uses it. Every AudioWorkletNode instance runs its
                // own copy of the processor.
                pitchNode = new AudioWorkletNode(audioCtx, 'pitch-shifter', {
                    numberOfInputs:  1,
                    numberOfOutputs: 1,
                    outputChannelCount: [2]   // stereo output
                });
                // Default pitch = 1.0 (no shift)
                pitchNode.parameters.get('pitch').value = 1.0;

                // ---- Capture the <audio> element into the graph ----
                // This is a ONE-WAY operation: once an element is captured
                // with createMediaElementSource, its output goes through
                // the graph forever. If we do this before the worklet is
                // ready, and the worklet fails, audio goes silent. That's
                // why we only call this inside the success path.
                mediaSrc = audioCtx.createMediaElementSource(audioEl);
                mediaSrc.connect(pitchNode);
                pitchNode.connect(audioCtx.destination);

                workletReady = true;
                applyPitch();   // apply whatever pitch value is stored

                log('pitch-shifter ready, ctx=' + audioCtx.state);
                post({ type: 'state', state: snapshot() });

                // Resume again in case the first resume was before the
                // graph was connected.
                audioCtx.resume()
                    .then(function () { log('ctx resumed, state=' + audioCtx.state); })
                    .catch(function (e) { log('ctx resume failed: ' + e.message); });
            })
            .catch(function (err) {
                workletFailed = true;
                log('worklet load failed: ' + err.message +
                    ' — audio plays directly through <audio> (no pitch shift)');
                post({ type: 'state', state: snapshot() });
                // IMPORTANT: do NOT call createMediaElementSource here,
                // because that would capture the element and silence it
                // with no worklet to route the audio to.
            });
    }

    /**
     * Push the current pitch setting to the AudioWorklet.
     * The worklet's `pitch` parameter takes a RATIO (1.0 = no change,
     * 2.0 = octave up, 0.5 = octave down).
     *
     * We combine two settings into one ratio:
     *   pitchSemitones  →  semitone shift, converted to ratio via 2^(n/12)
     *   pitchScale      →  fine adjustment (e.g., 1.02 for slight detune)
     *
     * The worklet doesn't know or care which part of the ratio came from
     * which source — it just sees the final product.
     */
    function applyPitch() {
        if (!workletReady || !pitchNode) return;
        var ratio = Math.pow(2, playerState.pitchSemitones / 12)
                    * playerState.pitchScale;
        try {
            pitchNode.parameters.get('pitch').value = ratio;
        } catch (_) {}
    }

    /**
     * Push the current tempo to the media elements.
     *
     * Tempo is handled NATIVELY (not by the worklet) because the browser
     * has an optimized time-stretcher built in (activated via
     * preservesPitch = true). It's simpler, faster, and unaffected by
     * worklet failures.
     *
     * We set playbackRate on BOTH elements so video and audio stay in
     * sync. Even if the video is silent, its playbackRate needs to match
     * or the picture will lag the sound.
     */
    function applyTempo() {
        if (!audioEl) return;
        // Clamp to browser-supported range. Chrome allows 0.0625 to 16.
        audioEl.playbackRate = Math.max(0.0625, Math.min(16, playerState.tempo));
        try { videoEl.playbackRate = audioEl.playbackRate; } catch (_) {}
    }

    /** Update the placeholder's hint text at runtime. */
    function setPlaceholderText(text) {
        var el = document.querySelector('#placeholder .ph-text');
        if (el) el.textContent = text;
    }

    // =====================================================================
    // INITIALIZATION
    // =====================================================================
    // Called once when the page loads. Wires up all event listeners and
    // starts the audio graph.
    function init() {

        setPlaceholderText('Pick a favorite or search for a track');

        // ---- Cache element references ----
        videoEl = document.getElementById('video');
        audioEl = document.getElementById('audio');

        // ---- Media event diagnostics ----
        // Log every time the media engine transitions state. Useful for
        // diagnosing buffering ("why does it keep stalling?") — you can
        // see the exact moments when buffers drain or ready state drops.
        //
        // These events fire on BOTH elements (video and audio) because
        // they can stall independently. The logs are prefixed with
        // "video." or "audio." so you can tell them apart.
        ['waiting','stalled','suspend','abort','emptied'].forEach(function (name) {
            videoEl.addEventListener(name, function () {
                log('video.' + name + ' t=' + videoEl.currentTime.toFixed(2) +
                    ' bufEnd=' + (videoEl.buffered.length
                        ? videoEl.buffered.end(videoEl.buffered.length - 1).toFixed(2)
                        : '0') +
                    ' ready=' + videoEl.readyState);
            });
            audioEl.addEventListener(name, function () {
                log('audio.' + name + ' t=' + audioEl.currentTime.toFixed(2) +
                    ' bufEnd=' + (audioEl.buffered.length
                        ? audioEl.buffered.end(audioEl.buffered.length - 1).toFixed(2)
                        : '0') +
                    ' ready=' + audioEl.readyState);
            });
        });

        // ---- Build the audio graph (pitch shift engine) ----
        setupAudioGraph();

        // ---- Wire up video events to the state machine ----
        // The video element acts as the "master clock" — its events drive
        // the player state. The audio element mirrors video's play/pause
        // transitions in each handler below.

        // Metadata loaded (duration known, but no frames yet).
        videoEl.addEventListener('loadedmetadata', function () {
            playerState.duration = videoEl.duration || 0;
            playerState.readyState = videoEl.readyState;
            setState(PLAYER_STATE.READY, { paused: videoEl.paused, errorMessage: null });
        });

        // Enough data to start playing (but not necessarily smooth).
        videoEl.addEventListener('canplay', function () {
            playerState.readyState = videoEl.readyState;
        });

        // Playback started.
        videoEl.addEventListener('play', function () {
            // Bring audio along — the <audio> element doesn't auto-sync
            // when only <video>.play() is called.
            if (audioEl && audioEl.paused && audioEl.src) {
                var p = audioEl.play(); if (p && p.catch) p.catch(function(){});
            }
            // Resume audio context if it got suspended (happens after
            // background tab throttling or system audio events).
            if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
            applyTempo();
            setState(PLAYER_STATE.PLAYING, { paused: false });
        });

        // Playback paused (by user or by the browser).
        videoEl.addEventListener('pause', function () {
            // If WE paused video (drift recovery or audio-stall guard), do not
            // cascade the pause to audio and do not report PAUSED to the user —
            // the player is still logically playing.
            if (_driftRecovery || _pausedByAudioStall) return;

            if (audioEl && !audioEl.paused) audioEl.pause();
            setState(PLAYER_STATE.PAUSED, { paused: true });
        });

        // Reached the end.
        videoEl.addEventListener('ended', function () {
            setState(PLAYER_STATE.ENDED, { paused: true });
        });

        // Temporary stall — buffer ran dry, waiting for data.
        //videoEl.addEventListener('waiting', function () {
        //    setState(PLAYER_STATE.BUFFERING);
        //});
        videoEl.addEventListener('waiting', function () {
        // If we're within 0.5 s of the end and the video has nothing more
        // to give, treat this as "ended" rather than "buffering forever".
            if (videoEl.duration > 0
                && videoEl.duration - videoEl.currentTime < 0.5) {
                setState(PLAYER_STATE.ENDED, { paused: true });
                try { videoEl.pause(); } catch (_) {}
                try { if (audioEl) audioEl.pause(); } catch (_) {}
                return;
            }
            setState(PLAYER_STATE.BUFFERING);
        });

        // Resumed after a stall.
        videoEl.addEventListener('playing', function () {
            _loadingNewTrack = false;
            setState(PLAYER_STATE.PLAYING, { paused: false, errorMessage: null });
        });

        // =====================================================================
        // AUDIO STALL → C# RECONNECT (fixes the "silence for a few seconds" case)
        // =====================================================================
        // The audio element's fetch can get stuck on the CDN side — either a
        // transient hiccup or googlevideo throttling the range request.  We
        // can't escape that from JS alone because the URL is fixed.  So we ask
        // C# to re-resolve the stream and swap the proxy entry behind the same
        // key, then we reload the element and seek back a hair.
        //
        // 'stalled' fires after ~3 s of no bytes.  We only act when the buffer
        // is genuinely thin (<1 s ahead) so we don't interrupt healthy playback.
        audioEl.addEventListener('stalled', function () {
            if (_driftRecovery || _stallRecoveryActive || _loadingNewTrack) return;
            if (bufferedSecondsAhead(audioEl) > 1.0) return;

            var now = performance.now();
            if (now - _stallRecoveryAt < 8000) return;   // ≥8 s between attempts

            // Three failed attempts in a row means the track isn't recoverable
            // right now — surface an error instead of looping forever.
            if (_stallRetryCount >= 3) {
                log('audio stall: giving up after 3 refresh attempts');
                setState(PLAYER_STATE.ERROR, {
                    errorMessage: 'audio stream repeatedly stalled'
                });
                return;
            }

            _stallRecoveryAt     = now;
            _stallRecoveryActive = true;
            _stallRetryCount++;

            log('audio stall critical (buf=' +
                bufferedSecondsAhead(audioEl).toFixed(2) + 's, attempt ' +
                _stallRetryCount + ') — requesting stream refresh');

            post({
                type: 'stall',
                position: audioEl.currentTime,
                buffered: bufferedSecondsAhead(audioEl),
                trackId: playerState.trackId
            });
        });

        // Fatal media errors on either element.
        videoEl.addEventListener('error', onMediaError);
        audioEl.addEventListener('error', onMediaError);

        // =====================================================================
        // AUDIO STALL GUARD (fix B)
        // =====================================================================
        // The video element already pauses playback when IT stalls. But the
        // audio stream is a separate HTTP connection through the proxy, and the
        // audio element had NO stall handler — so an audio hiccup let video keep
        // running silently until the drift corrector kicked in 2 s later.
        //
        // We now watch audio 'waiting'.  A 250 ms grace period filters out
        // micro-stalls that self-heal; if the stall persists, we pause video so
        // the two elements stay aligned and the user sees BUFFERING (honest
        // feedback) rather than unexplained silence over a moving picture.
        //
        // The 'playing' handler undoes the pause.  If drift recovery (fix A)
        // owns the pause, we stay out of its way.
        audioEl.addEventListener('waiting', function () {
            if (_driftRecovery) return;            // recovery is handling this
            if (_loadingNewTrack) return;   // ← new guard: initial load, ignore
            if (videoEl.paused) return;

            clearTimeout(_audioStallTimer);
            _audioStallTimer = setTimeout(function () {
                _audioStallTimer = null;
                if (videoEl.paused || _driftRecovery) return;

                try { videoEl.pause(); } catch (_) {}
                _pausedByAudioStall = true;
                setState(PLAYER_STATE.BUFFERING);
                log('audio stall >250ms — paused video to hold sync');
            }, 250);
        });

        audioEl.addEventListener('playing', function () {
            clearTimeout(_audioStallTimer);
            _audioStallTimer = null;

            // Playback actually resumed — clear any previous media error so
            // C# resets the Server status line and Engine label.
            playerState.errorMessage = null;
            _stallRetryCount = 0;

            if (playerState.status === PLAYER_STATE.ERROR ||
                playerState.status === PLAYER_STATE.LOADING ||
                playerState.status === PLAYER_STATE.BUFFERING) {
                setState(PLAYER_STATE.PLAYING, {
                    paused: false,
                    errorMessage: null
                });
            } else {
                post({ type: 'state', state: snapshot() });
            }

            if (_pausedByAudioStall) {
                _pausedByAudioStall = false;
                if (!_driftRecovery) {
                    try { videoEl.play(); } catch (_) {}
                }
            }
        });

       // audioEl.addEventListener('playing', function () {
       //     clearTimeout(_audioStallTimer);
       //     _audioStallTimer = null;

       //     if (_pausedByAudioStall) {
       //         _pausedByAudioStall = false;
                // Successful audio playback means the last stall genuinely recovered —
                // allow the next stall to refresh without counting against the budget.
       //         _stallRetryCount = 0;
       //         if (!_driftRecovery) {
       //             try { videoEl.play(); } catch (_) {}
       //         }
       //    }
       // });

        // ---- Announce we're ready ----
        setState(PLAYER_STATE.READY);
        post({ type: 'ready' });
        log('player page loaded (direct streams)');
    }

    /**
     * Handle a fatal error from either media element. Reports it up to
     * C# so the UI can show the user what went wrong.
     *
     * Media error codes:
     *   1 = MEDIA_ERR_ABORTED       (user stopped loading)
     *   2 = MEDIA_ERR_NETWORK       (network issue)
     *   3 = MEDIA_ERR_DECODE        (corrupted data)
     *   4 = MEDIA_ERR_SRC_NOT_SUPPORTED (format not supported / 403)
     */
    function onMediaError(evt) {
        var el   = evt.target || videoEl;
        var err  = el.error;
        var code = err ? err.code : 0;
        var msg  = err ? err.message : '';
        var kind = el === audioEl ? 'audio' : 'video';
        var detail = kind + ' error ' + code + (msg ? ' – ' + msg : '');
        log(detail + ' src=' + (el.currentSrc || el.src || ''));
        setState(PLAYER_STATE.ERROR, { errorMessage: detail });
        fail(detail);
        toast('Playback error: ' + detail);
    }

    // =====================================================================
    // TIME POLLER + DRIFT CORRECTION
    // =====================================================================
    // Runs every 250 ms. Two jobs:
    //   1. Report current position/duration/buffered to C#.
    //   2. Correct drift between <video> and <audio> elements.
    //
    // WHY DRIFT CORRECTION?
    //   The two elements are separate browsers objects — they advance
    //   their own currentTime independently. Over minutes, small
    //   differences in decoding speed cause them to diverge (audio
    //   heard a few ms before or after the corresponding video frame).
    //   The correction nudges them back into sync.
    //
    // THE TRICKY PART:
    //   Seeking (<el>.currentTime = X) is EXPENSIVE — it flushes the
    //   buffer and forces a new network request. If we did that every
    //   250 ms, playback would stutter constantly (this is a bug we hit
    //   early on).
    //
    //   So for SMALL drift (< 2 s), we use playbackRate nudging instead:
    //   speed up or slow down audio by a few percent to let it catch up
    //   or wait for video. PreservesPitch = true keeps the key intact,
    //   so the adjustment is inaudible.
    //
    //   Only CATASTROPHIC drift (> 2 s) triggers a real seek.
    //
    //   The 0.15 s "graphLatency" compensates for the AudioWorklet's
    //   processing delay: the audio you HEAR is ~150 ms behind what
    //   audioEl.currentTime reports, because the worklet buffers that
    //   much before outputting. So we compare the PERCEIVED audio
    //   position (currentTime − latency) against video's actual position.
    timePollerId = setInterval(function () {
        if (!videoEl) return;

        // ── Fix D: keep the AudioContext alive during playback ──────────
        // Chromium suspends AudioContexts on background/idle/device-change.
        // While suspended, the worklet stops consuming samples → audioEl
        // stalls silently and video keeps advancing (silent dropout).
        // A cheap periodic resume fixes that without waiting for the next
        // play/pause interaction.
        if (audioCtx && audioCtx.state === 'suspended' && !videoEl.paused) {
            audioCtx.resume().catch(function () {});
        }

        // ── Fix A: recovery in progress? ────────────────────────────────
        if (_driftRecovery) {
            updateDriftRecovery();
        }
        // ── Normal drift correction (only when both are playing) ────────
        else if (audioEl && audioEl.src && !videoEl.paused && !audioEl.paused) {
            var graphLatency = getGraphLatency();
            var perceived    = audioEl.currentTime - graphLatency;
            var drift        = perceived - videoEl.currentTime;

            if (Math.abs(drift) > 2.0) {
                // Large drift — PAUSE instead of seek (no buffer flush).
                beginDriftRecovery(drift);
            }
            else if (Math.abs(drift) > 0.04) {
                var adjust = Math.max(-0.05, Math.min(0.05, -drift * 0.10));
                audioEl.playbackRate = Math.max(
                    0.0625, Math.min(16, playerState.tempo + adjust));
            }
            else if (audioEl.playbackRate !== playerState.tempo) {
                audioEl.playbackRate = playerState.tempo;
            }
        }

        // ---- Report current state to C# ----  (unchanged)
        playerState.position   = videoEl.currentTime || 0;
        playerState.duration   = videoEl.duration    || 0;
        playerState.readyState = videoEl.readyState;
        playerState.paused     = videoEl.paused;

        try {
            var b = videoEl.buffered;
            if (b && b.length > 0) {
                playerState.buffered = Math.max(0,
                    b.end(b.length - 1) - playerState.position);
            }
        } catch (_) {}

        post({
            type: 'time',
            position: playerState.position,
            duration: playerState.duration,
            paused: playerState.paused,
            buffered: playerState.buffered,
            state: playerState.status
        });
    }, 250);

    // =====================================================================
    // CLEANUP ON PAGE UNLOAD
    // =====================================================================
    // When the page is navigated away (reload, close, or C# sends us
    // elsewhere), we need to stop the timer and close the AudioContext.
    // Otherwise:
    //   • The interval keeps firing on a dead page (wasted CPU).
    //   • The AudioContext keeps the hardware audio thread alive,
    //     which can cause the OS to hold onto the audio device.
    window.addEventListener('beforeunload', function () {
        if (timePollerId !== null) {
            clearInterval(timePollerId);
            timePollerId = null;
        }

        if (audioCtx && audioCtx.state !== 'closed') {
            audioCtx.close().catch(function () {});
            audioCtx = null;
        }
    });

    // Tear down any in-progress recovery / stall state.  Call this from
    // every ytp.* method that represents a deliberate user action so we
    // never fight the user's input.
    function clearRecoveryState() {
        _driftRecovery = null;
        if (_audioStallTimer) { clearTimeout(_audioStallTimer); _audioStallTimer = null; }
        _pausedByAudioStall = false;
        _stallRecoveryActive = false;
        _stallRetryCount = 0;
    }

    // =====================================================================
    // PUBLIC API — window.ytp.*
    // =====================================================================
    // These methods are called by C# via ExecuteScriptAsync. They form
    // the contract between the two sides. Changing any of these breaks
    // the C# app (unless you change PlayerBridge.cs to match).
    window.ytp = {

        /**
         * Load and play a track.
         *
         * @param payload {
         *   videoUrl: string,   // proxy URL of the video stream
         *   audioUrl: string,   // proxy URL of the audio stream
         *   trackId?: string,   // YouTube video ID (for reference)
         *   title?:   string,   // display in HUD
         *   author?:  string    // display in HUD
         * }
         *
         * If videoUrl === audioUrl, this is a MUXED stream (single file
         * with both tracks). We handle that case by playing it in the
         * <video> element only. Otherwise we set up both elements.
         */
        load: function (payload) {
            clearRecoveryState();
            _loadingNewTrack = true;
            payload = payload || {};
            if (!payload.videoUrl || !payload.audioUrl) {
                fail('videoUrl and audioUrl required');
                return;
            }

            setPlaceholderVisible(false);
            setHud(payload.title || '', payload.author || '');

            playerState.trackId = payload.trackId || null;
            playerState.title   = payload.title   || '';
            playerState.author  = payload.author  || '';
            playerState.position = 0;
            playerState.duration = 0;
            playerState.buffered = 0;
            playerState.errorMessage = null;

            // Reset per-track playback parameters. This is important —
            // otherwise the new track would inherit the pitch of the
            // previous one. C# then overrides these values right after
            // calling load() if the user has favorites with saved pitch.
            playerState.tempo          = 1.0;
            playerState.pitchSemitones = 0;
            playerState.pitchScale     = 1.0;

            setState(PLAYER_STATE.LOADING);

            try {
                var muxed = (payload.videoUrl === payload.audioUrl);
                if (muxed) {
                    // Single stream carries both tracks. Play it unmuted
                    // in <video>, clear any audio src.
                    videoEl.src = payload.videoUrl;
                    videoEl.muted = false;
                    audioEl.removeAttribute('src');
                    audioEl.load();
                } else {
                    // Two streams. Video is muted (its audio track is
                    // ignored); audio plays in <audio>.
                    videoEl.src = payload.videoUrl;
                    videoEl.muted = true;
                    audioEl.src = payload.audioUrl;
                    log('audio src = ' + payload.audioUrl);
                }

                // Re-apply current pitch & tempo to the new source.
                applyTempo();
                applyPitch();
                try { audioEl.volume = playerState.volume; } catch (_) {}

                // Load resets the elements to a blank state; then play.
                videoEl.load();
                if (!muxed) audioEl.load();

                var p = videoEl.play();
                if (p && p.catch) p.catch(function (err) {
                    log('play() rejected: ' + err.message);
                    // A rejected play() often means pause() interrupted us mid-resolve.
                    // If we're not actually paused, retry once shortly — by then the
                    // flag race is over and play() will resolve normally.
                    setTimeout(function () {
                        if (videoEl && videoEl.paused && !_driftRecovery) {
                            var r = videoEl.play();
                            if (r && r.catch) r.catch(function () {});
                        }
                    }, 60);
                });
            } catch (e) {
                setState(PLAYER_STATE.ERROR, { errorMessage: e.message });
                fail(e.message);
            }
        },

        /** Toggle between play and pause. */
        togglePlay: function () {
            if (!videoEl) return;
            setPlaceholderVisible(false);
            clearRecoveryState();
            videoEl.paused ? videoEl.play() : videoEl.pause();
        },

        /** Explicitly start playback. */
        play: function () {
            clearRecoveryState();
            if (videoEl) videoEl.play();
        },

        /** Explicitly pause playback. */
        pause: function () {
            clearRecoveryState();
            if (videoEl) videoEl.pause();
        },

        /**
         * Stop playback and rewind to the beginning. The source stays
         * loaded, so pressing Play afterwards resumes instantly — no
         * network round trip. Also restores the placeholder splash.
         */
        stop: function () {
            clearRecoveryState();
            setPlaceholderVisible(true);
            try {
                videoEl.pause();
                videoEl.currentTime = 0;
            } catch (_) {}
            try {
                audioEl.pause();
                audioEl.currentTime = 0;
            } catch (_) {}
            setState(PLAYER_STATE.READY, {
                position: 0,
                paused:   true,
                buffered: 0,
                errorMessage: null
            });
        },

        /** Jump the playhead to a specific position (in seconds). */
        seek: function (seconds) {
            var s = Number(seconds);
            if (!isFinite(s)) return;
            clearRecoveryState();
            setState(PLAYER_STATE.SEEKING);
            try { videoEl.currentTime = s; } catch (_) {}
            try { audioEl.currentTime = s; } catch (_) {}
        },

        /**
         * Set playback speed. Range: 0.25× to 4.0×.
         * Pitch is preserved (via preservesPitch = true on the elements).
         */
        setTempo: function (v) {
            var t = Number(v);
            if (!isFinite(t)) return;
            t = Math.max(0.25, Math.min(4.0, t));
            playerState.tempo = t;
            if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
            applyTempo();
            post({ type: 'state', state: snapshot() });
        },

        /**
         * Set the pitch shift.
         * @param semitones   -12..+12 whole semitones (coarse key shift)
         * @param fineScale   0.5..2.0 fine multiplier (for detuning)
         *
         * The two combine into a single ratio passed to the worklet.
         * The worklet applies that ratio to shift the audio.
         */
        setPitch: function (semitones, fineScale) {
            var st = Number(semitones);  if (!isFinite(st)) st = 0;
            var fs = Number(fineScale);  if (!isFinite(fs) || fs <= 0) fs = 1.0;
            playerState.pitchSemitones = st;
            playerState.pitchScale     = fs;
            applyPitch();
            post({ type: 'state', state: snapshot() });
        },

        /** Set volume, 0.0 = silent to 1.0 = full. */
        setVolume: function (v) {
            var n = Number(v);
            if (!isFinite(n)) return;
            n = Math.max(0, Math.min(1, n));
            playerState.volume = n;
            try { audioEl.volume = n; } catch (_) {}
            try { videoEl.volume = videoEl.muted ? 0 : n; } catch (_) {}
            post({ type: 'state', state: snapshot() });
        },

        /**
         * Nudge audio relative to video (in milliseconds).
         * Reserved for future use — currently just stored, not applied.
         * Would be useful if the worklet's latency causes A/V desync
         * that the drift corrector can't fully compensate.
         */
        setAudioOffset: function (ms) {
            var m = Number(ms);
            if (!isFinite(m)) return;
            playerState.audioOffsetMs = Math.max(-2000, Math.min(2000, m));
            post({ type: 'state', state: snapshot() });
        },

        /**
         * Called by C# after it has re-resolved the stream URL and updated the
         * proxy entry (same key, new upstream).  Reloads the audio element and
         * resumes at `position`.  'load()' is the only reliable way to abort a
         * stuck fetch — setting currentTime within the buffered range does not
         * force a fresh request.
         */
        refreshAudio: function (position) {
            if (!audioEl) return;
            try {
                var p = Number(position);
                if (!isFinite(p) || p < 0) p = audioEl.currentTime;
                p = Math.max(0, p - 0.3);

                // Clear old error and report LOADING while the new audio request starts.
                playerState.errorMessage = null;
                setState(PLAYER_STATE.LOADING, { errorMessage: null });

                // Hold video while audio reconnects.
                var wasPlaying = !videoEl.paused;
                if (wasPlaying && !_pausedByAudioStall) {
                    try { videoEl.pause(); } catch (_) {}
                    _pausedByAudioStall = true;
                }

                // Abort the stuck fetch and start a fresh one at p.
                audioEl.load();
                audioEl.currentTime = p;
                if (wasPlaying) {
                    var pr = audioEl.play();
                    if (pr && pr.catch) pr.catch(function () {});
                }

                log('refreshAudio: reloaded, seeking to ' + p.toFixed(2) + 's');
            } catch (e) {
                log('refreshAudio failed: ' + e.message);
            }

            // Clear the active flag after a short grace so a subsequent
            // 'stalled' (if the new URL also stalls) can trigger another attempt.
            setTimeout(function () { _stallRecoveryActive = false; }, 3000);
        },

        /**
         * Start voice recognition for search.
         *
         * Uses the Web Speech API — webkitSpeechRecognition in Chromium/Edge.
         * Runs continuously until the browser emits a final result, an error,
         * or the user clicks the mic button again to stop.
         *
         * Interim results are streamed to C# live so the status bar can show
         * what the user is saying as they say it. On the final result, C# fills
         * the search box and kicks off the search.
         */
        startVoiceSearch: function () {
            var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
            if (!SR) {
                post({
                    type: 'voice', error: true,
                    message: 'not-allowed'
                });
                return;
            }

            if (voiceActive) return;   // already listening

            try {
                voiceRecognition = new SR();
                voiceRecognition.lang            = 'fil-PH'; //'en-US';
                voiceRecognition.continuous      = false;   // stop after one final
                voiceRecognition.interimResults  = true;    // live transcript
                voiceRecognition.maxAlternatives = 3;

                voiceRecognition.onresult = function (event) {
                    var interim   = '';
                    var finalText = '';

                    for (var i = event.resultIndex; i < event.results.length; i++) {
                        var r = event.results[i];
                        var transcript = r[0].transcript;
                        if (r.isFinal) finalText += transcript;
                        else           interim   += transcript;
                    }

                    if (finalText) {
                        post({
                            type:  'voice',
                            final: true,
                            text:  finalText.trim()
                        });
                        voiceActive = false;
                    } else if (interim) {
                        post({
                            type:  'voice',
                            final: false,
                            text:  interim.trim()
                        });
                    }
                };

                voiceRecognition.onerror = function (event) {
                    voiceActive = false;
                    voiceRecognition = null;
                    post({
                        type:    'voice',
                        error:   true,
                        message: event.error || 'unknown'
                    });
                    log('voice error: ' + (event.error || 'unknown'));
                };

                voiceRecognition.onend = function () {
                    voiceActive = false;
                    // Nothing to post — either a final already fired, an error
                    // already fired, or the user stopped it (which we know about
                    // from the StopVoiceSearchAsync call).
                };

                voiceRecognition.start();
                voiceActive = true;
                log('voice search started');
            }
            catch (e) {
                voiceActive = false;
                voiceRecognition = null;
                post({
                    type:    'voice',
                    error:   true,
                    message: e.message || 'start failed'
                });
            }
        },

        stopVoiceSearch: function () {
            if (voiceRecognition && voiceActive) {
                try { voiceRecognition.abort(); } catch (_) {}
                log('voice search stopped by user');
            }
            voiceActive = false;
            voiceRecognition = null;
        },

        /** Return the current state as a plain object (for C# to poll). */
        getState: function () { return snapshot(); }
    };

    // Expose the state constants so external code can reference them
    // symbolically instead of by string literal.
    window.ytp.states = PLAYER_STATE;

    // ---- Bootstrap ----
    // If the DOM is still loading, wait for it. Otherwise (usually the
    // case since this script loads at the bottom of <body>), run init
    // immediately.
    if (document.readyState === 'loading')
        document.addEventListener('DOMContentLoaded', init);
    else
        init();
})();