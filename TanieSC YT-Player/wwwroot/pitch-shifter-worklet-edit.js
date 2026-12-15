/* =========================================================================
   SOUNDTOUCH PITCH-SHIFTER AUDIO WORKLET
   =========================================================================

   WHAT THIS FILE IS:
     A "worklet" — a small piece of JavaScript that runs on the browser's
     audio processing thread. It sits between the audio source (the
     <audio> element) and the speakers, and transforms every sample in
     real time.

   WHY A WORKLET AND NOT A NORMAL SCRIPT?
     Audio runs on a very tight deadline: 128 samples every ~2.9 ms.
     If the code that processes samples is too slow or gets paused by
     garbage collection or a modal dialog, you hear a click or a gap.
     The main thread (where UI code lives) can't guarantee that timing.
     Worklets run on a dedicated thread with a strict "finish before the
     next block" requirement, so they can.

   WHAT THIS PARTICULAR WORKLET DOES:
     Takes incoming audio, applies the SoundTouch pitch-shifting algorithm,
     and outputs the result.

   THE FLOW:
       <audio> element plays a track
             │
             ▼
       MediaElementSource ──► this worklet ──► destination (speakers)
                                  │
                                  └── SoundTouch does the DSP

   TEMPO vs PITCH:
     Tempo (playback speed) is handled NATIVELY by the <audio> element
     (setting .playbackRate). The worklet only touches pitch.

   STABILITY (added later):
     SoundTouch's Stretch stage produces output in *bursts* — ~4416 frames
     every ~34 blocks at tempo 1.0 — rather than a steady 128/block. The
     original code pulled whatever was available each block and zero-filled
     the rest, producing a 64-sample silence every ~100 ms and a correspond-
     ing click. This version routes SoundTouch's output through a ring buffer
     that absorbs the burst cycle, pre-rolls before output begins, and
     clamps overshoot to ±1.0 to prevent hard clipping from overlap-add
     peaks.
   ========================================================================= */

import { SoundTouch } from '/soundtouch-core.js';

class SoundTouchProcessor extends AudioWorkletProcessor {

    static get parameterDescriptors() {
        return [{
            name: 'pitch',
            defaultValue: 1.0,
            minValue: 0.25,
            maxValue: 4.0,
            automationRate: 'k-rate'
        }];
    }

    constructor() {
        super();

        // ── SoundTouch DSP engine ──
        this._st = new SoundTouch();

        // Match SoundTouch's internal rate to the context's real sample rate.
        try {
            this._st.stretch.setParameters(sampleRate, 0, 0, 0);
        } catch (_) {}

        this._st.pitch = 1.0;
        this._st.tempo = 1.0;
        this._st.rate  = 1.0;
        this._lastPitch = 1.0;

        // ── Scratch buffers ──
        // Sized to hold a full 1024-frame chunk (used for draining
        // SoundTouch's bursty output in pieces). 1024*2 floats = 8 KB.
        this._inBuf  = new Float32Array(1024 * 2);
        this._outBuf = new Float32Array(1024 * 2);

        // ── Output jitter buffer (ring) ──
        // 16384 stereo frames = ~341 ms @ 48 kHz. This must comfortably
        // exceed the max post-fire ring level (~8832 at pitch 1.0) so the
        // overflow guard never fires during normal operation.
        this._ringSize  = 16384;
        this._ring      = new Float32Array(this._ringSize * 2);
        this._ringRead  = 0;
        this._ringWrite = 0;
        this._ringCount = 0;

        // ── Pre-roll gate ──
        // 6000 frames = ~125 ms @ 48 kHz. Empirically this is enough to
        // avoid underflow across the pitch range 0.5× … 2.0×. Below
        // 4417 the ring underflows every burst cycle; above 8832 the
        // startup latency becomes noticeable in lip-sync.
        this._primed    = false;
        this._primeNeed = 6000;
    }

    _ensure(n) {
        if (this._inBuf.length  < n * 2) this._inBuf  = new Float32Array(n * 2);
        if (this._outBuf.length < n * 2) this._outBuf = new Float32Array(n * 2);
    }

