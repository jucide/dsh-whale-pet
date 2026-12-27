// 1:1 macOS parity constants and settings schema for dsh-whale-pet desktop UI.

export const CANVAS_WIDTH = 400;
export const CANVAS_HEIGHT = 580;
export const CELL_WIDTH = 192;
export const CELL_HEIGHT = 208;
export const COLUMNS = 8;

export const SPRITE_VERSIONS = Object.freeze({
  1: Object.freeze({ version: 1, rows: 9, width: 1536, height: 1872 }),
  2: Object.freeze({ version: 2, rows: 11, width: 1536, height: 2288 }),
  3: Object.freeze({ version: 3, rows: 17, width: 1536, height: 3536 }),
});

export const BUILT_IN_PETS = Object.freeze([
  Object.freeze({
    id: 'whale-chan',
    displayName: '深海小鲸娘',
    description: 'DeepSeek 经典深海蓝鲸卫衣 + 银白萌发与水花呆毛',
    spriteVersionNumber: 3,
    spritesheetFileName: 'whale-chan-spritesheet-v3.png',
    spritesheetFilePath: 'sprites/whale-chan-spritesheet-v3.png',
    isBuiltIn: true,
  }),
  Object.freeze({
    id: 'sakura-whale',
    displayName: '樱花小鲸娘',
    description: '甜美樱花粉鲸卫衣 + 奶油浅金发与水蓝蝴蝶结',
    spriteVersionNumber: 3,
    spritesheetFileName: 'sakura-whale-spritesheet-v3.png',
    spritesheetFilePath: 'sprites/sakura-whale-spritesheet-v3.png',
    isBuiltIn: true,
  }),
  Object.freeze({
    id: 'starlight-whale',
    displayName: '星海小鲸娘',
    description: '幻夜星紫鲸卫衣 + 浅紫星光发与金星水花',
    spriteVersionNumber: 3,
    spritesheetFileName: 'starlight-whale-spritesheet-v3.png',
    spritesheetFilePath: 'sprites/starlight-whale-spritesheet-v3.png',
    isBuiltIn: true,
  }),
  Object.freeze({
    id: 'snow-beluga',
    displayName: '白鲸小团子',
    description: '软萌雪白白鲸卫衣 + 晴空蓝短发与粉红领结',
    spriteVersionNumber: 3,
    spritesheetFileName: 'snow-beluga-spritesheet-v3.png',
    spritesheetFilePath: 'sprites/snow-beluga-spritesheet-v3.png',
    isBuiltIn: true,
  }),
]);

export const STATUS_META = Object.freeze({
  idle: Object.freeze({ priority: 1, badgeZH: '空闲', color: '#8e8e93' }),
  review: Object.freeze({ priority: 2, badgeZH: '就绪', color: 'rgb(46, 199, 117)' }),
  running: Object.freeze({ priority: 3, badgeZH: '运行中', color: 'rgb(61, 122, 255)' }),
  waiting: Object.freeze({ priority: 4, badgeZH: '等待确认', color: 'rgb(245, 158, 36)' }),
  failed: Object.freeze({ priority: 5, badgeZH: '已阻塞', color: 'rgb(240, 71, 77)' }),
});

export const VISIBILITY_MODES = Object.freeze([
  Object.freeze({ value: 'always', label: '常驻桌面' }),
  Object.freeze({ value: 'on-demand', label: '按需唤出 (Alt+Shift+Space)' }),
  Object.freeze({ value: 'hidden', label: '已隐藏' }),
]);

export const DEFAULT_SETTINGS = Object.freeze({
  selectedPetId: 'whale-chan',
  pureMiniMode: false,
  mascotWidthPx: 112.0,
  glassTintOpacity: 0.24,
  visibilityMode: 'always',
  autoHidePillWhenFar: false,
  gazeTrackingEnabled: true,
  gentleFloatEnabled: true,
  hoverJumpEnabled: true,
  throwPhysicsEnabled: true,
  edgeStashEnabled: true,
  soundEffectsEnabled: true,
  showWelcomeOnFirstRun: true,
  hasSeenWelcome: false,
  stashedEdge: null,
  positionsByDisplay: Object.freeze({}),
});

const VALID_VISIBILITY = new Set(['always', 'on-demand', 'hidden']);
const VALID_EDGES = new Set(['left', 'right']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'heic', 'bmp']);
const FORBIDDEN_POSITION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function toFiniteNumber(value) {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return Number.NaN;
  }
  if (typeof value === 'string' && value.trim() === '') {
    return Number.NaN;
  }
  return Number(value);
}

