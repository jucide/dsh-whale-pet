// Pure sprite version detection, animation timing tables, 16-dir Y-down gaze, and 8-dir Y-down drag heading.

import { CELL_WIDTH, COLUMNS, SPRITE_VERSIONS } from './constants.js';

const STATE_ROWS = Object.freeze({
  idle: 0,
  'running-right': 1,
  'running-left': 2,
  waving: 3,
  jumping: 4,
  failed: 5,
  waiting: 6,
  running: 7,
  review: 8,
});

const DIRECTION_ROWS_V3 = Object.freeze({
  0: 11,
  45: 12,
  90: 1,
  135: 13,
  180: 14,
  225: 15,
  270: 2,
  315: 16,
});

const IDLE_DURATIONS_MS = Object.freeze([1800, 1200, 1800, 1400, 150, 1600]);

export function detectSpriteVersion(width, height) {
  if (width !== CELL_WIDTH * COLUMNS) return null;
  if (height === SPRITE_VERSIONS[1].height) return 1;
  if (height === SPRITE_VERSIONS[2].height) return 2;
  if (height === SPRITE_VERSIONS[3].height) return 3;
  return null;
}

export function framesForState(state, version = 3) {
  const row = STATE_ROWS[state] ?? 0;
  void version;
  switch (state) {
    case 'idle':
      return IDLE_DURATIONS_MS.map((durationMs, col) => ({ row, col, durationMs }));
    case 'running-right':
    case 'running-left':
      return [0, 1, 2, 3].map((col) => ({ row, col, durationMs: 95 }));
    case 'waving':
      return [0, 1, 2, 3, 4, 5].map((col) => ({ row, col, durationMs: 120 }));
    case 'jumping':
      return [0, 1, 2, 3, 4, 5].map((col) => ({ row, col, durationMs: 90 }));
    case 'failed':
      return [0, 1, 2, 3].map((col) => ({ row, col, durationMs: 220 }));
    case 'waiting':
      return [0, 1, 2, 3, 4, 5].map((col) => ({ row, col, durationMs: 200 }));
    case 'running':
      return [0, 1, 2, 3, 4, 5].map((col) => ({ row, col, durationMs: 130 }));
    case 'review':
      return [0, 1, 2, 3, 4, 5].map((col) => ({ row, col, durationMs: 145 }));
    default:
      return IDLE_DURATIONS_MS.map((durationMs, col) => ({ row: 0, col, durationMs }));
  }
}

export function directionalFrames(headingDegrees, version = 3) {
  const normalized = ((Math.round(headingDegrees / 45) * 45) % 360 + 360) % 360;
  const row = version === 3 ? (DIRECTION_ROWS_V3[normalized] ?? 16) : normalized >= 180 ? 2 : 1;
  return [0, 1, 2, 3].map((col) => ({ row, col, durationMs: 85 }));
}

export function headingFromVelocityYDown(vx, vy) {
  if (!Number.isFinite(vx) || !Number.isFinite(vy)) return null;
  if (Math.hypot(vx, vy) <= 55) return null;
  // Screen Y increases downward, so negate vy to convert into clockwise compass degrees (0° = Up).
  const deg = ((Math.atan2(vx, -vy) * 180) / Math.PI + 360) % 360;
  if (!Number.isFinite(deg)) return null;
  return (Math.round(deg / 45) * 45) % 360;
}

export function gazeCellYDown(mascotCenterPhys, targetPhys, scaleFactor, version = 3) {
  if (version !== 2 && version !== 3) return null;
  if (!mascotCenterPhys || !targetPhys) return null;
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) return null;
  const cx = mascotCenterPhys.x;
  const cy = mascotCenterPhys.y;
  const tx = targetPhys.x;
  const ty = targetPhys.y;
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(tx) || !Number.isFinite(ty)) {
    return null;
  }

  // Convert physical Y-down screen delta to logical Y-up coordinates (0° = Up, 90° = Right).
  const dx = (tx - cx) / scaleFactor;
  const dyUp = -(ty - cy) / scaleFactor;
  const dist = Math.hypot(dx, dyUp);
  if (!Number.isFinite(dist)) return null;
  if (dist < 24) {
    return version === 3 ? { row: 0, col: 6 } : null;
  }
  if (dist > 620) return null;

  const deg = ((Math.atan2(dx, dyUp) * 180) / Math.PI + 360) % 360;
  if (!Number.isFinite(deg)) return null;
  const idx = ((Math.floor((deg + 11.25) / 22.5) % 16) + 16) % 16;
  return { row: 9 + Math.floor(idx / 8), col: idx % 8 };
}

export function aggregatePetState(sessions = [], pendingApprovals = []) {
  if (Array.isArray(pendingApprovals) && pendingApprovals.length > 0) return 'waiting';
  const active = Array.isArray(sessions) ? sessions.filter((s) => s && !s.isWelcomeCard) : [];
  if (active.some((s) => s.status === 'failed' && s.isUnread)) return 'failed';
  if (active.some((s) => s.status === 'waiting')) return 'waiting';
  if (active.some((s) => s.status === 'running')) return 'running';
  if (active.some((s) => s.status === 'review' && s.isUnread)) return 'review';
  return 'idle';
}

export function unreadOrActiveCount(sessions = [], pendingApprovals = []) {
  const approvalCount = Array.isArray(pendingApprovals) ? pendingApprovals.length : 0;
  const activeCount = Array.isArray(sessions)
    ? sessions.filter(
        (s) =>
          s &&
          (s.status === 'running' || s.status === 'waiting' || s.status === 'failed' || Boolean(s.isUnread)),
      ).length
    : 0;
  return approvalCount + activeCount;
}
