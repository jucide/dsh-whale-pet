// Pure physical-pixel layout, mixed-DPI bounds, quadrant flip, throw physics, and edge-stash math (Y-down).

import { CANVAS_WIDTH, CANVAS_HEIGHT, mascotHeightPx } from './constants.js';

const PILL_WIDTH = 104;
const PILL_HEIGHT = 40;
const EDGE_MARGIN_BOTTOM = 16;
const EDGE_MARGIN_TOP = 16;
const PILL_GAP_AND_HEIGHT = 62; // 6px gap + 40px pill + 16px bottom margin
const PILL_OFFSET_DOWN = 46; // 6px gap + 40px pill
const EDGE_STASH_TRIGGER_PX = 26;
const EDGE_STASH_HIDDEN_RATIO = 0.48;
const UNSTASH_INSET_PX = 24;
const MAX_THROW_SPEED = 2000;
const THROW_BOUNCE = 0.42;
const THROW_DECAY_BASE = 0.0022;
const THROW_STOP_SPEED = 30;
const THROW_MAX_SECONDS = 3.5;

function safeScale(monitor) {
  const s = monitor && Number.isFinite(monitor.scaleFactor) && monitor.scaleFactor > 0 ? monitor.scaleFactor : 1;
  return s;
}

export function mascotRectInCanvas(settings, expandsUpward = true, canvasHeight = CANVAS_HEIGHT) {
  const effectiveH =
    Number.isFinite(canvasHeight) && canvasHeight > 0 ? Math.min(CANVAS_HEIGHT, canvasHeight) : CANVAS_HEIGHT;
  if (settings && settings.pureMiniMode) {
    const left = (CANVAS_WIDTH - PILL_WIDTH) / 2;
    const top = expandsUpward ? Math.max(0, effectiveH - PILL_HEIGHT - EDGE_MARGIN_BOTTOM) : EDGE_MARGIN_TOP;
    return { left, top, width: PILL_WIDTH, height: PILL_HEIGHT };
  }
  const width =
    settings && Number.isFinite(settings.mascotWidthPx) && settings.mascotWidthPx > 0
      ? settings.mascotWidthPx
      : 112;
  const height = mascotHeightPx(width);
  const left = (CANVAS_WIDTH - width) / 2;
  const top = expandsUpward ? Math.max(0, effectiveH - height - PILL_GAP_AND_HEIGHT) : EDGE_MARGIN_TOP;
  return { left, top, width, height };
}

export function pillBottomInCanvas(settings, expandsUpward = true, canvasHeight = CANVAS_HEIGHT) {
  const effectiveH =
    Number.isFinite(canvasHeight) && canvasHeight > 0 ? Math.min(CANVAS_HEIGHT, canvasHeight) : CANVAS_HEIGHT;
  const rect = mascotRectInCanvas(settings, expandsUpward, effectiveH);
  if (settings && settings.pureMiniMode) {
    return rect.top + rect.height;
  }
  if (expandsUpward) {
    return effectiveH - EDGE_MARGIN_BOTTOM;
  }
  return Math.min(effectiveH - EDGE_MARGIN_BOTTOM, rect.top + rect.height + PILL_OFFSET_DOWN);
}

export function panelBoundsPhysical(monitor, settings, expandsUpward = true, canvasHeight = CANVAS_HEIGHT) {
  const scale = safeScale(monitor);
  const full = monitor.full;
  const work = monitor.workArea || full;
  const anchor = mascotRectInCanvas(settings, expandsUpward, canvasHeight);
  const pillBottom = pillBottomInCanvas(settings, expandsUpward, canvasHeight);

  const minX = full.x - anchor.left * scale + 8 * scale;
  const maxX = full.x + full.width - (anchor.left + anchor.width) * scale - 8 * scale;
  const minY = work.y - anchor.top * scale + 6 * scale;
  const maxY = full.y + full.height - pillBottom * scale - 2 * scale;
  const normMaxX = minX <= maxX ? maxX : minX;
  const normMaxY = minY <= maxY ? maxY : minY;
  return { minX, maxX: normMaxX, minY, maxY: normMaxY };
}