function clampNumber(value, min, max, fallback) {
  const num = toFiniteNumber(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function normalizePositions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, pos] of Object.entries(raw)) {
    if (!key || FORBIDDEN_POSITION_KEYS.has(key) || !pos || typeof pos !== 'object') continue;
    const cx = toFiniteNumber(pos.centerX);
    const cy = toFiniteNumber(pos.centerY);
    if (Number.isFinite(cx) && Number.isFinite(cy)) {
      out[key] = { centerX: cx, centerY: cy };
    }
  }
  return out;
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const pureMiniMode = typeof src.pureMiniMode === 'boolean' ? src.pureMiniMode : DEFAULT_SETTINGS.pureMiniMode;
  const rawEdge = VALID_EDGES.has(src.stashedEdge) ? src.stashedEdge : null;
  return {
    selectedPetId:
      typeof src.selectedPetId === 'string' && src.selectedPetId.trim().length > 0
        ? src.selectedPetId.trim()
        : DEFAULT_SETTINGS.selectedPetId,
    pureMiniMode,
    mascotWidthPx: clampNumber(src.mascotWidthPx, 80, 224, DEFAULT_SETTINGS.mascotWidthPx),
    glassTintOpacity: clampNumber(src.glassTintOpacity, 0.05, 0.65, DEFAULT_SETTINGS.glassTintOpacity),
    visibilityMode: VALID_VISIBILITY.has(src.visibilityMode)
      ? src.visibilityMode
      : DEFAULT_SETTINGS.visibilityMode,
    autoHidePillWhenFar:
      typeof src.autoHidePillWhenFar === 'boolean'
        ? src.autoHidePillWhenFar
        : DEFAULT_SETTINGS.autoHidePillWhenFar,
    gazeTrackingEnabled:
      typeof src.gazeTrackingEnabled === 'boolean'
        ? src.gazeTrackingEnabled
        : DEFAULT_SETTINGS.gazeTrackingEnabled,
    gentleFloatEnabled:
      typeof src.gentleFloatEnabled === 'boolean'
        ? src.gentleFloatEnabled
        : DEFAULT_SETTINGS.gentleFloatEnabled,
    hoverJumpEnabled:
      typeof src.hoverJumpEnabled === 'boolean' ? src.hoverJumpEnabled : DEFAULT_SETTINGS.hoverJumpEnabled,
    throwPhysicsEnabled:
      typeof src.throwPhysicsEnabled === 'boolean'
        ? src.throwPhysicsEnabled
        : DEFAULT_SETTINGS.throwPhysicsEnabled,
    edgeStashEnabled:
      typeof src.edgeStashEnabled === 'boolean' ? src.edgeStashEnabled : DEFAULT_SETTINGS.edgeStashEnabled,
    soundEffectsEnabled:
      typeof src.soundEffectsEnabled === 'boolean'
        ? src.soundEffectsEnabled
        : DEFAULT_SETTINGS.soundEffectsEnabled,
    showWelcomeOnFirstRun:
      typeof src.showWelcomeOnFirstRun === 'boolean'
        ? src.showWelcomeOnFirstRun
        : DEFAULT_SETTINGS.showWelcomeOnFirstRun,
    hasSeenWelcome:
      typeof src.hasSeenWelcome === 'boolean' ? src.hasSeenWelcome : DEFAULT_SETTINGS.hasSeenWelcome,
    stashedEdge: pureMiniMode ? null : rawEdge,
    positionsByDisplay: normalizePositions(src.positionsByDisplay),
  };
}

export function mascotHeightPx(widthPx) {
  const num = toFiniteNumber(widthPx);
  const safeW = Number.isFinite(num) && num > 0 ? num : DEFAULT_SETTINGS.mascotWidthPx;
  return Math.ceil(safeW / (CELL_WIDTH / CELL_HEIGHT));
}

export function relativeTimeText(updatedAtSec, nowSec = Date.now() / 1000) {
  const ts = Number(updatedAtSec);
  if (!Number.isFinite(ts)) return '刚刚';
  const delta = Math.max(0, Math.floor(nowSec - ts));
  if (delta < 10) return '刚刚';
  if (delta < 60) return `${delta}秒前`;
  if (delta < 3600) return `${Math.floor(delta / 60)}分钟前`;
  if (delta < 86400) return `${Math.floor(delta / 3600)}小时前`;
  return `${Math.floor(delta / 86400)}天前`;
}

export function isImagePath(filePath) {
  if (typeof filePath !== 'string') return false;
  const idx = filePath.lastIndexOf('.');
  if (idx < 0) return false;
  return IMAGE_EXTS.has(filePath.slice(idx + 1).toLowerCase());
}

export function basenameFromPath(filePath) {
  if (typeof filePath !== 'string') return '';
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}
