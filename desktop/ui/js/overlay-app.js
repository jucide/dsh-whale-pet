// 1:1 macOS-parity Overlay Controller for dsh-whale-pet (zero-bundler Tauri v2 ESM).

import {
  CANVAS_HEIGHT,
  BUILT_IN_PETS,
  STATUS_META,
  DEFAULT_SETTINGS,
  normalizeSettings,
  mascotHeightPx,
  relativeTimeText,
  isImagePath,
  basenameFromPath,
} from './constants.js';
import {
  framesForState,
  directionalFrames,
  gazeCellYDown,
  headingFromVelocityYDown,
  aggregatePetState,
  unreadOrActiveCount,
} from './sprite-timing.js';
import {
  mascotRectInCanvas,
  computeQuadrantFlip,
  computeDragVelocity,
  stepThrowPhysics,
  stashedOriginPhysical,
  checkEdgeStashPhysical,
  unstashTargetPhysical,
  defaultSpawnOriginPhysical,
  clampOriginPhysical,
  findMonitorForPoint,
} from './physics.js';
import { warmUpAudioOnGesture, playStatusSound, playPopSound } from './sound-synth.js';
import { spriteCache } from './sprite-renderer.js';

function getTauriGlobal() {
  return typeof window !== 'undefined' ? window.__TAURI__ || null : null;
}

const invoke = (cmd, args = {}) => {
  const tauri = getTauriGlobal();
  return tauri && tauri.core && typeof tauri.core.invoke === 'function'
    ? tauri.core.invoke(cmd, args)
    : Promise.resolve(null);
};

const listen = (event, handler) => {
  const tauri = getTauriGlobal();
  return tauri && tauri.event && typeof tauri.event.listen === 'function'
    ? tauri.event.listen(event, handler)
    : Promise.resolve(() => {});
};

spriteCache.setInvoke(invoke);

const APPROVAL_SEEN_TTL_MS = 10 * 60 * 1000;
const MAX_SEEN_APPROVAL_IDS = 128;

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_PATHS = {
  chevronUp: [['polyline', { points: '6 15 12 9 18 15' }]],
  chevronDown: [['polyline', { points: '6 9 12 15 18 9' }]],
  shield: [
    ['path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z' }],
    ['line', { x1: '12', y1: '8', x2: '12', y2: '12' }],
    ['line', { x1: '12', y1: '16', x2: '12.01', y2: '16' }],
  ],
  check: [['polyline', { points: '20 6 9 17 4 12' }]],
  cross: [
    ['line', { x1: '18', y1: '6', x2: '6', y2: '18' }],
    ['line', { x1: '6', y1: '6', x2: '18', y2: '18' }],
  ],
  external: [
    ['path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }],
    ['polyline', { points: '15 3 21 3 21 9' }],
    ['line', { x1: '10', y1: '14', x2: '21', y2: '3' }],
  ],
  bell: [
    ['path', { d: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9' }],
    ['path', { d: 'M13.73 21a2 2 0 0 1-3.46 0' }],
  ],
  bellSlash: [
    ['path', { d: 'M13.73 21a2 2 0 0 1-3.46 0' }],
    ['path', { d: 'M18.63 13A17.89 17.89 0 0 1 18 8' }],
    ['path', { d: 'M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14' }],
    ['path', { d: 'M18 8a6 6 0 0 0-9.33-5' }],
    ['line', { x1: '1', y1: '1', x2: '23', y2: '23' }],
  ],
  photo: [
    ['rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' }],
    ['circle', { cx: '8.5', cy: '8.5', r: '1.5' }],
    ['polyline', { points: '21 15 16 10 5 21' }],
  ],
  doc: [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
    ['polyline', { points: '14 2 14 8 20 8' }],
  ],
  sendArrow: [
    ['line', { x1: '12', y1: '19', x2: '12', y2: '5' }],
    ['polyline', { points: '6 11 12 5 18 11' }],
  ],
};

function setSvgShapes(svg, shapes) {
  svg.replaceChildren();
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, v);
    }
    svg.appendChild(node);
  }
}

function makeSvg(shapes, size = 12, strokeWidth = 2.1) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', String(strokeWidth));
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  setSvgShapes(svg, shapes);
  return svg;
}

function colorWithAlpha(color, alpha) {
  if (typeof color === 'string' && color.startsWith('rgb(') && color.endsWith(')')) {
    return `${color.slice(0, -1).replace('rgb(', 'rgba(')}, ${alpha})`;
  }
  return color;
}

const el = {
  root: document.getElementById('overlay-root'),
  aux: document.getElementById('auxiliary-surfaces'),
  approvalBanner: document.getElementById('approval-banner'),
  activityStack: document.getElementById('activity-stack'),
  stackConnDot: document.getElementById('stack-conn-dot'),
  stackConnPill: document.getElementById('stack-conn-pill'),
  stackHeaderSpacer: document.getElementById('stack-header-spacer'),
  stackRefreshBtn: document.getElementById('stack-refresh-btn'),
  stackCloseBtn: document.getElementById('stack-close-btn'),
  stackEmpty: document.getElementById('stack-empty'),
  stackEmptySub: document.getElementById('stack-empty-sub'),
  stackList: document.getElementById('stack-list'),
  quickChat: document.getElementById('quick-chat'),
  qcAttachments: document.getElementById('qc-attachments'),
  qcInput: document.getElementById('qc-input'),
  qcFeedback: document.getElementById('qc-feedback'),
  qcAppshotBtn: document.getElementById('qc-appshot-btn'),
  qcAttachBtn: document.getElementById('qc-attach-btn'),
  qcCloseBtn: document.getElementById('qc-close-btn'),
  qcSendBtn: document.getElementById('qc-send-btn'),
  petAnchor: document.getElementById('pet-anchor'),
  petMascot: document.getElementById('pet-mascot'),
  petCanvasWrap: document.getElementById('pet-canvas-wrap'),
  spriteCanvas: document.getElementById('sprite-canvas'),
  statusDot: document.getElementById('status-dot'),
  fileDropRing: document.getElementById('file-drop-ring'),
  pillAnchor: document.getElementById('pill-anchor'),
  miniPill: document.getElementById('mini-pill'),
  pillChatBtn: document.getElementById('pill-chat-btn'),
  pillActivityBtn: document.getElementById('pill-activity-btn'),
  pillActivityBadge: document.getElementById('pill-activity-badge'),
  pillActivityChevron: document.getElementById('pill-activity-chevron'),
  contextMenu: document.getElementById('context-menu'),
  ctxSettingsBtn: document.getElementById('ctx-settings-btn'),
  ctxHideBtn: document.getElementById('ctx-hide-btn'),
  petAndPillStack: document.getElementById('pet-and-pill-stack'),
};

const state = {
  settings: normalizeSettings(DEFAULT_SETTINGS),
  pets: [...BUILT_IN_PETS],
  bridge: {
    connected: false,
    clientConnected: false,
    sessions: [],
    pendingApprovals: [],
  },
  capabilities: {
    globalCursor: true,
    absolutePosition: true,
    isWayland: false,
    platform: 'unknown',
  },
  shortcutLabel: 'Alt+Shift+Space',
  isVisible: true,
  revealPaintPending: false,
  revealPaintTimer: null,
  revealRepaintTimer: null,
  powerPaused: false,
  lowPowerMode: false,
  monitorsInfo: null,
  currentScaleFactor: 1,
  winPosPhys: { x: 0, y: 0 },
  expandsUpward: true,

  isActivityStackOpen: false,
  isQuickChatOpen: false,
  isContextMenuOpen: false,
  isHoveringPet: false,
  isPointerNearPet: false,
  isFileDropTargeted: false,
  isDragging: false,

  quickChatDraft: '',
  quickChatAttachments: [],
  quickChatSending: false,
  quickChatFeedback: null,
  quickChatFeedbackKind: 'error',
  quickChatFallbackTimer: null,
  lastWokenFromHiddenAt: 0,
  lastCompositionEndAt: 0,

  seenApprovalIds: new Map(),
  resolvingApprovalIds: new Set(),

  activeOverrideState: null,
  overrideTimer: null,
  celebrationTimer: null,
  celebrationExpired: false,
  lastCelebrationState: null,
  directionalHeading: null,
  lastHeadingSwitchSec: 0,
  currentGazeCell: null,
  lastCursorPhys: null,
  lastEffectiveAnimState: 'idle',
  lastDirectionalHeading: null,

  frameTimer: null,
  frameSeq: [],
  frameIndex: 0,
  currentLoopKey: '',
  renderToken: 0,
  lastDrawnSpriteKey: '',
  dprMql: null,
  dprListener: null,

  lastGlassTintOpacity: null,
  lastMascotSizeKey: '',
  lastStatusDotKey: 'hidden',
  lastPillChevronDir: 'up',
  lastQcSendBtnSending: false,
  lastQuickChatInputHeightDraft: null,
  wasQuickChatOpen: false,

  dragPointerId: null,
  dragTargetEl: null,
  dragIsPureMiniTap: false,
  dragIsDoubleTap: false,
  dragDismissedContextMenu: false,
  dragToken: 0,
  lastPrimaryTapAt: 0,
  lastPrimaryTapTarget: null,
  lastPrimaryTapClient: { x: 0, y: 0 },
  petDoubleClickRevert: null,
  dragStartLocalX: 0,
  dragStartPointerClient: { x: 0, y: 0 },
  dragOrigin: null,
  dragStartPending: false,
  dragEndedBeforeStart: false,
  dragStepping: false,
  dragStepQueued: false,
  dragDidMove: false,
  dragSamples: [],
  dragNativeFallbackTriggered: false,

  throwRafId: null,
  unstashRafId: null,
  rectReportRafId: null,
  lastRectPayloadKey: '',
  saveTimer: null,
  relativeTimeTimer: null,
  isPickingFiles: false,
  isCapturingAppshot: false,
  suppressOutsideClickUntil: 0,
};

function currentPet() {
  return state.pets.find((p) => p.id === state.settings.selectedPetId) || state.pets[0] || BUILT_IN_PETS[0];
}

function currentDpr() {
  return typeof window !== 'undefined' &&
    Number.isFinite(window.devicePixelRatio) &&
    window.devicePixelRatio > 0
    ? window.devicePixelRatio
    : 1;
}

function isPowerPaused() {
  if (state.powerPaused) return true;
  if (typeof document !== 'undefined' && document.hidden) {
    return !state.revealPaintPending;
  }
  return false;
}

function clearRevealPaintGrace() {
  state.revealPaintPending = false;
  if (state.revealPaintTimer !== null) {
    clearTimeout(state.revealPaintTimer);
    state.revealPaintTimer = null;
  }
  if (state.revealRepaintTimer !== null) {
    clearTimeout(state.revealRepaintTimer);
    state.revealRepaintTimer = null;
  }
}

function armRevealPaintGrace(durationMs = 1500) {
  state.revealPaintPending = true;
  if (state.revealPaintTimer !== null) {
    clearTimeout(state.revealPaintTimer);
  }
  state.revealPaintTimer = setTimeout(() => {
    state.revealPaintTimer = null;
    state.revealPaintPending = false;
    if (isPowerPaused()) {
      stopFrameTimer();
      el.petCanvasWrap.classList.remove('floating');
      syncRelativeTimeTimer();
    }
  }, durationMs);
}

function effectiveCanvasHeight() {
  if (typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0) {
    return Math.min(CANVAS_HEIGHT, window.innerHeight);
  }
  return CANVAS_HEIGHT;
}

function redrawCurrentSpriteFrameNow() {
  if (!state.isVisible || state.settings.pureMiniMode || isPowerPaused()) return;
  spriteCache.invalidateCanvas(el.spriteCanvas);
  state.lastDrawnSpriteKey = '';
  const pet = currentPet();
  const eff = effectiveAnimationState();
  if (state.currentGazeCell && eff === 'idle' && state.directionalHeading === null) {
    const token = ++state.renderToken;
    drawSpriteFrame(pet, state.currentGazeCell.row, state.currentGazeCell.col, token);
    return;
  }
  if ((state.settings.stashedEdge || state.lowPowerMode) && state.directionalHeading === null && eff === 'idle') {
    const token = ++state.renderToken;
    drawSpriteFrame(pet, 0, 0, token);
    return;
  }
  if (state.frameSeq.length > 0 && state.frameTimer !== null) {
    const spec = state.frameSeq[state.frameIndex % state.frameSeq.length];
    const token = ++state.renderToken;
    drawSpriteFrame(pet, spec.row, spec.col, token);
    return;
  }
  refreshAnimationLoop(true);
}

function finalizeRevealPaintAndRects() {
  if (!state.isVisible) return;
  armRevealPaintGrace();
  state.lastRectPayloadKey = '';
  spriteCache.invalidateCanvas(el.spriteCanvas);
  state.lastDrawnSpriteKey = '';
  renderAll();
  refreshAnimationLoop(true);
  reportInteractiveRectsNow(true);
  if (state.revealRepaintTimer !== null) {
    clearTimeout(state.revealRepaintTimer);
  }
  state.revealRepaintTimer = setTimeout(() => {
    state.revealRepaintTimer = null;
    if (!state.isVisible) return;
    renderAll();
    redrawCurrentSpriteFrameNow();
    reportInteractiveRectsNow(true);
  }, 120);
}

function activeMonitor() {
  if (!state.monitorsInfo) return null;
  const scale =
    Number.isFinite(state.currentScaleFactor) && state.currentScaleFactor > 0
      ? state.currentScaleFactor
      : Number.isFinite(state.monitorsInfo.scaleFactor) && state.monitorsInfo.scaleFactor > 0
        ? state.monitorsInfo.scaleFactor
        : 1;
  const anchor = mascotRectInCanvas(state.settings, state.expandsUpward, effectiveCanvasHeight());
  const center = {
    x: state.winPosPhys.x + (anchor.left + anchor.width / 2) * scale,
    y: state.winPosPhys.y + (anchor.top + anchor.height / 2) * scale,
  };
  return findMonitorForPoint(state.monitorsInfo, center);
}

