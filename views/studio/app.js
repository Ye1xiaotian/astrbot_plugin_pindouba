// 拼豆工作室 - canvas workspace + gallery, talking to the plugin Web API
// exclusively through the AstrBotPluginView bridge (sandboxed iframe: no
// direct dashboard auth, no direct fetches).

import { BEAD_COLORS } from "./palette.js";

const bridge = window.AstrBotPluginView;

const $ = (id) => document.getElementById(id);
const els = {
  topbar: $("topbar"),
  stage: $("stage"),
  tabs: $("tabs"),
  canvasActions: $("canvas-actions"),
  dropzone: $("dropzone"),
  btnUpload: $("btn-upload"),
  fileInput: $("file-input"),
  canvasArea: $("canvas-area"),
  canvasScroll: $("canvas-scroll"), // viewport (HUD positioning context)
  canvasScroller: $("canvas-scroller"), // the element that actually scrolls
  canvasToolbar: $("canvas-toolbar"),
  canvasStage: $("canvas-stage"),
  gridCanvas: $("grid-canvas"),
  fxCanvas: $("fx-canvas"),
  sourceImg: $("source-img"),
  previewImg: $("preview-img"),
  pickerLoupe: $("picker-loupe"),
  loupeDot: $("loupe-dot"),
  loupeCode: $("loupe-code"),
  zoomBar: $("zoom-bar"),
  zoomVal: $("zoom-val"),
  pMode: $("p-mode"),
  pWidth: $("p-width"),
  pWidthVal: $("p-width-val"),
  pPalette: $("p-palette"),
  pDither: $("p-dither"),
  renderState: $("render-state"),
  beadPanel: $("bead-panel"),
  currentDot: $("current-dot"),
  currentLabel: $("current-label"),
  recSection: $("rec-section"),
  recSwatches: $("rec-swatches"),
  swatches: $("swatches"),
  beadSearch: $("bead-search"),
  freeColor: $("free-color"),
  materials: $("materials"),
  galleryGrid: $("gallery-grid"),
  galleryCount: $("gallery-count"),
  galleryEmpty: $("gallery-empty"),
  detailModal: $("detail-modal"),
  detailArt: $("detail-art"),
  detailChart: $("detail-chart"),
  detailMeta: $("detail-meta"),
  detailReedit: $("detail-reedit"),
  detailDownload: $("detail-download"),
  detailDelete: $("detail-delete"),
  detailClose: $("detail-close"),
  confirmModal: $("confirm-modal"),
  confirmOk: $("confirm-ok"),
  confirmCancel: $("confirm-cancel"),
  toast: $("toast"),
  toastText: $("toast-text"),
};

const REDUCE_MOTION = matchMedia("(prefers-reduced-motion: reduce)");
const EASE_SNAPPY = "cubic-bezier(0.22, 1, 0.36, 1)";
const ZOOM_MIN = 3;
const ZOOM_MAX = 40;

// palette.js: [["A1", [r, g, b]], ...]
const BEAD_RGB_BY_CODE = new Map(BEAD_COLORS.map(([code, rgb]) => [rgb.join(","), code]));
const BEAD_RGB = new Map(BEAD_COLORS);
const state = {
  view: "canvas",
  fileId: null,
  mode: "bead",
  grid: null, // { w, h, cells: [[r,g,b],...], original: same } - editable bead grid
  zoom: null, // px per cell; null = fit
  px: 0, // cell size of the last drawGrid()
  tool: "brush",
  color: [84, 113, 143],
  selectedCode: null, // MARD code of the selected bead (both swatch lists)
  undoStack: [],
  dirty: false,
  rendering: false,
  previewB64: null, // last render result (non-editable display + download)
  itemMeta: null, // current render's server response (kind/width/height)
  sourceUrl: null, // object URL of the uploaded file (原图对照)
  canvasMode: "art", // "art" = rendered result, "source" = original image
  preQuant: null, // grid snapshot taken right before an in-place quantize
};

await bridge.ready();

