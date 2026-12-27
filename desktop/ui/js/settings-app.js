// 1:1 macOS-parity Settings Controller for dsh-whale-pet (zero-bundler Tauri v2 ESM).

import { BUILT_IN_PETS, DEFAULT_SETTINGS, normalizeSettings } from './constants.js';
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

const el = {
  headerCanvas: document.getElementById('header-preview-canvas'),
  headerSubtitle: document.getElementById('header-subtitle'),
  petGrid: document.getElementById('pet-grid'),
  importFileBtn: document.getElementById('import-file-btn'),
  importDirBtn: document.getElementById('import-dir-btn'),
  openPetsDirBtn: document.getElementById('open-pets-dir-btn'),
  importMessage: document.getElementById('import-message'),
  importError: document.getElementById('import-error'),
  sliderWidth: document.getElementById('slider-mascot-width'),
  valueWidth: document.getElementById('value-mascot-width'),
  sliderOpacity: document.getElementById('slider-glass-opacity'),
  valueOpacity: document.getElementById('value-glass-opacity'),
  visibilitySegmented: document.getElementById('visibility-segmented'),
  toggleGaze: document.getElementById('toggle-gaze'),
  toggleFloat: document.getElementById('toggle-float'),
  toggleHoverJump: document.getElementById('toggle-hover-jump'),
  toggleAutohidePill: document.getElementById('toggle-autohide-pill'),
  toggleThrow: document.getElementById('toggle-throw'),
  toggleEdgeStash: document.getElementById('toggle-edge-stash'),
  toggleSound: document.getElementById('toggle-sound'),
  bridgeStatus: document.getElementById('bridge-status'),
  clientStatus: document.getElementById('client-status'),
  openDshBtn: document.getElementById('open-dsh-btn'),
};

const state = {
  settings: normalizeSettings(DEFAULT_SETTINGS),
  pets: [...BUILT_IN_PETS],
  bridge: { connected: false, clientConnected: false },
  capabilities: { isWayland: false, globalCursor: true, absolutePosition: true, platform: 'unknown' },
  shortcutLabel: 'Alt+Shift+Space',
  bridgePort: 47829,
  saveTimer: null,
  dirtyFields: new Set(),
  isSaving: false,
  pendingSave: false,
  pendingPersist: false,
  unpersistedChanges: false,
  lastErrorWasSave: false,
  isImporting: false,
  deletingPetIds: new Set(),
  prevSelectedPetId: DEFAULT_SETTINGS.selectedPetId,
  prevPureMiniMode: DEFAULT_SETTINGS.pureMiniMode,
  prevPetsKey: '',
  hoverTimers: new Set(),
  confirmDeleteTimers: new Set(),
};

function petsKey(pets) {
  return pets
    .map(
      (p) =>
        `${p.id}:${p.displayName}:${p.spriteVersionNumber}:${p.isBuiltIn}:${p.spritesheetFilePath || p.spritesheetFileName || ''}:${p.folderName || ''}`,
    )
    .join('|');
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
  return customIds.size > 0;
}

function clearHoverTimers() {
  for (const stop of Array.from(state.hoverTimers)) {
    stop();
  }
  state.hoverTimers.clear();
}

function clearDeleteConfirmTimers() {
  for (const disarm of Array.from(state.confirmDeleteTimers)) {
    disarm();
  }
  state.confirmDeleteTimers.clear();
}

function showImportStatus(okMsg = null, errMsg = null) {
  state.lastErrorWasSave = false;
  el.importMessage.classList.toggle('hidden', !okMsg);
  el.importMessage.textContent = okMsg || '';
  el.importError.classList.toggle('hidden', !errMsg);
  el.importError.textContent = errMsg || '';
}

