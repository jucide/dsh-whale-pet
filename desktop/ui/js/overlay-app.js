// 1:1 macOS-parity Overlay Controller for dsh-whale-pet (zero-bundler Tauri v2 ESM).

import {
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
  checkEdgeStashPhysical,
  unstashTargetPhysical,
  defaultSpawnOriginPhysical,
  clampOriginPhysical,
  findMonitorForPoint,
} from './physics.js';
import { playStatusSound, playPopSound } from './sound-synth.js';
import { spriteCache } from './sprite-renderer.js';

const tauriGlobal = typeof window !== 'undefined' ? window.__TAURI__ || null : null;
const invoke = (cmd, args = {}) =>
  tauriGlobal && tauriGlobal.core && typeof tauriGlobal.core.invoke === 'function'
    ? tauriGlobal.core.invoke(cmd, args)
    : Promise.resolve(null);
const listen = (event, handler) =>
  tauriGlobal && tauriGlobal.event && typeof tauriGlobal.event.listen === 'function'
    ? tauriGlobal.event.listen(event, handler)
    : Promise.resolve(() => {});

spriteCache.setInvoke(invoke);

const ICON_PATHS = {
  chevronUp: '<polyline points="6 15 12 9 18 15" />',
  chevronDown: '<polyline points="6 9 12 15 18 9" />',
  shield:
    '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" />',
  check: '<polyline points="20 6 9 17 4 12" />',
  cross: '<line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />',
  external:
    '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /><polyline points="15 3 21 3 21 9" /><line x1="10" y1="14" x2="21" y2="3" />',
  bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.73 21a2 2 0 0 1-3.46 0" />',
  bellSlash:
    '<path d="M13.73 21a2 2 0 0 1-3.46 0" /><path d="M18.63 13A17.89 17.89 0 0 1 18 8" /><path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14" /><path d="M18 8a6 6 0 0 0-9.33-5" /><line x1="1" y1="1" x2="23" y2="23" />',
  photo:
    '<rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><polyline points="21 15 16 10 5 21" />',
  doc: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" />',
  sendArrow: '<line x1="12" y1="19" x2="12" y2="5" /><polyline points="6 11 12 5 18 11" />',
};

function makeSvg(pathMarkup, size = 12, strokeWidth = 2.1) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', String(strokeWidth));
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.innerHTML = pathMarkup;
  return svg;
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

  seenApprovalIds: new Set(),

  activeOverrideState: null,
  overrideTimer: null,
  celebrationTimer: null,
  celebrationExpired: false,
  lastCelebrationState: null,
  directionalHeading: null,
  lastHeadingSwitchSec: 0,
  currentGazeCell: null,

  frameTimer: null,
  frameSeq: [],
  frameIndex: 0,
  currentLoopKey: '',
  renderToken: 0,

  dragPointerId: null,
  dragTargetEl: null,
  dragIsPureMiniTap: false,
  dragIsDoubleTap: false,
  dragDismissedContextMenu: false,
  dragToken: 0,
  lastPrimaryTapAt: 0,
  lastPrimaryTapTarget: null,
  lastPrimaryTapClient: { x: 0, y: 0 },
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
};

function currentPet() {
  return state.pets.find((p) => p.id === state.settings.selectedPetId) || state.pets[0] || BUILT_IN_PETS[0];
}

function activeMonitor() {
  if (!state.monitorsInfo) return null;
  const scale =
    Number.isFinite(state.currentScaleFactor) && state.currentScaleFactor > 0
      ? state.currentScaleFactor
      : Number.isFinite(state.monitorsInfo.scaleFactor) && state.monitorsInfo.scaleFactor > 0
        ? state.monitorsInfo.scaleFactor
        : 1;
  const anchor = mascotRectInCanvas(state.settings, state.expandsUpward);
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
  const anchor = mascotRectInCanvas(state.settings, state.expandsUpward);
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
    if (Number.isFinite(info.winX) && Number.isFinite(info.winY)) {
      state.winPosPhys = { x: info.winX, y: info.winY };
    }
  }
  return state.monitorsInfo;
}

