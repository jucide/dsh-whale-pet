// Pixel-crisp sprite sheet slicer & memory cache (1:1 macOS SpriteSheetCache semantics).

import { BUILT_IN_PETS, CELL_WIDTH, CELL_HEIGHT, COLUMNS, SPRITE_VERSIONS } from './constants.js';

const MAX_CELL_CACHE = 128;
const MAX_PREVIEW_CACHE = 40;
const SHEET_EVICT_DELAY_MS = 2500;

const BUILT_IN_FILES = new Map(BUILT_IN_PETS.map((p) => [p.id, p.spritesheetFileName]));

function sanitizeIndex(value, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(max, Math.trunc(value)));
}

function makeCanvas(width, height) {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  return c;
}

function normalizeBinaryToBlob(raw) {
  if (raw instanceof ArrayBuffer) {
    return new Blob([raw]);
  }
  if (ArrayBuffer.isView(raw)) {
    return new Blob([new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)]);
  }
  if (Array.isArray(raw)) {
    return new Blob([new Uint8Array(raw)]);
  }
  return null;
}

function closeDrawable(drawable) {
  if (drawable && typeof drawable.close === 'function') {
    try {
      drawable.close();
    } catch {
      // Ignore already-closed ImageBitmap.
    }
  }
}

async function loadImageElement(src) {
  const img = new Image();
  img.decoding = 'async';
  img.src = src;
  if (typeof img.decode === 'function') {
    await img.decode();
  } else {
    await new Promise((resolve, reject) => {
      if (img.complete && img.naturalWidth > 0) {
        resolve();
        return;
      }
      img.onload = () => resolve();
      img.onerror = () => reject(new Error(`Failed to decode sprite image: ${src}`));
    });
  }
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(img);
    } catch {
      // Fall back to HTMLImageElement if ImageBitmap fails on a WebView build.
    }
  }
  return img;
}

async function decodeBlobToDrawable(blob) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob);
    } catch {
      // Fall back to HTMLImageElement if ImageBitmap fails on a WebView build.
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode sprite image'));
      el.src = url;
    });
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function resolveBuiltInSrc(pet) {
  if (!pet || !pet.isBuiltIn) return null;
  const raw = pet.spritesheetFileName || BUILT_IN_FILES.get(pet.id) || pet.spritesheetFilePath;
  if (!raw || typeof raw !== 'string') return null;
  if (raw.startsWith('./sprites/')) return raw;
  if (raw.startsWith('sprites/')) return `./${raw}`;
  return `./sprites/${raw}`;
}

export class SpriteSheetCache {
  constructor(invokeFn = null) {
    this.invokeFn = invokeFn;
    this.cellCache = new Map();
    this.previewCache = new Map();
    this.activeCellPetId = null;
    this.activePetId = null;
    this.activeEntry = null;
    this.evictTimer = null;
    this.inFlight = new Map();
    this.petEpoch = new Map();
    this._lastCanvasState = new WeakMap();
  }

  setInvoke(invokeFn) {
    this.invokeFn = invokeFn;
  }

  _cacheKey(petId, row, col) {
    return `${petId}#${row}:${col}`;
  }

  _touchLRU(map, key, value, maxSize) {
    if (map.has(key)) {
      map.delete(key);
    }
    map.set(key, value);
    while (map.size > maxSize) {
      const oldestKey = map.keys().next().value;
      map.delete(oldestKey);
    }
  }

  _scheduleSheetEviction() {
    if (this.evictTimer !== null) {
      clearTimeout(this.evictTimer);
    }
    this.evictTimer = setTimeout(() => {
      this.evictFullSheetsNow();
    }, SHEET_EVICT_DELAY_MS);
  }

  _retireEntry(entry) {
    if (!entry) return;
    entry.pendingClose = true;
    if (entry.refs <= 0 && !entry.closed) {
      entry.closed = true;
      closeDrawable(entry.drawable);
    }
  }