async function flushSaveQueue() {
  if (state.isSaving || !state.pendingSave) return;
  state.isSaving = true;
  try {
    while (state.pendingSave) {
      state.pendingSave = false;
      const persist = state.pendingPersist;
      state.pendingPersist = false;
      const payload = normalizeSettings(state.settings);
      const args = { settings: payload, persist: Boolean(persist) };
      const keysSnapshot = [...state.dirtyFields];

      try {
        const saved = await invoke('save_settings', args);
        if (state.lastErrorWasSave) {
          showImportStatus(null, null);
        }
        if (persist) {
          state.unpersistedChanges = false;
        }
        if (!state.pendingSave && state.saveTimer === null) {
          for (const key of keysSnapshot) {
            state.dirtyFields.delete(key);
          }
          if (saved && typeof saved === 'object') {
            state.settings = normalizeSettings(saved);
          }
        }
      } catch (err) {
        const msg = (err && err.message) || String(err || '未知错误');
        showImportStatus(null, `保存设置失败：${msg}`);
        state.lastErrorWasSave = true;
        state.pendingSave = false;
        state.pendingPersist = false;
        state.unpersistedChanges = false;
        state.dirtyFields.clear();
        const fresh = await invoke('get_bootstrap_state').catch(() => null);
        if (fresh && fresh.settings) {
          state.settings = normalizeSettings(fresh.settings);
          renderHeader();
          renderPetGallery();
          renderControls(false);
        }
        break;
      }
    }
  } finally {
    state.isSaving = false;
    if (state.pendingSave) {
      void flushSaveQueue();
    }
  }
}

function saveSettings(immediate = false, changedKeys = [], persist = true) {
  for (const key of changedKeys) {
    state.dirtyFields.add(key);
  }
  if (persist) {
    state.pendingPersist = true;
  } else {
    state.unpersistedChanges = true;
  }

  if (state.saveTimer !== null) {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
  }

  if (immediate) {
    state.pendingSave = true;
    void flushSaveQueue();
  } else {
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      state.pendingSave = true;
      void flushSaveQueue();
    }, 60);
  }
}

async function drawPreview(canvas, pet, row, col) {
  if (!canvas) return;
  const seq = String((Number(canvas.dataset.previewSeq) || 0) + 1);
  canvas.dataset.previewSeq = seq;
  try {
    const cell = await spriteCache.getPreviewCell(pet, row, col);
    if (canvas.dataset.previewSeq !== seq) return;
    if (cell) spriteCache.drawCellToCanvas(canvas, cell);
  } catch {
    // Non-fatal if image fails to load.
  }
}

function currentPet() {
  return state.pets.find((p) => p.id === state.settings.selectedPetId) || state.pets[0] || BUILT_IN_PETS[0];
}

function renderHeader() {
  el.headerSubtitle.textContent = `DeepSeek Harness 跨平台桌面宠物插件 · 快捷对话 ${state.shortcutLabel}`;
  drawPreview(el.headerCanvas, currentPet(), 3, 1);
}

function appendSvgShape(svg, tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, v);
  }
  svg.appendChild(node);
}

function makeCapsuleSvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', '34');
  svg.setAttribute('height', '22');
  svg.setAttribute('viewBox', '0 0 40 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  appendSvgShape(svg, 'rect', { x: '2', y: '3', width: '36', height: '18', rx: '9' });
  appendSvgShape(svg, 'line', { x1: '20', y1: '6', x2: '20', y2: '18' });
  return svg;
}

function makeTrashSvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.1');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  appendSvgShape(svg, 'polyline', { points: '3 6 5 6 21 6' });
  appendSvgShape(svg, 'path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' });
  appendSvgShape(svg, 'path', { d: 'M10 11v6M14 11v6' });
  return svg;
}