function scheduleSaveSettings(immediate = false) {
  if (state.saveTimer !== null) {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
  }
  const payload = normalizeSettings(state.settings);
  const commit = () => {
    invoke('save_settings', { settings: payload }).catch(() => {});
  };
  if (immediate) {
    commit();
  } else {
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      commit();
    }, 200);
  }
}

function persistCurrentDisplayPosition() {
  const mon = activeMonitor();
  if (!mon) return;
  const scale = mon.scaleFactor || 1;
  const anchor = mascotRectInCanvas(state.settings, state.expandsUpward, effectiveCanvasHeight());
  state.settings.positionsByDisplay[mon.id] = {
    centerX: state.winPosPhys.x + (anchor.left + anchor.width / 2) * scale,
    centerY: state.winPosPhys.y + (anchor.top + anchor.height / 2) * scale,
  };
}

async function applyWindowPosition(x, y) {
  const rx = Math.round(x);
  const ry = Math.round(y);
  state.winPosPhys = { x: rx, y: ry };
  if (state.capabilities.absolutePosition) {
    await invoke('set_window_position', { x: rx, y: ry }).catch(() => {});
  }
}

async function refreshMonitorsInfo() {
  const info = await invoke('get_monitors_info').catch(() => null);
  if (info && Array.isArray(info.monitors) && info.monitors.length > 0) {
    state.monitorsInfo = info;
    if (Number.isFinite(info.scaleFactor) && info.scaleFactor > 0) {
      state.currentScaleFactor = info.scaleFactor;
    }
    if (Number.isFinite(info.winX) && Number.isFinite(info.winY) && !state.isDragging) {
      state.winPosPhys = { x: info.winX, y: info.winY };
    }
  }
  return state.monitorsInfo;
}

function updateQuadrantLayout() {
  if (state.isDragging) return 0;
  const mon = activeMonitor();
  if (!mon) return 0;
  const flip = computeQuadrantFlip(
    state.winPosPhys.y,
    mon,
    state.settings,
    state.expandsUpward,
    effectiveCanvasHeight(),
  );
  if (flip.expandsUpward !== state.expandsUpward) {
    state.expandsUpward = flip.expandsUpward;
    state.winPosPhys.y += flip.deltaY;
    el.root.dataset.expand = state.expandsUpward ? 'up' : 'down';
    if (state.capabilities.absolutePosition) {
      invoke('set_window_position', {
        x: Math.round(state.winPosPhys.x),
        y: Math.round(state.winPosPhys.y),
      }).catch(() => {});
    }
    renderAll();
    scheduleInteractiveRectsReport();
  }
  return flip.deltaY;
}

function clampToCurrentMonitor() {
  const mon = activeMonitor();
  if (!mon) return;
  updateQuadrantLayout();
  const clamped = clampOriginPhysical(
    state.winPosPhys,
    mon,
    state.settings,
    state.expandsUpward,
    effectiveCanvasHeight(),
  );
  const rx = Math.round(clamped.x);
  const ry = Math.round(clamped.y);
  const prevX = Math.round(state.winPosPhys.x);
  const prevY = Math.round(state.winPosPhys.y);
  state.winPosPhys = { x: rx, y: ry };
  if ((rx !== prevX || ry !== prevY) && state.capabilities.absolutePosition) {
    invoke('set_window_position', { x: rx, y: ry }).catch(() => {});
  }
}

function cancelMotionAnimations() {
  if (state.throwRafId !== null) {
    cancelAnimationFrame(state.throwRafId);
    state.throwRafId = null;
  }
  if (state.unstashRafId !== null) {
    cancelAnimationFrame(state.unstashRafId);
    state.unstashRafId = null;
  }
}

async function restoreInitialPlacement() {
  if (!state.monitorsInfo) {
    await refreshMonitorsInfo();
  }
  const mon = activeMonitor();
  if (!mon || !state.capabilities.absolutePosition) return;
  const scale = mon.scaleFactor || 1;
  const canvasH = effectiveCanvasHeight();
  const saved = state.settings.positionsByDisplay[mon.id];
  let origin;
  if (saved && Number.isFinite(saved.centerX) && Number.isFinite(saved.centerY)) {
    const anchor = mascotRectInCanvas(state.settings, state.expandsUpward, canvasH);
    origin = {
      x: saved.centerX - (anchor.left + anchor.width / 2) * scale,
      y: saved.centerY - (anchor.top + anchor.height / 2) * scale,
    };
  } else {
    origin = defaultSpawnOriginPhysical(mon, state.settings, canvasH);
  }
  state.winPosPhys = origin;
  updateQuadrantLayout();
  if (state.settings.stashedEdge && !state.settings.pureMiniMode) {
    const pos = stashedOriginPhysical(
      state.winPosPhys,
      state.settings.stashedEdge,
      mon,
      state.settings,
      state.expandsUpward,
      canvasH,
    );
    await applyWindowPosition(pos.x, pos.y);
  } else {
    const clamped = clampOriginPhysical(
      state.winPosPhys,
      mon,
      state.settings,
      state.expandsUpward,
      canvasH,
    );
    await applyWindowPosition(clamped.x, clamped.y);
  }
}

function unstashFromEdge() {
  const edge = state.settings.stashedEdge;
  if (!edge) return;
  cancelMotionAnimations();
  state.settings.stashedEdge = null;
  state.isContextMenuOpen = false;
  // Persist cleared stashedEdge immediately so concurrent updates cannot re-stash.
  scheduleSaveSettings(true);

  const mon = activeMonitor();
  if (mon && state.capabilities.absolutePosition) {
    const target = unstashTargetPhysical(
      state.winPosPhys,
      edge,
      mon,
      state.settings,
      state.expandsUpward,
      effectiveCanvasHeight(),
    );
    const startX = state.winPosPhys.x;
    const startY = state.winPosPhys.y;
    const targetX = Math.round(target.x);
    const targetY = Math.round(target.y);
    let lastSentX = Math.round(startX);
    let lastSentY = Math.round(startY);
    const t0 = performance.now();
    const duration = 220;

    const tick = (now) => {
      const p = Math.min(1, (now - t0) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      const rx = Math.round(startX + (target.x - startX) * eased);
      const ry = Math.round(startY + (target.y - startY) * eased);
      if (rx !== lastSentX || ry !== lastSentY) {
        lastSentX = rx;
        lastSentY = ry;
        applyWindowPosition(rx, ry);
      }
      if (p < 1) {
        state.unstashRafId = requestAnimationFrame(tick);
      } else {
        state.unstashRafId = null;
        if (targetX !== lastSentX || targetY !== lastSentY) {
          applyWindowPosition(targetX, targetY);
        }
        persistCurrentDisplayPosition();
        scheduleSaveSettings(true);
        scheduleInteractiveRectsReport();
      }
    };
    state.unstashRafId = requestAnimationFrame(tick);
  }
  renderAll();
  triggerTransientAnimation('waving', 1100);
}

// --- Animation Engine & Gaze Evaluation ---

function evaluateGazeAt(screenX, screenY, winX, winY, scale) {
  const eff = effectiveAnimationState();
  const pet = currentPet();
  const supportsGaze = pet.spriteVersionNumber === 2 || pet.spriteVersionNumber === 3;
  if (
    state.isVisible &&
    !isPowerPaused() &&
    !state.lowPowerMode &&
    state.settings.gazeTrackingEnabled &&
    !state.settings.pureMiniMode &&
    !state.settings.stashedEdge &&
    !state.isDragging &&
    state.directionalHeading === null &&
    eff === 'idle' &&
    supportsGaze &&
    Number.isFinite(screenX) &&
    Number.isFinite(screenY) &&
    Number.isFinite(winX) &&
    Number.isFinite(winY) &&
    Number.isFinite(scale) &&
    scale > 0
  ) {
    const anchor = mascotRectInCanvas(state.settings, state.expandsUpward, effectiveCanvasHeight());
    const centerPhys = {
      x: winX + (anchor.left + anchor.width / 2) * scale,
      y: winY + (anchor.top + anchor.height / 2) * scale,
    };
    return gazeCellYDown(centerPhys, { x: screenX, y: screenY }, scale, pet.spriteVersionNumber);
  }
  return null;
}

function reevaluateGazeFromLastCursor() {
  if (!state.lastCursorPhys) return false;
  const nextGaze = evaluateGazeAt(
    state.lastCursorPhys.x,
    state.lastCursorPhys.y,
    state.winPosPhys.x,
    state.winPosPhys.y,
    state.currentScaleFactor,
  );
  const prevGaze = state.currentGazeCell;
  const changed =
    (prevGaze === null) !== (nextGaze === null) ||
    (prevGaze && nextGaze && (prevGaze.row !== nextGaze.row || prevGaze.col !== nextGaze.col));
  if (changed) {
    state.currentGazeCell = nextGaze;
  }
  return changed;
}

function resetCelebrationWindow(aggState) {
  state.lastCelebrationState = aggState;
  state.celebrationExpired = false;
  if (state.celebrationTimer !== null) {
    clearTimeout(state.celebrationTimer);
  }
  state.celebrationTimer = setTimeout(() => {
    state.celebrationTimer = null;
    state.celebrationExpired = true;
    refreshAnimationLoop(true);
  }, 15000);
}

function effectiveAnimationState() {
  if (state.activeOverrideState) return state.activeOverrideState;
  if (
    state.isHoveringPet &&
    state.settings.hoverJumpEnabled &&
    !state.isDragging &&
    !state.isContextMenuOpen &&
    !state.settings.stashedEdge
  ) {
    return 'jumping';
  }
  const agg = aggregatePetState(state.bridge.sessions, state.bridge.pendingApprovals);
  if (agg === 'review' || agg === 'failed') {
    if (state.lastCelebrationState !== agg) {
      resetCelebrationWindow(agg);
    }
    if (state.celebrationExpired) {
      return 'idle';
    }
  } else if (state.lastCelebrationState !== null) {
    state.lastCelebrationState = null;
    state.celebrationExpired = false;
    if (state.celebrationTimer !== null) {
      clearTimeout(state.celebrationTimer);
      state.celebrationTimer = null;
    }
  }
  return agg;
}

function shouldGentleFloat() {
  return (
    state.isVisible &&
    !isPowerPaused() &&
    !state.lowPowerMode &&
    !state.settings.pureMiniMode &&
    !state.settings.stashedEdge &&
    state.settings.gentleFloatEnabled &&
    !state.isDragging &&
    state.throwRafId === null &&
    effectiveAnimationState() === 'idle'
  );
}

function stopFrameTimer() {
  if (state.frameTimer !== null) {
    clearTimeout(state.frameTimer);
    state.frameTimer = null;
  }
}

async function drawSpriteFrame(pet, row, col, token) {
  if (!pet) return;
  const dpr = currentDpr();
  const frameKey = `${pet.id}|${pet.spriteVersionNumber}|${row}:${col}|${state.settings.mascotWidthPx}|${dpr}`;
  if (frameKey === state.lastDrawnSpriteKey) return;

  const cached = spriteCache.getCachedCell(pet, row, col);
  if (cached) {
    spriteCache.drawCellToCanvas(el.spriteCanvas, cached);
    if (el.spriteCanvas.clientWidth > 0) {
      state.lastDrawnSpriteKey = frameKey;
    }
    return;
  }
  try {
    const cell = await spriteCache.getCell(pet, row, col);
    if (token === state.renderToken && cell) {
      spriteCache.drawCellToCanvas(el.spriteCanvas, cell);
      if (el.spriteCanvas.clientWidth > 0) {
        state.lastDrawnSpriteKey = frameKey;
      }
    }
  } catch {
    // Missing sprite is non-fatal in preview/headless environments.
  }
}

function triggerTransientAnimation(animState, durationMs) {
  if (state.overrideTimer !== null) {
    clearTimeout(state.overrideTimer);
    state.overrideTimer = null;
  }
  if (!animState || animState === 'idle') {
    state.activeOverrideState = null;
    refreshAnimationLoop(true);
    return;
  }
  state.activeOverrideState = animState;
  state.overrideTimer = setTimeout(() => {
    state.overrideTimer = null;
    state.activeOverrideState = null;
    refreshAnimationLoop(true);
  }, Math.max(80, Number(durationMs) || 1000));
  refreshAnimationLoop(true);
}

function scheduleNextFrame() {
  stopFrameTimer();
  if (
    !state.isVisible ||
    state.settings.pureMiniMode ||
    isPowerPaused() ||
    state.frameSeq.length === 0
  ) {
    return;
  }
  const eff = effectiveAnimationState();
  if (state.currentGazeCell && eff === 'idle' && state.directionalHeading === null) return;
  if (
    (state.settings.stashedEdge || state.lowPowerMode) &&
    eff === 'idle' &&
    state.directionalHeading === null
  ) {
    return;
  }

  const pet = currentPet();
  const spec = state.frameSeq[state.frameIndex % state.frameSeq.length];
  const token = ++state.renderToken;
  drawSpriteFrame(pet, spec.row, spec.col, token);

  const delayMs = state.lowPowerMode ? Math.round(spec.durationMs * 1.8) : spec.durationMs;
  state.frameTimer = setTimeout(() => {
    state.frameTimer = null;
    if (state.frameSeq.length === 0 || isPowerPaused()) return;
    state.frameIndex = (state.frameIndex + 1) % state.frameSeq.length;
    scheduleNextFrame();
  }, delayMs);
}

function refreshAnimationLoop(force = false) {
  el.petCanvasWrap.classList.toggle('floating', shouldGentleFloat());

  if (!state.isVisible || state.settings.pureMiniMode || isPowerPaused()) {
    stopFrameTimer();
    return;
  }
  const pet = currentPet();
  const eff = effectiveAnimationState();
  const prevEff = state.lastEffectiveAnimState;
  const prevDir = state.lastDirectionalHeading;
  state.lastEffectiveAnimState = eff;
  state.lastDirectionalHeading = state.directionalHeading;

  if (
    eff === 'idle' &&
    state.directionalHeading === null &&
    (prevEff !== 'idle' || prevDir !== null) &&
    state.lastCursorPhys
  ) {
    reevaluateGazeFromLastCursor();
  }

  if (
    (state.settings.stashedEdge || state.lowPowerMode) &&
    state.directionalHeading === null &&
    eff === 'idle'
  ) {
    stopFrameTimer();
    state.currentGazeCell = null;
    state.currentLoopKey = `${pet.id}|static:idle`;
    const token = ++state.renderToken;
    drawSpriteFrame(pet, 0, 0, token);
    return;
  }

  let key;
  let seq;
  if (state.directionalHeading !== null) {
    state.currentGazeCell = null;
    key = `${pet.id}|dir:${state.directionalHeading}|lpm:${state.lowPowerMode ? 1 : 0}`;
    seq = directionalFrames(state.directionalHeading, pet.spriteVersionNumber);
  } else {
    if (eff !== 'idle') state.currentGazeCell = null;
    key = `${pet.id}|state:${eff}|lpm:${state.lowPowerMode ? 1 : 0}`;
    seq = framesForState(eff, pet.spriteVersionNumber);
  }

  if (state.currentGazeCell && eff === 'idle' && state.directionalHeading === null) {
    stopFrameTimer();
    state.currentLoopKey = key;
    state.frameSeq = seq;
    const token = ++state.renderToken;
    drawSpriteFrame(pet, state.currentGazeCell.row, state.currentGazeCell.col, token);
    return;
  }

  if (!force && key === state.currentLoopKey && state.frameTimer !== null) return;
  state.currentLoopKey = key;
  state.frameSeq = seq;
  state.frameIndex = 0;
  scheduleNextFrame();
}

function watchDevicePixelRatio() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
  const register = () => {
    if (state.dprMql && state.dprListener) {
      try {
        state.dprMql.removeEventListener('change', state.dprListener);
      } catch {
        // Ignore older WebView listener cleanup issues.
      }
    }
    const dpr = currentDpr();
    const mql = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const onChange = () => {
      state.lastDrawnSpriteKey = '';
      register();
      if (state.isVisible && !state.settings.pureMiniMode) {
        refreshAnimationLoop(true);
      }
    };
    state.dprMql = mql;
    state.dprListener = onChange;
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange, { once: true });
    }
  };
  register();
}