export function clampOriginPhysical(winPosPhys, monitor, settings, expandsUpward = true, canvasHeight = CANVAS_HEIGHT) {
  const bounds = panelBoundsPhysical(monitor, settings, expandsUpward, canvasHeight);
  const rawX = winPosPhys && Number.isFinite(winPosPhys.x) ? winPosPhys.x : bounds.minX;
  const rawY = winPosPhys && Number.isFinite(winPosPhys.y) ? winPosPhys.y : bounds.minY;
  const x = Math.max(bounds.minX, Math.min(bounds.maxX, rawX));
  const y = Math.max(bounds.minY, Math.min(bounds.maxY, rawY));
  return { x, y };
}

export function computeQuadrantFlip(winYPhys, monitor, settings, expandsUpward = true, canvasHeight = CANVAS_HEIGHT) {
  if (!Number.isFinite(winYPhys)) return { expandsUpward, deltaY: 0 };
  const scale = safeScale(monitor);
  const work = monitor.workArea || monitor.full;
  const workMidY = work.y + work.height / 2;
  const rect = mascotRectInCanvas(settings, expandsUpward, canvasHeight);
  const mascotCenterY = winYPhys + (rect.top + rect.height / 2) * scale;
  const threshold = expandsUpward ? workMidY - 40 * scale : workMidY + 20 * scale;
  const shouldExpandUp = mascotCenterY > threshold;

  if (shouldExpandUp === expandsUpward) {
    return { expandsUpward, deltaY: 0 };
  }
  const newRect = mascotRectInCanvas(settings, shouldExpandUp, canvasHeight);
  return {
    expandsUpward: shouldExpandUp,
    deltaY: (rect.top - newRect.top) * scale,
  };
}

export function computeDragVelocity(samples, nowSec, scaleFactor = 1) {
  if (!Array.isArray(samples) || samples.length < 2) return { vx: 0, vy: 0 };
  const scale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  const newest = samples[samples.length - 1];
  const oldest = samples[0];
  if (
    !newest ||
    !oldest ||
    !Number.isFinite(nowSec) ||
    !Number.isFinite(newest.t) ||
    !Number.isFinite(oldest.t) ||
    nowSec - newest.t > 0.07
  ) {
    return { vx: 0, vy: 0 };
  }
  const dt = newest.t - oldest.t;
  if (!Number.isFinite(dt) || dt <= 0.004) return { vx: 0, vy: 0 };

  const rawVX = (newest.x - oldest.x) / (dt * scale);
  const rawVY = (newest.y - oldest.y) / (dt * scale);
  if (!Number.isFinite(rawVX) || !Number.isFinite(rawVY)) return { vx: 0, vy: 0 };
  return {
    vx: Math.max(-MAX_THROW_SPEED, Math.min(MAX_THROW_SPEED, rawVX)),
    vy: Math.max(-MAX_THROW_SPEED, Math.min(MAX_THROW_SPEED, rawVY)),
  };
}

