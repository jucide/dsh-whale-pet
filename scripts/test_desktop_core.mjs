import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CANVAS_WIDTH,
  CANVAS_HEIGHT,
  CELL_WIDTH,
  CELL_HEIGHT,
  COLUMNS,
  SPRITE_VERSIONS,
  BUILT_IN_PETS,
  STATUS_META,
  DEFAULT_SETTINGS,
  toFiniteNumber,
  normalizeSettings,
  mascotHeightPx,
  relativeTimeText,
} from '../desktop/ui/js/constants.js';

import {
  detectSpriteVersion,
  framesForState,
  directionalFrames,
  gazeCellYDown,
  headingFromVelocityYDown,
  aggregatePetState,
  unreadOrActiveCount,
} from '../desktop/ui/js/sprite-timing.js';

import {
  mascotRectInCanvas,
  pillBottomInCanvas,
  panelBoundsPhysical,
  computeQuadrantFlip,
  computeDragVelocity,
  stepThrowPhysics,
  checkEdgeStashPhysical,
  stashedOriginPhysical,
  unstashTargetPhysical,
  defaultSpawnOriginPhysical,
  clampOriginPhysical,
  findMonitorForPoint,
} from '../desktop/ui/js/physics.js';

import { SpriteSheetCache } from '../desktop/ui/js/sprite-renderer.js';

// --- Constants & Settings ---

test('canvas and spritesheet parity constants', () => {
  assert.equal(CANVAS_WIDTH, 400);
  assert.equal(CANVAS_HEIGHT, 580);
  assert.equal(CELL_WIDTH, 192);
  assert.equal(CELL_HEIGHT, 208);
  assert.equal(COLUMNS, 8);
  assert.deepEqual(SPRITE_VERSIONS[1], { version: 1, rows: 9, width: 1536, height: 1872 });
  assert.deepEqual(SPRITE_VERSIONS[2], { version: 2, rows: 11, width: 1536, height: 2288 });
  assert.deepEqual(SPRITE_VERSIONS[3], { version: 3, rows: 17, width: 1536, height: 3536 });
  assert.equal(BUILT_IN_PETS.length, 4);
  assert.deepEqual(
    BUILT_IN_PETS.map((p) => p.id),
    ['whale-chan', 'sakura-whale', 'starlight-whale', 'snow-beluga'],
  );
  for (const pet of BUILT_IN_PETS) {
    assert.equal(pet.spriteVersionNumber, 3);
    assert.equal(pet.isBuiltIn, true);
    assert.ok(pet.spritesheetFileName.endsWith('-spritesheet-v3.png'));
    assert.equal(pet.spritesheetFilePath, `sprites/${pet.spritesheetFileName}`);
  }
});

test('status metadata matches macOS priority and Chinese labels', () => {
  assert.equal(STATUS_META.failed.priority, 5);
  assert.equal(STATUS_META.waiting.priority, 4);
  assert.equal(STATUS_META.running.priority, 3);
  assert.equal(STATUS_META.review.priority, 2);
  assert.equal(STATUS_META.idle.priority, 1);
  assert.equal(STATUS_META.idle.badgeZH, '空闲');
  assert.equal(STATUS_META.running.badgeZH, '运行中');
  assert.equal(STATUS_META.waiting.badgeZH, '等待确认');
  assert.equal(STATUS_META.review.badgeZH, '就绪');
  assert.equal(STATUS_META.failed.badgeZH, '已阻塞');
});

test('default settings keep all visual effects enabled and normalize clamps safely', () => {
  assert.equal(DEFAULT_SETTINGS.selectedPetId, 'whale-chan');
  assert.equal(DEFAULT_SETTINGS.pureMiniMode, false);
  assert.equal(DEFAULT_SETTINGS.mascotWidthPx, 112);
  assert.equal(DEFAULT_SETTINGS.glassTintOpacity, 0.24);
  assert.equal(DEFAULT_SETTINGS.visibilityMode, 'always');
  assert.equal(DEFAULT_SETTINGS.autoHidePillWhenFar, false);
  assert.equal(DEFAULT_SETTINGS.gazeTrackingEnabled, true);
  assert.equal(DEFAULT_SETTINGS.gentleFloatEnabled, true);
  assert.equal(DEFAULT_SETTINGS.hoverJumpEnabled, true);
  assert.equal(DEFAULT_SETTINGS.throwPhysicsEnabled, true);
  assert.equal(DEFAULT_SETTINGS.edgeStashEnabled, true);
  assert.equal(DEFAULT_SETTINGS.soundEffectsEnabled, true);
  assert.equal(DEFAULT_SETTINGS.showWelcomeOnFirstRun, true);
  assert.equal(DEFAULT_SETTINGS.hasSeenWelcome, false);
  assert.equal(DEFAULT_SETTINGS.stashedEdge, null);
  assert.deepEqual(DEFAULT_SETTINGS.positionsByDisplay, {});

  const normalized = normalizeSettings({
    mascotWidthPx: 999,
    glassTintOpacity: -2,
    visibilityMode: 'bogus',
    stashedEdge: 'top',
    unknownField: 'ignored',
    positionsByDisplay: {
      'win-display-1': { centerX: 500, centerY: 600 },
      bad: { centerX: Number.NaN, centerY: 10 },
    },
  });
  assert.equal(normalized.mascotWidthPx, 224);
  assert.equal(normalized.glassTintOpacity, 0.05);
  assert.equal(normalized.visibilityMode, 'always');
  assert.equal(normalized.stashedEdge, null);
  assert.equal('unknownField' in normalized, false);
  assert.deepEqual(normalized.positionsByDisplay, {
    'win-display-1': { centerX: 500, centerY: 600 },
  });

  const mini = normalizeSettings({ pureMiniMode: true, stashedEdge: 'left', mascotWidthPx: 10, glassTintOpacity: 5 });
  assert.equal(mini.mascotWidthPx, 80);
  assert.equal(mini.glassTintOpacity, 0.65);
  assert.equal(mini.stashedEdge, null);
});