// --- Keyed DOM Reconciliation & Rendering ---

function reconcileChildren(container, items, getKey, createNode, updateNode) {
  const existingByKey = new Map();
  for (const child of Array.from(container.children)) {
    const key = child.dataset.itemKey;
    if (key) existingByKey.set(key, child);
  }

  const desiredNodes = [];
  const keepKeys = new Set();
  for (const item of items) {
    const key = String(getKey(item));
    if (keepKeys.has(key)) continue;
    keepKeys.add(key);
    let node = existingByKey.get(key);
    if (!node) {
      node = createNode(item);
      node.dataset.itemKey = key;
    }
    updateNode(node, item);
    desiredNodes.push(node);
  }

  for (const [key, node] of existingByKey.entries()) {
    if (!keepKeys.has(key)) {
      node.remove();
    }
  }

  let cursor = container.firstElementChild;
  for (const node of desiredNodes) {
    if (node !== cursor) {
      container.insertBefore(node, cursor);
    } else {
      cursor = cursor.nextElementSibling;
    }
  }
}

function applyGlassVariables() {
  const nextVal = String(state.settings.glassTintOpacity);
  if (nextVal === state.lastGlassTintOpacity) return;
  state.lastGlassTintOpacity = nextVal;
  document.documentElement.style.setProperty('--glass-tint-opacity', nextVal);
}

function renderStatusDot() {
  const agg = aggregatePetState(state.bridge.sessions, state.bridge.pendingApprovals);
  const visible = agg !== 'idle' && !state.isDragging && !state.settings.pureMiniMode;
  const key = visible ? agg : 'hidden';
  if (key === state.lastStatusDotKey) return;
  state.lastStatusDotKey = key;
  if (visible) {
    const meta = STATUS_META[agg] || STATUS_META.idle;
    el.statusDot.style.background = meta.color;
    el.statusDot.style.boxShadow = `0 0 8px ${colorWithAlpha(meta.color, 0.65)}`;
    el.statusDot.classList.remove('hidden');
  } else {
    el.statusDot.classList.add('hidden');
  }
}

async function handleResolveApproval(id, decision) {
  if (!id || state.resolvingApprovalIds.has(id)) return;
  const shouldLock = decision === 'allow' || decision === 'deny';
  if (shouldLock) {
    state.resolvingApprovalIds.add(id);
    renderApprovalBanner();
    renderActivityStack();
  }
  try {
    await invoke('resolve_approval', { id, decision });
    if (decision === 'allow' && state.isVisible) {
      triggerTransientAnimation('jumping', 700);
    }
  } catch {
    if (shouldLock) {
      state.resolvingApprovalIds.delete(id);
      renderApprovalBanner();
      renderActivityStack();
    }
  } finally {
    if (shouldLock) {
      setTimeout(() => {
        if (state.resolvingApprovalIds.delete(id)) {
          renderApprovalBanner();
          renderActivityStack();
        }
      }, 4000);
    }
  }
}

function createApprovalCardElement() {
  const card = document.createElement('div');
  card.className = 'approval-card';

  const header = document.createElement('div');
  header.className = 'approval-header';
  const shield = makeSvg(ICON_PATHS.shield, 12, 2.2);
  shield.style.color = 'var(--orange)';
  const badge = document.createElement('span');
  badge.className = 'approval-badge';
  const conv = document.createElement('span');
  conv.className = 'approval-conv';
  header.append(shield, badge, conv);

  const detail = document.createElement('div');
  detail.className = 'approval-detail';

  const actions = document.createElement('div');
  actions.className = 'approval-actions';

  const allowBtn = document.createElement('button');
  allowBtn.type = 'button';
  allowBtn.className = 'approval-allow';
  allowBtn.append(makeSvg(ICON_PATHS.check, 10, 2.8));
  const allowText = document.createElement('span');
  allowBtn.append(allowText);
  allowBtn.addEventListener('click', () => {
    void handleResolveApproval(card._reqId, 'allow');
  });

  const denyBtn = document.createElement('button');
  denyBtn.type = 'button';
  denyBtn.className = 'approval-deny';
  denyBtn.append(makeSvg(ICON_PATHS.cross, 10, 2.6));
  const denyText = document.createElement('span');
  denyBtn.append(denyText);
  denyBtn.addEventListener('click', () => {
    void handleResolveApproval(card._reqId, 'deny');
  });

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'approval-open';
  openBtn.title = '在 DeepSeek Harness 主窗口查看';
  openBtn.setAttribute('aria-label', '在 DeepSeek Harness 主窗口查看');
  openBtn.append(makeSvg(ICON_PATHS.external, 12, 2.0));
  openBtn.addEventListener('click', () => {
    void handleResolveApproval(card._reqId, 'open');
  });

  actions.append(allowBtn, denyBtn, openBtn);
  card.append(header, detail, actions);
  card._refs = { badge, conv, detail, allowBtn, allowText, denyBtn, denyText, openBtn };
  return card;
}

function updateApprovalCardElement(card, req) {
  card._reqId = req.id;
  const r = card._refs;
  const badgeText = req.actionBadgeZH || `权限确认 · ${req.toolName || 'tool'}`;
  if (r.badge.textContent !== badgeText) r.badge.textContent = badgeText;
  const convText = req.conversationTitle || '';
  if (r.conv.textContent !== convText) r.conv.textContent = convText;
  const detailText = req.detail || req.summary || '';
  if (r.detail.textContent !== detailText) r.detail.textContent = detailText;
  const allowLabel = req.allowLabel || '允许本次';
  if (r.allowText.textContent !== allowLabel) r.allowText.textContent = allowLabel;
  const denyLabel = req.denyLabel || '拒绝';
  if (r.denyText.textContent !== denyLabel) r.denyText.textContent = denyLabel;

  const isResolving = state.resolvingApprovalIds.has(req.id);
  if (r.allowBtn.disabled !== isResolving) r.allowBtn.disabled = isResolving;
  if (r.denyBtn.disabled !== isResolving) r.denyBtn.disabled = isResolving;
  if (r.openBtn.disabled !== isResolving) r.openBtn.disabled = isResolving;
}

function renderApprovalBanner() {
  const show = state.bridge.pendingApprovals.length > 0 && !state.isActivityStackOpen;
  el.approvalBanner.classList.toggle('hidden', !show);
  if (!show) {
    if (el.approvalBanner.childElementCount > 0) {
      el.approvalBanner.textContent = '';
    }
    return;
  }
  reconcileChildren(
    el.approvalBanner,
    state.bridge.pendingApprovals,
    (req) => `approval:${req.id}`,
    createApprovalCardElement,
    updateApprovalCardElement,
  );
}

function createSessionRowElement() {
  const row = document.createElement('div');
  row.className = 'activity-row';

  const mainBtn = document.createElement('button');
  mainBtn.type = 'button';
  mainBtn.className = 'activity-row-main';
  mainBtn.addEventListener('click', () => {
    state.isActivityStackOpen = false;
    syncRelativeTimeTimer();
    renderAll();
    scheduleInteractiveRectsReport();
    if (row._isWelcomeCard) {
      invoke('dismiss_welcome_card').catch(() => {});
    } else {
      invoke('open_dsh', { conversationId: row._sessionId }).catch(() => {});
    }
  });

  const top = document.createElement('div');
  top.className = 'activity-row-top';
  const dot = document.createElement('span');
  dot.className = 'row-dot';
  const title = document.createElement('span');
  title.className = 'row-title';
  const badge = document.createElement('span');
  badge.className = 'row-badge';
  top.append(dot, title, badge);

  const bottom = document.createElement('div');
  bottom.className = 'activity-row-bottom';
  const subtitle = document.createElement('span');
  subtitle.className = 'row-subtitle';
  const relTime = document.createElement('span');
  relTime.className = 'row-time';
  bottom.append(subtitle, relTime);

  mainBtn.append(top, bottom);

  const muteBtn = document.createElement('button');
  muteBtn.type = 'button';
  muteBtn.className = 'row-mute-btn';
  muteBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    invoke('toggle_mute_session', { sessionId: row._sessionId }).catch(() => {});
  });

  row.append(mainBtn, muteBtn);
  row._refs = { dot, title, badge, subtitle, relTime, muteBtn };
  row._lastStatus = null;
  row._lastMuted = null;
  return row;
}

function updateSessionRowElement(row, item, nowSec) {
  row._sessionId = item.id;
  row._isWelcomeCard = Boolean(item.isWelcomeCard);
  const r = row._refs;
  const status = item.status || 'idle';
  if (row._lastStatus !== status) {
    row._lastStatus = status;
    const meta = STATUS_META[status] || STATUS_META.idle;
    r.dot.style.background = meta.color;
    r.badge.textContent = meta.badgeZH;
    r.badge.style.color = meta.color;
    r.badge.style.background =
      status === 'idle' ? 'rgba(142,142,147,0.16)' : colorWithAlpha(meta.color, 0.14);
  }
  const titleText = item.title || item.id || '';
  if (r.title.textContent !== titleText) r.title.textContent = titleText;
  const subText = item.subtitle || '';
  if (r.subtitle.textContent !== subText) r.subtitle.textContent = subText;
  const timeText = relativeTimeText(item.updatedAt, nowSec);
  if (r.relTime.textContent !== timeText) r.relTime.textContent = timeText;

  const isMuted = Boolean(item.isMuted);
  if (row._lastMuted !== isMuted) {
    row._lastMuted = isMuted;
    const label = isMuted ? '取消静音' : '静音此会话';
    r.muteBtn.title = label;
    r.muteBtn.setAttribute('aria-label', label);
    r.muteBtn.classList.toggle('muted', isMuted);
    r.muteBtn.textContent = '';
    r.muteBtn.append(makeSvg(isMuted ? ICON_PATHS.bellSlash : ICON_PATHS.bell, 11, 2.0));
  }
}

function renderActivityStack() {
  el.activityStack.classList.toggle('hidden', !state.isActivityStackOpen);
  if (!state.isActivityStackOpen) return;

  const connColor = state.bridge.connected ? 'rgb(66, 122, 255)' : 'var(--orange)';
  if (el.stackConnDot.style.background !== connColor) {
    el.stackConnDot.style.background = connColor;
  }
  el.stackConnPill.classList.toggle('hidden', !state.bridge.connected);
  el.stackHeaderSpacer.classList.toggle('hidden', state.bridge.connected);
  const emptySubText = `点击左下角图标或按 ${state.shortcutLabel} 随时发起新任务`;
  if (el.stackEmptySub.textContent !== emptySubText) {
    el.stackEmptySub.textContent = emptySubText;
  }

  const approvals = state.bridge.pendingApprovals;
  const sessions = state.bridge.sessions;
  const total = approvals.length + sessions.length;

  el.stackEmpty.classList.toggle('hidden', total > 0);
  el.stackList.classList.toggle('hidden', total === 0);
  el.stackList.classList.toggle('scrollable', total > 4);

  const nowSec = Date.now() / 1000;
  const entries = [
    ...approvals.map((req) => ({ kind: 'approval', key: `approval:${req.id}`, data: req })),
    ...sessions.map((item) => ({ kind: 'session', key: `session:${item.id}`, data: item })),
  ];

  reconcileChildren(
    el.stackList,
    entries,
    (entry) => entry.key,
    (entry) => (entry.kind === 'approval' ? createApprovalCardElement() : createSessionRowElement()),
    (node, entry) => {
      if (entry.kind === 'approval') {
        updateApprovalCardElement(node, entry.data);
      } else {
        updateSessionRowElement(node, entry.data, nowSec);
      }
    },
  );
}