function updateQuadrantLayout() {
  const mon = activeMonitor();
  if (!mon) return 0;
  const flip = computeQuadrantFlip(state.winPosPhys.y, mon, state.settings, state.expandsUpward);
  if (flip.expandsUpward !== state.expandsUpward) {
    state.expandsUpward = flip.expandsUpward;
    state.winPosPhys.y += flip.deltaY;
    if (state.dragOrigin) {
      state.dragOrigin.startWinY += flip.deltaY;
    }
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
  const clamped = clampOriginPhysical(state.winPosPhys, mon, state.settings, state.expandsUpward);
  state.winPosPhys = { x: Math.round(clamped.x), y: Math.round(clamped.y) };
  if (state.capabilities.absolutePosition) {
    invoke('set_window_position', { x: state.winPosPhys.x, y: state.winPosPhys.y }).catch(() => {});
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
  const saved = state.settings.positionsByDisplay[mon.id];
  let origin;
  if (saved && Number.isFinite(saved.centerX) && Number.isFinite(saved.centerY)) {
    const anchor = mascotRectInCanvas(state.settings, state.expandsUpward);
    origin = {
      x: saved.centerX - (anchor.left + anchor.width / 2) * scale,
      y: saved.centerY - (anchor.top + anchor.height / 2) * scale,
    };
  } else {
    origin = defaultSpawnOriginPhysical(mon, state.settings);
  }
  state.winPosPhys = origin;
  updateQuadrantLayout();
  if (state.settings.stashedEdge && !state.settings.pureMiniMode) {
    const boundsAnchor = mascotRectInCanvas(state.settings, state.expandsUpward);
    const full = mon.full;
    const x =
      state.settings.stashedEdge === 'left'
        ? full.x - boundsAnchor.left * scale - boundsAnchor.width * 0.48 * scale
        : full.x + full.width - (boundsAnchor.left + boundsAnchor.width) * scale + boundsAnchor.width * 0.48 * scale;
    const clamped = clampOriginPhysical({ x, y: state.winPosPhys.y }, mon, state.settings, state.expandsUpward);
    await applyWindowPosition(x, clamped.y);
  } else {
    const clamped = clampOriginPhysical(state.winPosPhys, mon, state.settings, state.expandsUpward);
    await applyWindowPosition(clamped.x, clamped.y);
  }
}

function unstashFromEdge() {
  const edge = state.settings.stashedEdge;
  if (!edge) return;
  cancelMotionAnimations();
  state.settings.stashedEdge = null;
  state.isContextMenuOpen = false;
  const mon = activeMonitor();
  if (mon && state.capabilities.absolutePosition) {
    const target = unstashTargetPhysical(state.winPosPhys, edge, mon, state.settings, state.expandsUpward);
    const startX = state.winPosPhys.x;
    const startY = state.winPosPhys.y;
    const t0 = performance.now();
    const duration = 220;

    const tick = (now) => {
      const p = Math.min(1, (now - t0) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      const nx = startX + (target.x - startX) * eased;
      const ny = startY + (target.y - startY) * eased;
      applyWindowPosition(nx, ny);
      if (p < 1) {
        state.unstashRafId = requestAnimationFrame(tick);
      } else {
        state.unstashRafId = null;
        persistCurrentDisplayPosition();
        scheduleSaveSettings(true);
        scheduleInteractiveRectsReport();
      }
    };
    state.unstashRafId = requestAnimationFrame(tick);
  } else {
    scheduleSaveSettings(true);
  }
  renderAll();
  triggerTransientAnimation('waving', 1100);
}

// --- Animation Engine ---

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
  const cached = spriteCache.getCachedCell(pet, row, col);
  if (cached) {
    spriteCache.drawCellToCanvas(el.spriteCanvas, cached);
    return;
  }
  try {
    const cell = await spriteCache.getCell(pet, row, col);
    if (token === state.renderToken && cell) {
      spriteCache.drawCellToCanvas(el.spriteCanvas, cell);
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
  if (!state.isVisible || state.settings.pureMiniMode || state.frameSeq.length === 0) return;
  const eff = effectiveAnimationState();
  if (state.currentGazeCell && eff === 'idle' && state.directionalHeading === null) return;

  const pet = currentPet();
  const spec = state.frameSeq[state.frameIndex % state.frameSeq.length];
  const token = ++state.renderToken;
  drawSpriteFrame(pet, spec.row, spec.col, token);

  state.frameTimer = setTimeout(() => {
    state.frameTimer = null;
    if (state.frameSeq.length === 0) return;
    state.frameIndex = (state.frameIndex + 1) % state.frameSeq.length;
    scheduleNextFrame();
  }, spec.durationMs);
}

function refreshAnimationLoop(force = false) {
  el.petCanvasWrap.classList.toggle('floating', shouldGentleFloat());

  if (!state.isVisible || state.settings.pureMiniMode) {
    stopFrameTimer();
    return;
  }
  const pet = currentPet();
  const eff = effectiveAnimationState();

  if (state.settings.stashedEdge && state.directionalHeading === null && eff === 'idle') {
    stopFrameTimer();
    state.currentGazeCell = null;
    const token = ++state.renderToken;
    drawSpriteFrame(pet, 0, 0, token);
    return;
  }

  let key;
  let seq;
  if (state.directionalHeading !== null) {
    state.currentGazeCell = null;
    key = `${pet.id}|dir:${state.directionalHeading}`;
    seq = directionalFrames(state.directionalHeading, pet.spriteVersionNumber);
  } else {
    if (eff !== 'idle') state.currentGazeCell = null;
    key = `${pet.id}|state:${eff}`;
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

// --- Rendering ---

function applyGlassVariables() {
  document.documentElement.style.setProperty('--glass-tint-opacity', String(state.settings.glassTintOpacity));
}

function renderStatusDot() {
  const agg = aggregatePetState(state.bridge.sessions, state.bridge.pendingApprovals);
  if (agg !== 'idle' && !state.isDragging && !state.settings.pureMiniMode) {
    const meta = STATUS_META[agg] || STATUS_META.idle;
    el.statusDot.style.background = meta.color;
    el.statusDot.classList.remove('hidden');
  } else {
    el.statusDot.classList.add('hidden');
  }
}

function buildApprovalCardElement(req) {
  const card = document.createElement('div');
  card.className = 'approval-card';

  const header = document.createElement('div');
  header.className = 'approval-header';
  const shield = makeSvg(ICON_PATHS.shield, 12, 2.2);
  shield.style.color = 'var(--orange)';
  const badge = document.createElement('span');
  badge.className = 'approval-badge';
  badge.textContent = req.actionBadgeZH || `权限确认 · ${req.toolName || 'tool'}`;
  const conv = document.createElement('span');
  conv.className = 'approval-conv';
  conv.textContent = req.conversationTitle || '';
  header.append(shield, badge, conv);

  const detail = document.createElement('div');
  detail.className = 'approval-detail';
  detail.textContent = req.detail || req.summary || '';

  const actions = document.createElement('div');
  actions.className = 'approval-actions';

  const allowBtn = document.createElement('button');
  allowBtn.type = 'button';
  allowBtn.className = 'approval-allow';
  allowBtn.append(makeSvg(ICON_PATHS.check, 10, 2.8));
  const allowText = document.createElement('span');
  allowText.textContent = req.allowLabel || '允许本次';
  allowBtn.append(allowText);
  allowBtn.addEventListener('click', () => {
    invoke('resolve_approval', { id: req.id, decision: 'allow' }).catch(() => {});
    triggerTransientAnimation('jumping', 700);
  });

  const denyBtn = document.createElement('button');
  denyBtn.type = 'button';
  denyBtn.className = 'approval-deny';
  denyBtn.append(makeSvg(ICON_PATHS.cross, 10, 2.6));
  const denyText = document.createElement('span');
  denyText.textContent = req.denyLabel || '拒绝';
  denyBtn.append(denyText);
  denyBtn.addEventListener('click', () => {
    invoke('resolve_approval', { id: req.id, decision: 'deny' }).catch(() => {});
  });

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'approval-open';
  openBtn.title = '在 DeepSeek Harness 主窗口查看';
  openBtn.setAttribute('aria-label', '在 DeepSeek Harness 主窗口查看');
  openBtn.append(makeSvg(ICON_PATHS.external, 12, 2.0));
  openBtn.addEventListener('click', () => {
    invoke('resolve_approval', { id: req.id, decision: 'open' }).catch(() => {});
  });

  actions.append(allowBtn, denyBtn, openBtn);
  card.append(header, detail, actions);
  return card;
}

function renderApprovalBanner() {
  const show = state.bridge.pendingApprovals.length > 0 && !state.isActivityStackOpen;
  el.approvalBanner.classList.toggle('hidden', !show);
  el.approvalBanner.textContent = '';
  if (!show) return;
  for (const req of state.bridge.pendingApprovals) {
    el.approvalBanner.append(buildApprovalCardElement(req));
  }
}

function renderActivityStack() {
  el.activityStack.classList.toggle('hidden', !state.isActivityStackOpen);
  if (!state.isActivityStackOpen) return;

  el.stackConnDot.style.background = state.bridge.connected ? 'rgb(66, 122, 255)' : 'var(--orange)';
  el.stackConnPill.classList.toggle('hidden', !state.bridge.connected);
  el.stackHeaderSpacer.classList.toggle('hidden', state.bridge.connected);
  el.stackEmptySub.textContent = `点击左下角图标或按 ${state.shortcutLabel} 随时发起新任务`;

  const approvals = state.bridge.pendingApprovals;
  const sessions = state.bridge.sessions;
  const total = approvals.length + sessions.length;

  el.stackEmpty.classList.toggle('hidden', total > 0);
  el.stackList.classList.toggle('hidden', total === 0);
  el.stackList.classList.toggle('scrollable', total > 4);
  el.stackList.textContent = '';

  for (const req of approvals) {
    el.stackList.append(buildApprovalCardElement(req));
  }

  const nowSec = Date.now() / 1000;
  for (const item of sessions) {
    const meta = STATUS_META[item.status] || STATUS_META.idle;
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
      if (item.isWelcomeCard) {
        invoke('dismiss_welcome_card').catch(() => {});
      } else {
        invoke('open_dsh', { conversationId: item.id }).catch(() => {});
      }
    });

    const top = document.createElement('div');
    top.className = 'activity-row-top';
    const dot = document.createElement('span');
    dot.className = 'row-dot';
    dot.style.background = meta.color;
    const title = document.createElement('span');
    title.className = 'row-title';
    title.textContent = item.title || item.id;
    const badge = document.createElement('span');
    badge.className = 'row-badge';
    badge.textContent = meta.badgeZH;
    badge.style.color = meta.color;
    badge.style.background = item.status === 'idle' ? 'rgba(142,142,147,0.16)' : meta.color.replace('rgb(', 'rgba(').replace(')', ', 0.14)');
    top.append(dot, title, badge);

    const bottom = document.createElement('div');
    bottom.className = 'activity-row-bottom';
    const subtitle = document.createElement('span');
    subtitle.className = 'row-subtitle';
    subtitle.textContent = item.subtitle || '';
    const relTime = document.createElement('span');
    relTime.className = 'row-time';
    relTime.textContent = relativeTimeText(item.updatedAt, nowSec);
    bottom.append(subtitle, relTime);

    mainBtn.append(top, bottom);

    const muteBtn = document.createElement('button');
    muteBtn.type = 'button';
    muteBtn.className = 'row-mute-btn';
    muteBtn.title = item.isMuted ? '取消静音' : '静音此会话';
    muteBtn.setAttribute('aria-label', muteBtn.title);
    muteBtn.append(makeSvg(item.isMuted ? ICON_PATHS.bellSlash : ICON_PATHS.bell, 11, 2.0));
    muteBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      invoke('toggle_mute_session', { sessionId: item.id }).catch(() => {});
    });

    row.append(mainBtn, muteBtn);
    el.stackList.append(row);
  }
}

function canSendQuickChat() {
  return state.quickChatDraft.trim().length > 0 || state.quickChatAttachments.length > 0;
}

function renderQuickChat() {
  el.quickChat.classList.toggle('hidden', !state.isQuickChatOpen);
  if (!state.isQuickChatOpen) return;

  el.qcAttachments.classList.toggle('hidden', state.quickChatAttachments.length === 0);
  el.qcAttachments.textContent = '';
  for (const att of state.quickChatAttachments) {
    const pill = document.createElement('span');
    pill.className = 'qc-att-pill';
    pill.append(makeSvg(att.isImage ? ICON_PATHS.photo : ICON_PATHS.doc, 10, 2.0));
    const name = document.createElement('span');
    name.className = 'qc-att-name';
    name.textContent = att.displayName;
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'qc-att-remove';
    removeBtn.setAttribute('aria-label', '移除附件');
    removeBtn.append(makeSvg(ICON_PATHS.cross, 9, 2.4));
    removeBtn.addEventListener('click', () => {
      state.quickChatAttachments = state.quickChatAttachments.filter((a) => a.path !== att.path);
      renderQuickChat();
      scheduleInteractiveRectsReport();
    });
    pill.append(name, removeBtn);
    el.qcAttachments.append(pill);
  }

  if (el.qcInput.value !== state.quickChatDraft) {
    el.qcInput.value = state.quickChatDraft;
  }
  el.qcInput.style.height = 'auto';
  el.qcInput.style.height = `${Math.min(82, Math.max(22, el.qcInput.scrollHeight))}px`;

  if (state.quickChatFeedback) {
    el.qcFeedback.textContent = state.quickChatFeedback;
    el.qcFeedback.className = state.quickChatFeedbackKind === 'notice' ? 'notice' : 'error';
  } else {
    el.qcFeedback.className = 'hidden';
    el.qcFeedback.textContent = '';
  }

  el.qcSendBtn.classList.toggle('sending', state.quickChatSending);
  el.qcSendBtn.disabled = state.quickChatSending || !canSendQuickChat();
  el.qcSendBtn.textContent = '';
  if (state.quickChatSending) {
    const sp = document.createElement('span');
    sp.className = 'spinner';
    el.qcSendBtn.append(sp);
  } else {
    el.qcSendBtn.append(makeSvg(ICON_PATHS.sendArrow, 13, 2.6));
  }
}

function renderPetAndPill() {
  const isStashed = Boolean(state.settings.stashedEdge) && !state.settings.pureMiniMode;
  el.root.dataset.expand = state.expandsUpward ? 'up' : 'down';

  el.petAnchor.classList.toggle('hidden', state.settings.pureMiniMode);
  const w = state.settings.mascotWidthPx;
  const h = mascotHeightPx(w);
  el.petMascot.style.width = `${w}px`;
  el.petMascot.style.height = `${h}px`;

  el.fileDropRing.classList.toggle('hidden', !state.isFileDropTargeted || state.settings.pureMiniMode);
  el.miniPill.classList.toggle('drop-target', state.isFileDropTargeted && state.settings.pureMiniMode);

  el.pillAnchor.classList.toggle('hidden', isStashed);
  el.miniPill.classList.toggle('pure-mini', state.settings.pureMiniMode);
  el.pillChatBtn.title = `快捷对话 (${state.shortcutLabel})`;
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
  el.pillActivityBtn.title = state.isActivityStackOpen ? '收起活动通知' : '展开活动通知';

  if (showBadge) {
    const agg = aggregatePetState(state.bridge.sessions, state.bridge.pendingApprovals);
    const meta = STATUS_META[agg === 'idle' ? 'review' : agg] || STATUS_META.review;
    el.pillActivityBadge.textContent = String(count);
    el.pillActivityBadge.style.background = meta.color;
  } else {
    const pointUp = state.expandsUpward ? !state.isActivityStackOpen : state.isActivityStackOpen;
    el.pillActivityChevron.innerHTML = pointUp ? ICON_PATHS.chevronUp : ICON_PATHS.chevronDown;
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
  state.isContextMenuOpen = false;
  if (state.settings.stashedEdge) unstashFromEdge();
  state.isQuickChatOpen = true;
  state.quickChatFeedbackKind = 'error';
  state.quickChatFeedback = null;
  renderAll();
  scheduleInteractiveRectsReport();
  invoke('focus_main_window', { focus: true }).catch(() => {});
  setTimeout(() => {
    if (state.isQuickChatOpen) el.qcInput.focus();
  }, 30);
}

function closeQuickChat() {
  clearQuickChatFallbackTimer();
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
  state.isContextMenuOpen = false;
  if (state.settings.stashedEdge) unstashFromEdge();
  state.isActivityStackOpen = !state.isActivityStackOpen;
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
          if (state.quickChatFeedbackKind === 'notice') closeQuickChat();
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
      if (copied) {
        state.quickChatDraft = '';
        state.quickChatAttachments = [];
        state.quickChatFeedbackKind = 'notice';
        state.quickChatFeedback = '已复制内容并唤起 DeepSeek Harness';
        renderQuickChat();
        clearQuickChatFallbackTimer();
        state.quickChatFallbackTimer = setTimeout(() => {
          state.quickChatFallbackTimer = null;
          if (state.quickChatFeedbackKind === 'notice') closeQuickChat();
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
    state.quickChatFeedbackKind = 'error';
    state.quickChatFeedback = String(err || '发送失败');
    renderQuickChat();
  }
  scheduleInteractiveRectsReport();
}

function syncRelativeTimeTimer() {
  if (state.isActivityStackOpen && state.relativeTimeTimer === null) {
    state.relativeTimeTimer = setInterval(() => {
      if (state.isActivityStackOpen) renderActivityStack();
    }, 30000);
  } else if (!state.isActivityStackOpen && state.relativeTimeTimer !== null) {
    clearInterval(state.relativeTimeTimer);
    state.relativeTimeTimer = null;
  }
}

// --- Click, Double-Click, Drag, Throw Physics, Edge Stash ---

function handlePetClick() {
  if (state.isContextMenuOpen) {
    state.isContextMenuOpen = false;
    renderAll();
    scheduleInteractiveRectsReport();
    return;
  }
  if (state.settings.stashedEdge) {
    unstashFromEdge();
    state.isActivityStackOpen = true;
    syncRelativeTimeTimer();
    renderAll();
    scheduleInteractiveRectsReport();
    return;
  }
  state.isActivityStackOpen = !state.isActivityStackOpen;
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
    unstashFromEdge();
    return;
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
    const next = stepThrowPhysics(physicsState, dt, curMon, state.settings, state.expandsUpward);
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
    state.throwRafId = requestAnimationFrame(step);
  };

  refreshAnimationLoop(false);
  state.throwRafId = requestAnimationFrame(step);
}

async function runDragStep() {
  if (!state.isDragging || !state.dragOrigin || state.dragNativeFallbackTriggered) return;
  if (state.dragStepping) {
    state.dragStepQueued = true;
    return;
  }
  state.dragStepping = true;
  try {
    const res = await invoke('step_drag_from_cursor', {
      startCursorX: state.dragOrigin.startCursorX,
      startCursorY: state.dragOrigin.startCursorY,
      startWinX: state.dragOrigin.startWinX,
      startWinY: state.dragOrigin.startWinY,
    });
    if (res && state.isDragging) {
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
      updateQuadrantLayout();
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
    if (state.dragStepQueued && state.isDragging) {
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

  if (!state.capabilities.absolutePosition) {
    return;
  }

  const token = ++state.dragToken;
  state.dragStartPending = true;
  state.dragEndedBeforeStart = false;
  invoke('set_drag_active', { active: true })
    .then((origin) => {
      if (token !== state.dragToken) return;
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
      if (targetEl && pointerId !== null) {
        try {
          targetEl.releasePointerCapture(pointerId);
        } catch {
          // Ignore release errors.
        }
      }
      state.dragPointerId = null;
      state.dragTargetEl = null;
      state.dragOrigin = null;
      state.isDragging = false;
      state.dragIsDoubleTap = false;
      state.dragDismissedContextMenu = false;
      renderStatusDot();
      state.directionalHeading = null;
      state.dragSamples = [];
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
  const targetEl = state.dragTargetEl;
  const pointerId = state.dragPointerId;

  if (targetEl && pointerId !== null) {
    try {
      targetEl.releasePointerCapture(pointerId);
    } catch {
      // Ignore release errors.
    }
  }

  state.isDragging = false;
  renderStatusDot();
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

  if (state.dragStartPending) {
    state.dragEndedBeforeStart = true;
  } else if (state.capabilities.absolutePosition) {
    await invoke('set_drag_active', { active: false }).catch(() => {});
  }

  if (!state.settings.stashedEdge) {
    clampToCurrentMonitor();
  }
  refreshAnimationLoop(true);
  scheduleInteractiveRectsReport();
}

function cleanupOnHide() {
  cancelMotionAnimations();
  if (state.isDragging) {
    const targetEl = state.dragTargetEl;
    const pointerId = state.dragPointerId;
    if (targetEl && pointerId !== null) {
      try {
        targetEl.releasePointerCapture(pointerId);
      } catch {
        // Ignore release errors.
      }
    }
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
    if (state.dragStartPending) {
      state.dragEndedBeforeStart = true;
    } else if (state.capabilities.absolutePosition) {
      invoke('set_drag_active', { active: false }).catch(() => {});
    }
  }
  state.dragIsDoubleTap = false;
  state.dragDismissedContextMenu = false;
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
  const targetEl = state.dragTargetEl;
  const origin = state.dragOrigin;
  const wasPureMiniTap = state.dragIsPureMiniTap;
  const wasDoubleTap = state.dragIsDoubleTap;
  const dismissedContextMenu = state.dragDismissedContextMenu;
  const tapLocalX = state.dragStartLocalX;
  const didMove = state.dragDidMove;

  if (targetEl) {
    try {
      targetEl.releasePointerCapture(ev.pointerId);
    } catch {
      // Ignore release errors.
    }
  }

  state.isDragging = false;
  renderStatusDot();
  state.dragPointerId = null;
  state.dragTargetEl = null;
  state.dragOrigin = null;
  state.dragDidMove = false;
  state.dragIsPureMiniTap = false;
  state.dragIsDoubleTap = false;
  state.dragDismissedContextMenu = false;
  state.dragStepQueued = false;

  if (didMove && origin && state.capabilities.absolutePosition && !state.dragNativeFallbackTriggered) {
    try {
      const res = await invoke('step_drag_from_cursor', {
        startCursorX: origin.startCursorX,
        startCursorY: origin.startCursorY,
        startWinX: origin.startWinX,
        startWinY: origin.startWinY,
      });
      if (res && Number.isFinite(res.winX) && Number.isFinite(res.winY)) {
        state.winPosPhys = { x: res.winX, y: res.winY };
        if (Number.isFinite(res.scaleFactor) && res.scaleFactor > 0) {
          state.currentScaleFactor = res.scaleFactor;
        }
        const nowSec = performance.now() / 1000;
        if (Number.isFinite(res.cursorX) && Number.isFinite(res.cursorY)) {
          state.dragSamples.push({ t: nowSec, x: res.cursorX, y: res.cursorY });
          while (
            state.dragSamples.length > 8 ||
            (state.dragSamples.length > 2 && nowSec - state.dragSamples[0].t > 0.09)
          ) {
            state.dragSamples.shift();
          }
        }
        updateQuadrantLayout();
      }
    } catch {
      // Keep last known position if final drag step fails.
    }
  }

  if (state.dragStartPending) {
    state.dragEndedBeforeStart = true;
  } else if (state.capabilities.absolutePosition) {
    await invoke('set_drag_active', { active: false }).catch(() => {});
  }

  if (!didMove) {
    state.directionalHeading = null;
    state.dragSamples = [];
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
  const releaseVel = computeDragVelocity(state.dragSamples, performance.now() / 1000, scaleFactor);
  state.dragSamples = [];
  await refreshMonitorsInfo();
  const mon = activeMonitor();

  if (mon && state.settings.edgeStashEnabled && !state.settings.pureMiniMode) {
    const stash = checkEdgeStashPhysical(state.winPosPhys, mon, state.settings, state.expandsUpward);
    if (stash) {
      state.directionalHeading = null;
      state.settings.stashedEdge = stash.edge;
      state.isActivityStackOpen = false;
      state.isQuickChatOpen = false;
      syncRelativeTimeTimer();
      await applyWindowPosition(stash.x, stash.y);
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

// --- Interactive Rects Reporting ---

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
    const r = node.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    rects.push({
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    });
  }
  return rects;
}

function scheduleInteractiveRectsReport() {
  if (state.rectReportRafId !== null) return;
  state.rectReportRafId = requestAnimationFrame(() => {
    state.rectReportRafId = null;
    const anchor = mascotRectInCanvas(state.settings, state.expandsUpward);
    const isStashed = Boolean(state.settings.stashedEdge) && !state.settings.pureMiniMode;
    const payload = {
      rects: collectInteractiveRects(),
      needsOutsideClick: state.isContextMenuOpen || state.isQuickChatOpen,
      isStashed,
      gazeEnabled: state.settings.gazeTrackingEnabled && !state.settings.pureMiniMode && !isStashed,
      autoHidePill: state.settings.autoHidePillWhenFar && !state.settings.pureMiniMode && !isStashed,
      mascotCenterLocal: [anchor.left + anchor.width / 2, anchor.top + anchor.height / 2],
      mascotWidthPx: state.settings.mascotWidthPx,
    };
    const key = JSON.stringify(payload);
    if (key === state.lastRectPayloadKey) return;
    state.lastRectPayloadKey = key;
    invoke('update_interactive_rects', payload).catch(() => {});
  });
}

// --- Bridge Snapshot Handling ---

function applyBridgeState(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return;
  const approvals = Array.isArray(snapshot.pendingApprovals) ? snapshot.pendingApprovals : [];
  const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];

  let newApprovalArrived = false;
  const nextIds = new Set();
  for (const req of approvals) {
    if (!req || !req.id) continue;
    nextIds.add(req.id);
    if (!state.seenApprovalIds.has(req.id)) newApprovalArrived = true;
  }
  state.seenApprovalIds = nextIds;

  state.bridge = {
    connected: Boolean(snapshot.connected),
    clientConnected: Boolean(snapshot.clientConnected),
    sessions,
    pendingApprovals: approvals,
  };

  if (newApprovalArrived) {
    if (state.settings.stashedEdge) unstashFromEdge();
    if (!state.isVisible) {
      state.isVisible = true;
      state.lastRectPayloadKey = '';
      invoke('set_overlay_visible', { visible: true, persistHiddenMode: false }).catch(() => {});
    }
    playStatusSound('waiting', state.settings.soundEffectsEnabled);
    state.isActivityStackOpen = true;
    syncRelativeTimeTimer();
  }

  if (snapshot.escalation && snapshot.escalation.status) {
    const st = snapshot.escalation.status;
    if (state.settings.stashedEdge && (st === 'waiting' || st === 'failed')) {
      unstashFromEdge();
    }
    if (state.settings.visibilityMode === 'on-demand' && !state.isVisible) {
      state.isVisible = true;
      state.lastRectPayloadKey = '';
      invoke('set_overlay_visible', { visible: true, persistHiddenMode: false }).catch(() => {});
    }
    if (state.isVisible) {
      if (!(newApprovalArrived && st === 'waiting')) {
        playStatusSound(st, state.settings.soundEffectsEnabled);
      }
      if (st === 'review' || st === 'failed') {
        resetCelebrationWindow(st);
      }
      if (st === 'review' || st === 'waiting') {
        state.isActivityStackOpen = true;
        syncRelativeTimeTimer();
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

  // Pure mini pill supports drag + left/right half tap + double-click + right-click.
  el.miniPill.addEventListener('pointerdown', (e) => {
    if (!state.settings.pureMiniMode) return;
    beginDragPointer(e, el.miniPill, true);
  });
  el.miniPill.addEventListener('pointermove', moveDragPointer);
  el.miniPill.addEventListener('pointerup', endDragPointer);
  el.miniPill.addEventListener('pointercancel', cancelDragPointer);
  el.miniPill.addEventListener('dblclick', (e) => {
    if (!state.settings.pureMiniMode) return;
    e.preventDefault();
    handlePetDoubleClick();
  });
  el.miniPill.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    state.isContextMenuOpen = !state.isContextMenuOpen;
    renderAll();
    scheduleInteractiveRectsReport();
  });

  el.pillChatBtn.addEventListener('click', (e) => {
    if (state.settings.pureMiniMode) {
      e.preventDefault();
      return;
    }
    toggleQuickChat();
  });
  el.pillActivityBtn.addEventListener('click', (e) => {
    if (state.settings.pureMiniMode) {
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

  el.qcInput.addEventListener('input', () => {
    clearQuickChatFallbackTimer();
    state.quickChatFeedback = null;
    state.quickChatDraft = el.qcInput.value;
    renderQuickChat();
    scheduleInteractiveRectsReport();
  });
  el.qcInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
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
    if (state.isCapturingAppshot) return;
    state.isCapturingAppshot = true;
    try {
      const path = await invoke('capture_appshot');
      if (path) {
        attachPaths([path]);
      } else if (state.isQuickChatOpen) {
        invoke('focus_main_window', { focus: true }).catch(() => {});
        el.qcInput.focus();
      }
    } catch (err) {
      state.quickChatFeedbackKind = 'error';
      state.quickChatFeedback = (err && err.message) || String(err || '截图失败');
      renderQuickChat();
      scheduleInteractiveRectsReport();
    } finally {
      state.isCapturingAppshot = false;
    }
  });
  el.qcAttachBtn.addEventListener('click', async () => {
    if (state.isPickingFiles) return;
    state.isPickingFiles = true;
    try {
      const paths = await invoke('pick_attachment_files');
      if (Array.isArray(paths) && paths.length > 0) {
        attachPaths(paths);
      } else if (state.isQuickChatOpen) {
        invoke('focus_main_window', { focus: true }).catch(() => {});
        el.qcInput.focus();
      }
    } catch (err) {
      state.quickChatFeedbackKind = 'error';
      state.quickChatFeedback = (err && err.message) || String(err || '选择文件失败');
      renderQuickChat();
      scheduleInteractiveRectsReport();
    } finally {
      state.isPickingFiles = false;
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
    }
  }
}

async function bindTauriEvents() {
  await listen('whale://bridge-state', (event) => {
    applyBridgeState(event.payload);
  });

  await listen('whale://settings-updated', (event) => {
    const prev = state.settings;
    state.settings = normalizeSettings(event.payload);
    if (prev.selectedPetId !== state.settings.selectedPetId) {
      state.currentGazeCell = null;
    }
    if (state.settings.pureMiniMode && state.settings.stashedEdge) {
      state.settings.stashedEdge = null;
    }
    if (!state.settings.gazeTrackingEnabled || state.settings.stashedEdge) {
      state.currentGazeCell = null;
    }
    if (!state.settings.autoHidePillWhenFar) {
      state.isPointerNearPet = false;
    }
    if (
      (prev.mascotWidthPx !== state.settings.mascotWidthPx ||
        prev.pureMiniMode !== state.settings.pureMiniMode) &&
      !state.settings.stashedEdge
    ) {
      clampToCurrentMonitor();
    }
    let becameVisible = false;
    if (state.settings.visibilityMode === 'hidden' && state.isVisible) {
      state.isVisible = false;
      cleanupOnHide();
    } else if (state.settings.visibilityMode === 'always' && !state.isVisible) {
      state.isVisible = true;
      becameVisible = true;
      state.lastRectPayloadKey = '';
      if (prev.visibilityMode === 'hidden' || prev.visibilityMode === 'on-demand') {
        state.lastWokenFromHiddenAt = performance.now();
      }
    }
    renderAll();
    refreshAnimationLoop(prev.selectedPetId !== state.settings.selectedPetId || becameVisible);
    scheduleInteractiveRectsReport();
  });

  await listen('whale://pets-updated', (event) => {
    if (Array.isArray(event.payload) && event.payload.length > 0) {
      reconcilePetCache(state.pets, event.payload);
      state.pets = event.payload;
      refreshAnimationLoop(true);
    }
  });

  await listen('whale://cursor-tick', (event) => {
    const p = event.payload;
    if (!p || !state.isVisible) return;

    const scale = Number.isFinite(p.scaleFactor) && p.scaleFactor > 0 ? p.scaleFactor : 1;
    if (Number.isFinite(p.scaleFactor) && p.scaleFactor > 0) {
      state.currentScaleFactor = p.scaleFactor;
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

    const eff = effectiveAnimationState();
    const pet = currentPet();
    const supportsGaze = pet.spriteVersionNumber === 2 || pet.spriteVersionNumber === 3;
    if (
      state.settings.gazeTrackingEnabled &&
      !state.settings.pureMiniMode &&
      !state.settings.stashedEdge &&
      !state.isDragging &&
      state.directionalHeading === null &&
      eff === 'idle' &&
      supportsGaze
    ) {
      const anchor = mascotRectInCanvas(state.settings, state.expandsUpward);
      const centerPhys = {
        x: p.winX + (anchor.left + anchor.width / 2) * scale,
        y: p.winY + (anchor.top + anchor.height / 2) * scale,
      };
      const nextGaze = gazeCellYDown(
        centerPhys,
        { x: p.screenX, y: p.screenY },
        scale,
        pet.spriteVersionNumber,
      );
      const prevGaze = state.currentGazeCell;
      const changed =
        (prevGaze === null) !== (nextGaze === null) ||
        (prevGaze && nextGaze && (prevGaze.row !== nextGaze.row || prevGaze.col !== nextGaze.col));
      if (changed) {
        state.currentGazeCell = nextGaze;
        refreshAnimationLoop(false);
      }
    } else if (state.currentGazeCell !== null) {
      state.currentGazeCell = null;
      refreshAnimationLoop(false);
    }
  });

  await listen('whale://outside-click', () => {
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

  await listen('whale://hotkey', () => {
    const wasHiddenBeforeHotkey = !state.isVisible;
    const justWokeFromHidden =
      state.lastWokenFromHiddenAt > 0 && performance.now() - state.lastWokenFromHiddenAt <= 150;
    if (wasHiddenBeforeHotkey || justWokeFromHidden) {
      state.lastWokenFromHiddenAt = 0;
      if (wasHiddenBeforeHotkey) {
        state.isVisible = true;
        state.lastRectPayloadKey = '';
        invoke('set_overlay_visible', { visible: true, persistHiddenMode: false }).catch(() => {});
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

  await listen('whale://tray-action', (event) => {
    const p = event.payload || {};
    if (p.action === 'set-visible' || typeof p.visible === 'boolean') {
      if (typeof p.visible !== 'boolean') return;
      const wasVisible = state.isVisible;
      state.isVisible = Boolean(p.visible);
      if (!state.isVisible) {
        cleanupOnHide();
      } else {
        state.lastRectPayloadKey = '';
      }
      renderAll();
      if (state.isVisible) {
        const justWokeFromHidden =
          state.lastWokenFromHiddenAt > 0 && performance.now() - state.lastWokenFromHiddenAt <= 150;
        if (justWokeFromHidden) state.lastWokenFromHiddenAt = 0;
        if (!wasVisible || justWokeFromHidden) triggerTransientAnimation('waving', 1300);
        scheduleInteractiveRectsReport();
      }
      return;
    }
    switch (p.action) {
      case 'quick-chat':
        if (!state.isVisible) {
          state.isVisible = true;
          state.lastRectPayloadKey = '';
          invoke('set_overlay_visible', { visible: true, persistHiddenMode: false }).catch(() => {});
        }
        openQuickChat();
        break;
      case 'unstash':
        if (!state.isVisible) {
          state.isVisible = true;
          state.lastRectPayloadKey = '';
        }
        unstashFromEdge();
        renderAll();
        scheduleInteractiveRectsReport();
        break;
      default:
        break;
    }
  });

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

  await listen('whale://transient-animation', (event) => {
    const p = event.payload || {};
    triggerTransientAnimation(p.state, p.durationMs);
  });
}

async function bootstrap() {
  bindDomEvents();
  await bindTauriEvents();

  const data = await invoke('get_bootstrap_state').catch(() => null);
  if (data) {
    if (data.settings) state.settings = normalizeSettings(data.settings);
    if (Array.isArray(data.pets) && data.pets.length > 0) state.pets = data.pets;
    if (data.capabilities) state.capabilities = { ...state.capabilities, ...data.capabilities };
    if (data.shortcutLabel) state.shortcutLabel = data.shortcutLabel;
    if (typeof data.isVisible === 'boolean') state.isVisible = data.isVisible;
    if (data.monitors && Array.isArray(data.monitors.monitors) && data.monitors.monitors.length > 0) {
      state.monitorsInfo = data.monitors;
      if (Number.isFinite(data.monitors.scaleFactor) && data.monitors.scaleFactor > 0) {
        state.currentScaleFactor = data.monitors.scaleFactor;
      }
      if (Number.isFinite(data.monitors.winX) && Number.isFinite(data.monitors.winY)) {
        state.winPosPhys = { x: data.monitors.winX, y: data.monitors.winY };
      }
    }
    if (data.snapshot) applyBridgeState(data.snapshot);
  }

  renderAll();
  await restoreInitialPlacement();
  if (data && data.welcomeJustShown && state.isVisible) {
    state.isActivityStackOpen = true;
    syncRelativeTimeTimer();
  }
  renderAll();
  scheduleInteractiveRectsReport();

  if (data && data.welcomeJustShown && state.isVisible) {
    triggerTransientAnimation('waving', 2000);
  } else if (state.isVisible && !state.settings.pureMiniMode) {
    triggerTransientAnimation('waving', 1300);
  }
}

bootstrap();