function renderPetGallery() {
  const activePetId = currentPet().id;
  state.prevSelectedPetId = activePetId;
  state.prevPureMiniMode = state.settings.pureMiniMode;
  state.prevPetsKey = petsKey(state.pets);
  clearHoverTimers();
  clearDeleteConfirmTimers();
  el.petGrid.textContent = '';

  for (const pet of state.pets) {
    const wrap = document.createElement('div');
    wrap.className = 'pet-card-wrap';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pet-card';
    btn.title = pet.displayName;
    const isSelected = !state.settings.pureMiniMode && activePetId === pet.id;
    btn.classList.toggle('selected', isSelected);
    btn.setAttribute('aria-pressed', String(isSelected));

    const canvas = document.createElement('canvas');
    canvas.className = 'pet-card-canvas';
    canvas.width = 192;
    canvas.height = 208;
    drawPreview(canvas, pet, 0, 0);

    const name = document.createElement('span');
    name.className = 'pet-card-name';
    name.textContent = pet.displayName;

    const meta = document.createElement('span');
    meta.className = 'pet-card-meta';
    meta.textContent = `V${pet.spriteVersionNumber} · ${pet.isBuiltIn ? '内置' : '自定义'}`;

    btn.append(canvas, name, meta);
    btn.addEventListener('click', () => {
      state.settings.pureMiniMode = false;
      state.settings.selectedPetId = pet.id;
      saveSettings(true, ['pureMiniMode', 'selectedPetId'], true);
      renderHeader();
      renderPetGallery();
      invoke('trigger_transient_animation', { state: 'waving', durationMs: 1400 }).catch(() => {});
    });

    let hoverTimer = null;
    let frame = 0;
    const stopHover = () => {
      if (hoverTimer !== null) {
        clearInterval(hoverTimer);
        hoverTimer = null;
      }
      state.hoverTimers.delete(stopHover);
    };
    wrap.addEventListener('pointerenter', () => {
      if (hoverTimer !== null || document.hidden) return;
      frame = 0;
      drawPreview(canvas, pet, 3, frame);
      hoverTimer = setInterval(() => {
        if (document.hidden) {
          stopHover();
          return;
        }
        frame = (frame + 1) % 4;
        drawPreview(canvas, pet, 3, frame);
      }, 180);
      state.hoverTimers.add(stopHover);
    });
    wrap.addEventListener('pointerleave', () => {
      stopHover();
      drawPreview(canvas, pet, 0, 0);
    });

    wrap.append(btn);

    if (!pet.isBuiltIn) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'pet-delete-btn';
      delBtn.title = '删除此自定义宠物';
      delBtn.setAttribute('aria-label', '删除此自定义宠物');
      delBtn.disabled = state.deletingPetIds.has(pet.id);
      delBtn.append(makeTrashSvg());

      let isConfirming = false;
      let confirmTimer = null;
      const disarmDeleteConfirm = () => {
        if (confirmTimer !== null) {
          clearTimeout(confirmTimer);
          confirmTimer = null;
        }
        state.confirmDeleteTimers.delete(disarmDeleteConfirm);
        if (!isConfirming) return;
        isConfirming = false;
        delBtn.classList.remove('confirming');
        delBtn.style.width = '';
        delBtn.style.padding = '';
        delBtn.style.borderRadius = '';
        delBtn.style.fontSize = '';
        delBtn.style.fontWeight = '';
        delBtn.style.opacity = '';
        delBtn.style.whiteSpace = '';
        delBtn.title = '删除此自定义宠物';
        delBtn.setAttribute('aria-label', '删除此自定义宠物');
        delBtn.textContent = '';
        delBtn.append(makeTrashSvg());
      };

      delBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        if (state.deletingPetIds.has(pet.id)) return;
        if (!isConfirming) {
          isConfirming = true;
          delBtn.classList.add('confirming');
          delBtn.style.width = 'auto';
          delBtn.style.padding = '0 7px';
          delBtn.style.borderRadius = '999px';
          delBtn.style.fontSize = '10.5px';
          delBtn.style.fontWeight = '600';
          delBtn.style.opacity = '1';
          delBtn.style.whiteSpace = 'nowrap';
          delBtn.title = '再次点击确认删除';
          delBtn.setAttribute('aria-label', '再次点击确认删除');
          delBtn.textContent = '确认？';
          confirmTimer = setTimeout(() => {
            confirmTimer = null;
            disarmDeleteConfirm();
          }, 3000);
          state.confirmDeleteTimers.add(disarmDeleteConfirm);
          return;
        }
        disarmDeleteConfirm();
        state.deletingPetIds.add(pet.id);
        delBtn.disabled = true;
        showImportStatus(null, null);
        try {
          const updated = await invoke('delete_custom_pet', { petId: pet.id });
          spriteCache.invalidatePet(pet.id);
          if (Array.isArray(updated) && updated.length > 0) {
            reconcilePetCache(state.pets, updated);
            state.pets = updated;
          } else {
            const refreshed = await invoke('get_pets');
            if (Array.isArray(refreshed) && refreshed.length > 0) {
              reconcilePetCache(state.pets, refreshed);
              state.pets = refreshed;
            }
          }
          if (state.settings.selectedPetId === pet.id) {
            // Backend already persists fallback to 'whale-chan' and emits settings-updated.
            state.settings.selectedPetId = 'whale-chan';
          }
          renderHeader();
          renderPetGallery();
        } catch (err) {
          showImportStatus(null, String((err && err.message) || err || '删除失败'));
        } finally {
          state.deletingPetIds.delete(pet.id);
          delBtn.disabled = false;
        }
      });
      wrap.append(delBtn);
    }

    el.petGrid.append(wrap);
  }

  // Pure Mini Mode Card
  const miniWrap = document.createElement('div');
  miniWrap.className = 'pet-card-wrap';
  const miniBtn = document.createElement('button');
  miniBtn.type = 'button';
  miniBtn.className = 'pet-card';
  miniBtn.title = '纯迷你模式';
  const isMiniSelected = Boolean(state.settings.pureMiniMode);
  miniBtn.classList.toggle('selected', isMiniSelected);
  miniBtn.setAttribute('aria-pressed', String(isMiniSelected));
  const iconBox = document.createElement('div');
  iconBox.className = 'pet-card-icon';
  iconBox.append(makeCapsuleSvg());
  const miniName = document.createElement('span');
  miniName.className = 'pet-card-name';
  miniName.textContent = '纯迷你模式';
  const miniMeta = document.createElement('span');
  miniMeta.className = 'pet-card-meta';
  miniMeta.textContent = '仅保留底部控制条';
  miniBtn.append(iconBox, miniName, miniMeta);
  miniBtn.addEventListener('click', () => {
    state.settings.pureMiniMode = true;
    state.settings.stashedEdge = null;
    saveSettings(true, ['pureMiniMode', 'stashedEdge'], true);
    renderPetGallery();
  });
  miniWrap.append(miniBtn);
  el.petGrid.append(miniWrap);
}