function createAttachmentPillElement(att) {
  const pill = document.createElement('span');
  pill.className = 'qc-att-pill';
  const isImage = Boolean(att.isImage);
  const iconEl = makeSvg(isImage ? ICON_PATHS.photo : ICON_PATHS.doc, 10, 2.0);
  const name = document.createElement('span');
  name.className = 'qc-att-name';
  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'qc-att-remove';
  removeBtn.setAttribute('aria-label', '移除附件');
  removeBtn.append(makeSvg(ICON_PATHS.cross, 9, 2.4));
  removeBtn.addEventListener('click', () => {
    if (state.quickChatSending) return;
    state.quickChatAttachments = state.quickChatAttachments.filter((a) => a.path !== pill._attPath);
    state.quickChatFeedback = null;
    renderQuickChat();
    scheduleInteractiveRectsReport();
  });
  pill.append(iconEl, name, removeBtn);
  pill._refs = { iconEl, name, removeBtn };
  pill._isImage = isImage;
  pill._attPath = att.path;
  return pill;
}

function updateAttachmentPillElement(pill, att) {
  pill._attPath = att.path;
  const r = pill._refs;
  const isImage = Boolean(att.isImage);
  if (pill._isImage !== isImage) {
    pill._isImage = isImage;
    const nextIcon = makeSvg(isImage ? ICON_PATHS.photo : ICON_PATHS.doc, 10, 2.0);
    r.iconEl.replaceWith(nextIcon);
    r.iconEl = nextIcon;
  }
  if (r.name.textContent !== att.displayName) {
    r.name.textContent = att.displayName;
  }
  if (r.removeBtn.disabled !== state.quickChatSending) {
    r.removeBtn.disabled = state.quickChatSending;
  }
}

function canSendQuickChat() {
  return state.quickChatDraft.trim().length > 0 || state.quickChatAttachments.length > 0;
}

function renderQuickChat() {
  el.quickChat.classList.toggle('hidden', !state.isQuickChatOpen);
  if (!state.isQuickChatOpen) {
    state.wasQuickChatOpen = false;
    if (el.qcInput.disabled !== state.quickChatSending) {
      el.qcInput.disabled = state.quickChatSending;
    }
    return;
  }

  const justOpened = !state.wasQuickChatOpen;
  state.wasQuickChatOpen = true;

  el.qcAttachments.classList.toggle('hidden', state.quickChatAttachments.length === 0);
  reconcileChildren(
    el.qcAttachments,
    state.quickChatAttachments,
    (att) => `att:${att.path}`,
    createAttachmentPillElement,
    updateAttachmentPillElement,
  );

  if (el.qcInput.disabled !== state.quickChatSending) {
    el.qcInput.disabled = state.quickChatSending;
  }
  if (el.qcAppshotBtn.disabled !== state.quickChatSending) {
    el.qcAppshotBtn.disabled = state.quickChatSending;
  }
  if (el.qcAttachBtn.disabled !== state.quickChatSending) {
    el.qcAttachBtn.disabled = state.quickChatSending;
  }

  if (el.qcInput.value !== state.quickChatDraft) {
    el.qcInput.value = state.quickChatDraft;
  }
  if (justOpened || state.quickChatDraft !== state.lastQuickChatInputHeightDraft) {
    state.lastQuickChatInputHeightDraft = state.quickChatDraft;
    el.qcInput.style.height = 'auto';
    el.qcInput.style.height = `${Math.min(82, Math.max(22, el.qcInput.scrollHeight))}px`;
  }

  if (state.quickChatFeedback) {
    const cls = state.quickChatFeedbackKind === 'notice' ? 'notice' : 'error';
    if (el.qcFeedback.textContent !== state.quickChatFeedback) {
      el.qcFeedback.textContent = state.quickChatFeedback;
    }
    if (el.qcFeedback.className !== cls) {
      el.qcFeedback.className = cls;
    }
  } else {
    if (el.qcFeedback.className !== 'hidden') {
      el.qcFeedback.className = 'hidden';
    }
    if (el.qcFeedback.textContent !== '') {
      el.qcFeedback.textContent = '';
    }
  }

  el.qcSendBtn.classList.toggle('sending', state.quickChatSending);
  el.qcSendBtn.disabled = state.quickChatSending || !canSendQuickChat();
  if (state.lastQcSendBtnSending !== state.quickChatSending) {
    state.lastQcSendBtnSending = state.quickChatSending;
    el.qcSendBtn.textContent = '';
    if (state.quickChatSending) {
      const sp = document.createElement('span');
      sp.className = 'spinner';
      el.qcSendBtn.append(sp);
    } else {
      el.qcSendBtn.append(makeSvg(ICON_PATHS.sendArrow, 13, 2.6));
    }
  }
}

function renderPetAndPill() {
  const isStashed = Boolean(state.settings.stashedEdge) && !state.settings.pureMiniMode;
  const expandVal = state.expandsUpward ? 'up' : 'down';
  if (el.root.dataset.expand !== expandVal) {
    el.root.dataset.expand = expandVal;
  }

  el.petAnchor.classList.toggle('hidden', state.settings.pureMiniMode);
  const w = state.settings.mascotWidthPx;
  const h = mascotHeightPx(w);
  const sizeKey = `${w}x${h}`;
  if (sizeKey !== state.lastMascotSizeKey) {
    state.lastMascotSizeKey = sizeKey;
    el.petMascot.style.width = `${w}px`;
    el.petMascot.style.height = `${h}px`;
    state.lastDrawnSpriteKey = '';
  }

  el.fileDropRing.classList.toggle('hidden', !state.isFileDropTargeted || state.settings.pureMiniMode);
  el.miniPill.classList.toggle('drop-target', state.isFileDropTargeted && state.settings.pureMiniMode);
  el.pillAnchor.classList.toggle('stashed-placeholder', isStashed);
  el.pillAnchor.setAttribute('aria-hidden', String(isStashed));
  el.miniPill.classList.toggle('pure-mini', state.settings.pureMiniMode);
  const chatTitle = `快捷对话 (${state.shortcutLabel})`;
  if (el.pillChatBtn.title !== chatTitle) {
    el.pillChatBtn.title = chatTitle;
  }
  el.pillChatBtn.classList.toggle('active', state.isQuickChatOpen);

  const dimmed =
    !isStashed &&
    state.settings.autoHidePillWhenFar &&
    !state.isPointerNearPet &&
    !state.isQuickChatOpen &&
    !state.isActivityStackOpen &&
    !state.settings.pureMiniMode;
  el.miniPill.classList.toggle('dimmed', dimmed);

  const count = unreadOrActiveCount(state.bridge.sessions, state.bridge.pendingApprovals);
  const showBadge = !state.isActivityStackOpen && count > 0;
  el.pillActivityBadge.classList.toggle('hidden', !showBadge);
  el.pillActivityChevron.classList.toggle('hidden', showBadge);
  el.pillActivityBtn.classList.toggle('active', state.isActivityStackOpen);
  const actTitle = state.isActivityStackOpen ? '收起活动通知' : '展开活动通知';
  if (el.pillActivityBtn.title !== actTitle) {
    el.pillActivityBtn.title = actTitle;
  }

  if (showBadge) {
    const agg = aggregatePetState(state.bridge.sessions, state.bridge.pendingApprovals);
    const meta = STATUS_META[agg === 'idle' ? 'review' : agg] || STATUS_META.review;
    const countText = String(count);
    if (el.pillActivityBadge.textContent !== countText) {
      el.pillActivityBadge.textContent = countText;
    }
    if (el.pillActivityBadge.style.background !== meta.color) {
      el.pillActivityBadge.style.background = meta.color;
    }
  } else {
    const pointUp = state.expandsUpward ? !state.isActivityStackOpen : state.isActivityStackOpen;
    const dirKey = pointUp ? 'up' : 'down';
    if (state.lastPillChevronDir !== dirKey) {
      state.lastPillChevronDir = dirKey;
      setSvgShapes(el.pillActivityChevron, pointUp ? ICON_PATHS.chevronUp : ICON_PATHS.chevronDown);
    }
  }

  const showMenu = state.isContextMenuOpen && !isStashed;
  el.contextMenu.classList.toggle('hidden', !showMenu);
  el.contextMenu.classList.toggle('normal-up', showMenu && !state.settings.pureMiniMode && state.expandsUpward);
  el.contextMenu.classList.toggle('normal-down', showMenu && !state.settings.pureMiniMode && !state.expandsUpward);
  el.contextMenu.classList.toggle('mini-up', showMenu && state.settings.pureMiniMode && state.expandsUpward);
  el.contextMenu.classList.toggle('mini-down', showMenu && state.settings.pureMiniMode && !state.expandsUpward);

  renderStatusDot();
}

function renderAll() {
  applyGlassVariables();
  renderPetAndPill();
  renderApprovalBanner();
  renderActivityStack();
  renderQuickChat();
  refreshAnimationLoop(false);
}

// --- Quick Chat Actions ---

function clearQuickChatFallbackTimer() {
  if (state.quickChatFallbackTimer !== null) {
    clearTimeout(state.quickChatFallbackTimer);
    state.quickChatFallbackTimer = null;
  }
}

function openQuickChat() {
  clearQuickChatFallbackTimer();
  state.petDoubleClickRevert = null;
  state.isContextMenuOpen = false;
  if (state.isActivityStackOpen) {
    state.isActivityStackOpen = false;
    syncRelativeTimeTimer();
  }
  if (state.settings.stashedEdge) unstashFromEdge();
  state.isQuickChatOpen = true;
  state.quickChatFeedbackKind = 'error';
  state.quickChatFeedback = null;
  renderAll();
  scheduleInteractiveRectsReport();
  invoke('focus_main_window', { focus: true }).catch(() => {});
  setTimeout(() => {
    if (state.isQuickChatOpen && !state.quickChatSending && state.isVisible) {
      el.qcInput.focus();
    }
  }, 30);
}

function closeQuickChat() {
  clearQuickChatFallbackTimer();
  state.petDoubleClickRevert = null;
  state.isQuickChatOpen = false;
  state.quickChatFeedbackKind = 'error';
  state.quickChatFeedback = null;
  renderAll();
  scheduleInteractiveRectsReport();
  invoke('focus_main_window', { focus: false }).catch(() => {});
}

function toggleQuickChat() {
  if (state.isQuickChatOpen) closeQuickChat();
  else openQuickChat();
}

function toggleActivityStack() {
  state.petDoubleClickRevert = null;
  state.isContextMenuOpen = false;
  if (state.settings.stashedEdge) unstashFromEdge();
  const opening = !state.isActivityStackOpen;
  if (opening && state.isQuickChatOpen) {
    clearQuickChatFallbackTimer();
    state.isQuickChatOpen = false;
    state.quickChatFeedbackKind = 'error';
    state.quickChatFeedback = null;
    invoke('focus_main_window', { focus: false }).catch(() => {});
  }
  state.isActivityStackOpen = opening;
  syncRelativeTimeTimer();
  renderAll();
  scheduleInteractiveRectsReport();
}

function attachPaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return;
  for (const p of paths) {
    if (!p || typeof p !== 'string') continue;
    if (state.quickChatAttachments.some((a) => a.path === p)) continue;
    state.quickChatAttachments.push({
      path: p,
      displayName: basenameFromPath(p),
      isImage: isImagePath(p),
    });
  }
  openQuickChat();
  triggerTransientAnimation('jumping', 700);
}

async function submitQuickChat() {
  if (state.quickChatSending || !canSendQuickChat()) return;
  const prompt = state.quickChatDraft.trim();
  const attachments = state.quickChatAttachments.map((a) => a.path);
  state.quickChatSending = true;
  state.quickChatFeedback = null;
  renderQuickChat();

  try {
    const res = await invoke('send_quick_chat', { prompt, attachments });
    state.quickChatSending = false;
    if (!state.isVisible) {
      if (res && res.ok) {
        state.quickChatDraft = '';
        state.quickChatAttachments = [];
      }
      renderQuickChat();
      return;
    }
    if (res && res.ok) {
      if (res.clipboardFallbackText || res.sessionId === 'clipboard-fallback') {
        state.quickChatDraft = '';
        state.quickChatAttachments = [];
        state.quickChatFeedbackKind = 'notice';
        state.quickChatFeedback = '已复制内容并唤起 DeepSeek Harness';
        renderQuickChat();
        clearQuickChatFallbackTimer();
        state.quickChatFallbackTimer = setTimeout(() => {
          state.quickChatFallbackTimer = null;
          if (state.isVisible && state.quickChatFeedbackKind === 'notice') closeQuickChat();
        }, 1200);
      } else {
        state.quickChatDraft = '';
        state.quickChatAttachments = [];
        closeQuickChat();
        state.isActivityStackOpen = true;
        syncRelativeTimeTimer();
        renderAll();
        triggerTransientAnimation('jumping', 900);
      }
    } else if (res && res.clipboardFallbackText && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      let copied = false;
      try {
        await navigator.clipboard.writeText(res.clipboardFallbackText);
        copied = true;
      } catch {
        copied = false;
      }
      if (!state.isVisible) {
        if (copied) {
          state.quickChatDraft = '';
          state.quickChatAttachments = [];
        }
        renderQuickChat();
        return;
      }
      if (copied) {
        state.quickChatDraft = '';
        state.quickChatAttachments = [];
        state.quickChatFeedbackKind = 'notice';
        state.quickChatFeedback = '已复制内容并唤起 DeepSeek Harness';
        renderQuickChat();
        clearQuickChatFallbackTimer();
        state.quickChatFallbackTimer = setTimeout(() => {
          state.quickChatFallbackTimer = null;
          if (state.isVisible && state.quickChatFeedbackKind === 'notice') closeQuickChat();
        }, 1200);
      } else {
        state.quickChatFeedbackKind = 'error';
        state.quickChatFeedback = (res && res.error) || '发送失败，请稍后重试';
        renderQuickChat();
      }
    } else {
      state.quickChatFeedbackKind = 'error';
      state.quickChatFeedback = (res && res.error) || '发送失败，请稍后重试';
      renderQuickChat();
    }
  } catch (err) {
    state.quickChatSending = false;
    if (!state.isVisible) {
      renderQuickChat();
      return;
    }
    state.quickChatFeedbackKind = 'error';
    state.quickChatFeedback = String(err || '发送失败');
    renderQuickChat();
  }
  scheduleInteractiveRectsReport();
}

