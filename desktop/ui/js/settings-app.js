// 1:1 macOS-parity Settings Controller for dsh-whale-pet (zero-bundler Tauri v2 ESM).

import { BUILT_IN_PETS, DEFAULT_SETTINGS, normalizeSettings } from './constants.js';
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
  waylandNote: document.getElementById('wayland-note'),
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
  saveGeneration: 0,
  prevSelectedPetId: DEFAULT_SETTINGS.selectedPetId,
  prevPureMiniMode: DEFAULT_SETTINGS.pureMiniMode,
  prevPetsKey: '',
  hoverTimers: new Set(),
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

function clearHoverTimers() {
  for (const id of state.hoverTimers) clearInterval(id);
  state.hoverTimers.clear();
}

function showImportStatus(okMsg = null, errMsg = null) {
  el.importMessage.classList.toggle('hidden', !okMsg);
  el.importMessage.textContent = okMsg || '';
  el.importError.classList.toggle('hidden', !errMsg);
  el.importError.textContent = errMsg || '';
}

function saveSettings(immediate = false, changedKeys = []) {
  if (state.saveTimer !== null) {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
  }
  for (const key of changedKeys) {
    state.dirtyFields.add(key);
  }
  state.saveGeneration += 1;
  const commit = () => {
    const payload = normalizeSettings(state.settings);
    const gen = state.saveGeneration;
    const keysToClear = [...state.dirtyFields];
    invoke('save_settings', { settings: payload })
      .catch(() => {})
      .finally(() => {
        if (state.saveGeneration === gen) {
          for (const key of keysToClear) {
            state.dirtyFields.delete(key);
          }
        }
      });
  };
  if (immediate) {
    commit();
  } else {
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      commit();
    }, 120);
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

function makeCapsuleSvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', '34');
  svg.setAttribute('height', '22');
  svg.setAttribute('viewBox', '0 0 40 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.innerHTML =
    '<rect x="2" y="3" width="36" height="18" rx="9" /><line x1="20" y1="6" x2="20" y2="18" />';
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
  svg.innerHTML =
    '<polyline points="3 6 5 6 21 6" /><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /><path d="M10 11v6M14 11v6" />';
  return svg;
}

function renderPetGallery() {
  state.prevSelectedPetId = state.settings.selectedPetId;
  state.prevPureMiniMode = state.settings.pureMiniMode;
  state.prevPetsKey = petsKey(state.pets);
  clearHoverTimers();
  el.petGrid.textContent = '';

  for (const pet of state.pets) {
    const wrap = document.createElement('div');
    wrap.className = 'pet-card-wrap';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pet-card';
    if (!state.settings.pureMiniMode && state.settings.selectedPetId === pet.id) {
      btn.classList.add('selected');
    }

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
      saveSettings(true, ['pureMiniMode', 'selectedPetId']);
      renderHeader();
      renderPetGallery();
      invoke('trigger_transient_animation', { state: 'waving', durationMs: 1400 }).catch(() => {});
    });

    let hoverTimer = null;
    let frame = 0;
    wrap.addEventListener('pointerenter', () => {
      if (hoverTimer !== null) return;
      frame = 0;
      drawPreview(canvas, pet, 3, frame);
      hoverTimer = setInterval(() => {
        frame = (frame + 1) % 4;
        drawPreview(canvas, pet, 3, frame);
      }, 180);
      state.hoverTimers.add(hoverTimer);
    });
    wrap.addEventListener('pointerleave', () => {
      if (hoverTimer !== null) {
        clearInterval(hoverTimer);
        state.hoverTimers.delete(hoverTimer);
        hoverTimer = null;
      }
      drawPreview(canvas, pet, 0, 0);
    });

    wrap.append(btn);

    if (!pet.isBuiltIn) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'pet-delete-btn';
      delBtn.title = '删除此自定义宠物';
      delBtn.setAttribute('aria-label', '删除此自定义宠物');
      delBtn.append(makeTrashSvg());
      delBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        try {
          const updated = await invoke('delete_custom_pet', { petId: pet.id });
          spriteCache.invalidatePet(pet.id);
          if (Array.isArray(updated)) {
            state.pets = updated;
          } else {
            const refreshed = await invoke('get_pets');
            if (Array.isArray(refreshed)) state.pets = refreshed;
          }
          if (state.settings.selectedPetId === pet.id) {
            state.settings.selectedPetId = 'whale-chan';
            saveSettings(true, ['selectedPetId']);
          }
          renderHeader();
          renderPetGallery();
        } catch (err) {
          showImportStatus(null, String(err || '删除失败'));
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
  if (state.settings.pureMiniMode) miniBtn.classList.add('selected');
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
    saveSettings(true, ['pureMiniMode', 'stashedEdge']);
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
    btn.classList.toggle('active', mode === state.settings.visibilityMode);
  }

  el.toggleGaze.checked = state.settings.gazeTrackingEnabled;
  el.toggleFloat.checked = state.settings.gentleFloatEnabled;
  el.toggleHoverJump.checked = state.settings.hoverJumpEnabled;
  el.toggleAutohidePill.checked = state.settings.autoHidePillWhenFar;
  el.toggleThrow.checked = state.settings.throwPhysicsEnabled;
  el.toggleEdgeStash.checked = state.settings.edgeStashEnabled;
  el.toggleSound.checked = state.settings.soundEffectsEnabled;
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

  el.waylandNote.classList.toggle('hidden', !state.capabilities.isWayland);
}