test('mascotHeightPx and relativeTimeText match macOS formulas', () => {
  assert.equal(mascotHeightPx(112), Math.ceil(112 / (192 / 208)));
  assert.equal(mascotHeightPx(192), 208);
  assert.equal(mascotHeightPx(0), mascotHeightPx(DEFAULT_SETTINGS.mascotWidthPx));
  assert.equal(mascotHeightPx(-20), mascotHeightPx(DEFAULT_SETTINGS.mascotWidthPx));
  assert.equal(mascotHeightPx(null), mascotHeightPx(DEFAULT_SETTINGS.mascotWidthPx));
  assert.equal(mascotHeightPx(''), mascotHeightPx(DEFAULT_SETTINGS.mascotWidthPx));
  assert.equal(mascotHeightPx(true), mascotHeightPx(DEFAULT_SETTINGS.mascotWidthPx));

  assert.equal(relativeTimeText(1000, 1005), '刚刚');
  assert.equal(relativeTimeText(1020, 1005), '刚刚');
  assert.equal(relativeTimeText(1000, 1042), '42秒前');
  assert.equal(relativeTimeText(1000, 1180), '3分钟前');
  assert.equal(relativeTimeText(1000, 1000 + 7200), '2小时前');
  assert.equal(relativeTimeText(1000, 1000 + 86400 * 3), '3天前');
});

test('toFiniteNumber rejects null, undefined, empty string, and booleans', () => {
  assert.ok(Number.isNaN(toFiniteNumber(null)));
  assert.ok(Number.isNaN(toFiniteNumber(undefined)));
  assert.ok(Number.isNaN(toFiniteNumber('')));
  assert.ok(Number.isNaN(toFiniteNumber('   ')));
  assert.ok(Number.isNaN(toFiniteNumber('\t\n')));
  assert.ok(Number.isNaN(toFiniteNumber(true)));
  assert.ok(Number.isNaN(toFiniteNumber(false)));
  assert.equal(toFiniteNumber(0), 0);
  assert.equal(toFiniteNumber('128.5'), 128.5);

  const normalized = normalizeSettings({
    mascotWidthPx: null,
    glassTintOpacity: '',
    positionsByDisplay: Object.assign(Object.create(null), {
      a: { centerX: '', centerY: 10 },
      ws: { centerX: '   ', centerY: 10 },
      b: { centerX: false, centerY: 10 },
      c: { centerX: null, centerY: 10 },
      __proto__: { centerX: 1, centerY: 2 },
      constructor: { centerX: 3, centerY: 4 },
      prototype: { centerX: 5, centerY: 6 },
      ok: { centerX: 0, centerY: -120 },
    }),
  });
  assert.equal(normalized.mascotWidthPx, DEFAULT_SETTINGS.mascotWidthPx);
  assert.equal(normalized.glassTintOpacity, DEFAULT_SETTINGS.glassTintOpacity);
  assert.deepEqual(normalized.positionsByDisplay, { ok: { centerX: 0, centerY: -120 } });
  assert.equal(Object.prototype.hasOwnProperty.call(normalized.positionsByDisplay, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized.positionsByDisplay, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized.positionsByDisplay, 'prototype'), false);
});

// --- Sprite Timing & Direction Math ---

test('detectSpriteVersion recognizes V1, V2, V3 and rejects invalid sizes', () => {
  assert.equal(detectSpriteVersion(1536, 1872), 1);
  assert.equal(detectSpriteVersion(1536, 2288), 2);
  assert.equal(detectSpriteVersion(1536, 3536), 3);
  assert.equal(detectSpriteVersion(1535, 3536), null);
  assert.equal(detectSpriteVersion(1536, 2000), null);
});

test('framesForState matches all 9 macOS SpriteTiming rows and durations', () => {
  assert.deepEqual(
    framesForState('idle', 3),
    [
      { row: 0, col: 0, durationMs: 1800 },
      { row: 0, col: 1, durationMs: 1200 },
      { row: 0, col: 2, durationMs: 1800 },
      { row: 0, col: 3, durationMs: 1400 },
      { row: 0, col: 4, durationMs: 150 },
      { row: 0, col: 5, durationMs: 1600 },
    ],
  );
  assert.deepEqual(framesForState('running-right', 3).map((f) => [f.row, f.col, f.durationMs]), [
    [1, 0, 95], [1, 1, 95], [1, 2, 95], [1, 3, 95],
  ]);
  assert.deepEqual(framesForState('running-left', 3).map((f) => [f.row, f.col, f.durationMs]), [
    [2, 0, 95], [2, 1, 95], [2, 2, 95], [2, 3, 95],
  ]);
  assert.equal(framesForState('waving', 3).length, 6);
  assert.equal(framesForState('waving', 3)[0].row, 3);
  assert.equal(framesForState('waving', 3)[0].durationMs, 120);
  assert.equal(framesForState('jumping', 3).length, 6);
  assert.equal(framesForState('jumping', 3)[0].row, 4);
  assert.equal(framesForState('jumping', 3)[0].durationMs, 90);
  assert.equal(framesForState('failed', 3).length, 4);
  assert.equal(framesForState('failed', 3)[0].row, 5);
  assert.equal(framesForState('failed', 3)[0].durationMs, 220);
  assert.equal(framesForState('waiting', 3).length, 6);
  assert.equal(framesForState('waiting', 3)[0].row, 6);
  assert.equal(framesForState('waiting', 3)[0].durationMs, 200);
  assert.equal(framesForState('running', 3).length, 6);
  assert.equal(framesForState('running', 3)[0].row, 7);
  assert.equal(framesForState('running', 3)[0].durationMs, 130);
  assert.equal(framesForState('review', 3).length, 6);
  assert.equal(framesForState('review', 3)[0].row, 8);
  assert.equal(framesForState('review', 3)[0].durationMs, 145);
});