    // Append interleaved stereo frames to the ring. If the ring would
    // overflow, drop the oldest frames — oldest is closest to "now" in
    // the source and least useful to retain.
    _pushRing(interleaved, frames) {
        if (this._ringCount + frames > this._ringSize) {
            const drop = this._ringCount + frames - this._ringSize;
            this._ringRead = (this._ringRead + drop) % this._ringSize;
            this._ringCount -= drop;
        }
        for (let i = 0; i < frames; i++) {
            this._ring[this._ringWrite * 2]     = interleaved[i * 2];
            this._ring[this._ringWrite * 2 + 1] = interleaved[i * 2 + 1];
            this._ringWrite = (this._ringWrite + 1) % this._ringSize;
        }
        this._ringCount += frames;
    }

    _pullRing(outBuf, frames) {
        for (let i = 0; i < frames; i++) {
            outBuf[i * 2]     = this._ring[this._ringRead * 2];
            outBuf[i * 2 + 1] = this._ring[this._ringRead * 2 + 1];
            this._ringRead = (this._ringRead + 1) % this._ringSize;
        }
        this._ringCount -= frames;
    }

    process(inputs, outputs, params) {
        const input = inputs[0];
        if (!input || input.length === 0) return true;

        const inL  = input[0];
        const inR  = input[1] || input[0];
        const outL = outputs[0][0];
        const outR = outputs[0][1] || outputs[0][0];
        const N    = outL.length;

        // Push new pitch into SoundTouch only when it changes.
        const p = params.pitch[0];
        if (p !== this._lastPitch) {
            this._st.pitch = p;
            this._lastPitch = p;
        }

        this._ensure(N);

        // ── 1. Interleave input ──
        const inBuf = this._inBuf;
        for (let i = 0; i < N; i++) {
            inBuf[i * 2]     = inL[i];
            inBuf[i * 2 + 1] = inR[i];
        }

        // ── 2. Push to SoundTouch and run DSP ──
        this._st.inputBuffer.putSamples(inBuf, 0, N);
        this._st.process();

        // ── 3. Drain ALL of SoundTouch's output into the ring ──
        // Stretch fires in bursts (~4416 frames at tempo 1.0). We pull
        // the whole burst into the ring in chunks sized to _outBuf.
        let available = this._st.outputBuffer.frameCount;
        const SCRATCH = this._outBuf.length / 2;
        const outBuf  = this._outBuf;
        while (available > 0) {
            const chunk = Math.min(available, SCRATCH);
            this._st.outputBuffer.receiveSamples(outBuf, chunk);
            this._pushRing(outBuf, chunk);
            available -= chunk;
        }

        // ── 4. Pre-roll gate ──
        // Stay silent until the ring has accumulated enough to survive
        // SoundTouch's burst cycle. This trades ~125 ms of startup
        // latency for a completely click-free stream.
        if (!this._primed) {
            if (this._ringCount >= this._primeNeed) {
                this._primed = true;
            } else {
                for (let i = 0; i < N; i++) {
                    outL[i] = 0;
                    outR[i] = 0;
                }
                return true;
            }
        }

        // ── 5. Pull N frames from the ring into the output ──
        // Hard-clamp to [-1, 1] — SoundTouch's overlap-add can overshoot
        // ±1 slightly, and unclamped values cause audible hard clipping.
        if (this._ringCount < N) {
            // Genuine underrun (extremely rare after pre-roll). Pad with
            // silence for the missing frames.
            const have = this._ringCount;
            if (have > 0) this._pullRing(outBuf, have);
            for (let i = 0; i < N; i++) {
                const l = i < have ? outBuf[i * 2]     : 0;
                const r = i < have ? outBuf[i * 2 + 1] : 0;
                outL[i] = Math.max(-1, Math.min(1, l));
                outR[i] = Math.max(-1, Math.min(1, r));
            }
        } else {
            this._pullRing(outBuf, N);
            for (let i = 0; i < N; i++) {
                outL[i] = Math.max(-1, Math.min(1, outBuf[i * 2]));
                outR[i] = Math.max(-1, Math.min(1, outBuf[i * 2 + 1]));
            }
        }

        return true;
    }
}

registerProcessor('pitch-shifter', SoundTouchProcessor);