async function handleImport(pickDirectory) {
  showImportStatus(null, null);
  try {
    const imported = await invoke('import_custom_pet_dialog', { pickDirectory });
    if (!imported) return;
    spriteCache.invalidatePet(imported.id);
    const pets = await invoke('get_pets');
    if (Array.isArray(pets)) {
      reconcilePetCache(state.pets, pets);
      state.pets = pets;
    }
    state.settings.pureMiniMode = false;
    state.settings.selectedPetId = imported.id;
    saveSettings(true, ['pureMiniMode', 'selectedPetId']);
    renderHeader();
    renderPetGallery();
    invoke('trigger_transient_animation', { state: 'waving', durationMs: 1600 }).catch(() => {});
    showImportStatus(`成功导入「${imported.displayName}」(V${imported.spriteVersionNumber}) 并已切换！`, null);
  } catch (err) {
    showImportStatus(null, String(err || '导入失败'));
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
    saveSettings(false, ['mascotWidthPx']);
  });
  el.sliderWidth.addEventListener('change', () => {
    if (state.saveTimer !== null) saveSettings(true);
  });

  el.sliderOpacity.addEventListener('input', () => {
    state.settings.glassTintOpacity = Number(el.sliderOpacity.value);
    el.valueOpacity.textContent = `${Math.round(state.settings.glassTintOpacity * 100)}%`;
    saveSettings(false, ['glassTintOpacity']);
  });
  el.sliderOpacity.addEventListener('change', () => {
    if (state.saveTimer !== null) saveSettings(true);
  });

  for (const btn of el.visibilitySegmented.querySelectorAll('.seg-btn')) {
    btn.addEventListener('click', () => {
      state.settings.visibilityMode = btn.dataset.mode;
      renderControls();
      saveSettings(true, ['visibilityMode']);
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
      saveSettings(true, [key]);
    });
  }

  el.openDshBtn.addEventListener('click', () => {
    invoke('open_dsh', { conversationId: null }).catch(() => {});
  });

  for (const chip of document.querySelectorAll('[data-preview]')) {
    chip.addEventListener('click', () => {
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

  window.addEventListener('beforeunload', () => {
    if (state.saveTimer !== null) saveSettings(true);
    clearHoverTimers();
    spriteCache.clearPreviewCache();
  });
}

async function bindTauriEvents() {
  await listen('whale://settings-updated', (event) => {
    const incoming = normalizeSettings(event.payload);
    if (state.saveTimer !== null || state.dirtyFields.size > 0) {
      for (const key of state.dirtyFields) {
        incoming[key] = state.settings[key];
      }
    }
    state.settings = incoming;
    const selectionChanged =
      state.prevSelectedPetId !== state.settings.selectedPetId ||
      state.prevPureMiniMode !== state.settings.pureMiniMode;
    if (selectionChanged) {
      renderHeader();
      renderPetGallery();
    }
    renderControls(true);
  });

  await listen('whale://pets-updated', (event) => {
    if (Array.isArray(event.payload) && event.payload.length > 0) {
      const nextKey = petsKey(event.payload);
      reconcilePetCache(state.pets, event.payload);
      state.pets = event.payload;
      if (nextKey !== state.prevPetsKey) {
        renderHeader();
        renderPetGallery();
      }
    }
  });

  await listen('whale://bridge-state', (event) => {
    if (event.payload && typeof event.payload === 'object') {
      state.bridge = {
        connected: Boolean(event.payload.connected),
        clientConnected: Boolean(event.payload.clientConnected),
      };
      renderBridgeStatus();
    }
  });
}

async function bootstrap() {
  bindEvents();
  await bindTauriEvents();

  const data = await invoke('get_bootstrap_state').catch(() => null);
  if (data) {
    if (data.settings) state.settings = normalizeSettings(data.settings);
    if (Array.isArray(data.pets) && data.pets.length > 0) state.pets = data.pets;
    if (data.capabilities) state.capabilities = { ...state.capabilities, ...data.capabilities };
    if (data.shortcutLabel) state.shortcutLabel = data.shortcutLabel;
    if (Number.isFinite(data.bridgePort)) state.bridgePort = data.bridgePort;
    if (data.snapshot) {
      state.bridge = {
        connected: Boolean(data.snapshot.connected),
        clientConnected: Boolean(data.snapshot.clientConnected),
      };
    }
  }

  renderHeader();
  renderPetGallery();
  renderControls();
  renderBridgeStatus();
}

bootstrap();