test('16-direction Y-down gaze maps all compass directions and scale thresholds', () => {
  const center = { x: 500, y: 500 };

  assert.equal(gazeCellYDown(center, { x: 500, y: 400 }, 1.0, 1), null);
  assert.equal(gazeCellYDown(center, { x: Number.NaN, y: 400 }, 1.0, 3), null);
  assert.equal(gazeCellYDown(center, { x: 500, y: 400 }, 0, 3), null);

  // Near threshold (< 24 logical px)
  assert.deepEqual(gazeCellYDown(center, { x: 510, y: 500 }, 1.0, 3), { row: 0, col: 6 });
  assert.equal(gazeCellYDown(center, { x: 510, y: 500 }, 1.0, 2), null);
  // 30 physical px at scale 1.5 = 20 logical px (< 24)
  assert.deepEqual(gazeCellYDown(center, { x: 530, y: 500 }, 1.5, 3), { row: 0, col: 6 });

  // Far threshold (> 620 logical px)
  assert.equal(gazeCellYDown(center, { x: 1121, y: 500 }, 1.0, 3), null);
  // 900 physical px at scale 1.5 = 600 logical px (valid!)
  assert.deepEqual(gazeCellYDown(center, { x: 1400, y: 500 }, 1.5, 3), { row: 9, col: 4 });
  // 960 physical px at scale 1.5 = 640 logical px (> 620 -> null)
  assert.equal(gazeCellYDown(center, { x: 1460, y: 500 }, 1.5, 3), null);

  // Y-down compass directions (Up is -Y!)
  assert.deepEqual(gazeCellYDown(center, { x: 500, y: 400 }, 1.0, 3), { row: 9, col: 0 }); // N
  assert.deepEqual(gazeCellYDown(center, { x: 600, y: 400 }, 1.0, 3), { row: 9, col: 2 }); // NE
  assert.deepEqual(gazeCellYDown(center, { x: 600, y: 500 }, 1.0, 3), { row: 9, col: 4 }); // E
  assert.deepEqual(gazeCellYDown(center, { x: 600, y: 600 }, 1.0, 3), { row: 9, col: 6 }); // SE
  assert.deepEqual(gazeCellYDown(center, { x: 500, y: 600 }, 1.0, 3), { row: 10, col: 0 }); // S
  assert.deepEqual(gazeCellYDown(center, { x: 400, y: 600 }, 1.0, 3), { row: 10, col: 2 }); // SW
  assert.deepEqual(gazeCellYDown(center, { x: 400, y: 500 }, 1.0, 3), { row: 10, col: 4 }); // W
  assert.deepEqual(gazeCellYDown(center, { x: 400, y: 400 }, 1.0, 3), { row: 10, col: 6 }); // NW
  assert.deepEqual(gazeCellYDown(center, { x: 495, y: 400 }, 1.0, 3), { row: 9, col: 0 }); // Wrap near 360°

  // Verify all 16 gaze sectors 0..15 map cleanly to row 9 cols 0..7 and row 10 cols 0..7.
  for (let sector = 0; sector < 16; sector += 1) {
    const rad = (sector * 22.5 * Math.PI) / 180;
    const cursor = {
      x: center.x + Math.sin(rad) * 120,
      y: center.y - Math.cos(rad) * 120,
    };
    const expected = sector < 8 ? { row: 9, col: sector } : { row: 10, col: sector - 8 };
    assert.deepEqual(gazeCellYDown(center, cursor, 1.0, 3), expected, `sector ${sector}`);
  }
});

test('8-direction Y-down drag heading negates vy and matches directionalFrames rows', () => {
  assert.equal(headingFromVelocityYDown(30, 30), null);
  assert.equal(headingFromVelocityYDown(Number.NaN, -100), null);
  assert.equal(headingFromVelocityYDown(0, -100), 0); // Up
  assert.equal(headingFromVelocityYDown(100, -100), 45); // NE
  assert.equal(headingFromVelocityYDown(100, 0), 90); // Right
  assert.equal(headingFromVelocityYDown(100, 100), 135); // SE
  assert.equal(headingFromVelocityYDown(0, 100), 180); // Down
  assert.equal(headingFromVelocityYDown(-100, 100), 225); // SW
  assert.equal(headingFromVelocityYDown(-100, 0), 270); // Left
  assert.equal(headingFromVelocityYDown(-100, -100), 315); // NW

  const expectedRows = [
    [0, 11], [45, 12], [90, 1], [135, 13],
    [180, 14], [225, 15], [270, 2], [315, 16],
  ];
  for (const [heading, row] of expectedRows) {
    const frames = directionalFrames(heading, 3);
    assert.equal(frames.length, 4);
    assert.equal(frames[0].row, row);
    assert.equal(frames[0].durationMs, 85);
  }
  // V1/V2 fallback
  assert.equal(directionalFrames(0, 2)[0].row, 1);
  assert.equal(directionalFrames(135, 1)[0].row, 1);
  assert.equal(directionalFrames(180, 2)[0].row, 2);
  assert.equal(directionalFrames(315, 1)[0].row, 2);
});

test('aggregatePetState and unreadOrActiveCount follow exact macOS priority rules', () => {
  assert.equal(aggregatePetState([], []), 'idle');
  assert.equal(
    aggregatePetState(
      [{ status: 'review', isUnread: true, isWelcomeCard: true }],
      [],
    ),
    'idle',
  );
  assert.equal(
    aggregatePetState(
      [{ status: 'review', isUnread: true, isWelcomeCard: false }],
      [],
    ),
    'review',
  );
  assert.equal(
    aggregatePetState(
      [
        { status: 'review', isUnread: true },
        { status: 'running', isUnread: false },
      ],
      [],
    ),
    'running',
  );
  assert.equal(
    aggregatePetState(
      [
        { status: 'running', isUnread: false },
        { status: 'waiting', isUnread: false },
      ],
      [],
    ),
    'waiting',
  );
  assert.equal(
    aggregatePetState(
      [
        { status: 'waiting', isUnread: false },
        { status: 'failed', isUnread: false },
      ],
      [],
    ),
    'waiting',
  );
  assert.equal(
    aggregatePetState(
      [
        { status: 'waiting', isUnread: false },
        { status: 'failed', isUnread: true },
      ],
      [],
    ),
    'failed',
  );
  assert.equal(
    aggregatePetState(
      [{ status: 'failed', isUnread: true }],
      [{ id: 'ap-1' }],
    ),
    'waiting',
  );
  assert.equal(
    unreadOrActiveCount(
      [
        { status: 'idle', isUnread: false },
        { status: 'idle', isUnread: true },
        { status: 'running', isUnread: false },
      ],
      [{ id: 'ap-1' }],
    ),
    3,
  );
});

// --- Physical-Pixel Layout, Mixed-DPI Clamp, Quadrant Flip, Throw & Edge Stash ---

const monitor1x = {
  id: 'win-display-1',
  scaleFactor: 1.0,
  full: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
};

const monitor15x = {
  id: 'win-display-2',
  scaleFactor: 1.5,
  full: { x: 1920, y: 0, width: 2880, height: 1620 },
  workArea: { x: 1920, y: 48, width: 2880, height: 1512 },
};