function renderControls(preserveActiveSliders = false) {
  if (
    !preserveActiveSliders ||
    (!state.dirtyFields.has('mascotWidthPx') && document.activeElement !== el.sliderWidth)
  ) {
    el.sliderWidth.value = String(state.settings.mascotWidthPx);
    el.valueWidth.textContent = `${Math.round(state.settings.mascotWidthPx)} px`;
  }
  if (
    !preserveActiveSliders ||
    (!state.dirtyFields.has('glassTintOpacity') && document.activeElement !== el.sliderOpacity)
  ) {
    el.sliderOpacity.value = String(state.settings.glassTintOpacity);
    el.valueOpacity.textContent = `${Math.round(state.settings.glassTintOpacity * 100)}%`;
  }

  for (const btn of el.visibilitySegmented.querySelectorAll('.seg-btn')) {
    const mode = btn.dataset.mode;
    if (mode === 'on-demand') {
      btn.textContent = `按需唤出 (${state.shortcutLabel})`;
    }
    const active = mode === state.settings.visibilityMode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', String(active));
  }

  el.toggleGaze.checked = state.settings.gazeTrackingEnabled;
  el.toggleFloat.checked = state.settings.gentleFloatEnabled;
  el.toggleHoverJump.checked = state.settings.hoverJumpEnabled;
  el.toggleAutohidePill.checked = state.settings.autoHidePillWhenFar;
  el.toggleThrow.checked = state.settings.throwPhysicsEnabled;
  el.toggleEdgeStash.checked = state.settings.edgeStashEnabled;
  el.toggleSound.checked = state.settings.soundEffectsEnabled;

  const isHiddenMode = state.settings.visibilityMode === 'hidden';
  for (const chip of document.querySelectorAll('[data-preview]')) {
    chip.disabled = isHiddenMode;
    chip.title = isHiddenMode ? '已隐藏模式下暂不可预览动作' : '';
  }
}

function renderBridgeStatus() {
  if (state.bridge.connected) {
    el.bridgeStatus.textContent = `Cordis 插件直连正常（127.0.0.1:${state.bridgePort}）`;
    el.bridgeStatus.className = 'bridge-status connected';
  } else {
    el.bridgeStatus.textContent = `等待 DeepSeek Harness 插件宿主连接（端口 ${state.bridgePort}）`;
    el.bridgeStatus.className = 'bridge-status waiting';
  }

  if (state.bridge.clientConnected) {
    el.clientStatus.textContent = '免授权原生会话跳转：已直连 DeepSeek Harness 前端（无需系统辅助功能权限）';
    el.clientStatus.className = 'bridge-status connected';
  } else {
    el.clientStatus.textContent = '免授权原生会话跳转：待前端页面就绪后自动直连（无需系统权限）';
    el.clientStatus.className = 'bridge-status muted';
  }
}