export function stepThrowPhysics(
  state,
  dt,
  monitor,
  settings,
  expandsUpward = true,
  canvasHeight = CANVAS_HEIGHT,
) {
  const scale = safeScale(monitor);
  if (
    !state ||
    !Number.isFinite(state.vx) ||
    !Number.isFinite(state.vy) ||
    !Number.isFinite(state.x) ||
    !Number.isFinite(state.y) ||
    !Number.isFinite(state.elapsed) ||
    state.elapsed > THROW_MAX_SECONDS
  ) {
    return {
      x: state && Number.isFinite(state.x) ? state.x : 0,
      y: state && Number.isFinite(state.y) ? state.y : 0,
      vx: 0,
      vy: 0,
      elapsed: state && Number.isFinite(state.elapsed) ? state.elapsed : THROW_MAX_SECONDS,
      done: true,
    };
  }

  const clampedDt = Math.min(0.033, Math.max(0.004, Number.isFinite(dt) ? dt : 0.016));
  const bounds = panelBoundsPhysical(monitor, settings, expandsUpward, canvasHeight);

  let x = state.x + state.vx * scale * clampedDt;
  let y = state.y + state.vy * scale * clampedDt;
  let vx = state.vx;
  let vy = state.vy;

  if (x < bounds.minX) {
    x = bounds.minX;
    if (vx < 0) vx = -vx * THROW_BOUNCE;
  } else if (x > bounds.maxX) {
    x = bounds.maxX;
    if (vx > 0) vx = -vx * THROW_BOUNCE;
  }

  if (y < bounds.minY) {
    y = bounds.minY;
    if (vy < 0) vy = -vy * THROW_BOUNCE;
  } else if (y > bounds.maxY) {
    y = bounds.maxY;
    if (vy > 0) vy = -vy * THROW_BOUNCE;
  }

  const decay = Math.pow(THROW_DECAY_BASE, clampedDt);
  vx *= decay;
  vy *= decay;
  const elapsed = (Number.isFinite(state.elapsed) ? state.elapsed : 0) + clampedDt;
  const done = Math.hypot(vx, vy) < THROW_STOP_SPEED || elapsed > THROW_MAX_SECONDS;
  return { x, y, vx, vy, elapsed, done };
}

function hasAdjacentMonitorOnEdge(monitor, edge, monitors, mascotCenterY) {
  const list = Array.isArray(monitors)
    ? monitors
    : monitors && Array.isArray(monitors.monitors)
      ? monitors.monitors
      : null;
  if (!list || list.length <= 1 || !monitor || !monitor.full) return false;
  const scale = safeScale(monitor);
  const seamTol = Math.max(8, Math.round(8 * scale));
  const full = monitor.full;

  for (const other of list) {
    if (!other || other === monitor || (monitor.id && other.id === monitor.id) || !other.full) {
      continue;
    }
    const of = other.full;
    const verticallyAdjacent = Number.isFinite(mascotCenterY)
      ? mascotCenterY >= of.y - seamTol && mascotCenterY <= of.y + of.height + seamTol
      : of.y < full.y + full.height && of.y + of.height > full.y;
    if (!verticallyAdjacent) continue;

    if (edge === 'left') {
      if (of.x < full.x && of.x + of.width >= full.x - seamTol) {
        return true;
      }
    } else if (edge === 'right') {
      const rightEdge = full.x + full.width;
      if (of.x + of.width > rightEdge && of.x <= rightEdge + seamTol) {
        return true;
      }
    }
  }
  return false;
}

export function stashedOriginPhysical(
  winPosPhys,
  edge,
  monitor,
  settings,
  expandsUpward = true,
  canvasHeight = CANVAS_HEIGHT,
) {
  const scale = safeScale(monitor);
  const full = monitor.full;
  const bounds = panelBoundsPhysical(monitor, settings, expandsUpward, canvasHeight);
  const anchor = mascotRectInCanvas(settings, expandsUpward, canvasHeight);
  const x =
    edge === 'left'
      ? full.x - anchor.left * scale - anchor.width * EDGE_STASH_HIDDEN_RATIO * scale
      : full.x +
        full.width -
        (anchor.left + anchor.width) * scale +
        anchor.width * EDGE_STASH_HIDDEN_RATIO * scale;
  const rawY = winPosPhys && Number.isFinite(winPosPhys.y) ? winPosPhys.y : bounds.minY;
  const y = Math.max(bounds.minY, Math.min(bounds.maxY, rawY));
  return { x, y };
}

