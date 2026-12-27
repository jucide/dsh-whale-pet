// Zero-asset Web Audio API synthesizer matching macOS Glass / Tink / Basso / Pop cues.

const IDLE_SUSPEND_MS = 1200;
const RESUME_CUTOFF_MS = 500;
const MAX_CONCURRENT_TONES = 6;
const STATUS_COOLDOWN_MS = 300;
const POP_COOLDOWN_MS = 80;

let audioCtx = null;
let resumePromise = null;
let activeTones = 0;
let suspendTimer = null;
let gestureWarmupBound = false;
const lastCueAt = new Map();

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function cancelIdleSuspend() {
  if (suspendTimer !== null) {
    clearTimeout(suspendTimer);
    suspendTimer = null;
  }
}

function scheduleIdleSuspend(ctx) {
  cancelIdleSuspend();
  if (!ctx || activeTones > 0) return;
  suspendTimer = setTimeout(() => {
    suspendTimer = null;
    if (activeTones === 0 && audioCtx === ctx && ctx.state === 'running') {
      ctx.suspend().catch(() => {});
    }
  }, IDLE_SUSPEND_MS);
}

function checkCooldown(cueKey, minIntervalMs) {
  const now = nowMs();
  const prev = lastCueAt.get(cueKey);
  if (prev !== undefined && now - prev < minIntervalMs) {
    return false;
  }
  lastCueAt.set(cueKey, now);
  return true;
}

function ensureContext() {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return null;
  if (audioCtx && audioCtx.state === 'closed') {
    audioCtx = null;
    resumePromise = null;
    activeTones = 0;
    cancelIdleSuspend();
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

function resumeContext(ctx) {
  if (ctx.state === 'running') return Promise.resolve();
  if (!resumePromise) {
    resumePromise = Promise.resolve()
      .then(() => ctx.resume())
      .finally(() => {
        resumePromise = null;
      });
  }
  return resumePromise;
}

function withRunningContext(fn) {
  const ctx = ensureContext();
  if (!ctx) return;
  cancelIdleSuspend();

  if (ctx.state === 'running') {
    try {
      fn(ctx);
    } catch {
      // Audio playback is best-effort only.
    }
    if (activeTones === 0) {
      scheduleIdleSuspend(ctx);
    }
    return;
  }

  if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
    const startedAt = nowMs();
    resumeContext(ctx)
      .then(() => {
        if (audioCtx !== ctx) return;
        const elapsed = nowMs() - startedAt;
        if (ctx.state === 'running' && elapsed < RESUME_CUTOFF_MS) {
          cancelIdleSuspend();
          try {
            fn(ctx);
          } catch {
            // Audio playback is best-effort only.
          }
        }
        if (ctx.state === 'running' && activeTones === 0) {
          scheduleIdleSuspend(ctx);
        }
      })
      .catch(() => {});
  }
}

export function warmUpAudioOnGesture() {
  if (gestureWarmupBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return;
  }
  gestureWarmupBound = true;
  const onGesture = () => {
    window.removeEventListener('pointerdown', onGesture, true);
    window.removeEventListener('keydown', onGesture, true);
    const ctx = ensureContext();
    if (!ctx) return;
    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
      resumeContext(ctx)
        .then(() => {
          if (audioCtx === ctx && ctx.state === 'running' && activeTones === 0) {
            scheduleIdleSuspend(ctx);
          }
        })
        .catch(() => {});
    } else if (ctx.state === 'running' && activeTones === 0) {
      scheduleIdleSuspend(ctx);
    }
  };
  window.addEventListener('pointerdown', onGesture, { capture: true, passive: true });
  window.addEventListener('keydown', onGesture, { capture: true, passive: true });
}

if (typeof window !== 'undefined') {
  warmUpAudioOnGesture();
}

function playTone(
  ctx,
  { type = 'sine', freqStart, freqEnd = null, startDelay = 0, duration = 0.16, peak = 0.08 },
) {
  if (activeTones >= MAX_CONCURRENT_TONES) return;
  cancelIdleSuspend();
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

  let ended = false;
  const finishTone = () => {
    osc.onended = null;
    if (!ended) {
      ended = true;
      activeTones = Math.max(0, activeTones - 1);
    }
    try {
      osc.disconnect();
    } catch {}
    try {
      gain.disconnect();
    } catch {}
    if (activeTones === 0 && audioCtx === ctx) {
      scheduleIdleSuspend(ctx);
    }
  };

  osc.onended = finishTone;
  activeTones += 1;
  try {
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  } catch {
    finishTone();
  }
}

export function playStatusSound(status, enabled = true) {
  if (!enabled) return;
  if (status !== 'review' && status !== 'waiting' && status !== 'failed') return;
  if (!checkCooldown(`status:${status}`, STATUS_COOLDOWN_MS)) return;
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
  if (!checkCooldown('pop', POP_COOLDOWN_MS)) return;
  withRunningContext((ctx) => {
    playTone(ctx, { type: 'sine', freqStart: 420, freqEnd: 680, duration: 0.065, peak: 0.07 });
  });
}