  _releaseEntry(entry) {
    if (!entry) return;
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.pendingClose && entry.refs === 0 && !entry.closed) {
      entry.closed = true;
      closeDrawable(entry.drawable);
    }
  }

  evictFullSheetsNow() {
    if (this.evictTimer !== null) {
      clearTimeout(this.evictTimer);
      this.evictTimer = null;
    }
    if (this.activeEntry) {
      const prev = this.activeEntry;
      this.activeEntry = null;
      this.activePetId = null;
      this._retireEntry(prev);
    } else {
      this.activePetId = null;
    }
  }

  clearPreviewCache() {
    this.previewCache.clear();
    this.evictFullSheetsNow();
  }

  invalidatePet(petId) {
    const prefix = `${petId}#`;
    for (const k of this.cellCache.keys()) {
      if (k.startsWith(prefix)) this.cellCache.delete(k);
    }
    for (const k of this.previewCache.keys()) {
      if (k.startsWith(prefix)) this.previewCache.delete(k);
    }
    this.petEpoch.set(petId, (this.petEpoch.get(petId) || 0) + 1);
    if (this.activeCellPetId === petId) {
      this.activeCellPetId = null;
    }
    if (this.activePetId === petId) {
      this.evictFullSheetsNow();
    }
    const flight = this.inFlight.get(petId);
    if (flight) {
      this.inFlight.delete(petId);
      if (flight.entry) {
        this._retireEntry(flight.entry);
      }
    }
  }

  async _decodeSheetDrawable(pet) {
    // Load built-in sprites via <img> (img-src 'self'), never fetch() (blocked by connect-src 'none').
    const builtInSrc = resolveBuiltInSrc(pet);
    if (builtInSrc) {
      try {
        return await loadImageElement(builtInSrc);
      } catch {
        // Fall back to Rust IPC below.
      }
    }

    if (typeof this.invokeFn === 'function') {
      const raw = await this.invokeFn('read_pet_sprite', { petId: pet.id });
      const blob = normalizeBinaryToBlob(raw);
      if (blob) {
        return decodeBlobToDrawable(blob);
      }
    }

    throw new Error(`Unable to load sprite sheet for pet: ${pet.id}`);
  }

  async _withSheet(pet, fn, { onlyIfActiveCell = false } = {}) {
    const startEpoch = this.petEpoch.get(pet.id) || 0;
    if (
      this.activeEntry &&
      this.activeEntry.petId === pet.id &&
      !this.activeEntry.pendingClose &&
      !this.activeEntry.closed
    ) {
      const entry = this.activeEntry;
      entry.refs += 1;
      try {
        this._scheduleSheetEviction();
        const isStale = (this.petEpoch.get(pet.id) || 0) !== startEpoch;
        return fn(entry.drawable, isStale);
      } finally {
        this._releaseEntry(entry);
      }
    }

    let flight = this.inFlight.get(pet.id);
    if (flight && flight.entry && (flight.entry.pendingClose || flight.entry.closed)) {
      flight = null;
    }

    if (!flight) {
      const epoch = startEpoch;
      flight = { promise: null, waiters: 0, entry: null, epoch, onlyIfActiveCell };
      flight.promise = (async () => {
        try {
          const drawable = await this._decodeSheetDrawable(pet);
          const entry = {
            petId: pet.id,
            drawable,
            refs: flight.waiters,
            pendingClose: false,
            closed: false,
          };
          flight.entry = entry;

          const isStale = (this.petEpoch.get(pet.id) || 0) !== flight.epoch;
          const abandonedActiveCell = flight.onlyIfActiveCell && this.activeCellPetId !== pet.id;
          if (isStale || abandonedActiveCell) {
            this._retireEntry(entry);
          } else {
            const prev = this.activeEntry;
            this.activeEntry = entry;
            this.activePetId = pet.id;
            if (prev && prev !== entry) {
              this._retireEntry(prev);
            }
            this._scheduleSheetEviction();
          }
          return entry;
        } finally {
          if (this.inFlight.get(pet.id) === flight) {
            this.inFlight.delete(pet.id);
          }
        }
      })();
      this.inFlight.set(pet.id, flight);
    } else if (!onlyIfActiveCell) {
      flight.onlyIfActiveCell = false;
    }

    if (flight.entry) {
      flight.entry.refs += 1;
    } else {
      flight.waiters += 1;
    }

    let entry = null;
    try {
      entry = await flight.promise;
      const isStale = (this.petEpoch.get(pet.id) || 0) !== startEpoch;
      return fn(entry.drawable, isStale);
    } catch (err) {
      if (!entry && !flight.entry) {
        flight.waiters = Math.max(0, flight.waiters - 1);
      }
      throw err;
    } finally {
      if (entry) {
        this._releaseEntry(entry);
      }
    }
  }

  _sliceRow(pet, sheet, row) {
    const verMeta = SPRITE_VERSIONS[pet.spriteVersionNumber] || SPRITE_VERSIONS[3];
    const maxRow = verMeta.rows - 1;
    const clampedRow = sanitizeIndex(row, maxRow);
    const sy = clampedRow * CELL_HEIGHT;

    for (let col = 0; col < COLUMNS; col += 1) {
      const key = this._cacheKey(pet.id, clampedRow, col);
      if (this.cellCache.has(key)) continue;
      const cell = makeCanvas(CELL_WIDTH, CELL_HEIGHT);
      const ctx = cell.getContext('2d');
      if (!ctx) continue;
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(sheet, col * CELL_WIDTH, sy, CELL_WIDTH, CELL_HEIGHT, 0, 0, CELL_WIDTH, CELL_HEIGHT);
      this._touchLRU(this.cellCache, key, cell, MAX_CELL_CACHE);
    }
  }

  async getCell(pet, row, col) {
    if (!pet) return null;
    const prefix = `${pet.id}#`;
    if (this.activeCellPetId !== pet.id) {
      for (const k of this.cellCache.keys()) {
        if (!k.startsWith(prefix)) this.cellCache.delete(k);
      }
      this.activeCellPetId = pet.id;
    }

    const verMeta = SPRITE_VERSIONS[pet.spriteVersionNumber] || SPRITE_VERSIONS[3];
    const clampedRow = sanitizeIndex(row, verMeta.rows - 1);
    const clampedCol = sanitizeIndex(col, COLUMNS - 1);
    const key = this._cacheKey(pet.id, clampedRow, clampedCol);

    const cached = this.cellCache.get(key);
    if (cached) {
      this._touchLRU(this.cellCache, key, cached, MAX_CELL_CACHE);
      return cached;
    }

    return this._withSheet(
      pet,
      (sheet, isStale) => {
        if (isStale || this.activeCellPetId !== pet.id) return null;
        this._sliceRow(pet, sheet, clampedRow);
        return this.cellCache.get(key) || null;
      },
      { onlyIfActiveCell: true },
    );
  }

  getCachedCell(pet, row, col) {
    if (!pet) return null;
    const verMeta = SPRITE_VERSIONS[pet.spriteVersionNumber] || SPRITE_VERSIONS[3];
    const clampedRow = sanitizeIndex(row, verMeta.rows - 1);
    const clampedCol = sanitizeIndex(col, COLUMNS - 1);
    return this.cellCache.get(this._cacheKey(pet.id, clampedRow, clampedCol)) || null;
  }

  async getPreviewCell(pet, row, col) {
    if (!pet) return null;
    const verMeta = SPRITE_VERSIONS[pet.spriteVersionNumber] || SPRITE_VERSIONS[3];
    const clampedRow = sanitizeIndex(row, verMeta.rows - 1);
    const clampedCol = sanitizeIndex(col, COLUMNS - 1);
    const key = this._cacheKey(pet.id, clampedRow, clampedCol);

    const cached = this.previewCache.get(key);
    if (cached) {
      this._touchLRU(this.previewCache, key, cached, MAX_PREVIEW_CACHE);
      return cached;
    }

    const activeCell = this.cellCache.get(key);
    if (activeCell) {
      this._touchLRU(this.previewCache, key, activeCell, MAX_PREVIEW_CACHE);
      return activeCell;
    }

    return this._withSheet(pet, (sheet, isStale) => {
      const cell = makeCanvas(CELL_WIDTH, CELL_HEIGHT);
      const ctx = cell.getContext('2d');
      if (!ctx) return null;
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(
        sheet,
        clampedCol * CELL_WIDTH,
        clampedRow * CELL_HEIGHT,
        CELL_WIDTH,
        CELL_HEIGHT,
        0,
        0,
        CELL_WIDTH,
        CELL_HEIGHT,
      );
      if (!isStale) {
        this._touchLRU(this.previewCache, key, cell, MAX_PREVIEW_CACHE);
      }
      return cell;
    });
  }

  invalidateCanvas(canvas) {
    if (canvas) {
      this._lastCanvasState.delete(canvas);
    }
  }

  drawCellToCanvas(canvas, cellDrawable) {
    if (!canvas || !cellDrawable) return;
    const dpr =
      typeof window !== 'undefined' &&
      Number.isFinite(window.devicePixelRatio) &&
      window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1;
    const targetW =
      canvas.clientWidth > 0 ? Math.max(1, Math.round(canvas.clientWidth * dpr)) : CELL_WIDTH;
    const targetH =
      canvas.clientHeight > 0 ? Math.max(1, Math.round(canvas.clientHeight * dpr)) : CELL_HEIGHT;

    const prev = this._lastCanvasState.get(canvas);
    if (
      prev &&
      prev.drawable === cellDrawable &&
      prev.width === targetW &&
      prev.height === targetH &&
      canvas.width === targetW &&
      canvas.height === targetH
    ) {
      return;
    }

    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, targetW, targetH);
    ctx.drawImage(cellDrawable, 0, 0, CELL_WIDTH, CELL_HEIGHT, 0, 0, targetW, targetH);
    this._lastCanvasState.set(canvas, { drawable: cellDrawable, width: targetW, height: targetH });
  }
}

export const spriteCache = new SpriteSheetCache();