export function checkEdgeStashPhysical(
  winPosPhys,
  monitor,
  settings,
  expandsUpward = true,
  monitors = null,
  canvasHeight = CANVAS_HEIGHT,
) {
  if (!settings || !settings.edgeStashEnabled || settings.pureMiniMode) return null;
  if (!winPosPhys || !Number.isFinite(winPosPhys.x) || !Number.isFinite(winPosPhys.y)) return null;
  const scale = safeScale(monitor);
  const full = monitor.full;
  const anchor = mascotRectInCanvas(settings, expandsUpward, canvasHeight);
  const mascotCenterX = winPosPhys.x + (anchor.left + anchor.width / 2) * scale;
  const mascotCenterY = winPosPhys.y + (anchor.top + anchor.height / 2) * scale;

  if (mascotCenterX < full.x + EDGE_STASH_TRIGGER_PX * scale) {
    if (hasAdjacentMonitorOnEdge(monitor, 'left', monitors, mascotCenterY)) return null;
    const pos = stashedOriginPhysical(winPosPhys, 'left', monitor, settings, expandsUpward, canvasHeight);
    return { edge: 'left', x: pos.x, y: pos.y };
  }
  if (mascotCenterX > full.x + full.width - EDGE_STASH_TRIGGER_PX * scale) {
    if (hasAdjacentMonitorOnEdge(monitor, 'right', monitors, mascotCenterY)) return null;
    const pos = stashedOriginPhysical(winPosPhys, 'right', monitor, settings, expandsUpward, canvasHeight);
    return { edge: 'right', x: pos.x, y: pos.y };
  }
  return null;
}

export function unstashTargetPhysical(
  winPosPhys,
  edge,
  monitor,
  settings,
  expandsUpward = true,
  canvasHeight = CANVAS_HEIGHT,
) {
  const scale = safeScale(monitor);
  const full = monitor.full;
  const bounds = panelBoundsPhysical(monitor, settings, expandsUpward, canvasHeight);
  const anchor = mascotRectInCanvas(settings, expandsUpward, canvasHeight);
  const x =
    edge === 'left'
      ? full.x - anchor.left * scale + UNSTASH_INSET_PX * scale
      : full.x + full.width - (anchor.left + anchor.width) * scale - UNSTASH_INSET_PX * scale;
  const rawY = winPosPhys && Number.isFinite(winPosPhys.y) ? winPosPhys.y : bounds.minY;
  const y = Math.max(bounds.minY, Math.min(bounds.maxY, rawY));
  return { x, y };
}

export function defaultSpawnOriginPhysical(monitor, settings, canvasHeight = CANVAS_HEIGHT) {
  const scale = safeScale(monitor);
  const work = monitor.workArea || monitor.full;
  const width =
    settings && Number.isFinite(settings.mascotWidthPx) && settings.mascotWidthPx > 0
      ? settings.mascotWidthPx
      : 112;
  const height = mascotHeightPx(width);
  const anchor = mascotRectInCanvas(settings, true, canvasHeight);
  const mascotLeft = work.x + work.width - (width + 180) * scale;
  const mascotTop = work.y + work.height - (height + 36) * scale;
  return {
    x: mascotLeft - anchor.left * scale,
    y: mascotTop - anchor.top * scale,
  };
}

export function findMonitorForPoint(monitorsInfo, pointPhys) {
  const list = monitorsInfo && Array.isArray(monitorsInfo.monitors) ? monitorsInfo.monitors : [];
  if (list.length === 0) return null;
  if (pointPhys && Number.isFinite(pointPhys.x) && Number.isFinite(pointPhys.y)) {
    const hit = list.find(
      (m) =>
        pointPhys.x >= m.full.x &&
        pointPhys.x < m.full.x + m.full.width &&
        pointPhys.y >= m.full.y &&
        pointPhys.y < m.full.y + m.full.height,
    );
    if (hit) return hit;

    let best = null;
    let bestDistSq = Infinity;
    for (const m of list) {
      const cx = Math.max(m.full.x, Math.min(m.full.x + m.full.width, pointPhys.x));
      const cy = Math.max(m.full.y, Math.min(m.full.y + m.full.height, pointPhys.y));
      const dx = pointPhys.x - cx;
      const dy = pointPhys.y - cy;
      const distSq = dx * dx + dy * dy;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        best = m;
      }
    }
    if (best) return best;
  }
  const active = list.find((m) => m.id === monitorsInfo.activeMonitorId);
  return active || list[0];
}