/* ---------- small helpers ---------- */

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const rgbCss = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;
const rgbHex = (c) => `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;

function isTypingTarget(target) {
  const tag = target?.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable;
}

function anyModalOpen() {
  return els.confirmModal.dataset.open === "true" || els.detailModal.dataset.open === "true";
}

let toastTimer = 0;
function toast(text, tone = "info") {
  const wasOpen = els.toast.dataset.open === "true";
  els.toastText.textContent = text;
  els.toast.dataset.tone = tone;
  els.toast.dataset.open = "true";
  if (wasOpen && !REDUCE_MOTION.matches) {
    // Repeated toasts pulse in place instead of re-entering.
    els.toast.animate(
      [
        { transform: "translate(-50%, 0) scale(1)" },
        { transform: "translate(-50%, -2px) scale(1.04)", offset: 0.4 },
        { transform: "translate(-50%, 0) scale(1)" },
      ],
      { duration: 220, easing: EASE_SNAPPY },
    );
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.dataset.open = "false";
  }, tone === "error" ? 3200 : 2200);
}

/* Modals: data-open drives the CSS transitions; everything behind the
   topmost open modal is made inert, and focus returns where it came from. */
const modalReturnFocus = new Map();

function syncModalInert() {
  const confirmOpen = els.confirmModal.dataset.open === "true";
  const detailOpen = els.detailModal.dataset.open === "true";
  const anyOpen = confirmOpen || detailOpen;
  els.topbar.inert = anyOpen;
  els.stage.inert = anyOpen;
  els.confirmModal.inert = !confirmOpen;
  els.detailModal.inert = !detailOpen || confirmOpen;
}

function setModalOpen(modalEl, open) {
  const wasOpen = modalEl.dataset.open === "true";
  if (open && !wasOpen) modalReturnFocus.set(modalEl, document.activeElement);
  modalEl.dataset.open = open ? "true" : "false";
  syncModalInert();
  if (open && !wasOpen) {
    const target = modalEl === els.confirmModal ? els.confirmCancel : els.detailClose;
    requestAnimationFrame(() => target.focus({ preventScroll: true }));
  } else if (!open && wasOpen) {
    const prev = modalReturnFocus.get(modalEl);
    modalReturnFocus.delete(modalEl);
    if (prev?.isConnected && !prev.closest("[inert]")) prev.focus({ preventScroll: true });
  }
}

function setRenderingState(active) {
  state.rendering = active;
  els.renderState.hidden = !active;
  els.canvasStage.classList.toggle("is-rendering", active);
  els.canvasArea.classList.toggle("is-busy", active);
}

async function api(fn, ...args) {
  try {
    return await fn.call(bridge, ...args);
  } catch (e) {
    toast(e?.message || "请求失败", "error");
    throw e;
  }
}

function b64ToBlob(b64, type) {
  const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  return new Blob([bytes], { type });
}

/* In-page confirm: the sandboxed iframe has no allow-modals, so
   window.confirm() is silently blocked and always returns false. */
let confirmResolve = null;

function askConfirm(text) {
  return new Promise((resolve) => {
    confirmResolve = resolve;
    $("confirm-text").textContent = text;
    setModalOpen(els.confirmModal, true);
  });
}

function settleConfirm(result) {
  if (!confirmResolve) return;
  const resolve = confirmResolve;
  confirmResolve = null;
  setModalOpen(els.confirmModal, false);
  resolve(result);
}

els.confirmOk.addEventListener("click", () => settleConfirm(true));
els.confirmCancel.addEventListener("click", () => settleConfirm(false));
els.confirmModal.addEventListener("click", (e) => {
  if (e.target === els.confirmModal) settleConfirm(false);
});

async function confirmRerender() {
  return !state.dirty || (await askConfirm("重新渲染将丢弃当前的手动修改，继续？"));
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------- sliding pill (segmented controls) ---------- */

function bindSlidingPill(container, itemSelector) {
  const pill = document.createElement("span");
  pill.className = "pill-indicator is-snapping";
  pill.setAttribute("aria-hidden", "true");
  container.prepend(pill);
  let hasMeasured = false;

  const sync = (instant = false) => {
    const active = container.querySelector(`${itemSelector}.is-active:not([hidden])`);
    if (!active || active.offsetWidth === 0) {
      pill.style.opacity = "0";
      hasMeasured = false;
      return;
    }
    // First placement (or after being hidden) snaps instead of flying in.
    const snap = instant || !hasMeasured || REDUCE_MOTION.matches;
    if (snap) pill.classList.add("is-snapping");
    pill.style.opacity = "1";
    pill.style.width = `${active.offsetWidth}px`;
    pill.style.height = `${active.offsetHeight}px`;
    pill.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
    if (snap) {
      void pill.offsetWidth; // commit the snapped position before re-enabling transitions
      pill.classList.remove("is-snapping");
      hasMeasured = true;
    }
  };

  new ResizeObserver(() => sync(true)).observe(container);
  queueMicrotask(() => sync(true));
  return sync;
}

const syncTabsPill = bindSlidingPill(els.tabs, ".tab");
const syncCanvasModePill = bindSlidingPill(els.canvasToolbar, ".seg-btn");
const syncBeadToolsPill = bindSlidingPill(els.beadPanel.querySelector(".tools"), ".tool");

/* ---------- view switching (stacked crossfade) ---------- */

const views = { canvas: $("view-canvas"), gallery: $("view-gallery") };

function switchView(name) {
  state.view = name;
  for (const [key, el] of Object.entries(views)) {
    const active = key === name;
    el.classList.toggle("is-active", active);
    el.inert = !active;
  }
  for (const tab of els.tabs.querySelectorAll(".tab")) {
    const active = tab.dataset.view === name;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-current", active ? "page" : "false");
  }
  syncTabsPill();
  if (name !== "canvas") endSpacePeek();
  els.canvasActions.hidden = name !== "canvas" || !currentArtExists();
  if (name === "gallery") refreshGallery();
}

els.tabs.addEventListener("click", (e) => {
  const tab = e.target.closest(".tab");
  if (tab && tab.dataset.view !== state.view) switchView(tab.dataset.view);
});

function currentArtExists() {
  return Boolean(state.grid || state.previewB64);
}

/* ---------- upload & magnetic drag overlay ---------- */

els.btnUpload.addEventListener("click", () => els.fileInput.click());
$("btn-change").addEventListener("click", () => els.fileInput.click());
els.dropzone.addEventListener("click", (e) => {
  if (e.target === els.btnUpload || state.rendering) return;
  if (!state.grid && !state.previewB64) els.fileInput.click();
});
els.fileInput.addEventListener("change", () => {
  const file = els.fileInput.files[0];
  els.fileInput.value = "";
  if (file) uploadAndRender(file);
});

// dragenter/leave fire for every child crossed: count depth so the overlay
// doesn't flicker, and only react to real file drags (not text/links).
let dragDepth = 0;
const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
const clearDragState = () => {
  dragDepth = 0;
  els.canvasArea.classList.remove("is-dragover");
};

els.canvasArea.addEventListener("dragenter", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth += 1;
  els.canvasArea.classList.add("is-dragover");
});
els.canvasArea.addEventListener("dragover", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.stopPropagation();
  e.dataTransfer.dropEffect = "copy";
});
els.canvasArea.addEventListener("dragleave", (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) els.canvasArea.classList.remove("is-dragover");
});
els.canvasArea.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.stopPropagation();
  clearDragState();
  const file = e.dataTransfer?.files?.[0];
  if (file) uploadAndRender(file);
});
// A file dropped anywhere else must not navigate the iframe away.
document.addEventListener("dragover", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "none";
});
document.addEventListener("drop", (e) => {
  if (hasFiles(e)) e.preventDefault();
  clearDragState();
});
window.addEventListener("blur", clearDragState);

async function uploadAndRender(file) {
  if (state.rendering) {
    toast("正在渲染中，请稍候再换图");
    return;
  }
  if (state.dirty && !(await askConfirm("上传新图将丢弃当前的手动修改，继续？"))) {
    return;
  }
  setRenderingState(true);
  try {
    const { file_id } = await api(bridge.upload, "upload", file);
    state.fileId = file_id;
    if (state.sourceUrl) URL.revokeObjectURL(state.sourceUrl);
    state.sourceUrl = URL.createObjectURL(file);
  } catch {
    return; // toast already shown by api()
  } finally {
    // Reset BEFORE calling renderCurrent: its re-entry guard would
    // otherwise see rendering=true and silently skip the first render.
    setRenderingState(false);
  }
  await renderCurrent();
  // A new source image is a hard boundary: no undoing across it.
  state.undoStack = [];
  state.preQuant = null;
}

/* ---------- parameter panel ---------- */

els.pMode.addEventListener("change", async () => {
  const nextMode = els.pMode.value;
  if (nextMode === state.mode) return;
  if (!state.fileId) {
    if (state.grid) {
      els.pMode.value = state.mode;
      syncParamUi();
      toast("当前作品无原图，切换画法请先重新上传图片");
      return;
    }
    state.mode = nextMode;
    syncParamUi();
    return;
  }
  if (!(await confirmRerender())) {
    els.pMode.value = state.mode;
    syncParamUi();
    return;
  }
  state.mode = nextMode;
  syncParamUi();
  renderCurrent();
});
els.pWidth.addEventListener("input", () => {
  els.pWidthVal.textContent = els.pWidth.value;
});
let widthTimer = 0;
els.pWidth.addEventListener("change", () => {
  clearTimeout(widthTimer);
  widthTimer = setTimeout(async () => {
    if (state.mode === "eva") return;
    if (!state.fileId) {
      if (state.grid) {
        els.pWidth.value = String(state.grid.w);
        els.pWidthVal.textContent = els.pWidth.value;
        toast("当前作品无原图，调整列数请先重新上传图片");
      }
      return;
    }
    if (!(await confirmRerender())) {
      if (state.grid) {
        els.pWidth.value = String(state.grid.w);
        els.pWidthVal.textContent = els.pWidth.value;
      }
      return;
    }
    renderCurrent();
  }, 350);
});
els.pPalette.addEventListener("change", () => onPaletteToggle(els.pPalette));
els.pDither.addEventListener("change", () => onPaletteToggle(els.pDither));

function syncParamUi() {
  const eva = state.mode === "eva";
  const bead = state.mode === "bead";
  els.pWidth.disabled = eva;
  els.pPalette.disabled = eva; // quantize toggles have no effect on eva
  els.pDither.disabled = !bead || !els.pPalette.checked;
  $("btn-chart").hidden = !bead || !state.grid;
}

// Palette/dither toggles: with a source image they re-render; a re-edited
// gallery grid (no source) quantizes the grid itself in place - reversibly.
async function onPaletteToggle(checkbox) {
  if (state.fileId) {
    if (!(await confirmRerender())) {
      checkbox.checked = !checkbox.checked; // keep the control in sync
      syncParamUi();
      return;
    }
    renderCurrent();
  } else if (state.grid) {
    applyGridQuantize();
  }
}

function snapshotOf(grid) {
  return {
    w: grid.w,
    h: grid.h,
    cells: grid.cells.map((c) => c.slice()),
    original: grid.original.map((c) => c.slice()),
  };
}

function pushGridTransition(prev, nextGrid) {
  // Same-dimension grids: record every differing cell as one undo patch.
  // Returns the change list (empty when nothing differed).
  const changes = [];
  for (let i = 0; i < prev.cells.length; i += 1) {
    const a = prev.cells[i];
    const b = nextGrid.cells[i];
    if (a[0] !== b[0] || a[1] !== b[1] || a[2] !== b[2]) {
      changes.push({ i, from: a.slice(), to: b.slice() });
    }
  }
  if (changes.length) state.undoStack.push({ changes });
  return changes;
}

const UNDO_SNAPSHOT_LIMIT = 12;
/** Render-level changes push whole-grid snapshots; this caps their memory
 * by dropping the oldest entries up to (and including) the oldest snapshot,
 * so patch entries never outlive the generation their snapshot guards. */
function trimUndoSnapshots() {
  let snapshots = state.undoStack.filter((e) => e.snapshot).length;
  while (snapshots > UNDO_SNAPSHOT_LIMIT) {
    const idx = state.undoStack.findIndex((e) => e.snapshot);
    state.undoStack.splice(0, idx + 1);
    snapshots -= 1;
  }
}

function pushUndoSnapshot() {
  // Remember the pre-render grid so param toggles (quantize/dither/width)
  // are undoable even though they replace the whole grid. Bookkeeping must
  // never be the reason a render result gets dropped.
  if (!state.grid) return;
  try {
    state.undoStack.push({
      snapshot: {
        grid: snapshotOf(state.grid),
        previewB64: state.previewB64,
        itemMeta: state.itemMeta,
        mode: "bead",
      },
    });
    trimUndoSnapshots();
  } catch (e) {
    console.warn("[pindouba] undo snapshot failed", e);
  }
}

async function applyGridQuantize() {
  if (!els.pPalette.checked) {
    restorePreQuant();
    return;
  }
  const grid = state.grid;
  if (!grid) return;
  // Dither needs quantization ERROR to be visible: quantizing an
  // already-exact grid diffuses nothing. Re-quantize from the pre-quantize
  // snapshot when one exists, so the dither toggle flips live between the
  // clean and the dithered quantization of the same truecolor source.
  const source =
    state.preQuant && state.preQuant.w === grid.w && state.preQuant.h === grid.h
      ? state.preQuant
      : grid;
  try {
    const resp = await api(bridge.apiPost, "paint", {
      width: source.w,
      height: source.h,
      cells: source.cells,
      quantize: true,
      dither: els.pDither.checked,
    });
    if (!resp.grid_b64) return;
    const next = await gridFromB64(resp.grid_b64);
    if (!state.preQuant) state.preQuant = snapshotOf(source);
    const changes = pushGridTransition(grid, next);
    state.grid = next; // eraser baseline becomes the quantized grid
    state.dirty = true;
    drawGrid();
    flashDiffCells(changes);
    updateMaterials();
    toast(
      changes.length
        ? "已按 MARD 色板量化当前作品（取消勾选可还原）"
        : "网格已是色板色，无变化",
    );
  } catch {
    /* toast already shown by api() */
  }
}

function restorePreQuant() {
  const snap = state.preQuant;
  if (!snap || !state.grid || snap.w !== state.grid.w || snap.h !== state.grid.h) {
    state.preQuant = null;
    toast("没有可还原的量化前状态");
    return;
  }
  const restored = {
    w: snap.w,
    h: snap.h,
    cells: snap.cells.map((c) => c.slice()),
    original: snap.original.map((c) => c.slice()),
  };
  const changes = pushGridTransition(state.grid, restored); // Ctrl+Z re-applies the quantize
  state.grid = restored;
  state.preQuant = null;
  state.dirty = true;
  drawGrid();
  flashDiffCells(changes);
  updateMaterials();
  toast("已还原到量化前（Ctrl+Z 可回到量化后）");
}

/* ---------- render flow ---------- */

let renderQueued = false;

async function renderCurrent() {
  if (state.rendering) {
    // A render is in flight; re-run with the latest checkbox state after
    // it settles instead of silently dropping this toggle.
    renderQueued = true;
    return;
  }
  if (!state.fileId) return;
  setRenderingState(true);
  try {
    const resp = await api(bridge.apiPost, "render", {
      file_id: state.fileId,
      mode: state.mode,
      width: Number(els.pWidth.value),
      palette: els.pPalette.checked,
      dither: els.pDither.checked,
      chart: false, // chart is generated on demand via 生成图纸
    });
    pushUndoSnapshot(); // re-render toggles stay undoable (see undo())
    state.previewB64 = resp.preview_b64;
    state.itemMeta = resp;
    state.dirty = false;
    state.preQuant = null; // a fresh render has no quantize history
    if (resp.kind === "bead" && resp.grid_b64) {
      state.grid = await gridFromB64(resp.grid_b64);
      showGridEditor(true);
    } else {
      state.grid = null;
      showPreview(resp.preview_b64);
    }
    syncParamUi();
    updateMaterials();
    els.canvasActions.hidden = state.view !== "canvas";
  } catch {
    if (state.grid && state.mode !== "bead") {
      state.mode = "bead";
      els.pMode.value = "bead";
      syncParamUi();
    }
    /* toast already shown by api() */
  } finally {
    setRenderingState(false);
    if (renderQueued) {
      renderQueued = false;
      renderCurrent();
    }
  }
}

function showPreview(b64) {
  els.previewImg.src = `data:image/png;base64,${b64}`;
  els.dropzone.hidden = true;
  els.canvasScroll.hidden = false;
  els.beadPanel.hidden = true;
  state.canvasMode = "art";
  refreshCanvasLayers();
  if (!REDUCE_MOTION.matches) {
    els.previewImg
      .decode()
      .catch(() => {})
      .then(() => {
        els.previewImg.animate(
          [
            { opacity: 0, transform: "scale(0.985)", filter: "blur(6px)" },
            { opacity: 1, transform: "none", filter: "none" },
          ],
          { duration: 360, easing: EASE_SNAPPY },
        );
      });
  }
}

function showGridEditor(withReveal = false) {
  els.dropzone.hidden = true;
  els.canvasScroll.hidden = false;
  els.beadPanel.hidden = false;
  state.canvasMode = "art";
  state.zoom = null;
  els.zoomVal.textContent = "适应";
  refreshCanvasLayers();
  drawGrid();
  syncBeadToolsPill(true);
  if (withReveal) triggerCascadeReveal();
}

/* ---------- 成品 / 原图 toggle + Spacebar peek ---------- */

function refreshCanvasLayers() {
  const showSource = Boolean(state.canvasMode === "source" && state.sourceUrl);
  const hasGrid = Boolean(state.grid);

  els.canvasStage.classList.toggle("is-preview-mode", !hasGrid);
  els.gridCanvas.hidden = !hasGrid;
  els.fxCanvas.hidden = !hasGrid || showSource;
  els.previewImg.hidden = hasGrid || !state.previewB64;

  // The source overlay stays mounted so the clip-path wipe can animate.
  els.sourceImg.hidden = !state.sourceUrl;
  if (state.sourceUrl && els.sourceImg.src !== state.sourceUrl) {
    els.sourceImg.src = state.sourceUrl;
  }
  els.sourceImg.classList.toggle("is-visible", showSource);

  els.zoomBar.hidden = showSource || !hasGrid;
  $("mode-source").hidden = !state.sourceUrl;
  $("mode-art").classList.toggle("is-active", !showSource);
  $("mode-source").classList.toggle("is-active", showSource);
  if (showSource) {
    els.pickerLoupe.classList.remove("is-visible");
  } else {
    ensureFxLoop();
  }
  syncCanvasModePill();
}

$("mode-art").addEventListener("click", () => {
  state.canvasMode = "art";
  refreshCanvasLayers();
});
$("mode-source").addEventListener("click", () => {
  state.canvasMode = "source";
  refreshCanvasLayers();
});

let spacePeeking = false;
function endSpacePeek() {
  if (!spacePeeking) return;
  spacePeeking = false;
  state.canvasMode = "art";
  refreshCanvasLayers();
}

/* ---------- grid <-> pixels ---------- */

async function gridFromB64(b64) {
  const bmp = await createImageBitmap(b64ToBlob(b64, "image/png"));
  const w = bmp.width;
  const h = bmp.height;
  const cv = document.createElement("canvas");
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  const data = ctx.getImageData(0, 0, w, h).data;
  const cells = new Array(w * h);
  for (let i = 0; i < cells.length; i += 1) {
    cells[i] = [data[i * 4], data[i * 4 + 1], data[i * 4 + 2]];
  }
  bmp.close?.();
  return { w, h, cells, original: cells.map((c) => c.slice()) };
}

function gridToB64(grid) {
  // One pixel per cell - the same encoding the backend uses for re-editing.
  const cv = document.createElement("canvas");
  cv.width = grid.w;
  cv.height = grid.h;
  const ctx = cv.getContext("2d");
  const img = ctx.createImageData(grid.w, grid.h);
  grid.cells.forEach((c, i) => {
    img.data[i * 4] = c[0];
    img.data[i * 4 + 1] = c[1];
    img.data[i * 4 + 2] = c[2];
    img.data[i * 4 + 3] = 255;
  });
  ctx.putImageData(img, 0, 0);
  return cv.toDataURL("image/png").split(",")[1];
}

/* ---------- overlay tactile fx (#fx-canvas) ----------
   All motion on the grid lives on one transparent canvas: never a DOM node
   per cell. The rAF loop only runs while something is animating. */

const GRID_CONTEXT = els.gridCanvas.getContext("2d");
const FX_CTX = els.fxCanvas.getContext("2d");
const MAX_ACTIVE_POPS = 80;
const fx = {
  hoverCell: -1,
  pops: [], // { r, c, rgb, t0, dur, kind: "pop" | "flash" }
  cascade: null, // { t0, dur }
  raf: 0,
};

// Theme colors for canvas drawing come from the CSS variables, so the
// overlay follows the host's light/dark theme.
const colorProbe = document.createElement("canvas").getContext("2d");
function cssColorToRgb(value, fallback) {
  colorProbe.fillStyle = fallback;
  colorProbe.fillStyle = (value || "").trim() || fallback;
  const v = colorProbe.fillStyle;
  if (v.startsWith("#")) {
    return [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16));
  }
  const m = v.match(/[\d.]+/g);
  return m ? m.slice(0, 3).map(Number) : [0, 0, 0];
}
function themeColors() {
  const cs = getComputedStyle(els.canvasArea);
  return {
    panel: cssColorToRgb(cs.getPropertyValue("--panel"), "#fafbfd"),
    accent: cssColorToRgb(cs.getPropertyValue("--accent"), "#54718f"),
    danger: cssColorToRgb(cs.getPropertyValue("--danger"), "#d64545"),
  };
}

function syncFxSize() {
  if (els.fxCanvas.width !== els.gridCanvas.width) els.fxCanvas.width = els.gridCanvas.width;
  if (els.fxCanvas.height !== els.gridCanvas.height) els.fxCanvas.height = els.gridCanvas.height;
}

function triggerCellFx(i, rgb, kind = "pop") {
  if (REDUCE_MOTION.matches || !state.grid) return;
  fx.pops.push({
    r: Math.floor(i / state.grid.w),
    c: i % state.grid.w,
    rgb,
    t0: performance.now(),
    dur: kind === "pop" ? 220 : 300,
    kind,
  });
  if (fx.pops.length > MAX_ACTIVE_POPS) fx.pops.shift();
  ensureFxLoop();
}

function flashDiffCells(changes) {
  if (!changes?.length || REDUCE_MOTION.matches || !state.grid) return;
  const maxShow = 60; // large diffs are sampled evenly
  const step = Math.max(1, Math.ceil(changes.length / maxShow));
  for (let idx = 0; idx < changes.length; idx += step) {
    const ch = changes[idx];
    triggerCellFx(ch.i, ch.to || ch.from, "flash");
  }
}

function triggerCascadeReveal() {
  if (REDUCE_MOTION.matches || !state.grid) return;
  fx.cascade = { t0: performance.now(), dur: 420 };
  ensureFxLoop();
}

function ensureFxLoop() {
  if (!fx.raf) fx.raf = requestAnimationFrame(renderFxFrame);
}

function renderFxFrame(now) {
  fx.raf = 0;
  const W = els.fxCanvas.width;
  const H = els.fxCanvas.height;
  FX_CTX.clearRect(0, 0, W, H);
  const grid = state.grid;
  if (!grid || els.fxCanvas.hidden) return;
  const px = state.px || cellSize();
  const theme = themeColors();
  let alive = false;

  // Diagonal assembly sweep: a panel-colored veil recedes from the top-left
  // corner with a soft bright leading edge, as if beads were snapped in.
  if (fx.cascade) {
    const p = (now - fx.cascade.t0) / fx.cascade.dur;
    if (p < 1) {
      alive = true;
      const eased = 1 - Math.pow(1 - p, 3);
      const band = Math.max(48, (W + H) * 0.18);
      const wave = (W + H + band) * eased;
      const a = (wave - band) / 2;
      const b = wave / 2;
      const grad = FX_CTX.createLinearGradient(a, a, b, b);
      const [pr, pg, pb] = theme.panel;
      grad.addColorStop(0, "rgba(255,255,255,0)");
      grad.addColorStop(0.55, "rgba(255,255,255,0.32)");
      grad.addColorStop(1, `rgba(${pr},${pg},${pb},0.9)`);
      FX_CTX.fillStyle = grad;
      FX_CTX.fillRect(0, 0, W, H);
    } else {
      fx.cascade = null;
    }
  }

  const [ar, ag, ab] = theme.accent;
  fx.pops = fx.pops.filter((item) => {
    const t = (now - item.t0) / item.dur;
    if (t >= 1) return false;
    alive = true;
    const x = item.c * px;
    const y = item.r * px;
    if (item.kind === "pop") {
      // Damped spring: the bead bulges, overshoots, then seats on the peg.
      const scale = 1 + 0.6 * Math.exp(-5 * t) * Math.sin(t * Math.PI * 1.6);
      const size = px * scale;
      const off = (px - size) / 2;
      if (px >= 8) {
        FX_CTX.shadowColor = `rgba(0,0,0,${0.28 * (1 - t)})`;
        FX_CTX.shadowBlur = px * 0.45;
        FX_CTX.shadowOffsetY = px * 0.08;
      }
      FX_CTX.fillStyle = rgbCss(item.rgb);
      FX_CTX.fillRect(x + off, y + off, size, size);
      FX_CTX.shadowColor = "transparent";
      FX_CTX.shadowBlur = 0;
      FX_CTX.shadowOffsetY = 0;
      FX_CTX.strokeStyle = `rgba(255,255,255,${(1 - t) * 0.78})`;
      FX_CTX.lineWidth = 1.5;
      FX_CTX.strokeRect(x + off + 0.75, y + off + 0.75, size - 1.5, size - 1.5);
    } else {
      // Soft pulse marking cells changed by undo / quantize.
      const grow = px * 0.35 * t;
      FX_CTX.strokeStyle = `rgba(${ar},${ag},${ab},${(1 - t) * 0.95})`;
      FX_CTX.lineWidth = Math.max(1.5, px * 0.16);
      FX_CTX.strokeRect(x + 1 - grow, y + 1 - grow, px - 2 + grow * 2, px - 2 + grow * 2);
    }
    return true;
  });

  // Ghost bead crosshair: previews the brush color / eraser's original color.
  // Functional aid, so it stays on under reduced motion.
  if (fx.hoverCell >= 0 && fx.hoverCell < grid.cells.length && !stroke) {
    const r = Math.floor(fx.hoverCell / grid.w);
    const c = fx.hoverCell % grid.w;
    const x = c * px;
    const y = r * px;
    if (state.tool === "brush") {
      FX_CTX.fillStyle = `rgba(${state.color[0]},${state.color[1]},${state.color[2]},0.7)`;
      FX_CTX.fillRect(x + 1, y + 1, px - 2, px - 2);
    } else if (state.tool === "eraser") {
      const orig = grid.original[fx.hoverCell];
      FX_CTX.fillStyle = `rgba(${orig[0]},${orig[1]},${orig[2]},0.6)`;
      FX_CTX.fillRect(x + 1, y + 1, px - 2, px - 2);
    }
    FX_CTX.lineWidth = 1.5;
    FX_CTX.strokeStyle = "rgba(0,0,0,0.35)";
    FX_CTX.strokeRect(x - 0.25, y - 0.25, px + 0.5, px + 0.5);
    FX_CTX.strokeStyle = state.tool === "eraser" ? rgbCss(theme.danger) : "#ffffff";
    FX_CTX.strokeRect(x + 0.75, y + 0.75, px - 1.5, px - 1.5);
  }

  if (alive) ensureFxLoop();
}

/* ---------- grid drawing & zoom ---------- */

function cellSize() {
  if (state.zoom) return state.zoom;
  const pad = 32;
  const availW = els.canvasScroller.clientWidth - pad;
  const availH = els.canvasScroller.clientHeight - pad;
  if (availW <= 0 || availH <= 0) return 12; // layout not ready; avoid the 3px floor
  return Math.max(ZOOM_MIN, Math.min(24, Math.floor(Math.min(availW / state.grid.w, availH / state.grid.h))));
}

function drawGrid() {
  const grid = state.grid;
  if (!grid) return;
  const px = cellSize();
  state.px = px;
  els.gridCanvas.width = grid.w * px;
  els.gridCanvas.height = grid.h * px;
  const ctx = GRID_CONTEXT;
  for (let r = 0; r < grid.h; r += 1) {
    for (let c = 0; c < grid.w; c += 1) {
      drawCell(ctx, r, c, px, false);
    }
  }
  if (px >= 8) {
    // Subtle grid lines make single-cell aiming possible at high zoom.
    ctx.strokeStyle = "rgba(128,128,128,0.25)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let c = 0; c <= grid.w; c += 1) {
      ctx.moveTo(c * px + 0.5, 0);
      ctx.lineTo(c * px + 0.5, grid.h * px);
    }
    for (let r = 0; r <= grid.h; r += 1) {
      ctx.moveTo(0, r * px + 0.5);
      ctx.lineTo(grid.w * px, r * px + 0.5);
    }
    ctx.stroke();
  }
  syncFxSize();
  ensureFxLoop();
}

function drawCell(ctx, r, c, px, withLines = true) {
  const [cr, cg, cb] = state.grid.cells[r * state.grid.w + c];
  ctx.fillStyle = `rgb(${cr},${cg},${cb})`;
  ctx.fillRect(c * px, r * px, px, px);
  if (withLines && px >= 8) {
    // Redraw this cell's grid lines so painting doesn't erase them.
    ctx.strokeStyle = "rgba(128,128,128,0.25)";
    ctx.lineWidth = 1;
    ctx.strokeRect(c * px + 0.5, r * px + 0.5, px, px);
  }
}

// Keep the fitted size in sync when the host resizes the iframe.
let fitRaf = 0;
new ResizeObserver(() => {
  if (!state.grid || state.zoom || fitRaf) return;
  fitRaf = requestAnimationFrame(() => {
    fitRaf = 0;
    if (state.grid && !state.zoom && els.canvasScroller.clientWidth > 0 && cellSize() !== state.px) {
      drawGrid();
    }
  });
}).observe(els.canvasScroller);

function pulseZoomVal() {
  if (REDUCE_MOTION.matches) return;
  els.zoomVal.animate(
    [
      { transform: "scale(1)" },
      { transform: "scale(1.16)", offset: 0.4 },
      { transform: "scale(1)" },
    ],
    { duration: 200, easing: EASE_SNAPPY },
  );
}

/** Set zoom (null = fit), keeping the point under `anchor` (a pointer event
 * or null for the viewport center) fixed on screen. */
function setZoom(next, anchor = null) {
  if (!state.grid) return;
  const target = next == null ? null : clamp(Math.round(next), ZOOM_MIN, ZOOM_MAX);
  const sc = els.canvasScroller;
  const before = els.gridCanvas.getBoundingClientRect();
  const scRect = sc.getBoundingClientRect();
  const ax = anchor ? anchor.clientX : scRect.left + sc.clientWidth / 2;
  const ay = anchor ? anchor.clientY : scRect.top + sc.clientHeight / 2;
  const fxr = before.width ? clamp((ax - before.left) / before.width, 0, 1) : 0.5;
  const fyr = before.height ? clamp((ay - before.top) / before.height, 0, 1) : 0.5;

  state.zoom = target;
  els.zoomVal.textContent = target ? `${target}px` : "适应";
  drawGrid();

  const after = els.gridCanvas.getBoundingClientRect();
  sc.scrollLeft += after.left + fxr * after.width - ax;
  sc.scrollTop += after.top + fyr * after.height - ay;
}

$("zoom-in").addEventListener("click", () => {
  if (!state.grid) return;
  setZoom((state.zoom || cellSize()) + 4);
  pulseZoomVal();
});
$("zoom-out").addEventListener("click", () => {
  if (!state.grid) return;
  setZoom((state.zoom || cellSize()) - 4);
  pulseZoomVal();
});
els.zoomVal.addEventListener("click", () => {
  if (!state.grid) return;
  setZoom(null);
  pulseZoomVal();
});

// Ctrl/Cmd + wheel (and trackpad pinch) zoom around the cursor. A float
// accumulator turns many tiny pinch deltas into smooth integer steps.
let wheelZoomF = null;
els.canvasScroller.addEventListener(
  "wheel",
  (e) => {
    if (!state.grid || !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const base = state.zoom || cellSize();
    if (wheelZoomF == null || Math.round(wheelZoomF) !== base) wheelZoomF = base;
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    wheelZoomF = clamp(wheelZoomF * Math.exp(-dy * 0.0025), ZOOM_MIN, ZOOM_MAX);
    const next = Math.round(wheelZoomF);
    if (next !== base) setZoom(next, e);
  },
  { passive: false },
);

/* ---------- editing ---------- */

let stroke = null; // { changes: [{ i, from, to }], last: cell index }

els.gridCanvas.addEventListener("pointerdown", (e) => {
  if (!state.grid || e.button !== 0) return;
  const i = eventCell(e);
  if (i < 0) return;
  if (state.tool === "picker") {
    pickColor(state.grid.cells[i]);
    els.pickerLoupe.classList.remove("is-visible");
    return; // a pick never turns into a brush stroke
  }
  els.gridCanvas.setPointerCapture(e.pointerId);
  stroke = { changes: [], last: -1 };
  paintTo(i);
  ensureFxLoop();
});
els.gridCanvas.addEventListener("pointermove", (e) => {
  const i = eventCell(e);
  if (i !== fx.hoverCell) {
    fx.hoverCell = i;
    ensureFxLoop();
  }
  updatePickerLoupe(e, i);
  if (stroke) {
    // Coalesced events keep fast strokes dense; paintTo() fills gaps anyway.
    const events = e.getCoalescedEvents?.() || [e];
    for (const ev of events) {
      const ci = eventCell(ev);
      if (ci >= 0) paintTo(ci);
      else stroke.last = -1;
    }
  }
});
els.gridCanvas.addEventListener("pointerleave", () => {
  fx.hoverCell = -1;
  els.pickerLoupe.classList.remove("is-visible");
  ensureFxLoop();
});
els.gridCanvas.addEventListener("pointerup", () => commitStroke());
els.gridCanvas.addEventListener("pointercancel", () => commitStroke());

function updatePickerLoupe(e, cellIndex) {
  if (state.tool !== "picker" || cellIndex < 0 || !state.grid || state.canvasMode === "source") {
    els.pickerLoupe.classList.remove("is-visible");
    return;
  }
  const rgb = state.grid.cells[cellIndex];
  const code = BEAD_RGB_BY_CODE.get(rgb.join(",")) || `≈${nearestBeadCode(rgb)}`;
  // Viewport space: the loupe lives outside the scroller, so no scroll math.
  const vp = els.canvasScroll.getBoundingClientRect();
  const lw = els.pickerLoupe.offsetWidth || 90;
  const lh = els.pickerLoupe.offsetHeight || 28;
  let x = e.clientX - vp.left + 16;
  let y = e.clientY - vp.top - lh - 10;
  if (x + lw > vp.width - 8) x = e.clientX - vp.left - lw - 16; // flip left near the edge
  if (y < 8) y = e.clientY - vp.top + 18; // flip below near the top
  els.loupeDot.style.background = rgbCss(rgb);
  els.loupeCode.textContent = code;
  els.pickerLoupe.style.transform = `translate3d(${Math.round(clamp(x, 8, vp.width - lw - 8))}px, ${Math.round(clamp(y, 8, vp.height - lh - 8))}px, 0)`;
  els.pickerLoupe.classList.add("is-visible");
}

function eventCell(e) {
  if (!state.grid) return -1;
  const px = state.px || cellSize();
  const rect = els.gridCanvas.getBoundingClientRect();
  const c = Math.floor((e.clientX - rect.left) / px);
  const r = Math.floor((e.clientY - rect.top) / px);
  if (c < 0 || r < 0 || c >= state.grid.w || r >= state.grid.h) return -1;
  return r * state.grid.w + c;
}

/** Paint from the stroke's last cell to `i` along a Bresenham line, so fast
 * drags leave a continuous trail instead of dotted gaps. */
function paintTo(i) {
  if (!stroke || !state.grid) return;
  const w = state.grid.w;
  if (stroke.last < 0 || stroke.last === i) {
    paintCell(i);
  } else {
    let x0 = stroke.last % w;
    let y0 = Math.floor(stroke.last / w);
    const x1 = i % w;
    const y1 = Math.floor(i / w);
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      paintCell(y0 * w + x0);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        x0 += sx;
      }
      if (e2 <= dx) {
        err += dx;
        y0 += sy;
      }
    }
  }
  stroke.last = i;
}

function paintCell(i) {
  const color = state.tool === "eraser" ? state.grid.original[i].slice() : state.color.slice();
  const current = state.grid.cells[i];
  if (current[0] === color[0] && current[1] === color[1] && current[2] === color[2]) return;
  stroke.changes.push({ i, from: current.slice(), to: color });
  state.grid.cells[i] = color;
  drawCell(GRID_CONTEXT, Math.floor(i / state.grid.w), i % state.grid.w, state.px || cellSize());
  triggerCellFx(i, color, "pop");
}

function commitStroke() {
  if (!stroke) return;
  if (stroke.changes.length) {
    state.undoStack.push({ changes: stroke.changes });
    state.dirty = true;
    updateMaterials();
  }
  stroke = null;
  ensureFxLoop(); // bring the ghost crosshair back
}

function undo() {
  const entry = state.undoStack.pop();
  if (!entry) {
    toast("没有可撤销的操作");
    return;
  }
  if (entry.snapshot) {
    // A render-level change (quantize/dither/width re-render): restore the
    // whole pre-render state, dimensions included.
    const snap = entry.snapshot;
    state.grid = {
      w: snap.grid.w,
      h: snap.grid.h,
      cells: snap.grid.cells.map((c) => c.slice()),
      original: snap.grid.original.map((c) => c.slice()),
    };
    state.previewB64 = snap.previewB64;
    state.itemMeta = snap.itemMeta;
    state.mode = snap.mode;
    els.pMode.value = snap.mode;
    if (snap.grid.w >= 16 && snap.grid.w <= 120) {
      els.pWidth.value = String(snap.grid.w);
      els.pWidthVal.textContent = String(snap.grid.w);
    }
    state.canvasMode = "art";
    state.dirty = true;
    state.preQuant = null;
    syncParamUi();
    showGridEditor(false);
    flashAll();
    updateMaterials();
    els.canvasActions.hidden = false;
    return;
  }
  const px = state.px || cellSize();
  const restored = entry.changes.slice().reverse();
  for (const { i, from } of restored) {
    state.grid.cells[i] = from.slice();
    drawCell(GRID_CONTEXT, Math.floor(i / state.grid.w), i % state.grid.w, px);
  }
  flashDiffCells(restored.map(({ i, from }) => ({ i, to: from })));
  updateMaterials();
}

function flashAll() {
  if (REDUCE_MOTION.matches || !state.grid) return;
  triggerCascadeReveal();
}

/* ---------- keyboard ---------- */

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (els.confirmModal.dataset.open === "true") {
      settleConfirm(false);
    } else if (els.detailModal.dataset.open === "true") {
      closeModalWithMorph();
    }
    return;
  }
  if (anyModalOpen() || state.view !== "canvas" || isTypingTarget(e.target)) return;

  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "z") {
    e.preventDefault();
    undo();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  if (e.code === "Space") {
    // Buttons keep their native Space activation.
    if (e.target?.closest?.("button, [role='button']")) return;
    if (!state.sourceUrl) return;
    e.preventDefault();
    if (!e.repeat && state.canvasMode === "art") {
      spacePeeking = true;
      state.canvasMode = "source";
      refreshCanvasLayers();
    }
    return;
  }

  if (!state.grid || e.repeat) return;
  const key = e.key.toLowerCase();
  const toolKeys = { b: "brush", e: "eraser", i: "picker" };
  if (toolKeys[key]) {
    state.tool = toolKeys[key];
    syncBeadToolsUi();
  } else if (key === "0") {
    setZoom(null);
    pulseZoomVal();
  } else if (key === "+" || key === "=") {
    setZoom((state.zoom || cellSize()) + 4);
    pulseZoomVal();
  } else if (key === "-" || key === "_") {
    setZoom((state.zoom || cellSize()) - 4);
    pulseZoomVal();
  }
});
document.addEventListener("keyup", (e) => {
  if (e.code === "Space") endSpacePeek();
});
window.addEventListener("blur", endSpacePeek);

/* ---------- tools (scoped: never touches .canvas-toolbar) ---------- */

const beadToolButtons = Array.from(els.beadPanel.querySelectorAll("[data-tool]"));

function syncBeadToolsUi() {
  for (const btn of beadToolButtons) {
    if (btn.dataset.tool === "undo") continue;
    const active = btn.dataset.tool === state.tool;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", String(active));
  }
  if (state.tool !== "picker") {
    els.pickerLoupe.classList.remove("is-visible");
  }
  syncBeadToolsPill();
  ensureFxLoop();
}

for (const btn of beadToolButtons) {
  btn.addEventListener("click", () => {
    const tool = btn.dataset.tool;
    if (tool === "undo") {
      undo();
      return;
    }
    state.tool = tool;
    syncBeadToolsUi();
  });
}

function updateCurrentColor(animate = true) {
  els.currentDot.style.background = rgbCss(state.color);
  els.currentLabel.textContent = state.selectedCode
    ? `${state.selectedCode} · ${rgbHex(state.color)}`
    : `自由色 · ${rgbHex(state.color)}`;
  if (animate && !REDUCE_MOTION.matches) {
    els.currentDot.animate(
      [{ transform: "scale(0.7)" }, { transform: "scale(1.15)", offset: 0.55 }, { transform: "scale(1)" }],
      { duration: 320, easing: EASE_SNAPPY },
    );
  }
}

function clearBeadSelection() {
  for (const el of els.beadPanel.querySelectorAll(".bead.is-selected")) {
    el.classList.remove("is-selected");
  }
}

function pickColor(rgb) {
  const code = BEAD_RGB_BY_CODE.get(rgb.join(","));
  if (code) {
    selectBeadByCode(code, rgb, null);
    // Bring the picked bead into view in the full palette.
    els.swatches
      .querySelector(`.bead[data-code="${code}"]`)
      ?.scrollIntoView({ block: "nearest", behavior: REDUCE_MOTION.matches ? "auto" : "smooth" });
    toast(`已取色：${code}`);
    return;
  }
  els.freeColor.value = rgbHex(rgb);
  state.selectedCode = null;
  state.color = rgb.slice();
  state.tool = "brush";
  clearBeadSelection();
  syncBeadToolsUi();
  updateCurrentColor();
  toast("已取色（非色板色）");
}

/* ---------- bead palette panel ---------- */

function buildSwatches(filter = "") {
  const frag = document.createDocumentFragment();
  const query = filter.trim().toUpperCase();
  for (const [code, rgb] of BEAD_COLORS) {
    if (query && !code.includes(query)) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "bead";
    if (state.selectedCode === code) btn.classList.add("is-selected");
    btn.dataset.code = code;
    btn.title = code;
    btn.setAttribute("aria-label", code);
    btn.style.background = rgbCss(rgb);
    btn.addEventListener("click", () => selectBeadByCode(code, rgb, btn));
    frag.appendChild(btn);
  }
  els.swatches.replaceChildren(frag);
}

/** Single source of truth for bead selection: highlights the code in BOTH
 * the recommended row and the full palette. */
function selectBeadByCode(code, rgb, clickedEl = null) {
  state.selectedCode = code || null;
  state.color = rgb.slice();
  state.tool = "brush";
  syncBeadToolsUi();

  clearBeadSelection();
  const targets = code
    ? Array.from(els.beadPanel.querySelectorAll(`.bead[data-code="${code}"]`))
    : clickedEl
      ? [clickedEl]
      : [];
  for (const el of targets) {
    el.classList.add("is-selected");
  }
  updateCurrentColor();
  if (clickedEl && !REDUCE_MOTION.matches) {
    clickedEl.animate(
      [
        { transform: "scale(0.92)" },
        { transform: "scale(1.28) rotate(-6deg)", offset: 0.42 },
        { transform: "scale(1.14) rotate(3deg)", offset: 0.74 },
        { transform: "scale(1.18) rotate(0deg)" },
      ],
      { duration: 320, easing: EASE_SNAPPY },
    );
  }
}

els.beadSearch.addEventListener("input", () => buildSwatches(els.beadSearch.value));
els.freeColor.addEventListener("input", () => {
  const hex = els.freeColor.value.slice(1);
  state.selectedCode = null;
  state.color = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  clearBeadSelection();
  state.tool = "brush";
  syncBeadToolsUi();
  updateCurrentColor(false);
});

/* ---------- materials + recommended beads (client-side counting) ---------- */

const RECOMMEND_MAX = 24;

function nearestBeadCode(rgb) {
  // Client-side stand-in for the backend's CIEDE2000: weighted RGB distance
  // (green weighted most) is plenty for a "which beads do I need" hint.
  let best = null;
  let bestD = Infinity;
  for (const [code, ref] of BEAD_COLORS) {
    const dr = rgb[0] - ref[0];
    const dg = rgb[1] - ref[1];
    const db = rgb[2] - ref[2];
    const d = 4 * dr * dr + 16 * dg * dg + 9 * db * db;
    if (d < bestD) {
      bestD = d;
      best = code;
    }
  }
  return best;
}

function computeUsage(grid) {
  // Per-MARD-code bead counts over the grid. Palette-exact colors map
  // directly; off-palette colors fall back to the nearest code (so the
  // recommendation row works for truecolor renders too).
  const byCode = new Map();
  const nearestCache = new Map();
  let exact = true;
  for (const cell of grid.cells) {
    const key = cell.join(",");
    let code = BEAD_RGB_BY_CODE.get(key);
    if (code) {
      byCode.set(code, (byCode.get(code) || 0) + 1);
      continue;
    }
    exact = false;
    if (!nearestCache.has(key)) nearestCache.set(key, nearestBeadCode(cell));
    code = nearestCache.get(key);
    byCode.set(code, (byCode.get(code) || 0) + 1);
  }
  return { byCode, exact };
}

function renderRecommended(usage) {
  if (!state.grid || !usage.byCode.size) {
    els.recSection.hidden = true;
    return;
  }
  els.recSection.hidden = false;
  const sorted = [...usage.byCode.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const frag = document.createDocumentFragment();
  for (const [code, n] of sorted.slice(0, RECOMMEND_MAX)) {
    const rgb = BEAD_RGB.get(code);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "bead";
    if (state.selectedCode === code) btn.classList.add("is-selected");
    btn.dataset.code = code;
    btn.title = `${code} × ${n}`;
    btn.setAttribute("aria-label", `${code}，${n} 颗`);
    btn.style.background = rgbCss(rgb);
    const badge = document.createElement("span");
    badge.className = "n";
    badge.textContent = n > 999 ? "999+" : String(n);
    btn.appendChild(badge);
    btn.addEventListener("click", () => selectBeadByCode(code, rgb, btn));
    frag.appendChild(btn);
  }
  if (sorted.length > RECOMMEND_MAX) {
    const more = document.createElement("span");
    more.className = "rec-more";
    more.textContent = `+${sorted.length - RECOMMEND_MAX} 色`;
    frag.appendChild(more);
  }
  els.recSwatches.replaceChildren(frag);
}

function updateMaterials() {
  const grid = state.grid;
  const head = Object.assign(document.createElement("h3"), { textContent: "材料清单" });
  if (!grid) {
    els.recSection.hidden = true;
    els.materials.replaceChildren(
      head,
      Object.assign(document.createElement("p"), {
        className: "hint",
        textContent: "渲染或涂改后自动统计",
      }),
    );
    return;
  }
  const usage = computeUsage(grid);
  renderRecommended(usage);
  if (!usage.exact) {
    els.materials.replaceChildren(
      head,
      Object.assign(document.createElement("p"), {
        className: "hint",
        textContent: "含非色板色，无法生成材料清单与图纸；可开启 MARD 色板量化后重渲，或涂回色板色。",
      }),
    );
    return;
  }
  const total = grid.w * grid.h;
  const top = [...usage.byCode.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([code, n]) => `${code}×${n}`)
    .join("、");
  const lines = [
    `需要 ${usage.byCode.size} 种颜色，共 ${total.toLocaleString()} 颗`,
    `高耗色：${top}`,
  ];
  const pre = document.createElement("pre");
  pre.textContent = lines.join("\n");
  els.materials.replaceChildren(head, pre);
}

/* ---------- chart / download / save ---------- */

$("btn-chart").addEventListener("click", async () => {
  const grid = state.grid;
  if (!grid) return;
  try {
    const resp = await api(bridge.apiPost, "paint", {
      width: grid.w,
      height: grid.h,
      cells: grid.cells,
    });
    currentItem = null;
    openModalWithMorph(null, {
      artB64: resp.chart_b64 || resp.preview_b64,
      chartB64: null,
      meta: [
        resp.quantized ? "已按 MARD 色板量化" : "含非色板色，无法生成图纸",
        resp.materials || "",
      ]
        .filter(Boolean)
        .join("\n"),
      mode: "chart",
      downloadB64: resp.chart_b64 || resp.preview_b64,
      downloadName: `pindouba_chart_${Date.now()}.png`,
    });
  } catch {
    /* toast already shown */
  }
});

function exportBeadPng(grid) {
  // Client-side canonical export: same geometry as the chat painter
  // (12px pitch, 6px margin, near-black board).
  const pitch = 12;
  const pad = 6;
  const cv = document.createElement("canvas");
  cv.width = grid.w * pitch + pad * 2;
  cv.height = grid.h * pitch + pad * 2;
  const ctx = cv.getContext("2d");
  ctx.fillStyle = "rgb(18,18,18)";
  ctx.fillRect(0, 0, cv.width, cv.height);
  grid.cells.forEach((c, i) => {
    ctx.fillStyle = `rgb(${c[0]},${c[1]},${c[2]})`;
    ctx.fillRect(
      pad + (i % grid.w) * pitch,
      pad + Math.floor(i / grid.w) * pitch,
      pitch,
      pitch,
    );
  });
  return cv.toDataURL("image/png").split(",")[1];
}

$("btn-download").addEventListener("click", () => {
  const b64 = state.grid ? exportBeadPng(state.grid) : state.previewB64;
  if (!b64) return;
  downloadBlob(b64ToBlob(b64, "image/png"), `pindouba_${state.mode}_${Date.now()}.png`);
});

$("btn-save").addEventListener("click", async () => {
  const body = state.grid
    ? {
        preview_b64: exportBeadPng(state.grid),
        grid_b64: gridToB64(state.grid),
        meta: {
          mode: state.mode,
          width: state.grid.w,
          height: state.grid.h,
        },
      }
    : {
        preview_b64: state.previewB64,
        meta: { mode: state.mode, width: state.itemMeta?.width || 0, height: state.itemMeta?.height || 0 },
      };
  if (!body.preview_b64) return;
  try {
    await api(bridge.apiPost, "gallery/save", body);
    state.dirty = false;
    toast("已存入画廊");
  } catch {
    /* toast already shown */
  }
});

/* ---------- gallery & View Transitions hero morph ---------- */

function fmtDate(ts) {
  const d = new Date((ts || 0) * 1000);
  return Number.isFinite(ts) && ts > 0
    ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
    : "";
}

const MODE_NAMES = {
  bead: "拼豆",
  braille: "盲文点阵",
  shading: "灰阶",
  line: "描线",
  eva: "EVA",
};

const PAGE_SIZE = 50; // must match GalleryStore.list_items clamp
let galleryOffset = 0;
let galleryTotal = 0;

async function refreshGallery(append = false) {
  try {
    if (!append) {
      galleryOffset = 0;
      galleryTotal = 0;
    }
    const { total, items } = await api(bridge.apiGet, "gallery/list", {
      offset: galleryOffset,
      limit: PAGE_SIZE,
    });
    galleryTotal = total;
    galleryOffset += items.length;
    els.galleryCount.textContent = total ? `· ${total} 张` : "";
    els.galleryEmpty.hidden = items.length > 0 || total > 0;
    const frag = document.createDocumentFragment();
    items.forEach((item, idx) => {
      const card = document.createElement("div");
      card.className = "gallery-card";
      card.dataset.id = item.id;
      card.tabIndex = 0;
      card.setAttribute("role", "button");
      card.style.setProperty("--i", String(idx));
      const img = document.createElement("img");
      if (item.thumb_b64) img.src = `data:image/jpeg;base64,${item.thumb_b64}`;
      img.alt = item.caption || item.id;
      img.decoding = "async";
      const meta = document.createElement("div");
      meta.className = "meta";
      const label = item.caption || MODE_NAMES[item.mode] || item.mode;
      meta.textContent = `${label} · ${fmtDate(item.ts)}`;
      card.setAttribute("aria-label", meta.textContent);
      card.append(img, meta);
      card.addEventListener("click", () => openGalleryItem(item.id, img));
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openGalleryItem(item.id, img);
        }
      });
      frag.appendChild(card);
    });
    if (append) {
      els.galleryGrid.appendChild(frag);
    } else {
      // Keep the empty hint as first child, cards after it.
      els.galleryGrid.replaceChildren(els.galleryEmpty, frag);
    }
    $("btn-more").hidden = galleryOffset >= galleryTotal;
  } catch {
    /* toast already shown */
  }
}
$("btn-refresh").addEventListener("click", () => refreshGallery(false));
$("btn-more").addEventListener("click", () => refreshGallery(true));

let currentItem = null;
let activeHeroImg = null;
let galleryOpening = false;

async function openGalleryItem(id, sourceImg = null) {
  if (galleryOpening) return; // ignore double clicks while fetching
  galleryOpening = true;
  try {
    const item = await api(bridge.apiGet, "gallery/item", { id });
    currentItem = item;
    openModalWithMorph(sourceImg, {
      artB64: item.art_b64,
      chartB64: item.chart_b64,
      meta: [
        item.caption || "",
        `${MODE_NAMES[item.mode] || item.mode || "?"} · ${item.width || "?"}×${item.height || "?"} · ${fmtDate(item.ts)}`,
        item.source === "chat" ? "来自聊天" : "来自工作台",
      ]
        .filter(Boolean)
        .join("\n"),
      mode: "item",
    });
  } catch {
    /* toast already shown */
  } finally {
    galleryOpening = false;
  }
}

function openModal({ artB64, chartB64, meta, mode, downloadB64, downloadName }) {
  els.detailArt.hidden = !artB64;
  if (artB64) els.detailArt.src = `data:image/png;base64,${artB64}`;
  els.detailChart.hidden = !chartB64;
  if (chartB64) els.detailChart.src = `data:image/png;base64,${chartB64}`;
  els.detailMeta.textContent = meta || "";
  const isChart = mode === "chart";
  els.detailReedit.hidden = isChart || !currentItem?.grid_b64;
  els.detailDelete.hidden = isChart;
  els.detailModal.dataset.downloadB64 = downloadB64 || artB64;
  els.detailModal.dataset.downloadName = downloadName || `pindouba_${Date.now()}.png`;
  setModalOpen(els.detailModal, true);
}

function canMorph(img) {
  return Boolean(document.startViewTransition && !REDUCE_MOTION.matches && img?.isConnected);
}

function openModalWithMorph(sourceImg, payload) {
  if (!canMorph(sourceImg) || !payload.artB64) {
    activeHeroImg = null;
    openModal(payload);
    return;
  }
  activeHeroImg = sourceImg;
  sourceImg.style.viewTransitionName = "hero-art";
  const vt = document.startViewTransition(async () => {
    sourceImg.style.viewTransitionName = "";
    els.detailArt.style.viewTransitionName = "hero-art";
    openModal(payload);
    // Decode before the "new" snapshot, or the morph can capture a 0x0 image.
    await els.detailArt.decode().catch(() => {});
  });
  vt.finished.finally(() => {
    els.detailArt.style.viewTransitionName = "";
  });
}

function closeModalWithMorph() {
  const finishClose = () => {
    setModalOpen(els.detailModal, false);
    currentItem = null;
  };
  const hero = activeHeroImg;
  activeHeroImg = null;
  if (!canMorph(hero) || els.detailArt.hidden) {
    finishClose();
    return;
  }
  els.detailArt.style.viewTransitionName = "hero-art";
  const vt = document.startViewTransition(() => {
    els.detailArt.style.viewTransitionName = "";
    hero.style.viewTransitionName = "hero-art";
    finishClose();
  });
  vt.finished.finally(() => {
    hero.style.viewTransitionName = "";
  });
}

els.detailClose.addEventListener("click", closeModalWithMorph);
els.detailModal.addEventListener("click", (e) => {
  if (e.target === els.detailModal) closeModalWithMorph();
});

els.detailDownload.addEventListener("click", () => {
  const b64 = els.detailModal.dataset.downloadB64;
  if (b64) {
    downloadBlob(
      b64ToBlob(b64, "image/png"),
      els.detailModal.dataset.downloadName,
    );
  }
});

els.detailReedit.addEventListener("click", async () => {
  if (!currentItem?.grid_b64) return;
  const item = currentItem;
  state.grid = await gridFromB64(item.grid_b64);
  state.previewB64 = item.art_b64;
  state.itemMeta = item;
  state.dirty = true; // editing a gallery copy: param re-render needs the source image
  state.preQuant = null; // fresh copy from the gallery
  state.undoStack = []; // same: no history across gallery loads
  state.fileId = null;
  if (state.sourceUrl) {
    // The previous upload's 原图 no longer belongs to this artwork.
    URL.revokeObjectURL(state.sourceUrl);
    state.sourceUrl = null;
  }
  state.mode = "bead";
  els.pMode.value = "bead";
  if (state.grid.w >= 16 && state.grid.w <= 120) {
    els.pWidth.value = String(state.grid.w);
    els.pWidthVal.textContent = String(state.grid.w);
  }
  syncParamUi();
  activeHeroImg = null;
  setModalOpen(els.detailModal, false);
  currentItem = null;
  // Views stay laid out (no display:none), so cellSize() is valid even
  // before the crossfade finishes: no "tiny grid" regression.
  switchView("canvas");
  showGridEditor(true);
  updateMaterials();
  els.canvasActions.hidden = false;
  toast("已载入画布，可继续编辑；改参数需重新上传原图");
});

els.detailDelete.addEventListener("click", async () => {
  if (!currentItem) return;
  const id = currentItem.id;
  if (!(await askConfirm("确定删除这件作品？"))) return;
  try {
    await api(bridge.apiPost, "gallery/delete", { id });
    activeHeroImg = null;
    setModalOpen(els.detailModal, false);
    currentItem = null;
    refreshGallery();
    toast("已删除");
  } catch {
    /* toast already shown */
  }
});

/* ---------- boot ---------- */

buildSwatches();
syncParamUi();
updateMaterials();
updateCurrentColor(false);
syncBeadToolsUi();