test('mascotRectInCanvas and pillBottomInCanvas match Y-down 400x580 geometry', () => {
  const s = normalizeSettings({ mascotWidthPx: 112 });
  const up = mascotRectInCanvas(s, true);
  assert.deepEqual(up, { left: 144, top: 396, width: 112, height: 122 });
  assert.equal(pillBottomInCanvas(s, true), 564);

  const down = mascotRectInCanvas(s, false);
  assert.deepEqual(down, { left: 144, top: 16, width: 112, height: 122 });
  assert.equal(pillBottomInCanvas(s, false), 184);

  const mini = normalizeSettings({ pureMiniMode: true });
  assert.deepEqual(mascotRectInCanvas(mini, true), { left: 148, top: 524, width: 104, height: 40 });
  assert.equal(pillBottomInCanvas(mini, true), 564);
  assert.deepEqual(mascotRectInCanvas(mini, false), { left: 148, top: 16, width: 104, height: 40 });
  assert.equal(pillBottomInCanvas(mini, false), 56);
});

test('panelBoundsPhysical and clampOriginPhysical work accurately under mixed DPI', () => {
  const s = normalizeSettings({ mascotWidthPx: 112 });
  const b15 = panelBoundsPhysical(monitor15x, s, true);
  // anchor left=144, top=396, width=112, height=122, pillBottom=564, scale=1.5
  assert.equal(b15.minX, 1920 - 144 * 1.5 + 8 * 1.5);
  assert.equal(b15.maxX, 1920 + 2880 - 256 * 1.5 - 8 * 1.5);
  assert.equal(b15.minY, 48 - 396 * 1.5 + 6 * 1.5);
  assert.equal(b15.maxY, 1620 - 564 * 1.5 - 2 * 1.5);

  const clamped = clampOriginPhysical({ x: -9999, y: 99999 }, monitor15x, s, true);
  assert.equal(clamped.x, b15.minX);
  assert.equal(clamped.y, b15.maxY);
});

test('asymmetric quadrant hysteresis (-40/+20) prevents mid-screen flicker and compensates Y', () => {
  const s = normalizeSettings({ mascotWidthPx: 112 });
  const scale = 1.5;
  const workMidY = monitor15x.workArea.y + monitor15x.workArea.height / 2; // 804
  const rectUp = mascotRectInCanvas(s, true); // top=396, h=122 -> centerOffset=457
  const rectDown = mascotRectInCanvas(s, false); // top=16, h=122 -> centerOffset=77
  const centerOffsetUp = (rectUp.top + rectUp.height / 2) * scale;
  const centerOffsetDown = (rectDown.top + rectDown.height / 2) * scale;

  // Currently expanding UP, threshold = workMidY - 40*1.5 = 744
  // Inside dead zone (centerY = 760 > 744) -> stay UP
  const stayUp = computeQuadrantFlip(760 - centerOffsetUp, monitor15x, s, true);
  assert.equal(stayUp.expandsUpward, true);
  assert.equal(stayUp.deltaY, 0);

  // Above threshold (centerY = 740 < 744) -> flip DOWN and compensate Y!
  const flipDown = computeQuadrantFlip(740 - centerOffsetUp, monitor15x, s, true);
  assert.equal(flipDown.expandsUpward, false);
  assert.equal(flipDown.deltaY, (rectUp.top - rectDown.top) * scale);

  // Currently expanding DOWN, threshold = workMidY + 20*1.5 = 834
  // Inside dead zone (centerY = 820 < 834) -> stay DOWN
  const stayDown = computeQuadrantFlip(820 - centerOffsetDown, monitor15x, s, false);
  assert.equal(stayDown.expandsUpward, false);
  assert.equal(stayDown.deltaY, 0);

  // Below threshold (centerY = 840 > 834) -> flip UP and compensate Y!
  const flipUp = computeQuadrantFlip(840 - centerOffsetDown, monitor15x, s, false);
  assert.equal(flipUp.expandsUpward, true);
  assert.equal(flipUp.deltaY, (rectDown.top - rectUp.top) * scale);
});

test('computeDragVelocity converts physical samples to clamped logical px/s', () => {
  const samples = [
    { t: 1.0, x: 100, y: 200 },
    { t: 1.05, x: 250, y: 125 },
  ];
  // dxPhys=150 -> dxLog=100 over 0.05s = 2000; dyPhys=-75 -> dyLog=-50 over 0.05s = -1000
  const vel = computeDragVelocity(samples, 1.07, 1.5);
  assert.equal(Math.round(vel.vx), 2000);
  assert.equal(Math.round(vel.vy), -1000);

  // Stale sample (>0.07s) -> zero
  assert.deepEqual(computeDragVelocity(samples, 1.2, 1.5), { vx: 0, vy: 0 });
  // Huge velocity clamped to [-2000, 2000]
  const huge = computeDragVelocity([{ t: 1.0, x: 0, y: 0 }, { t: 1.02, x: 1000, y: -1000 }], 1.02, 1.0);
  assert.deepEqual(huge, { vx: 2000, vy: -2000 });
});

test('stepThrowPhysics applies exponential decay pow(0.0022, dt), 0.42 wall bounce, and 3.5s cap', () => {
  const s = normalizeSettings({ mascotWidthPx: 112 });
  const bounds = panelBoundsPhysical(monitor1x, s, true);
  const startState = {
    x: bounds.maxX - 1,
    y: bounds.minY + 100,
    vx: 1000,
    vy: 0,
    elapsed: 0,
  };
  const next = stepThrowPhysics(startState, 0.016, monitor1x, s, true);
  const expectedDecay = Math.pow(0.0022, 0.016);
  assert.equal(next.x, bounds.maxX);
  assert.ok(Math.abs(next.vx - -1000 * 0.42 * expectedDecay) < 0.01);
  assert.equal(next.done, false);

  const expired = stepThrowPhysics({ ...startState, elapsed: 3.51 }, 0.016, monitor1x, s, true);
  assert.equal(expired.done, true);

  const slow = stepThrowPhysics({ x: bounds.minX + 200, y: bounds.minY + 200, vx: 20, vy: 0, elapsed: 0.1 }, 0.016, monitor1x, s, true);
  assert.equal(slow.done, true);

  // Moving INWARD from a boundary must NOT bounce back into the wall.
  const inwardFromRight = stepThrowPhysics(
    { x: bounds.maxX, y: bounds.minY + 100, vx: -400, vy: 0, elapsed: 0.05 },
    0.016,
    monitor1x,
    s,
    true,
  );
  assert.ok(inwardFromRight.vx < 0, `expected negative inward vx, got ${inwardFromRight.vx}`);
  assert.ok(inwardFromRight.x < bounds.maxX, 'expected inward motion away from maxX');
});

