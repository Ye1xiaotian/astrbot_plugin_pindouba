// 拼豆工作室 - canvas workspace + gallery, talking to the plugin Web API
// exclusively through the AstrBotPluginView bridge (sandboxed iframe: no
// direct dashboard auth, no direct fetches).

import { BEAD_COLORS } from "./palette.js";

const bridge = window.AstrBotPluginView;

const $ = (id) => document.getElementById(id);
const els = {
  tabs: $("tabs"),
  canvasActions: $("canvas-actions"),
  dropzone: $("dropzone"),
  btnUpload: $("btn-upload"),
  fileInput: $("file-input"),
  canvasArea: $("canvas-area"),
  canvasScroll: $("canvas-scroll"),
  gridCanvas: $("grid-canvas"),
  sourceImg: $("source-img"),
  previewImg: $("preview-img"),
  zoomBar: $("zoom-bar"),
  zoomVal: $("zoom-val"),
  pMode: $("p-mode"),
  pWidth: $("p-width"),
  pWidthVal: $("p-width-val"),
  pPalette: $("p-palette"),
  pDither: $("p-dither"),
  renderState: $("render-state"),
  beadPanel: $("bead-panel"),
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
  toast: $("toast"),
};

const REDUCE_MOTION = matchMedia("(prefers-reduced-motion: reduce)");

// palette.js: [["A1", [r, g, b]], ...]
const BEAD_RGB_BY_CODE = new Map(BEAD_COLORS.map(([code, rgb]) => [rgb.join(","), code]));
const BEAD_RGB = new Map(BEAD_COLORS);
const state = {
  view: "canvas",
  fileId: null,
  mode: "bead",
  grid: null, // { w, h, cells: [[r,g,b],...], original: same } - editable bead grid
  zoom: null, // px per cell; null = fit
  tool: "brush",
  color: [84, 113, 143],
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

let toastTimer = 0;
function toast(text) {
  els.toast.textContent = text;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, 2200);
}

async function api(fn, ...args) {
  try {
    return await fn.call(bridge, ...args);
  } catch (e) {
    toast(e?.message || "请求失败");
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
    $("confirm-modal").hidden = false;
  });
}

function settleConfirm(result) {
  if (!confirmResolve) return;
  const resolve = confirmResolve;
  confirmResolve = null;
  $("confirm-modal").hidden = true;
  resolve(result);
}