async function handleImport(pickDirectory) {
  if (state.isImporting) return;
  state.isImporting = true;
  el.importFileBtn.disabled = true;
  el.importDirBtn.disabled = true;
  showImportStatus(null, null);
  try {
    const imported = await invoke('import_custom_pet_dialog', { pickDirectory });
    if (!imported) return;
    spriteCache.invalidatePet(imported.id);
    const pets = await invoke('get_pets');
    let canonical = imported;
    if (Array.isArray(pets) && pets.length > 0) {
      reconcilePetCache(state.pets, pets);
      state.pets = pets;
      canonical =
        pets.find((p) => !p.isBuiltIn && imported.folderName && p.folderName === imported.folderName) ||
        pets.find(
          (p) =>
            !p.isBuiltIn &&
            imported.spritesheetFilePath &&
            p.spritesheetFilePath === imported.spritesheetFilePath,
        ) ||
        pets.find((p) => p.id === imported.id) ||
        imported;
    }
    spriteCache.invalidatePet(canonical.id);
    state.settings.pureMiniMode = false;
    state.settings.selectedPetId = canonical.id;
    saveSettings(true, ['pureMiniMode', 'selectedPetId'], true);
    renderHeader();
    renderPetGallery();
    invoke('trigger_transient_animation', { state: 'waving', durationMs: 1600 }).catch(() => {});
    showImportStatus(
      `成功导入「${canonical.displayName}」(V${canonical.spriteVersionNumber}) 并已切换！`,
      null,
    );
  } catch (err) {
    showImportStatus(null, String((err && err.message) || err || '导入失败'));
  } finally {
    state.isImporting = false;
    el.importFileBtn.disabled = false;
    el.importDirBtn.disabled = false;
  }
}

function bindEvents() {
  el.importFileBtn.addEventListener('click', () => handleImport(false));
  el.importDirBtn.addEventListener('click', () => handleImport(true));
  el.openPetsDirBtn.addEventListener('click', () => {
    invoke('open_custom_pets_dir').catch(() => {});
  });

  el.sliderWidth.addEventListener('input', () => {
    state.settings.mascotWidthPx = Number(el.sliderWidth.value);
    el.valueWidth.textContent = `${Math.round(state.settings.mascotWidthPx)} px`;
    saveSettings(false, ['mascotWidthPx'], false);
  });
  el.sliderWidth.addEventListener('change', () => {
    state.settings.mascotWidthPx = Number(el.sliderWidth.value);
    el.valueWidth.textContent = `${Math.round(state.settings.mascotWidthPx)} px`;
    saveSettings(true, ['mascotWidthPx'], true);
  });

  el.sliderOpacity.addEventListener('input', () => {
    state.settings.glassTintOpacity = Number(el.sliderOpacity.value);
    el.valueOpacity.textContent = `${Math.round(state.settings.glassTintOpacity * 100)}%`;
    saveSettings(false, ['glassTintOpacity'], false);
  });
  el.sliderOpacity.addEventListener('change', () => {
    state.settings.glassTintOpacity = Number(el.sliderOpacity.value);
    el.valueOpacity.textContent = `${Math.round(state.settings.glassTintOpacity * 100)}%`;
    saveSettings(true, ['glassTintOpacity'], true);
  });

  for (const btn of el.visibilitySegmented.querySelectorAll('.seg-btn')) {
    btn.addEventListener('click', () => {
      state.settings.visibilityMode = btn.dataset.mode;
      renderControls();
      saveSettings(true, ['visibilityMode'], true);
    });
  }

  const toggleBindings = [
    [el.toggleGaze, 'gazeTrackingEnabled'],
    [el.toggleFloat, 'gentleFloatEnabled'],
    [el.toggleHoverJump, 'hoverJumpEnabled'],
    [el.toggleAutohidePill, 'autoHidePillWhenFar'],
    [el.toggleThrow, 'throwPhysicsEnabled'],
    [el.toggleEdgeStash, 'edgeStashEnabled'],
    [el.toggleSound, 'soundEffectsEnabled'],
  ];
  for (const [input, key] of toggleBindings) {
    input.addEventListener('change', () => {
      state.settings[key] = input.checked;
      saveSettings(true, [key], true);
    });
  }

  el.openDshBtn.addEventListener('click', () => {
    invoke('open_dsh', { conversationId: null }).catch(() => {});
  });

  for (const chip of document.querySelectorAll('[data-preview]')) {
    chip.addEventListener('click', () => {
      if (state.settings.visibilityMode === 'hidden') return;
      const kind = chip.dataset.preview;
      if (kind === 'idle') {
        invoke('simulate_state', { status: 'idle', title: '', subtitle: '' }).catch(() => {});
        invoke('trigger_transient_animation', { state: 'idle', durationMs: 100 }).catch(() => {});
      } else if (kind === 'waving') {
        invoke('trigger_transient_animation', { state: 'waving', durationMs: 2000 }).catch(() => {});
      } else if (kind === 'running') {
        invoke('simulate_state', {
          status: 'running',
          title: '正在分析代码仓库',
          subtitle: '正在阅读代码',
        }).catch(() => {});
      } else if (kind === 'approval') {
        invoke('simulate_approval').catch(() => {});
      } else if (kind === 'review') {
        invoke('simulate_state', {
          status: 'review',
          title: '构建与测试已通过',
          subtitle: '任务已完成 · 点击查看',
        }).catch(() => {});
      } else if (kind === 'failed') {
        invoke('simulate_state', {
          status: 'failed',
          title: '命令执行失败',
          subtitle: '执行出错: Exit code 1',
        }).catch(() => {});
      }
    });
  }

  const flushAndReleaseOnHide = () => {
    if (state.saveTimer !== null || state.unpersistedChanges || state.pendingSave) {
      saveSettings(true, [], true);
    }
    clearHoverTimers();
    clearDeleteConfirmTimers();
    spriteCache.clearPreviewCache();
  };

  window.addEventListener('beforeunload', flushAndReleaseOnHide);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      flushAndReleaseOnHide();
    }
  });
}