test('dual-monitor interior seam blocks accidental stash while outer edges & stashedOriginPhysical work', () => {
  const s = normalizeSettings({ mascotWidthPx: 112 });
  const anchor1x = mascotRectInCanvas(s, true);
  const allMonitors = [monitor1x, monitor15x];

  // Right edge of monitor1x borders monitor15x (x=1920) -> interior seam must NOT stash!
  const seamRightOrigin = {
    x: monitor1x.full.x + monitor1x.full.width - (anchor1x.left + anchor1x.width) + 60,
    y: 500,
  };
  assert.equal(checkEdgeStashPhysical(seamRightOrigin, monitor1x, s, true, allMonitors), null);

  // Left edge of monitor15x overlaps monitor1x in Y (0..1080): at y=50, mascotCenterY=735.5 -> interior seam must NOT stash!
  const seamLeftOrigin15 = {
    x: monitor15x.full.x - anchor1x.left * 1.5 - 60 * 1.5,
    y: 50,
  };
  assert.equal(checkEdgeStashPhysical(seamLeftOrigin15, monitor15x, s, true, allMonitors), null);

  // Below monitor1x's bottom edge (y=500 -> mascotCenterY=1185.5 > 1080) -> open outer edge MUST stash!
  const openBelowSeam15 = {
    x: monitor15x.full.x - anchor1x.left * 1.5 - 60 * 1.5,
    y: 500,
  };
  assert.equal(checkEdgeStashPhysical(openBelowSeam15, monitor15x, s, true, allMonitors)?.edge, 'left');

  // Outer left edge of monitor1x has NO neighbor -> MUST stash!
  const outerLeftOrigin = {
    x: monitor1x.full.x - anchor1x.left - 60,
    y: 500,
  };
  const stashed = checkEdgeStashPhysical(outerLeftOrigin, monitor1x, s, true, allMonitors);
  assert.equal(stashed?.edge, 'left');

  // stashedOriginPhysical reproduces exact stashed X and clamps Y to panel bounds.
  const recomputed = stashedOriginPhysical({ x: 0, y: 500 }, 'left', monitor1x, s, true);
  assert.equal(recomputed.x, stashed.x);
  assert.ok(Number.isFinite(recomputed.y));
});

test('edge stash, unstash, and default spawn respect physical coordinates and pureMiniMode', () => {
  const s = normalizeSettings({ mascotWidthPx: 112 });
  const scale = 1.5;
  const anchor = mascotRectInCanvas(s, true);

  // Far left on 1.5x secondary monitor
  const leftOrigin = { x: monitor15x.full.x - anchor.left * scale - 60 * scale, y: 500 };
  const leftStash = checkEdgeStashPhysical(leftOrigin, monitor15x, s, true);
  assert.equal(leftStash.edge, 'left');
  assert.equal(leftStash.x, monitor15x.full.x - anchor.left * scale - anchor.width * 0.48 * scale);

  // Far right on 1.5x secondary monitor
  const rightOrigin = { x: monitor15x.full.x + monitor15x.full.width - (anchor.left + anchor.width) * scale + 60 * scale, y: 500 };
  const rightStash = checkEdgeStashPhysical(rightOrigin, monitor15x, s, true);
  assert.equal(rightStash.edge, 'right');
  assert.equal(
    rightStash.x,
    monitor15x.full.x + monitor15x.full.width - (anchor.left + anchor.width) * scale + anchor.width * 0.48 * scale,
  );

  // Middle does not stash
  assert.equal(checkEdgeStashPhysical({ x: monitor15x.full.x + 900, y: 500 }, monitor15x, s, true), null);

  // Pure mini mode or disabled never stashes
  assert.equal(checkEdgeStashPhysical(leftOrigin, monitor15x, { ...s, pureMiniMode: true }, true), null);
  assert.equal(checkEdgeStashPhysical(leftOrigin, monitor15x, { ...s, edgeStashEnabled: false }, true), null);

  // Unstash positions
  const unLeft = unstashTargetPhysical({ x: leftStash.x, y: 500 }, 'left', monitor15x, s, true);
  assert.equal(unLeft.x, monitor15x.full.x - anchor.left * scale + 24 * scale);
  const unRight = unstashTargetPhysical({ x: rightStash.x, y: 500 }, 'right', monitor15x, s, true);
  assert.equal(unRight.x, monitor15x.full.x + monitor15x.full.width - (anchor.left + anchor.width) * scale - 24 * scale);

  // Default spawn origin
  const spawn = defaultSpawnOriginPhysical(monitor15x, s);
  const expectedMascotLeft = monitor15x.workArea.x + monitor15x.workArea.width - (s.mascotWidthPx + 180) * scale;
  const expectedMascotTop = monitor15x.workArea.y + monitor15x.workArea.height - (mascotHeightPx(s.mascotWidthPx) + 36) * scale;
  assert.equal(spawn.x, expectedMascotLeft - anchor.left * scale);
  assert.equal(spawn.y, expectedMascotTop - anchor.top * scale);
});

test('negative multi-monitor offsets and findMonitorForPoint nearest-monitor fallback', () => {
  const negMonitor = {
    id: 'win-display-neg',
    scaleFactor: 1.0,
    full: { x: -1920, y: -1080, width: 1920, height: 1080 },
    workArea: { x: -1920, y: -1080, width: 1920, height: 1040 },
  };
  const info = {
    activeMonitorId: monitor1x.id,
    monitors: [negMonitor, monitor1x, monitor15x],
  };

  assert.equal(findMonitorForPoint(info, { x: -500, y: -200 }).id, negMonitor.id);
  // Dragging past outer negative edge stays on negative monitor instead of jumping to activeMonitorId.
  assert.equal(findMonitorForPoint(info, { x: -2400, y: -1200 }).id, negMonitor.id);
  // Dragging past outer positive edge stays on rightmost monitor.
  assert.equal(findMonitorForPoint(info, { x: 6000, y: 500 }).id, monitor15x.id);
  // Missing / non-finite point falls back to activeMonitorId.
  assert.equal(findMonitorForPoint(info, null).id, monitor1x.id);
  assert.equal(findMonitorForPoint(info, { x: Number.NaN, y: 100 }).id, monitor1x.id);

  const s = normalizeSettings({ mascotWidthPx: 112 });
  const clampedNeg = clampOriginPhysical({ x: -99999, y: -99999 }, negMonitor, s, true);
  const boundsNeg = panelBoundsPhysical(negMonitor, s, true);
  assert.equal(clampedNeg.x, boundsNeg.minX);
  assert.equal(clampedNeg.y, boundsNeg.minY);
  const stashNeg = checkEdgeStashPhysical({ x: negMonitor.full.x - 200, y: -500 }, negMonitor, s, true);
  assert.equal(stashNeg.edge, 'left');
});