$("confirm-ok").addEventListener("click", () => settleConfirm(true));
$("confirm-cancel").addEventListener("click", () => settleConfirm(false));
$("confirm-modal").addEventListener("click", (e) => {
  if (e.target === $("confirm-modal")) settleConfirm(false);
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

/* ---------- view switching (CSS crossfade) ---------- */

const views = { canvas: $("view-canvas"), gallery: $("view-gallery") };

function switchView(name) {
  state.view = name;
  for (const [key, el] of Object.entries(views)) {
    el.classList.toggle("is-active", key === name);
  }
  for (const tab of els.tabs.querySelectorAll(".tab")) {
    tab.classList.toggle("is-active", tab.dataset.view === name);
  }
  els.canvasActions.hidden = name !== "canvas" || !currentArtExists();
  if (name === "gallery") refreshGallery();
}

els.tabs.addEventListener("click", (e) => {
  const tab = e.target.closest(".tab");
  if (tab) switchView(tab.dataset.view);
});

function currentArtExists() {
  return Boolean(state.grid || state.previewB64);
}

/* ---------- upload ---------- */

els.btnUpload.addEventListener("click", () => els.fileInput.click());
$("btn-change").addEventListener("click", () => els.fileInput.click());
els.dropzone.addEventListener("click", (e) => {
  if (e.target === els.btnUpload) return;
  if (!state.grid && !state.previewB64) els.fileInput.click();
});
els.fileInput.addEventListener("change", () => {
  const file = els.fileInput.files[0];
  els.fileInput.value = "";
  if (file) uploadAndRender(file);
});

// Drag & drop works over the whole canvas area, so a new image can be
// dropped onto an existing render (dirty-confirm applies via upload).
for (const type of ["dragenter", "dragover"]) {
  els.canvasArea.addEventListener(type, (e) => {
    e.preventDefault();
    els.dropzone.classList.add("dragover");
  });
}
for (const type of ["dragleave", "drop"]) {
  els.canvasArea.addEventListener(type, (e) => {
    e.preventDefault();
    els.dropzone.classList.remove("dragover");
  });
}
els.canvasArea.addEventListener("drop", (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (file) uploadAndRender(file);
});

async function uploadAndRender(file) {
  if (state.rendering) {
    toast("正在渲染中，请稍候再换图");
    return;
  }
  if (state.dirty && !(await askConfirm("上传新图将丢弃当前的手动修改，继续？"))) {
    return;
  }
  state.rendering = true;
  els.renderState.hidden = false;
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
    state.rendering = false;
    els.renderState.hidden = true;
  }
  await renderCurrent();
  // A new source image is a hard boundary: no undoing across it.
  state.undoStack = [];
  state.preQuant = null;
}

/* ---------- parameter panel ---------- */

els.pMode.addEventListener("change", () => {
  state.mode = els.pMode.value;
  syncParamUi();
  reRenderIfPossible();
});
els.pWidth.addEventListener("input", () => {
  els.pWidthVal.textContent = els.pWidth.value;
});
let widthTimer = 0;
els.pWidth.addEventListener("change", () => {
  clearTimeout(widthTimer);
  widthTimer = setTimeout(() => {
    if (state.mode !== "eva") reRenderIfPossible();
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

async function reRenderIfPossible() {
  if (!state.fileId) {
    toast("先上传图片再渲染");
    return;
  }
  if (!(await confirmRerender())) return;
  renderCurrent();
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
  // Returns true when anything actually differed.
  const changes = [];
  for (let i = 0; i < prev.cells.length; i += 1) {
    const a = prev.cells[i];
    const b = nextGrid.cells[i];
    if (a[0] !== b[0] || a[1] !== b[1] || a[2] !== b[2]) {
      changes.push({ i, from: a.slice(), to: b.slice() });
    }
  }
  if (changes.length) state.undoStack.push({ changes });
  return changes.length > 0;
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
        mode: state.mode,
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
    const changed = pushGridTransition(grid, next);
    state.grid = next; // eraser baseline becomes the quantized grid
    state.dirty = true;
    drawGrid();
    updateMaterials();
    toast(
      changed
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
  pushGridTransition(state.grid, restored); // Ctrl+Z re-applies the quantize
  state.grid = restored;
  state.preQuant = null;
  state.dirty = true;
  drawGrid();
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
  state.rendering = true;
  els.renderState.hidden = false;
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
      showGridEditor();
    } else {
      state.grid = null;
      showPreview(resp.preview_b64);
    }
    syncParamUi();
    updateMaterials();
    els.canvasActions.hidden = false;
  } catch {
    /* toast already shown by api() */
  } finally {
    state.rendering = false;
    els.renderState.hidden = true;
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
}

function showGridEditor() {
  els.dropzone.hidden = true;
  els.canvasScroll.hidden = false;
  els.beadPanel.hidden = false;
  state.canvasMode = "art";
  state.zoom = null;
  els.zoomVal.textContent = "适应";
  refreshCanvasLayers();
  drawGrid();
}

/* 成品 / 原图 toggle: which layer fills the canvas area. */

function refreshCanvasLayers() {
  const source = state.canvasMode === "source" && state.sourceUrl;
  els.sourceImg.hidden = !source;
  els.sourceImg.src = source ? state.sourceUrl : "";
  els.gridCanvas.hidden = source || !state.grid;
  els.previewImg.hidden = source || state.grid || !state.previewB64;
  els.zoomBar.hidden = source || !state.grid;
  $("mode-source").hidden = !state.sourceUrl;
  $("mode-art").classList.toggle("is-active", !source);
  $("mode-source").classList.toggle("is-active", source);
}

$("mode-art").addEventListener("click", () => {
  state.canvasMode = "art";
  refreshCanvasLayers();
});
$("mode-source").addEventListener("click", () => {
  state.canvasMode = "source";
  refreshCanvasLayers();
});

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

/* ---------- grid drawing ---------- */

const GRID_CONTEXT = els.gridCanvas.getContext("2d");

function cellSize() {
  if (state.zoom) return state.zoom;
  const pad = 32;
  const availW = els.canvasScroll.clientWidth - pad;
  const availH = els.canvasScroll.clientHeight - pad;
  if (availW <= 0 || availH <= 0) return 12; // layout not ready; avoid the 3px floor
  return Math.max(3, Math.min(24, Math.floor(Math.min(availW / state.grid.w, availH / state.grid.h))));
}

function drawGrid() {
  const grid = state.grid;
  if (!grid) return;
  const px = cellSize();
  els.gridCanvas.width = grid.w * px;
  els.gridCanvas.height = grid.h * px;
  const ctx = GRID_CONTEXT;
  for (let r = 0; r < grid.h; r += 1) {
    for (let c = 0; c < grid.w; c += 1) {
      drawCell(ctx, r, c, px);
    }
  }
  if (px >= 8) {
    // Subtle grid lines make single-cell aiming possible at high zoom.
    ctx.strokeStyle = "rgba(128,128,128,0.25)";
    ctx.lineWidth = 1;
    for (let c = 0; c <= grid.w; c += 1) {
      ctx.beginPath();
      ctx.moveTo(c * px + 0.5, 0);
      ctx.lineTo(c * px + 0.5, grid.h * px);
      ctx.stroke();
    }
    for (let r = 0; r <= grid.h; r += 1) {
      ctx.beginPath();
      ctx.moveTo(0, r * px + 0.5);
      ctx.lineTo(grid.w * px, r * px + 0.5);
      ctx.stroke();
    }
  }
}

function drawCell(ctx, r, c, px) {
  const [cr, cg, cb] = state.grid.cells[r * state.grid.w + c];
  ctx.fillStyle = `rgb(${cr},${cg},${cb})`;
  ctx.fillRect(c * px, r * px, px, px);
}

$("zoom-in").addEventListener("click", () => {
  state.zoom = Math.min(40, (state.zoom || cellSize()) + 4);
  els.zoomVal.textContent = `${state.zoom}px`;
  drawGrid();
});
$("zoom-out").addEventListener("click", () => {
  state.zoom = Math.max(3, (state.zoom || cellSize()) - 4);
  els.zoomVal.textContent = `${state.zoom}px`;
  drawGrid();
});

/* ---------- editing ---------- */

let stroke = null; // { changes: [{ i, from, to }] }

els.gridCanvas.addEventListener("pointerdown", (e) => {
  if (!state.grid || e.button !== 0) return;
  els.gridCanvas.setPointerCapture(e.pointerId);
  stroke = { changes: [] };
  paintAt(e);
});
els.gridCanvas.addEventListener("pointermove", (e) => {
  if (stroke) paintAt(e);
});
els.gridCanvas.addEventListener("pointerup", () => commitStroke());
els.gridCanvas.addEventListener("pointercancel", () => commitStroke());

function eventCell(e) {
  const px = cellSize();
  const rect = els.gridCanvas.getBoundingClientRect();
  const c = Math.floor((e.clientX - rect.left) / px);
  const r = Math.floor((e.clientY - rect.top) / px);
  if (c < 0 || r < 0 || c >= state.grid.w || r >= state.grid.h) return -1;
  return r * state.grid.w + c;
}

function paintAt(e) {
  const i = eventCell(e);
  if (i < 0 || !stroke) return;
  let color;
  if (state.tool === "eraser") color = state.grid.original[i].slice();
  else if (state.tool === "picker") {
    pickColor(state.grid.cells[i]);
    return;
  } else color = state.color.slice();
  const current = state.grid.cells[i];
  if (current[0] === color[0] && current[1] === color[1] && current[2] === color[2]) return;
  stroke.changes.push({ i, from: current.slice(), to: color });
  state.grid.cells[i] = color;
  drawCell(GRID_CONTEXT, Math.floor(i / state.grid.w), i % state.grid.w, cellSize());
}

function commitStroke() {
  if (!stroke) return;
  if (stroke.changes.length) {
    state.undoStack.push({ changes: stroke.changes });
    state.dirty = true;
    updateMaterials();
  }
  stroke = null;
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
    state.canvasMode = "art";
    state.dirty = true;
    state.preQuant = null;
    syncParamUi();
    showGridEditor();
    updateMaterials();
    els.canvasActions.hidden = false;
    return;
  }
  const px = cellSize();
  for (const { i, from } of entry.changes.reverse()) {
    state.grid.cells[i] = from.slice();
    drawCell(GRID_CONTEXT, Math.floor(i / state.grid.w), i % state.grid.w, px);
  }
  updateMaterials();
}

document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "z") return;
  const tag = e.target?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (state.view === "canvas") {
    e.preventDefault();
    undo();
  }
});

for (const btn of document.querySelectorAll(".tool")) {
  btn.addEventListener("click", () => {
    const tool = btn.dataset.tool;
    if (tool === "undo") {
      undo();
      return;
    }
    state.tool = tool;
    for (const other of document.querySelectorAll(".tool")) {
      other.classList.toggle("is-active", other === btn);
    }
  });
}

function pickColor(rgb) {
  const code = BEAD_RGB_BY_CODE.get(rgb.join(","));
  if (code) {
    const swatch = els.swatches.querySelector(`[data-code="${code}"]`);
    if (swatch) {
      selectBead(swatch, rgb);
      state.tool = "brush";
      for (const other of document.querySelectorAll(".tool")) {
        other.classList.toggle("is-active", other.dataset.tool === "brush");
      }
      toast(`已取色：${code}`);
      return;
    }
  }
  els.freeColor.value = `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
  state.color = rgb.slice();
  state.tool = "brush";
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
    btn.dataset.code = code;
    btn.title = code;
    btn.style.background = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
    btn.addEventListener("click", () => selectBead(btn, rgb));
    frag.appendChild(btn);
  }
  els.swatches.replaceChildren(frag);
}

function selectBead(el, rgb) {
  els.swatches.querySelector(".bead.is-selected")?.classList.remove("is-selected");
  el.classList.add("is-selected");
  state.color = rgb.slice();
  state.tool = "brush";
  for (const other of document.querySelectorAll(".tool")) {
    other.classList.toggle("is-active", other.dataset.tool === "brush");
  }
  if (!REDUCE_MOTION.matches) {
    el.animate(
      [
        { transform: "scale(1.1) rotate(0deg)" },
        { transform: "scale(1.18) rotate(-5deg)", offset: 0.4 },
        { transform: "scale(1.12) rotate(4deg)", offset: 0.75 },
        { transform: "scale(1.1) rotate(0deg)" },
      ],
      { duration: 240, easing: "cubic-bezier(0.23, 1, 0.32, 1)" },
    );
  }
}

els.beadSearch.addEventListener("input", () => buildSwatches(els.beadSearch.value));
els.freeColor.addEventListener("input", () => {
  const hex = els.freeColor.value.slice(1);
  state.color = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  els.swatches.querySelector(".bead.is-selected")?.classList.remove("is-selected");
  state.tool = "brush";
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
    btn.dataset.code = code;
    btn.title = `${code} × ${n}`;
    btn.style.background = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
    const badge = document.createElement("span");
    badge.className = "n";
    badge.textContent = n > 999 ? "999+" : String(n);
    btn.appendChild(badge);
    btn.addEventListener("click", () => selectBead(btn, rgb));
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
    openModal({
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

/* ---------- gallery ---------- */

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
    for (const item of items) {
      const card = document.createElement("div");
      card.className = "gallery-card";
      card.dataset.id = item.id;
      const img = document.createElement("img");
      if (item.thumb_b64) img.src = `data:image/jpeg;base64,${item.thumb_b64}`;
      img.alt = item.caption || item.id;
      const meta = document.createElement("div");
      meta.className = "meta";
      const label = item.caption || MODE_NAMES[item.mode] || item.mode;
      meta.textContent = `${label} · ${fmtDate(item.ts)}`;
      card.append(img, meta);
      card.addEventListener("click", () => openGalleryItem(item.id));
      frag.appendChild(card);
    }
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

async function openGalleryItem(id) {
  try {
    const item = await api(bridge.apiGet, "gallery/item", { id });
    currentItem = item;
    openModal({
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
  els.detailModal.hidden = false;
}

function closeModal() {
  els.detailModal.hidden = true;
  currentItem = null;
}
els.detailClose.addEventListener("click", closeModal);
els.detailModal.addEventListener("click", (e) => {
  if (e.target === els.detailModal) closeModal();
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
  state.grid = await gridFromB64(currentItem.grid_b64);
  state.previewB64 = currentItem.art_b64;
  state.itemMeta = currentItem;
  state.dirty = true; // editing a gallery copy: param re-render needs the source image
  state.preQuant = null; // fresh copy from the gallery
  state.undoStack = []; // same: no history across gallery loads
  state.fileId = null;
  state.mode = "bead";
  els.pMode.value = "bead";
  syncParamUi();
  closeModal();
  // Switch the view FIRST: cellSize() reads the canvas area's layout, and
  // drawing while the view is still display:none collapses the fit to the
  // 3px floor (the "tiny grid" bug).
  switchView("canvas");
  showGridEditor();
  updateMaterials();
  els.canvasActions.hidden = false;
  toast("已载入画布，可继续编辑；改参数需重新上传原图");
});

els.detailDelete.addEventListener("click", async () => {
  if (!currentItem) return;
  if (!(await askConfirm("确定删除这件作品？"))) return;
  try {
    await api(bridge.apiPost, "gallery/delete", { id: currentItem.id });
    closeModal();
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