function syncRelativeTimeTimer() {
  const shouldRun = state.isActivityStackOpen && state.isVisible && !isPowerPaused();
  if (shouldRun && state.relativeTimeTimer === null) {
    state.relativeTimeTimer = setInterval(() => {
      if (state.isActivityStackOpen && state.isVisible && !isPowerPaused()) {
        renderActivityStack();
      }
    }, 30000);
  } else if (!shouldRun && state.relativeTimeTimer !== null) {
    clearInterval(state.relativeTimeTimer);
    state.relativeTimeTimer = null;
  }
}

// --- Click, Double-Click, Drag, Throw Physics, Edge Stash ---

function handlePetClick() {
  if (state.isContextMenuOpen) {
    state.isContextMenuOpen = false;
    state.petDoubleClickRevert = null;
    renderAll();
    scheduleInteractiveRectsReport();
    return;
  }
  if (state.settings.stashedEdge) {
    state.petDoubleClickRevert = null;
    unstashFromEdge();
    if (state.isQuickChatOpen) {
      clearQuickChatFallbackTimer();
      state.isQuickChatOpen = false;
      state.quickChatFeedbackKind = 'error';
      state.quickChatFeedback = null;
      invoke('focus_main_window', { focus: false }).catch(() => {});
    }
    state.isActivityStackOpen = true;
    syncRelativeTimeTimer();
    renderAll();
    scheduleInteractiveRectsReport();
    return;
  }
  const now = performance.now();
  if (!state.petDoubleClickRevert || now - state.petDoubleClickRevert.at > 550) {
    state.petDoubleClickRevert = { at: now, open: state.isActivityStackOpen };
  }
  const opening = !state.isActivityStackOpen;
  if (opening && state.isQuickChatOpen) {
    clearQuickChatFallbackTimer();
    state.isQuickChatOpen = false;
    state.quickChatFeedbackKind = 'error';
    state.quickChatFeedback = null;
    invoke('focus_main_window', { focus: false }).catch(() => {});
  }
  state.isActivityStackOpen = opening;
  syncRelativeTimeTimer();
  renderAll();
  scheduleInteractiveRectsReport();
  triggerTransientAnimation('jumping', 950);
  playPopSound(state.settings.soundEffectsEnabled);
}

function handlePetDoubleClick() {
  state.isDragging = false;
  state.dragDidMove = false;
  if (state.settings.stashedEdge) {
    state.petDoubleClickRevert = null;
    unstashFromEdge();
    return;
  }
  if (state.petDoubleClickRevert && performance.now() - state.petDoubleClickRevert.at <= 650) {
    const prevOpen = state.petDoubleClickRevert.open;
    state.petDoubleClickRevert = null;
    if (state.isActivityStackOpen !== prevOpen) {
      state.isActivityStackOpen = prevOpen;
      syncRelativeTimeTimer();
      renderAll();
      scheduleInteractiveRectsReport();
    }
  } else {
    state.petDoubleClickRevert = null;
  }
  const firstSession = state.bridge.sessions.find((s) => s && !s.isWelcomeCard);
  const firstId = firstSession ? firstSession.id : null;
  invoke('open_dsh', { conversationId: firstId }).catch(() => {});
}

function startThrowLoop(initialVel) {
  cancelMotionAnimations();
  const mon = activeMonitor();
  if (!mon) {
    state.directionalHeading = null;
    refreshAnimationLoop(true);
    return;
  }
  updateQuadrantLayout();
  let physicsState = {
    x: state.winPosPhys.x,
    y: state.winPosPhys.y,
    vx: initialVel.vx,
    vy: initialVel.vy,
    elapsed: 0,
  };
  let lastSentX = Math.round(physicsState.x);
  let lastSentY = Math.round(physicsState.y);
  let lastNow = performance.now();

  const step = (now) => {
    const dt = (now - lastNow) / 1000;
    lastNow = now;
    const curMon = activeMonitor() || mon;
    const next = stepThrowPhysics(
      physicsState,
      dt,
      curMon,
      state.settings,
      state.expandsUpward,
      effectiveCanvasHeight(),
    );
    physicsState = {
      x: next.x,
      y: next.y,
      vx: next.vx,
      vy: next.vy,
      elapsed: next.elapsed,
    };
    state.winPosPhys = { x: physicsState.x, y: physicsState.y };
    const deltaY = updateQuadrantLayout();
    if (deltaY !== 0) {
      physicsState.y += deltaY;
      state.winPosPhys.y = physicsState.y;
      lastSentX = Math.round(physicsState.x);
      lastSentY = Math.round(physicsState.y);
    }
    const sendX = Math.round(physicsState.x);
    const sendY = Math.round(physicsState.y);
    if (state.capabilities.absolutePosition && (sendX !== lastSentX || sendY !== lastSentY)) {
      lastSentX = sendX;
      lastSentY = sendY;
      invoke('set_window_position', { x: sendX, y: sendY }).catch(() => {});
    }
    if (next.done) {
      state.throwRafId = null;
      state.directionalHeading = null;
      state.winPosPhys = { x: sendX, y: sendY };
      clampToCurrentMonitor();
      persistCurrentDisplayPosition();
      scheduleSaveSettings(true);
      refreshAnimationLoop(true);
      scheduleInteractiveRectsReport();
      return;
    }
    const nextHeading = headingFromVelocityYDown(next.vx, next.vy);
    if (nextHeading !== null && nextHeading !== state.directionalHeading) {
      state.directionalHeading = nextHeading;
      refreshAnimationLoop(false);
    }
    state.throwRafId = requestAnimationFrame(step);
  };

  const initialHeading = headingFromVelocityYDown(initialVel.vx, initialVel.vy);
  if (initialHeading !== null && initialHeading !== state.directionalHeading) {
    state.directionalHeading = initialHeading;
  }
  refreshAnimationLoop(false);
  state.throwRafId = requestAnimationFrame(step);
}

async function runDragStep() {
  if (!state.isDragging || !state.dragOrigin || state.dragNativeFallbackTriggered) return;
  if (state.dragStepping) {
    state.dragStepQueued = true;
    return;
  }
  const token = state.dragToken;
  state.dragStepping = true;
  try {
    const res = await invoke('step_drag_from_cursor', {
      startCursorX: state.dragOrigin.startCursorX,
      startCursorY: state.dragOrigin.startCursorY,
      startWinX: state.dragOrigin.startWinX,
      startWinY: state.dragOrigin.startWinY,
    });
    if (res && state.isDragging && token === state.dragToken) {
      state.winPosPhys = { x: res.winX, y: res.winY };
      if (Number.isFinite(res.scaleFactor) && res.scaleFactor > 0) {
        state.currentScaleFactor = res.scaleFactor;
      }
      const nowSec = performance.now() / 1000;
      state.dragSamples.push({ t: nowSec, x: res.cursorX, y: res.cursorY });
      while (
        state.dragSamples.length > 8 ||
        (state.dragSamples.length > 2 && nowSec - state.dragSamples[0].t > 0.09)
      ) {
        state.dragSamples.shift();
      }
      if (state.dragDidMove && nowSec - state.lastHeadingSwitchSec >= 0.055) {
        const vel = computeDragVelocity(state.dragSamples, nowSec, state.currentScaleFactor);
        const heading = headingFromVelocityYDown(vel.vx, vel.vy);
        if (heading !== null && heading !== state.directionalHeading) {
          state.directionalHeading = heading;
          state.lastHeadingSwitchSec = nowSec;
          refreshAnimationLoop(false);
        }
      }
    }
  } finally {
    state.dragStepping = false;
    if (state.dragStepQueued && state.isDragging && token === state.dragToken) {
      state.dragStepQueued = false;
      runDragStep();
    }
  }
}

function beginDragPointer(ev, targetEl, isPureMiniTap) {
  if (ev.button !== 0) return;
  if (isPureMiniTap) {
    ev.stopPropagation();
  }
  cancelMotionAnimations();
  const dismissedContextMenu = state.isContextMenuOpen;
  state.dragDismissedContextMenu = dismissedContextMenu;
  if (dismissedContextMenu) {
    state.isContextMenuOpen = false;
    renderAll();
  }
  if (isPureMiniTap) {
    // Never suppress rapid clicks on the pure-mini pill.
    state.dragIsDoubleTap = false;
  } else {
    const nowMs = performance.now();
    const tapDist = Math.hypot(
      ev.clientX - state.lastPrimaryTapClient.x,
      ev.clientY - state.lastPrimaryTapClient.y,
    );
    const isDoubleTap =
      !dismissedContextMenu &&
      state.lastPrimaryTapTarget === targetEl &&
      state.lastPrimaryTapAt > 0 &&
      nowMs - state.lastPrimaryTapAt <= 350 &&
      tapDist <= 6;
    state.dragIsDoubleTap = isDoubleTap;
    if (isDoubleTap || dismissedContextMenu) {
      state.lastPrimaryTapAt = 0;
      state.lastPrimaryTapTarget = null;
    } else {
      state.lastPrimaryTapAt = nowMs;
      state.lastPrimaryTapTarget = targetEl;
      state.lastPrimaryTapClient = { x: ev.clientX, y: ev.clientY };
    }
  }
  state.isHoveringPet = false;
  state.isDragging = true;
  state.dragPointerId = ev.pointerId;
  state.dragTargetEl = targetEl;
  state.dragIsPureMiniTap = isPureMiniTap;
  state.dragDidMove = false;
  state.dragNativeFallbackTriggered = false;
  state.dragOrigin = null;
  state.dragSamples = [];
  state.lastHeadingSwitchSec = 0;
  state.dragStartPointerClient = { x: ev.clientX, y: ev.clientY };
  const pillRect = targetEl.getBoundingClientRect();
  state.dragStartLocalX = ev.clientX - pillRect.left;

  try {
    targetEl.setPointerCapture(ev.pointerId);
  } catch {
    // Ignore capture failures on synthetic events.
  }

  refreshAnimationLoop(false);

  const token = ++state.dragToken;
  if (!state.capabilities.absolutePosition) {
    return;
  }

  state.dragStartPending = true;
  state.dragEndedBeforeStart = false;
  invoke('set_drag_active', { active: true })
    .then((origin) => {
      if (token !== state.dragToken) {
        if (!state.isDragging && state.capabilities.absolutePosition) {
          invoke('set_drag_active', { active: false }).catch(() => {});
        }
        return;
      }
      state.dragStartPending = false;
      if (state.dragEndedBeforeStart || !state.isDragging) {
        invoke('set_drag_active', { active: false }).catch(() => {});
        return;
      }
      if (origin && Number.isFinite(origin.cursorX)) {
        if (Number.isFinite(origin.scaleFactor) && origin.scaleFactor > 0) {
          state.currentScaleFactor = origin.scaleFactor;
        }
        state.dragOrigin = {
          startCursorX: origin.cursorX,
          startCursorY: origin.cursorY,
          startWinX: origin.winX,
          startWinY: origin.winY,
          scaleFactor: origin.scaleFactor || state.currentScaleFactor || 1,
        };
        state.dragSamples = [{ t: performance.now() / 1000, x: origin.cursorX, y: origin.cursorY }];
        if (state.dragDidMove) runDragStep();
      }
    })
    .catch(() => {
      if (token === state.dragToken) {
        state.dragStartPending = false;
      }
    });
}

function moveDragPointer(ev) {
  if (!state.isDragging || ev.pointerId !== state.dragPointerId) return;
  const dx = ev.clientX - state.dragStartPointerClient.x;
  const dy = ev.clientY - state.dragStartPointerClient.y;

  if (!state.dragDidMove && Math.hypot(dx, dy) > 3.5) {
    state.dragDidMove = true;
    state.lastPrimaryTapAt = 0;
    state.lastPrimaryTapTarget = null;
    state.petDoubleClickRevert = null;
    state.currentGazeCell = null;
    if (state.isActivityStackOpen) state.isActivityStackOpen = false;
    if (state.isQuickChatOpen) closeQuickChat();
    if (state.settings.stashedEdge) state.settings.stashedEdge = null;
    syncRelativeTimeTimer();
    renderAll();

    if (!state.capabilities.absolutePosition) {
      state.dragNativeFallbackTriggered = true;
      const targetEl = state.dragTargetEl;
      const pointerId = state.dragPointerId;
      // Clear drag state BEFORE releasePointerCapture so lostpointercapture won't re-enter.
      state.isDragging = false;
      state.dragPointerId = null;
      state.dragTargetEl = null;
      state.dragOrigin = null;
      state.dragIsDoubleTap = false;
      state.dragDismissedContextMenu = false;
      state.directionalHeading = null;
      state.dragSamples = [];
      if (targetEl && pointerId !== null) {
        try {
          targetEl.releasePointerCapture(pointerId);
        } catch {
          // Ignore release errors.
        }
      }
      renderStatusDot();
      refreshAnimationLoop(true);
      scheduleInteractiveRectsReport();
      invoke('start_native_drag_fallback').catch(() => {});
      return;
    }
  }

  if (state.dragDidMove && state.dragOrigin) {
    runDragStep();
  }
}