test('NaN/Infinity physics inputs and inverted small high-DPI panelBoundsPhysical', () => {
  const s = normalizeSettings({ mascotWidthPx: 112 });
  const bounds = panelBoundsPhysical(monitor1x, s, true);

  // clampOriginPhysical guards non-finite winPosPhys
  assert.deepEqual(
    clampOriginPhysical({ x: Number.NaN, y: Number.POSITIVE_INFINITY }, monitor1x, s, true),
    { x: bounds.minX, y: bounds.minY },
  );

  // computeQuadrantFlip guards non-finite winYPhys
  assert.deepEqual(computeQuadrantFlip(Number.NaN, monitor1x, s, true), { expandsUpward: true, deltaY: 0 });
  assert.deepEqual(computeQuadrantFlip(Number.NEGATIVE_INFINITY, monitor1x, s, false), { expandsUpward: false, deltaY: 0 });

  // computeDragVelocity guards non-finite nowSec / timestamps
  const samples = [{ t: 1.0, x: 0, y: 0 }, { t: 1.05, x: 100, y: 0 }];
  assert.deepEqual(computeDragVelocity(samples, Number.NaN, 1.0), { vx: 0, vy: 0 });
  assert.deepEqual(computeDragVelocity([{ t: Number.NaN, x: 0, y: 0 }, { t: 1.05, x: 100, y: 0 }], 1.06, 1.0), { vx: 0, vy: 0 });
  assert.deepEqual(computeDragVelocity([{ t: 1.0, x: 0, y: 0 }, { t: Number.POSITIVE_INFINITY, x: 100, y: 0 }], 1.06, 1.0), { vx: 0, vy: 0 });

  // stepThrowPhysics guards non-finite elapsed/x/y and never leaks NaN/Infinity
  const badElapsed = stepThrowPhysics({ x: 100, y: 200, vx: 500, vy: 0, elapsed: Number.NaN }, 0.016, monitor1x, s, true);
  assert.equal(badElapsed.done, true);
  assert.equal(badElapsed.x, 100);
  assert.equal(badElapsed.y, 200);
  assert.ok(Number.isFinite(badElapsed.elapsed));

  const badPos = stepThrowPhysics({ x: Number.NaN, y: Number.POSITIVE_INFINITY, vx: 100, vy: 100, elapsed: 0.1 }, 0.016, monitor1x, s, true);
  assert.equal(badPos.done, true);
  assert.deepEqual({ x: badPos.x, y: badPos.y, vx: badPos.vx, vy: badPos.vy }, { x: 0, y: 0, vx: 0, vy: 0 });

  // checkEdgeStashPhysical and unstashTargetPhysical guard non-finite coordinates
  assert.equal(checkEdgeStashPhysical(null, monitor1x, s, true), null);
  assert.equal(checkEdgeStashPhysical({ x: Number.NaN, y: 100 }, monitor1x, s, true), null);
  assert.equal(checkEdgeStashPhysical({ x: 100, y: Number.POSITIVE_INFINITY }, monitor1x, s, true), null);
  const unstashBad = unstashTargetPhysical({ x: 0, y: Number.NaN }, 'left', monitor1x, s, true);
  assert.equal(unstashBad.y, bounds.minY);
  assert.ok(Number.isFinite(unstashBad.x));

  // Small high-DPI display (800x600 at 2.0x with 40px top taskbar) normalizes inverted Y bounds
  const tiny2x = {
    id: 'tiny-2x',
    scaleFactor: 2.0,
    full: { x: 0, y: 0, width: 800, height: 600 },
    workArea: { x: 0, y: 40, width: 800, height: 520 },
  };
  const largePet = normalizeSettings({ mascotWidthPx: 224 });
  const tinyBounds = panelBoundsPhysical(tiny2x, largePet, true);
  assert.ok(tinyBounds.minX <= tinyBounds.maxX);
  assert.ok(tinyBounds.minY <= tinyBounds.maxY);
  // Raw maxY = 600 - 564*2 - 4 = -532 < minY = 40 - 275*2 + 12 = -498 -> normalized to minY.
  assert.equal(tinyBounds.maxY, tinyBounds.minY);
  const tinyClamped = clampOriginPhysical({ x: -9999, y: 100 }, tiny2x, largePet, true);
  assert.equal(tinyClamped.x, tinyBounds.minX);
  assert.equal(tinyClamped.y, tinyBounds.minY);
});