async function bindTauriEvents() {
  try {
    await listen('whale://settings-updated', (event) => {
      const incoming = normalizeSettings(event.payload);
      if (state.saveTimer !== null || state.isSaving || state.pendingSave || state.dirtyFields.size > 0) {
        for (const key of state.dirtyFields) {
          incoming[key] = state.settings[key];
        }
      }
      state.settings = incoming;
      const activePetId = currentPet().id;
      const selectionChanged =
        state.prevSelectedPetId !== activePetId ||
        state.prevPureMiniMode !== state.settings.pureMiniMode;
      if (selectionChanged) {
        renderHeader();
        renderPetGallery();
      }
      renderControls(true);
    });
  } catch {
    // Continue registering remaining events if one listener fails.
  }

  try {
    await listen('whale://pets-updated', (event) => {
      if (Array.isArray(event.payload) && event.payload.length > 0) {
        const nextKey = petsKey(event.payload);
        reconcilePetCache(state.pets, event.payload);
        const invalidatedCustom = invalidateCustomPetsInCache(state.pets, event.payload);
        state.pets = event.payload;
        if (nextKey !== state.prevPetsKey || invalidatedCustom) {
          spriteCache.invalidateCanvas(el.headerCanvas);
          renderHeader();
          renderPetGallery();
        }
      }
    });
  } catch {
    // Continue registering remaining events if one listener fails.
  }

  try {
    await listen('whale://bridge-state', (event) => {
      if (event.payload && typeof event.payload === 'object') {
        state.bridge = {
          connected: Boolean(event.payload.connected),
          clientConnected: Boolean(event.payload.clientConnected),
        };
        renderBridgeStatus();
      }
    });
  } catch {
    // Continue registering remaining events if one listener fails.
  }
}

async function bootstrap() {
  try {
    const data = await invoke('get_bootstrap_state').catch(() => null);
    if (data) {
      if (data.settings) state.settings = normalizeSettings(data.settings);
      if (Array.isArray(data.pets) && data.pets.length > 0) state.pets = data.pets;
      if (data.capabilities) state.capabilities = { ...state.capabilities, ...data.capabilities };
      if (typeof data.shortcutLabel === 'string' && data.shortcutLabel.trim().length > 0) {
        state.shortcutLabel = data.shortcutLabel.trim();
      }
      if (Number.isFinite(data.bridgePort)) state.bridgePort = data.bridgePort;
      if (data.snapshot) {
        state.bridge = {
          connected: Boolean(data.snapshot.connected),
          clientConnected: Boolean(data.snapshot.clientConnected),
        };
      }
    }
  } catch {
    // Fall back to default settings if bootstrap IPC throws.
  }

  try {
    renderHeader();
    renderPetGallery();
    renderControls();
    renderBridgeStatus();
  } catch {
    // Keep interactive event bindings active even if a render step fails.
  }

  try {
    bindEvents();
  } catch {
    // Ignore DOM event binding errors.
  }

  try {
    await bindTauriEvents();
  } catch {
    // Ignore Tauri event binding errors.
  }
}

bootstrap();