async function cancelDragPointer(ev) {
  if (!state.isDragging) return;
  if (ev && ev.pointerId !== undefined && ev.pointerId !== state.dragPointerId) return;
  const token = state.dragToken;
  const targetEl = state.dragTargetEl;
  const pointerId = state.dragPointerId;
  const didMove = state.dragDidMove;

  // Clear drag state BEFORE releasePointerCapture so lostpointercapture won't re-enter.
  state.isDragging = false;
  state.dragPointerId = null;
  state.dragTargetEl = null;
  state.dragOrigin = null;
  state.dragDidMove = false;
  state.dragIsPureMiniTap = false;
  state.dragIsDoubleTap = false;
  state.dragDismissedContextMenu = false;
  state.directionalHeading = null;
  state.dragSamples = [];
  state.dragStepQueued = false;
  state.dragNativeFallbackTriggered = false;

  if (targetEl && pointerId !== null) {
    try {
      targetEl.releasePointerCapture(pointerId);
    } catch {
      // Ignore release errors.
    }
  }

  renderStatusDot();

  if (state.dragStartPending) {
    state.dragEndedBeforeStart = true;
  } else if (state.capabilities.absolutePosition) {
    await invoke('set_drag_active', { active: false }).catch(() => {});
    if (token !== state.dragToken) return;
  }

  if (token !== state.dragToken) return;
  if (!state.settings.stashedEdge) {
    clampToCurrentMonitor();
  }
  if (didMove) {
    persistCurrentDisplayPosition();
    scheduleSaveSettings(true);
  }
  refreshAnimationLoop(true);
  scheduleInteractiveRectsReport();
}

function cleanupOnHide() {
  state.dragToken += 1;
  const hadPendingDrag = state.dragStartPending;
  const wasDragging = state.isDragging;
  state.dragStartPending = false;
  state.dragEndedBeforeStart = false;
  clearRevealPaintGrace();
  cancelMotionAnimations();
  if (state.rectReportRafId !== null) {
    cancelAnimationFrame(state.rectReportRafId);
    state.rectReportRafId = null;
  }
  if (wasDragging) {
    const targetEl = state.dragTargetEl;
    const pointerId = state.dragPointerId;
    // Clear drag state BEFORE releasePointerCapture so lostpointercapture won't re-enter.
    state.isDragging = false;
    state.dragPointerId = null;
    state.dragTargetEl = null;
    state.dragOrigin = null;
    state.dragDidMove = false;
    state.dragIsPureMiniTap = false;
    state.directionalHeading = null;
    state.dragSamples = [];
    state.dragStepQueued = false;
    state.dragNativeFallbackTriggered = false;
    if (targetEl && pointerId !== null) {
      try {
        targetEl.releasePointerCapture(pointerId);
      } catch {
        // Ignore release errors.
      }
    }
  }
  if ((wasDragging || hadPendingDrag) && state.capabilities.absolutePosition) {
    invoke('set_drag_active', { active: false }).catch(() => {});
  }
  state.dragIsDoubleTap = false;
  state.dragDismissedContextMenu = false;
  state.petDoubleClickRevert = null;
  if (state.overrideTimer !== null) {
    clearTimeout(state.overrideTimer);
    state.overrideTimer = null;
  }
  state.activeOverrideState = null;
  if (state.celebrationTimer !== null) {
    clearTimeout(state.celebrationTimer);
    state.celebrationTimer = null;
  }
  state.lastCelebrationState = null;
  state.celebrationExpired = false;
  state.isFileDropTargeted = false;
  clearQuickChatFallbackTimer();
  state.isContextMenuOpen = false;
  state.isQuickChatOpen = false;
  state.isActivityStackOpen = false;
  state.isHoveringPet = false;
  state.currentGazeCell = null;
  syncRelativeTimeTimer();
  stopFrameTimer();
}

async function endDragPointer(ev) {
  if (!state.isDragging || ev.pointerId !== state.dragPointerId) return;
  const token = state.dragToken;
  const targetEl = state.dragTargetEl;
  const pointerId = state.dragPointerId;
  const origin = state.dragOrigin;
  const wasPureMiniTap = state.dragIsPureMiniTap;
  const wasDoubleTap = state.dragIsDoubleTap;
  const dismissedContextMenu = state.dragDismissedContextMenu;
  const tapLocalX = state.dragStartLocalX;
  const didMove = state.dragDidMove;
  const dragSamplesSnapshot = didMove ? [...state.dragSamples] : [];

  // Clear drag state BEFORE releasePointerCapture so lostpointercapture won't re-enter.
  state.isDragging = false;
  state.dragPointerId = null;
  state.dragTargetEl = null;
  state.dragOrigin = null;
  state.dragDidMove = false;
  state.dragIsPureMiniTap = false;
  state.dragIsDoubleTap = false;
  state.dragDismissedContextMenu = false;
  state.dragStepQueued = false;
  state.dragSamples = [];

  if (targetEl && pointerId !== null) {
    try {
      targetEl.releasePointerCapture(pointerId);
    } catch {
      // Ignore release errors.
    }
  }

  renderStatusDot();

  if (didMove && origin && state.capabilities.absolutePosition && !state.dragNativeFallbackTriggered) {
    try {
      const res = await invoke('step_drag_from_cursor', {
        startCursorX: origin.startCursorX,
        startCursorY: origin.startCursorY,
        startWinX: origin.startWinX,
        startWinY: origin.startWinY,
      });
      if (token !== state.dragToken) return;
      if (res && Number.isFinite(res.winX) && Number.isFinite(res.winY)) {
        state.winPosPhys = { x: res.winX, y: res.winY };
        if (Number.isFinite(res.scaleFactor) && res.scaleFactor > 0) {
          state.currentScaleFactor = res.scaleFactor;
        }
        const nowSec = performance.now() / 1000;
        if (Number.isFinite(res.cursorX) && Number.isFinite(res.cursorY)) {
          dragSamplesSnapshot.push({ t: nowSec, x: res.cursorX, y: res.cursorY });
          while (
            dragSamplesSnapshot.length > 8 ||
            (dragSamplesSnapshot.length > 2 && nowSec - dragSamplesSnapshot[0].t > 0.09)
          ) {
            dragSamplesSnapshot.shift();
          }
        }
      }
    } catch {
      if (token !== state.dragToken) return;
      // Keep last known position if final drag step fails.
    }
  }

  if (state.dragStartPending) {
    state.dragEndedBeforeStart = true;
  } else if (state.capabilities.absolutePosition) {
    await invoke('set_drag_active', { active: false }).catch(() => {});
    if (token !== state.dragToken) return;
  }

  if (!didMove) {
    state.directionalHeading = null;
    if (dismissedContextMenu || wasDoubleTap) {
      scheduleInteractiveRectsReport();
      return;
    }
    if (wasPureMiniTap && targetEl) {
      const width = targetEl.getBoundingClientRect().width || 104;
      if (tapLocalX < width * 0.5) {
        toggleQuickChat();
      } else {
        toggleActivityStack();
      }
    } else {
      handlePetClick();
    }
    return;
  }

  const scaleFactor =
    Number.isFinite(state.currentScaleFactor) && state.currentScaleFactor > 0
      ? state.currentScaleFactor
      : activeMonitor()?.scaleFactor || 1;
  const releaseVel = computeDragVelocity(dragSamplesSnapshot, performance.now() / 1000, scaleFactor);
  await refreshMonitorsInfo();
  if (token !== state.dragToken) return;
  const mon = activeMonitor();

  if (mon && state.settings.edgeStashEnabled && !state.settings.pureMiniMode) {
    const stash = checkEdgeStashPhysical(
      state.winPosPhys,
      mon,
      state.settings,
      state.expandsUpward,
      state.monitorsInfo,
      effectiveCanvasHeight(),
    );
    if (stash) {
      state.directionalHeading = null;
      state.settings.stashedEdge = stash.edge;
      state.isActivityStackOpen = false;
      state.isQuickChatOpen = false;
      syncRelativeTimeTimer();
      await applyWindowPosition(stash.x, stash.y);
      if (token !== state.dragToken) return;
      updateQuadrantLayout();
      persistCurrentDisplayPosition();
      scheduleSaveSettings(true);
      renderAll();
      scheduleInteractiveRectsReport();
      return;
    }
  }

  if (state.settings.throwPhysicsEnabled && Math.hypot(releaseVel.vx, releaseVel.vy) > 220) {
    startThrowLoop(releaseVel);
  } else {
    state.directionalHeading = null;
    clampToCurrentMonitor();
    persistCurrentDisplayPosition();
    scheduleSaveSettings(true);
    refreshAnimationLoop(true);
    scheduleInteractiveRectsReport();
  }
}

// --- Interactive Rects Reporting (Untransformed Layout Bounds) ---

function untransformedLayoutRect(node) {
  const width = node.offsetWidth;
  const height = node.offsetHeight;
  if (width <= 0 || height <= 0) return null;

  let left = 0;
  let top = 0;
  let cur = node;
  while (cur && cur !== el.root) {
    left += cur.offsetLeft;
    top += cur.offsetTop;
    const parent = cur.offsetParent;
    if (!parent || parent === document.body || parent === document.documentElement) {
      break;
    }
    left -= parent.scrollLeft || 0;
    top -= parent.scrollTop || 0;
    left += parent.clientLeft || 0;
    top += parent.clientTop || 0;
    cur = parent;
  }

  // Account for static translateX(-50%) centering on #context-menu in pure-mini mode.
  if (
    node === el.contextMenu &&
    (node.classList.contains('mini-up') || node.classList.contains('mini-down'))
  ) {
    left -= width / 2;
  }

  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.round(width),
    height: Math.round(height),
  };
}

function collectInteractiveRects() {
  const candidates = [
    el.approvalBanner,
    el.activityStack,
    el.quickChat,
    state.settings.pureMiniMode ? null : el.petMascot,
    state.settings.stashedEdge && !state.settings.pureMiniMode ? null : el.miniPill,
    state.isContextMenuOpen ? el.contextMenu : null,
  ];
  const rects = [];
  for (const node of candidates) {
    if (!node || node.classList.contains('hidden')) continue;
    const rect = untransformedLayoutRect(node);
    if (rect) rects.push(rect);
  }
  return rects;
}

function reportInteractiveRectsNow(force = false) {
  if (!state.isVisible || state.isDragging) return;
  const anchor = mascotRectInCanvas(state.settings, state.expandsUpward, effectiveCanvasHeight());
  const isStashed = Boolean(state.settings.stashedEdge) && !state.settings.pureMiniMode;
  const payload = {
    rects: collectInteractiveRects(),
    needsOutsideClick:
      (state.isContextMenuOpen || state.isQuickChatOpen) &&
      !state.isPickingFiles &&
      !state.isCapturingAppshot,
    isStashed,
    gazeEnabled:
      state.settings.gazeTrackingEnabled &&
      !state.settings.pureMiniMode &&
      !isStashed &&
      !state.lowPowerMode,
    autoHidePill: state.settings.autoHidePillWhenFar && !state.settings.pureMiniMode && !isStashed,
    mascotCenterLocal: [anchor.left + anchor.width / 2, anchor.top + anchor.height / 2],
    mascotWidthPx: state.settings.mascotWidthPx,
  };
  const key = JSON.stringify(payload);
  if (!force && key === state.lastRectPayloadKey) return;
  state.lastRectPayloadKey = key;
  invoke('update_interactive_rects', payload).catch(() => {});
}

function scheduleInteractiveRectsReport() {
  if (!state.isVisible || state.isDragging) return;
  if (state.rectReportRafId !== null) return;
  state.rectReportRafId = requestAnimationFrame(() => {
    state.rectReportRafId = null;
    reportInteractiveRectsNow(false);
  });
}

// --- Bridge Snapshot Handling ---

function applyBridgeState(snapshot, { isBootstrap = false } = {}) {
  if (!snapshot || typeof snapshot !== 'object') return;
  const approvals = Array.isArray(snapshot.pendingApprovals) ? snapshot.pendingApprovals : [];
  const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];

  const nowMs = Date.now();
  const activeIds = new Set();
  let newApprovalArrived = false;
  for (const req of approvals) {
    if (!req || !req.id) continue;
    activeIds.add(req.id);
    const prevSeen = state.seenApprovalIds.get(req.id);
    if (prevSeen === undefined || nowMs - prevSeen > APPROVAL_SEEN_TTL_MS) {
      newApprovalArrived = true;
    }
    state.seenApprovalIds.delete(req.id);
    state.seenApprovalIds.set(req.id, nowMs);
  }
  for (const [id, ts] of state.seenApprovalIds.entries()) {
    if (!activeIds.has(id) && nowMs - ts > APPROVAL_SEEN_TTL_MS) {
      state.seenApprovalIds.delete(id);
    }
  }
  while (state.seenApprovalIds.size > MAX_SEEN_APPROVAL_IDS) {
    const oldestKey = state.seenApprovalIds.keys().next().value;
    if (activeIds.has(oldestKey)) break;
    state.seenApprovalIds.delete(oldestKey);
  }
  for (const id of Array.from(state.resolvingApprovalIds)) {
    if (!activeIds.has(id)) {
      state.resolvingApprovalIds.delete(id);
    }
  }

  state.bridge = {
    connected: Boolean(snapshot.connected),
    clientConnected: Boolean(snapshot.clientConnected),
    sessions,
    pendingApprovals: approvals,
  };

  if (!isBootstrap && state.settings.visibilityMode !== 'hidden' && !state.powerPaused) {
    if (newApprovalArrived) {
      if (state.settings.stashedEdge) unstashFromEdge();
      if (!state.isVisible) {
        state.isVisible = true;
        armRevealPaintGrace();
        state.lastRectPayloadKey = '';
        state.lastDrawnSpriteKey = '';
        invoke('set_overlay_visible', { visible: true, persistHiddenMode: false })
          .then(() => finalizeRevealPaintAndRects())
          .catch(() => {});
      }
      playStatusSound('waiting', state.settings.soundEffectsEnabled);
      if (!state.isQuickChatOpen) {
        state.isActivityStackOpen = true;
        syncRelativeTimeTimer();
      }
    }

    if (snapshot.escalation && snapshot.escalation.status) {
      const st = snapshot.escalation.status;
      if (state.settings.stashedEdge && (st === 'waiting' || st === 'failed')) {
        unstashFromEdge();
      }
      if (state.settings.visibilityMode === 'on-demand' && !state.isVisible) {
        state.isVisible = true;
        armRevealPaintGrace();
        state.lastRectPayloadKey = '';
        state.lastDrawnSpriteKey = '';
        invoke('set_overlay_visible', { visible: true, persistHiddenMode: false })
          .then(() => finalizeRevealPaintAndRects())
          .catch(() => {});
      }
      if (state.isVisible) {
        if (!(newApprovalArrived && st === 'waiting')) {
          playStatusSound(st, state.settings.soundEffectsEnabled);
        }
        if (st === 'review' || st === 'failed') {
          resetCelebrationWindow(st);
        }
        if ((st === 'review' || st === 'waiting') && !state.isQuickChatOpen) {
          state.isActivityStackOpen = true;
          syncRelativeTimeTimer();
        }
      }
    }
  }

  renderAll();
  scheduleInteractiveRectsReport();
}