// --- SpriteSheetCache CSP, Refcount & Eviction ---

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('SpriteSheetCache uses Image decode for built-in pets, avoids premature close, handles petEpoch & custom IPC', async () => {
  const prevFetch = globalThis.fetch;
  const prevImage = globalThis.Image;
  const prevCreateImageBitmap = globalThis.createImageBitmap;
  const prevOffscreenCanvas = globalThis.OffscreenCanvas;

  let fetchCalls = 0;
  const loadedSrcs = [];
  const closedLabels = [];
  const invokeCalls = [];
  const bitmapInputs = [];
  const pendingDecodes = new Map();
  let drawHook = null;

  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('fetch must not be called for built-in sprites');
  };
  globalThis.Image = class FakeImage {
    constructor() {
      this.src = '';
      this.decoding = '';
    }
    async decode() {
      loadedSrcs.push(this.src);
      const gate = pendingDecodes.get(this.src);
      if (gate) {
        pendingDecodes.delete(this.src);
        await gate.promise;
      }
    }
  };
  globalThis.createImageBitmap = async (input) => {
    bitmapInputs.push(input);
    const label = input && input.src ? input.src : 'custom';
    return {
      label,
      close() {
        closedLabels.push(label);
      },
    };
  };
  globalThis.OffscreenCanvas = class FakeOffscreenCanvas {
    constructor(width, height) {
      this.width = width;
      this.height = height;
    }
    getContext() {
      return {
        imageSmoothingEnabled: true,
        drawImage(sheet) {
          if (drawHook) drawHook(sheet);
        },
      };
    }
  };

  const cache = new SpriteSheetCache(async (cmd, args) => {
    invokeCalls.push([cmd, args]);
    return new Uint8Array([1, 2, 3]).buffer;
  });
  const petA = BUILT_IN_PETS[0];
  const petB = BUILT_IN_PETS[1];
  const customPet = {
    id: 'custom-pet-1',
    displayName: 'Custom',
    spriteVersionNumber: 3,
    isBuiltIn: false,
  };

  try {
    // Built-in loads via Image element with zero fetch() calls.
    const cellA = await cache.getCell(petA, 0, 0);
    assert.ok(cellA);
    assert.equal(fetchCalls, 0);
    assert.deepEqual(loadedSrcs, ['./sprites/whale-chan-spritesheet-v3.png']);
    assert.equal(cache.cellCache.size, 8);

    // Genuinely overlap two in-flight decodes for petA and petB.
    cache.invalidatePet(petA.id);
    closedLabels.length = 0;
    const srcA = './sprites/whale-chan-spritesheet-v3.png';
    const srcB = './sprites/sakura-whale-spritesheet-v3.png';
    const gateA = createDeferred();
    const gateB = createDeferred();
    pendingDecodes.set(srcA, gateA);
    pendingDecodes.set(srcB, gateB);

    let closedDuringRead = false;
    drawHook = (sheet) => {
      if (closedLabels.includes(sheet.label)) {
        closedDuringRead = true;
      }
    };

    const pA = cache.getPreviewCell(petA, 3, 1);
    const pB = cache.getPreviewCell(petB, 3, 1);
    gateA.resolve();
    const cellPreviewA = await pA;
    assert.ok(cellPreviewA);
    // petA is active and was NOT closed while read.
    assert.equal(closedDuringRead, false);
    assert.equal(closedLabels.includes(srcA), false);

    gateB.resolve();
    const cellPreviewB = await pB;
    assert.ok(cellPreviewB);
    // Once petB swaps in and petA has no active readers, petA is closed safely.
    assert.equal(closedDuringRead, false);
    assert.equal(closedLabels.includes(srcA), true);

    // Concurrent invalidatePet() while decode is in flight triggers petEpoch stale retirement
    // without closing the drawable before the active reader finishes drawImage.
    cache.invalidatePet(petA.id);
    closedLabels.length = 0;
    const gateStale = createDeferred();
    pendingDecodes.set(srcA, gateStale);
    const pStale = cache.getPreviewCell(petA, 2, 1);
    cache.invalidatePet(petA.id);
    gateStale.resolve();
    const staleCell = await pStale;
    assert.ok(staleCell);
    assert.equal(closedDuringRead, false);
    assert.equal(closedLabels.includes(srcA), true);
    assert.notEqual(cache.activePetId, petA.id);

    // Switching active pet in getCell filters cellCache to the new pet prefix.
    await cache.getCell(petB, 0, 0);
    for (const k of cache.cellCache.keys()) {
      assert.ok(k.startsWith(`${petB.id}#`), `expected only ${petB.id} cells, got ${k}`);
    }

    // Custom pet loads via invokeFn('read_pet_sprite', { petId }) and Blob decoding.
    const customCell = await cache.getCell(customPet, 0, 0);
    assert.ok(customCell);
    assert.deepEqual(invokeCalls, [['read_pet_sprite', { petId: 'custom-pet-1' }]]);
    assert.ok(bitmapInputs[bitmapInputs.length - 1] instanceof Blob);

    // invalidatePet drops both cellCache and previewCache entries for that pet.
    cache.invalidatePet(petB.id);
    assert.equal(cache.getCachedCell(petB, 0, 0), null);
    for (const k of cache.previewCache.keys()) {
      assert.equal(k.startsWith(`${petB.id}#`), false);
    }

    // Explicit refcount check: retiring an entry with refs > 0 defers close until last release.
    const deferredClosed = [];
    const entry = {
      petId: 'fake',
      drawable: {
        close() {
          deferredClosed.push('fake');
        },
      },
      refs: 1,
      pendingClose: false,
      closed: false,
    };
    cache._retireEntry(entry);
    assert.deepEqual(deferredClosed, []);
    cache._releaseEntry(entry);
    assert.deepEqual(deferredClosed, ['fake']);
  } finally {
    cache.evictFullSheetsNow();
    globalThis.fetch = prevFetch;
    globalThis.Image = prevImage;
    globalThis.createImageBitmap = prevCreateImageBitmap;
    globalThis.OffscreenCanvas = prevOffscreenCanvas;
  }
});

// --- Custom canvasHeight propagation across physics.js helpers ---

test('physics.js propagates custom canvasHeight across throw, stash, unstash, and default spawn', () => {
  const s = normalizeSettings({ mascotWidthPx: 112 });
  const customH = 420; // Smaller than CANVAS_HEIGHT (580)
  const bounds420 = panelBoundsPhysical(monitor1x, s, true, customH);
  const bounds580 = panelBoundsPhysical(monitor1x, s, true, CANVAS_HEIGHT);
  assert.notEqual(bounds420.maxY, bounds580.maxY);

  // 1. defaultSpawnOriginPhysical respects custom canvasHeight (and stays backwards compatible when omitted)
  const scale15 = monitor15x.scaleFactor;
  const anchor420 = mascotRectInCanvas(s, true, customH);
  const spawn420 = defaultSpawnOriginPhysical(monitor15x, s, customH);
  const expectedMascotLeft = monitor15x.workArea.x + monitor15x.workArea.width - (s.mascotWidthPx + 180) * scale15;
  const expectedMascotTop =
    monitor15x.workArea.y + monitor15x.workArea.height - (mascotHeightPx(s.mascotWidthPx) + 36) * scale15;
  assert.equal(spawn420.x, expectedMascotLeft - anchor420.left * scale15);
  assert.equal(spawn420.y, expectedMascotTop - anchor420.top * scale15);
  assert.deepEqual(defaultSpawnOriginPhysical(monitor15x, s), defaultSpawnOriginPhysical(monitor15x, s, CANVAS_HEIGHT));

  // 2. stepThrowPhysics bounces off custom canvasHeight bounds rather than 580px bounds
  const throwStart = {
    x: bounds420.minX + 100,
    y: bounds420.maxY - 1, // 673 -> well past 580's maxY (514), right inside 420's maxY (674)
    vx: 0,
    vy: 800,
    elapsed: 0,
  };
  const nextThrow = stepThrowPhysics(throwStart, 0.016, monitor1x, s, true, customH);
  assert.equal(nextThrow.y, bounds420.maxY);
  assert.ok(nextThrow.vy < 0, `expected bounce off custom maxY=${bounds420.maxY}, got vy=${nextThrow.vy}`);

  // 3. stashedOriginPhysical clamps Y against custom canvasHeight bounds
  const stashed420 = stashedOriginPhysical({ x: 0, y: 650 }, 'left', monitor1x, s, true, customH);
  assert.equal(stashed420.y, 650);

  // 4. checkEdgeStashPhysical uses custom canvasHeight for both seam Y check and stashed Y clamp
  const outerLeft420 = { x: monitor1x.full.x - anchor420.left - 60, y: 650 };
  const checked420 = checkEdgeStashPhysical(outerLeft420, monitor1x, s, true, [monitor1x, monitor15x], customH);
  assert.equal(checked420?.edge, 'left');
  assert.equal(checked420?.y, 650);

  // Also verify seam vertical overlap uses custom canvasHeight mascotCenterY:
  // On monitor15x (full.y=0..1620), monitor1x covers Y=0..1080.
  // At y=500: with 580px anchor (top=396, h=122 -> center=457*1.5=685.5), mascotCenterY=1185.5 (> 1080, open).
  // With 420px anchor (top=236, h=122 -> center=297*1.5=445.5), mascotCenterY=945.5 (<= 1080, interior seam -> null!).
  const seamCheck420 = checkEdgeStashPhysical(
    { x: monitor15x.full.x - anchor420.left * scale15 - 60 * scale15, y: 500 },
    monitor15x,
    s,
    true,
    [monitor1x, monitor15x],
    customH,
  );
  assert.equal(seamCheck420, null);

  // 5. unstashTargetPhysical clamps Y against custom canvasHeight bounds
  const unstashed420 = unstashTargetPhysical({ x: stashed420.x, y: 650 }, 'left', monitor1x, s, true, customH);
  assert.equal(unstashed420.y, 650);
});

