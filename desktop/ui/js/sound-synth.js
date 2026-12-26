// Zero-asset Web Audio API synthesizer matching macOS Glass / Tink / Basso / Pop cues.

let audioCtx = null;

function ensureContext() {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return null;
  if (audioCtx && audioCtx.state === 'closed') {
    audioCtx = null;
  }
  if (!audioCtx) {
    try {
      audioCtx = new Ctor();
    } catch {
      return null;
    }
  }
  return audioCtx;
}

function withRunningContext(fn) {
  const ctx = ensureContext();
  if (!ctx) return;
  if (ctx.state === 'running') {
    try {
      fn(ctx);
    } catch {
      // Audio playback is best-effort only.
    }
    return;
  }
  if (ctx.state === 'suspended') {
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    ctx
      .resume()
      .then(() => {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (ctx.state === 'running' && now - startedAt < 180) {
          try {
            fn(ctx);
          } catch {
            // Audio playback is best-effort only.
          }
        }
      })
      .catch(() => {});
  }
}

function playTone(ctx, { type = 'sine', freqStart, freqEnd = null, startDelay = 0, duration = 0.16, peak = 0.08 }) {
  const t0 = ctx.currentTime + startDelay;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freqStart, t0);
  if (freqEnd !== null) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), t0 + duration);
  }
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.linearRampToValueAtTime(peak, t0 + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.onended = () => {
    try {
      osc.disconnect();
    } catch {}
    try {
      gain.disconnect();
    } catch {}
  };
  osc.start(t0);
  osc.stop(t0 + duration + 0.02);
}

export function playStatusSound(status, enabled = true) {
  if (!enabled) return;
  withRunningContext((ctx) => {
    if (status === 'review') {
      // Crystalline Glass chime
      playTone(ctx, { type: 'sine', freqStart: 1046.5, duration: 0.28, peak: 0.06 });
      playTone(ctx, { type: 'triangle', freqStart: 1568.0, startDelay: 0.055, duration: 0.34, peak: 0.045 });
    } else if (status === 'waiting') {
      // Gentle Tink notification ping
      playTone(ctx, { type: 'sine', freqStart: 1396.9, duration: 0.14, peak: 0.065 });
      playTone(ctx, { type: 'sine', freqStart: 1760.0, startDelay: 0.07, duration: 0.18, peak: 0.035 });
    } else if (status === 'failed') {
      // Soft Basso warning drop
      playTone(ctx, { type: 'triangle', freqStart: 196.0, freqEnd: 130.8, duration: 0.26, peak: 0.09 });
      playTone(ctx, { type: 'sine', freqStart: 146.8, freqEnd: 110.0, startDelay: 0.08, duration: 0.28, peak: 0.06 });
    }
  });
}

export function playPopSound(enabled = true) {
  if (!enabled) return;
  withRunningContext((ctx) => {
    playTone(ctx, { type: 'sine', freqStart: 420, freqEnd: 680, duration: 0.065, peak: 0.07 });
  });
}