// --- Event Binding ---

function bindDomEvents() {
  el.petMascot.addEventListener('pointerdown', (e) => beginDragPointer(e, el.petMascot, false));
  el.petMascot.addEventListener('pointermove', moveDragPointer);
  el.petMascot.addEventListener('pointerup', endDragPointer);
  el.petMascot.addEventListener('pointercancel', cancelDragPointer);
  el.petMascot.addEventListener('lostpointercapture', cancelDragPointer);
  el.petMascot.addEventListener('dblclick', (e) => {
    e.preventDefault();
    handlePetDoubleClick();
  });
  el.petMascot.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (state.settings.stashedEdge && !state.settings.pureMiniMode) return;
    state.isContextMenuOpen = !state.isContextMenuOpen;
    renderAll();
    scheduleInteractiveRectsReport();
  });
  el.petMascot.addEventListener('pointerenter', () => {
    state.isHoveringPet = true;
    refreshAnimationLoop(false);
  });
  el.petMascot.addEventListener('pointerleave', () => {
    state.isHoveringPet = false;
    refreshAnimationLoop(false);
  });

  // Pure mini pill supports drag + left/right half tap + right-click (no dblclick).
  el.miniPill.addEventListener('pointerdown', (e) => {
    if (!state.settings.pureMiniMode) return;
    beginDragPointer(e, el.miniPill, true);
  });
  el.miniPill.addEventListener('pointermove', moveDragPointer);
  el.miniPill.addEventListener('pointerup', endDragPointer);
  el.miniPill.addEventListener('pointercancel', cancelDragPointer);
  el.miniPill.addEventListener('lostpointercapture', cancelDragPointer);
  el.miniPill.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    state.isContextMenuOpen = !state.isContextMenuOpen;
    renderAll();
    scheduleInteractiveRectsReport();
  });

  window.addEventListener('blur', () => {
    cancelDragPointer();
  });

  el.root.addEventListener('animationend', () => {
    scheduleInteractiveRectsReport();
  });

  document.addEventListener('visibilitychange', () => {
    if (typeof document !== 'undefined' && !document.hidden) {
      state.revealPaintPending = false;
      if (state.revealPaintTimer !== null) {
        clearTimeout(state.revealPaintTimer);
        state.revealPaintTimer = null;
      }
    }
    if (isPowerPaused()) {
      stopFrameTimer();
      el.petCanvasWrap.classList.remove('floating');
      syncRelativeTimeTimer();
    } else {
      if (state.isActivityStackOpen && state.isVisible) {
        renderActivityStack();
      }
      syncRelativeTimeTimer();
      refreshAnimationLoop(true);
    }
  });

  el.pillChatBtn.addEventListener('click', (e) => {
    if (state.settings.pureMiniMode && e.detail !== 0) {
      e.preventDefault();
      return;
    }
    toggleQuickChat();
  });
  el.pillActivityBtn.addEventListener('click', (e) => {
    if (state.settings.pureMiniMode && e.detail !== 0) {
      e.preventDefault();
      return;
    }
    toggleActivityStack();
  });

  el.ctxSettingsBtn.addEventListener('click', () => {
    state.isContextMenuOpen = false;
    renderAll();
    scheduleInteractiveRectsReport();
    invoke('open_settings_window').catch(() => {});
  });
  el.ctxHideBtn.addEventListener('click', () => {
    cleanupOnHide();
    state.isVisible = false;
    renderAll();
    invoke('set_overlay_visible', { visible: false, persistHiddenMode: true }).catch(() => {});
  });

  el.stackRefreshBtn.addEventListener('click', () => {
    invoke('refresh_bridge_state').catch(() => {});
  });
  el.stackCloseBtn.addEventListener('click', () => {
    toggleActivityStack();
  });

  el.qcInput.addEventListener('compositionend', () => {
    state.lastCompositionEndAt = performance.now();
  });
  el.qcInput.addEventListener('input', () => {
    clearQuickChatFallbackTimer();
    state.quickChatFeedback = null;
    state.quickChatDraft = el.qcInput.value;
    renderQuickChat();
    scheduleInteractiveRectsReport();
  });
  el.qcInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229 || performance.now() - state.lastCompositionEndAt < 50) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeQuickChat();
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitQuickChat();
    }
  });
  el.qcAppshotBtn.addEventListener('click', async () => {
    if (state.isCapturingAppshot || state.quickChatSending) return;
    state.isCapturingAppshot = true;
    scheduleInteractiveRectsReport();
    try {
      const path = await invoke('capture_appshot');
      if (!state.isVisible) return;
      if (path) {
        attachPaths([path]);
      } else if (state.isQuickChatOpen) {
        invoke('focus_main_window', { focus: true }).catch(() => {});
        el.qcInput.focus();
      }
    } catch (err) {
      if (!state.isVisible) return;
      state.quickChatFeedbackKind = 'error';
      state.quickChatFeedback = (err && err.message) || String(err || '截图失败');
      renderQuickChat();
      scheduleInteractiveRectsReport();
    } finally {
      state.suppressOutsideClickUntil = performance.now() + 350;
      state.isCapturingAppshot = false;
      scheduleInteractiveRectsReport();
    }
  });
  el.qcAttachBtn.addEventListener('click', async () => {
    if (state.isPickingFiles || state.quickChatSending) return;
    state.isPickingFiles = true;
    scheduleInteractiveRectsReport();
    try {
      const paths = await invoke('pick_attachment_files');
      if (!state.isVisible) return;
      if (Array.isArray(paths) && paths.length > 0) {
        attachPaths(paths);
      } else if (state.isQuickChatOpen) {
        invoke('focus_main_window', { focus: true }).catch(() => {});
        el.qcInput.focus();
      }
    } catch (err) {
      if (!state.isVisible) return;
      state.quickChatFeedbackKind = 'error';
      state.quickChatFeedback = (err && err.message) || String(err || '选择文件失败');
      renderQuickChat();
      scheduleInteractiveRectsReport();
    } finally {
      state.suppressOutsideClickUntil = performance.now() + 350;
      state.isPickingFiles = false;
      scheduleInteractiveRectsReport();
    }
  });
  el.qcCloseBtn.addEventListener('click', closeQuickChat);
  el.qcSendBtn.addEventListener('click', submitQuickChat);

  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!state.isContextMenuOpen) return;
      const target = e.target;
      if (target instanceof Node && el.contextMenu.contains(target)) return;
      if (
        e.button === 2 &&
        target instanceof Node &&
        (el.petMascot.contains(target) || el.miniPill.contains(target))
      ) {
        return;
      }
      if (
        e.button === 0 &&
        target instanceof Node &&
        (el.petMascot.contains(target) || (state.settings.pureMiniMode && el.miniPill.contains(target)))
      ) {
        return;
      }
      state.isContextMenuOpen = false;
      renderAll();
      scheduleInteractiveRectsReport();
    },
    true,
  );

  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229 || performance.now() - state.lastCompositionEndAt < 50) return;
    if (e.key !== 'Escape') return;
    if (state.isContextMenuOpen) {
      state.isContextMenuOpen = false;
      renderAll();
      scheduleInteractiveRectsReport();
    } else if (state.isQuickChatOpen) {
      closeQuickChat();
    } else if (state.isActivityStackOpen) {
      toggleActivityStack();
    }
  });

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => scheduleInteractiveRectsReport());
    for (const node of [el.aux, el.petAndPillStack, el.activityStack, el.quickChat, el.approvalBanner]) {
      ro.observe(node);
    }
  }
  if (typeof MutationObserver !== 'undefined') {
    const mo = new MutationObserver(() => scheduleInteractiveRectsReport());
    mo.observe(el.root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style'] });
  }
}

function reconcilePetCache(prevPets, nextPets) {
  const nextById = new Map(nextPets.map((p) => [p.id, p]));
  let invalidated = false;
  for (const oldPet of prevPets) {
    const nextPet = nextById.get(oldPet.id);
    if (
      !nextPet ||
      nextPet.spriteVersionNumber !== oldPet.spriteVersionNumber ||
      nextPet.spritesheetFilePath !== oldPet.spritesheetFilePath ||
      nextPet.spritesheetFileName !== oldPet.spritesheetFileName ||
      nextPet.folderName !== oldPet.folderName
    ) {
      spriteCache.invalidatePet(oldPet.id);
      invalidated = true;
    }
  }
  if (invalidated) {
    state.lastDrawnSpriteKey = '';
  }
}

function invalidateCustomPetsInCache(prevPets, nextPets) {
  const customIds = new Set();
  for (const pet of prevPets) {
    if (pet && !pet.isBuiltIn && pet.id) customIds.add(pet.id);
  }
  for (const pet of nextPets) {
    if (pet && !pet.isBuiltIn && pet.id) customIds.add(pet.id);
  }
  for (const id of customIds) {
    spriteCache.invalidatePet(id);
  }
  if (customIds.size > 0) {
    state.lastDrawnSpriteKey = '';
  }
}

function applyPowerState(payload, { isBootstrap = false } = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const nextPaused = Boolean(p.paused);
  const nextLpm = Boolean(p.lowPowerMode);
  const changed = nextPaused !== state.powerPaused || nextLpm !== state.lowPowerMode;
  state.powerPaused = nextPaused;
  state.lowPowerMode = nextLpm;
  if (!changed && !isBootstrap) return;

  if (state.lowPowerMode) {
    state.currentGazeCell = null;
  }
  if (isPowerPaused()) {
    stopFrameTimer();
    el.petCanvasWrap.classList.remove('floating');
    syncRelativeTimeTimer();
  } else if (!isBootstrap) {
    if (state.isActivityStackOpen && state.isVisible) {
      renderActivityStack();
    }
    syncRelativeTimeTimer();
    if (!state.lowPowerMode) {
      reevaluateGazeFromLastCursor();
    }
    refreshAnimationLoop(true);
  }
  if (!isBootstrap) {
    scheduleInteractiveRectsReport();
  }
}