// --- sound-synth.js synchronous gesture resume & retry behavior ---

function createMockWindowForAudio(FakeAudioContext) {
  const listeners = new Map();
  const win = {
    AudioContext: FakeAudioContext,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type) {
      for (const fn of Array.from(listeners.get(type) || [])) {
        fn();
      }
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    },
  };
  return win;
}

test('sound-synth.js invokes ctx.resume() synchronously on gesture and retries until running', async () => {
  const prevWindow = globalThis.window;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const pendingTimers = new Set();

  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = prevSetTimeout(() => {
      pendingTimers.delete(id);
      fn(...args);
    }, ms);
    pendingTimers.add(id);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    pendingTimers.delete(id);
    return prevClearTimeout(id);
  };

  try {
    // Case A: First gesture fails resume -> called synchronously, listeners stay attached, second gesture succeeds & detaches.
    let resumeCalls = 0;
    let shouldSucceed = false;
    let oscStarted = 0;
    let createdCtx = null;

    class RetryAudioContext {
      constructor() {
        this.state = 'suspended';
        this.currentTime = 0;
        this.destination = {};
        createdCtx = this;
      }
      resume() {
        resumeCalls += 1;
        if (!shouldSucceed) {
          return Promise.reject(new Error('NotAllowedError'));
        }
        this.state = 'running';
        return Promise.resolve();
      }
      suspend() {
        this.state = 'suspended';
        return Promise.resolve();
      }
      createOscillator() {
        return {
          type: 'sine',
          frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
          connect() {},
          disconnect() {},
          start() {
            oscStarted += 1;
          },
          stop() {
            if (this.onended) this.onended();
          },
          onended: null,
        };
      }
      createGain() {
        return {
          gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
          connect() {},
          disconnect() {},
        };
      }
    }

    const mockWinA = createMockWindowForAudio(RetryAudioContext);
    globalThis.window = mockWinA;
    const modA = await import('../desktop/ui/js/sound-synth.js?test=gesture-retry');
    assert.equal(mockWinA.listenerCount('pointerdown'), 1);
    assert.equal(mockWinA.listenerCount('keydown'), 1);

    // Gesture #1: resume() must be called synchronously (before microtasks flush) and listeners remain attached on failure.
    mockWinA.dispatch('pointerdown');
    assert.equal(resumeCalls, 1, 'ctx.resume() must be called synchronously inside user gesture handler');
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(createdCtx.state, 'suspended');
    assert.equal(mockWinA.listenerCount('pointerdown'), 1, 'pointerdown listener must stay attached until running');
    assert.equal(mockWinA.listenerCount('keydown'), 1, 'keydown listener must stay attached until running');

    // Gesture #2: retry succeeds -> transitions to running and detaches warmup listeners.
    shouldSucceed = true;
    mockWinA.dispatch('keydown');
    assert.equal(resumeCalls, 2, 'subsequent gesture must retry ctx.resume() synchronously');
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(createdCtx.state, 'running');
    assert.equal(mockWinA.listenerCount('pointerdown'), 0, 'pointerdown listener should detach once running');
    assert.equal(mockWinA.listenerCount('keydown'), 0, 'keydown listener should detach once running');

    modA.playPopSound(true);
    assert.equal(oscStarted, 1);

    // Case B: Hung pre-gesture resume() from playStatusSound must NOT deadlock subsequent user gesture!
    let resumeCallsB = 0;
    let oscStartedB = 0;
    let ctxB = null;
    let allowResumeB = false;

    class HungThenGestureAudioContext extends RetryAudioContext {
      constructor() {
        super();
        ctxB = this;
      }
      resume() {
        resumeCallsB += 1;
        if (!allowResumeB) {
          // Simulates Chromium autoplay policy: non-gesture resume() returns a never-settling promise.
          return new Promise(() => {});
        }
        this.state = 'running';
        return Promise.resolve();
      }
      createOscillator() {
        const osc = super.createOscillator();
        osc.start = () => {
          oscStartedB += 1;
        };
        return osc;
      }
    }

    const mockWinB = createMockWindowForAudio(HungThenGestureAudioContext);
    globalThis.window = mockWinB;
    const modB = await import('../desktop/ui/js/sound-synth.js?test=hung-pre-gesture');

    // Non-gesture status sound starts a hanging resume()
    modB.playStatusSound('waiting', true);
    assert.equal(resumeCallsB, 1, 'playStatusSound should call ctx.resume() synchronously');
    assert.equal(ctxB.state, 'suspended');

    // Real user gesture must force a fresh synchronous ctx.resume() instead of reusing the hung promise!
    allowResumeB = true;
    mockWinB.dispatch('pointerdown');
    assert.equal(resumeCallsB, 2, 'gesture must not deadlock on a hung pre-gesture resumePromise');
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(ctxB.state, 'running');

    modB.playPopSound(true);
    assert.equal(oscStartedB, 1);
  } finally {
    for (const id of pendingTimers) {
      prevClearTimeout(id);
    }
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    globalThis.window = prevWindow;
  }
});