async function bindTauriEvents() {
  try {
    await listen('whale://bridge-state', (event) => {
      applyBridgeState(event.payload);
    });
  } catch {
    // Continue registering remaining events if one listener fails.
  }

  try {
    await listen('whale://settings-updated', (event) => {
      const prev = state.settings;
      const incoming = normalizeSettings(event.payload);
      if (state.unstashRafId !== null || (state.isDragging && state.dragDidMove)) {
        incoming.stashedEdge = null;
      }
      state.settings = incoming;

      if (prev.selectedPetId !== state.settings.selectedPetId) {
        state.currentGazeCell = null;
        state.lastDrawnSpriteKey = '';
      }
      if (state.settings.pureMiniMode) {
        state.isHoveringPet = false;
        state.currentGazeCell = null;
        if (state.settings.stashedEdge) {
          state.settings.stashedEdge = null;
        }
      }
      if (!state.settings.gazeTrackingEnabled || state.settings.stashedEdge) {
        state.currentGazeCell = null;
      }
      if (!state.settings.autoHidePillWhenFar) {
        state.isPointerNearPet = false;
      }

      const prevStashedEdge = prev.stashedEdge;
      const shouldUnstashBecauseDisabled =
        !state.settings.edgeStashEnabled &&
        !state.settings.pureMiniMode &&
        Boolean(state.settings.stashedEdge || prevStashedEdge);

      if (shouldUnstashBecauseDisabled) {
        state.settings.stashedEdge = state.settings.stashedEdge || prevStashedEdge;
        unstashFromEdge();
      } else if (
        prev.mascotWidthPx !== state.settings.mascotWidthPx ||
        prev.pureMiniMode !== state.settings.pureMiniMode
      ) {
        if (state.settings.stashedEdge && !state.settings.pureMiniMode) {
          const mon = activeMonitor();
          if (mon && state.capabilities.absolutePosition) {
            const pos = stashedOriginPhysical(
              state.winPosPhys,
              state.settings.stashedEdge,
              mon,
              state.settings,
              state.expandsUpward,
              effectiveCanvasHeight(),
            );
            const rx = Math.round(pos.x);
            const ry = Math.round(pos.y);
            if (rx !== Math.round(state.winPosPhys.x) || ry !== Math.round(state.winPosPhys.y)) {
              applyWindowPosition(rx, ry);
            }
          }
        } else {
          clampToCurrentMonitor();
        }
      } else if (
        prevStashedEdge &&
        !state.settings.stashedEdge &&
        state.unstashRafId === null &&
        !state.isDragging
      ) {
        clampToCurrentMonitor();
      }

      let becameVisible = false;
      if (state.settings.visibilityMode === 'hidden' && state.isVisible) {
        state.isVisible = false;
        cleanupOnHide();
      } else if (
        prev.visibilityMode !== 'on-demand' &&
        state.settings.visibilityMode === 'on-demand' &&
        state.isVisible &&
        !state.isQuickChatOpen &&
        !state.isActivityStackOpen &&
        state.bridge.pendingApprovals.length === 0
      ) {
        state.isVisible = false;
        cleanupOnHide();
        invoke('set_overlay_visible', { visible: false, persistHiddenMode: false }).catch(() => {});
      } else if (state.settings.visibilityMode === 'always' && !state.isVisible) {
        state.isVisible = true;
        becameVisible = true;
        armRevealPaintGrace();
        state.lastRectPayloadKey = '';
        state.lastDrawnSpriteKey = '';
        if (prev.visibilityMode === 'hidden' || prev.visibilityMode === 'on-demand') {
          state.lastWokenFromHiddenAt = performance.now();
        }
      }

      if (
        !prev.gazeTrackingEnabled &&
        state.settings.gazeTrackingEnabled &&
        !state.settings.pureMiniMode &&
        !state.settings.stashedEdge
      ) {
        reevaluateGazeFromLastCursor();
      }

      renderAll();
      refreshAnimationLoop(
        prev.selectedPetId !== state.settings.selectedPetId ||
          prev.mascotWidthPx !== state.settings.mascotWidthPx ||
          prev.pureMiniMode !== state.settings.pureMiniMode ||
          becameVisible,
      );
      if (becameVisible) {
        finalizeRevealPaintAndRects();
      } else {
        scheduleInteractiveRectsReport();
      }
    });
  } catch {
    // Continue registering remaining events if one listener fails.
  }

  try {
    await listen('whale://pets-updated', (event) => {
      if (Array.isArray(event.payload) && event.payload.length > 0) {
        reconcilePetCache(state.pets, event.payload);
        invalidateCustomPetsInCache(state.pets, event.payload);
        state.pets = event.payload;
        spriteCache.invalidateCanvas(el.spriteCanvas);
        state.lastDrawnSpriteKey = '';
        refreshAnimationLoop(true);
      }
    });
  } catch {
    // Continue registering remaining events if one listener fails.
  }

  try {
    await listen('whale://cursor-tick', (event) => {
      const p = event.payload;
      if (!p || !state.isVisible) return;

      const scale = Number.isFinite(p.scaleFactor) && p.scaleFactor > 0 ? p.scaleFactor : 1;
      if (Number.isFinite(p.scaleFactor) && p.scaleFactor > 0) {
        state.currentScaleFactor = p.scaleFactor;
      }
      if (Number.isFinite(p.screenX) && Number.isFinite(p.screenY)) {
        state.lastCursorPhys = { x: p.screenX, y: p.screenY };
      }
      if (
        Number.isFinite(p.winX) &&
        Number.isFinite(p.winY) &&
        !state.isDragging &&
        state.throwRafId === null &&
        state.unstashRafId === null
      ) {
        state.winPosPhys = { x: p.winX, y: p.winY };
      }

      if (state.isHoveringPet) {
        const localX = Number.isFinite(p.localX)
          ? p.localX
          : Number.isFinite(p.screenX) && Number.isFinite(p.winX)
            ? (p.screenX - p.winX) / scale
            : NaN;
        const localY = Number.isFinite(p.localY)
          ? p.localY
          : Number.isFinite(p.screenY) && Number.isFinite(p.winY)
            ? (p.screenY - p.winY) / scale
            : NaN;
        const r = el.petMascot.getBoundingClientRect();
        const outsideMascot =
          Number.isFinite(localX) &&
          Number.isFinite(localY) &&
          (localX < r.left - 4 || localX > r.right + 4 || localY < r.top - 4 || localY > r.bottom + 4);
        if (!p.insideInteractive || outsideMascot) {
          state.isHoveringPet = false;
          refreshAnimationLoop(false);
        }
      }

      if (Boolean(p.nearPet) !== state.isPointerNearPet) {
        state.isPointerNearPet = Boolean(p.nearPet);
        if (state.settings.autoHidePillWhenFar) renderPetAndPill();
      }

      const nextGaze = evaluateGazeAt(p.screenX, p.screenY, p.winX, p.winY, scale);
      const prevGaze = state.currentGazeCell;
      const changed =
        (prevGaze === null) !== (nextGaze === null) ||
        (prevGaze && nextGaze && (prevGaze.row !== nextGaze.row || prevGaze.col !== nextGaze.col));
      if (changed) {
        state.currentGazeCell = nextGaze;
        refreshAnimationLoop(false);
      }
    });
  } catch {
    // Continue registering remaining events if one listener fails.
  }

  try {
    await listen('whale://outside-click', () => {
      if (
        state.isPickingFiles ||
        state.isCapturingAppshot ||
        performance.now() < state.suppressOutsideClickUntil
      ) {
        return;
      }
      let changed = false;
      if (state.isContextMenuOpen) {
        state.isContextMenuOpen = false;
        changed = true;
      }
      if (state.isQuickChatOpen) {
        closeQuickChat();
        return;
      }
      if (changed) {
        renderAll();
        scheduleInteractiveRectsReport();
      }
    });
  } catch {
    // Continue registering remaining events if one listener fails.
  }

  try {
    await listen('whale://hotkey', () => {
      const wasHiddenBeforeHotkey = !state.isVisible;
      const justWokeFromHidden =
        state.lastWokenFromHiddenAt > 0 && performance.now() - state.lastWokenFromHiddenAt <= 150;
      if (wasHiddenBeforeHotkey || justWokeFromHidden) {
        state.lastWokenFromHiddenAt = 0;
        if (wasHiddenBeforeHotkey) {
          state.isVisible = true;
          armRevealPaintGrace();
          state.lastRectPayloadKey = '';
          state.lastDrawnSpriteKey = '';
          invoke('set_overlay_visible', { visible: true, persistHiddenMode: false })
            .then(() => finalizeRevealPaintAndRects())
            .catch(() => {});
        }
        triggerTransientAnimation('waving', 1300);
        openQuickChat();
        return;
      }
      if (state.settings.stashedEdge) {
        unstashFromEdge();
        openQuickChat();
        return;
      }
      if (state.isQuickChatOpen) {
        closeQuickChat();
        if (state.settings.visibilityMode === 'on-demand') {
          state.isVisible = false;
          cleanupOnHide();
          renderAll();
          invoke('set_overlay_visible', { visible: false, persistHiddenMode: false }).catch(() => {});
        }
      } else {
        openQuickChat();
      }
    });
  } catch {
    // Continue registering remaining events if one listener fails.
  }

  try {
    await listen('whale://tray-action', (event) => {
      const p = event.payload || {};
      if (p.action === 'set-visible' || typeof p.visible === 'boolean') {
        if (typeof p.visible !== 'boolean') return;
        const wasVisible = state.isVisible;
        state.isVisible = Boolean(p.visible);
        if (!state.isVisible) {
          cleanupOnHide();
        } else {
          armRevealPaintGrace();
          state.lastRectPayloadKey = '';
          state.lastDrawnSpriteKey = '';
        }
        renderAll();
        if (state.isVisible) {
          const justWokeFromHidden =
            state.lastWokenFromHiddenAt > 0 && performance.now() - state.lastWokenFromHiddenAt <= 150;
          if (justWokeFromHidden) state.lastWokenFromHiddenAt = 0;
          finalizeRevealPaintAndRects();
          if (!wasVisible || justWokeFromHidden) triggerTransientAnimation('waving', 1300);
        }
        return;
      }
      switch (p.action) {
        case 'quick-chat':
          if (!state.isVisible) {
            state.isVisible = true;
            armRevealPaintGrace();
            state.lastRectPayloadKey = '';
            state.lastDrawnSpriteKey = '';
            invoke('set_overlay_visible', { visible: true, persistHiddenMode: false })
              .then(() => finalizeRevealPaintAndRects())
              .catch(() => {});
          }
          openQuickChat();
          break;
        case 'unstash':
          if (!state.isVisible) {
            state.isVisible = true;
            armRevealPaintGrace();
            state.lastRectPayloadKey = '';
            state.lastDrawnSpriteKey = '';
          }
          unstashFromEdge();
          renderAll();
          scheduleInteractiveRectsReport();
          break;
        default:
          break;
      }
    });
  } catch {
    // Continue registering remaining events if one listener fails.
  }

  try {
    await listen('whale://file-drop', (event) => {
      const p = event.payload || {};
      if (p.phase === 'enter' || p.phase === 'over') {
        if (!state.isFileDropTargeted) {
          state.isFileDropTargeted = true;
          renderPetAndPill();
        }
      } else if (p.phase === 'leave') {
        if (state.isFileDropTargeted) {
          state.isFileDropTargeted = false;
          renderPetAndPill();
        }
      } else if (p.phase === 'drop') {
        state.isFileDropTargeted = false;
        renderPetAndPill();
        if (Array.isArray(p.paths) && p.paths.length > 0) {
          attachPaths(p.paths);
        }
      }
    });
  } catch {
    // Continue registering remaining events if one listener fails.
  }

  try {
    await listen('whale://transient-animation', (event) => {
      const p = event.payload || {};
      triggerTransientAnimation(p.state, p.durationMs);
    });
  } catch {
    // Continue registering remaining events if one listener fails.
  }

  try {
    await listen('whale://power-state', (event) => {
      applyPowerState(event.payload);
    });
  } catch {
    // Continue registering remaining events if one listener fails.
  }

  try {
    await listen('whale://monitors-changed', (event) => {
      const info = event.payload;
      if (!info || !Array.isArray(info.monitors) || info.monitors.length === 0) return;
      state.monitorsInfo = info;
      if (Number.isFinite(info.scaleFactor) && info.scaleFactor > 0) {
        state.currentScaleFactor = info.scaleFactor;
      }
      if (
        Number.isFinite(info.winX) &&
        Number.isFinite(info.winY) &&
        !state.isDragging &&
        state.throwRafId === null &&
        state.unstashRafId === null
      ) {
        state.winPosPhys = { x: info.winX, y: info.winY };
      }
      state.lastDrawnSpriteKey = '';

      if (!state.isDragging && state.throwRafId === null && state.unstashRafId === null) {
        const mon = activeMonitor();
        if (mon && state.capabilities.absolutePosition) {
          updateQuadrantLayout();
          if (state.settings.stashedEdge && !state.settings.pureMiniMode) {
            const pos = stashedOriginPhysical(
              state.winPosPhys,
              state.settings.stashedEdge,
              mon,
              state.settings,
              state.expandsUpward,
              effectiveCanvasHeight(),
            );
            const rx = Math.round(pos.x);
            const ry = Math.round(pos.y);
            if (rx !== Math.round(state.winPosPhys.x) || ry !== Math.round(state.winPosPhys.y)) {
              applyWindowPosition(rx, ry);
            }
          } else {
            clampToCurrentMonitor();
          }
        }
      }

      if (state.isVisible && !state.settings.pureMiniMode) {
        refreshAnimationLoop(true);
      }
      scheduleInteractiveRectsReport();
    });
  } catch {
    // Continue registering remaining events if one listener fails.
  }
}

async function bootstrap() {
  let revealHandled = false;

  try {
    try {
      warmUpAudioOnGesture();
    } catch {
      // Non-fatal audio warmup failure.
    }
    try {
      bindDomEvents();
    } catch {
      // Continue bootstrap even if an optional DOM listener fails.
    }
    try {
      watchDevicePixelRatio();
    } catch {
      // DPR media query watcher is optional.
    }

    await bindTauriEvents();

    const data = await invoke('get_bootstrap_state').catch(() => null);
    if (data) {
      if (data.settings) state.settings = normalizeSettings(data.settings);
      if (Array.isArray(data.pets) && data.pets.length > 0) state.pets = data.pets;
      if (data.capabilities) state.capabilities = { ...state.capabilities, ...data.capabilities };
      if (typeof data.shortcutLabel === 'string' && data.shortcutLabel.trim().length > 0) {
        state.shortcutLabel = data.shortcutLabel.trim();
      }
      if (typeof data.isVisible === 'boolean') state.isVisible = data.isVisible;
      if (data.powerState && typeof data.powerState === 'object') {
        applyPowerState(data.powerState, { isBootstrap: true });
      }
      if (data.monitors && Array.isArray(data.monitors.monitors) && data.monitors.monitors.length > 0) {
        state.monitorsInfo = data.monitors;
        if (Number.isFinite(data.monitors.scaleFactor) && data.monitors.scaleFactor > 0) {
          state.currentScaleFactor = data.monitors.scaleFactor;
        }
        if (Number.isFinite(data.monitors.winX) && Number.isFinite(data.monitors.winY)) {
          state.winPosPhys = { x: data.monitors.winX, y: data.monitors.winY };
        }
      }
      if (data.snapshot) applyBridgeState(data.snapshot, { isBootstrap: true });
    }

    renderAll();
    await restoreInitialPlacement().catch(() => {});

    const welcomeJustShown = Boolean(data && data.welcomeJustShown);
    const shouldReveal =
      state.settings.visibilityMode === 'always' ||
      welcomeJustShown ||
      (state.bridge.pendingApprovals.length > 0 && state.settings.visibilityMode !== 'hidden');

    if (shouldReveal) {
      state.isVisible = true;
      state.lastRectPayloadKey = '';
      state.lastDrawnSpriteKey = '';
      if (welcomeJustShown || state.bridge.pendingApprovals.length > 0) {
        state.isActivityStackOpen = true;
        syncRelativeTimeTimer();
      }
      armRevealPaintGrace();
      renderAll();
      await invoke('set_overlay_visible', { visible: true, persistHiddenMode: false }).catch(() => {});
      revealHandled = true;
      finalizeRevealPaintAndRects();
    } else {
      renderAll();
      scheduleInteractiveRectsReport();
    }

    if (welcomeJustShown && state.isVisible) {
      triggerTransientAnimation('waving', 2000);
    } else if (state.isVisible && !state.settings.pureMiniMode) {
      triggerTransientAnimation('waving', 1300);
    }
  } catch {
    // Guaranteed visibility reveal fallback executes in finally below.
  } finally {
    if (
      !revealHandled &&
      (state.isVisible || state.settings.visibilityMode === 'always') &&
      state.settings.visibilityMode !== 'hidden'
    ) {
      state.isVisible = true;
      armRevealPaintGrace();
      try {
        renderAll();
      } catch {
        // Still attempt native window reveal even if partial render threw.
      }
      await invoke('set_overlay_visible', { visible: true, persistHiddenMode: false }).catch(() => {});
      try {
        finalizeRevealPaintAndRects();
      } catch {
        // Ignore follow-up repaint errors during fallback reveal.
      }
    }
  }
}

bootstrap();
