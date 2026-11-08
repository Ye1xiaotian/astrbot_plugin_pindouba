"""WebUI API adapters for the studio view.

This module is the seam between the dashboard's plugin-view bridge and the
rendering core: registered routes receive bridge calls (`apiPost("render")`
-> `/api/v1/plugins/extensions/<plugin>/render`), clamp every input against
the plugin schema, run the pure renderer/gallery code, and shape JSON
responses.

The iframe sandbox cannot carry dashboard auth into direct fetches, so
every handler must be safe on its own: mode enums, width/cell bounds,
file-id and item-id shapes, and upload size are all clamped here - view
payloads are never trusted (the plugin-pages contract requires this).

Handlers import `astrbot.api.web` lazily so the pure helpers stay testable
with a bare interpreter (same reason `main.py` has the dual import).
"""

from __future__ import annotations

import base64
import re
import tempfile
import time
import uuid
from pathlib import Path

try:
    from .eva import render_eva_png
    from .renderer import (
        MAX_ASPECT_RATIO,
        MAX_GRID_CELLS,
        AsciiArt,
        art_to_grid_png_bytes,
        bead_material_counts,
        bead_material_lines,
        merge_minor_bead_colors,
        paint_ascii_art_png,
        paint_bead_chart_png,
        quantize_bead_cells,
        render_ascii_art,
    )
except (
    ImportError
):  # Fallback when the plugin dir is imported as a plain module (tests).
    from eva import render_eva_png
    from renderer import (
        MAX_ASPECT_RATIO,
        MAX_GRID_CELLS,
        AsciiArt,
        art_to_grid_png_bytes,
        bead_material_counts,
        bead_material_lines,
        merge_minor_bead_colors,
        paint_ascii_art_png,
        paint_bead_chart_png,
        quantize_bead_cells,
        render_ascii_art,
    )

API_PREFIX = "/astrbot_plugin_pindouba"

RENDER_MODES = ("bead", "eva")
"""Studio modes: the bead mosaic and the EVA stylizer (no grid, no chart).
The legacy char modes (braille/shading/line) stay chat-only."""
UPLOAD_NAME_RE = re.compile(r"^[0-9a-f]{12}\.(jpg|jpeg|png|webp|gif|bmp)$")
UPLOAD_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"}
MAX_UPLOAD_BYTES = 20 * 1024 * 1024
UPLOAD_TTL_SECONDS = 2 * 3600
MIN_WIDTH, MAX_WIDTH = 16, 120
MIN_COLS, MAX_COLS = 8, 120
MIN_ROWS, MAX_ROWS = 4, 720


def clamp_render_params(payload: dict) -> tuple[dict, str | None]:
    """Validate a render request into renderer-safe parameters.

    Args:
        payload: Raw JSON body from the view.

    Returns:
        (params, error) - params is a dict with mode/width/palette/dither/
        chart keys, error is None; on bad input params is {} and error is
        a user-facing message.
    """
    if not isinstance(payload, dict):
        return {}, "请求格式错误"
    mode = payload.get("mode", "bead")
    if mode not in RENDER_MODES:
        return {}, f"不支持的渲染模式：{mode}"
    try:
        width = int(payload.get("width", 80))
    except (TypeError, ValueError):
        return {}, "宽度必须是整数"
    if not MIN_WIDTH <= width <= MAX_WIDTH:
        return {}, f"宽度需在 {MIN_WIDTH}-{MAX_WIDTH} 之间"
    params = {
        "mode": mode,
        "width": width,
        "palette": bool(payload.get("palette", False)),
        "dither": bool(payload.get("dither", False)),
        "chart": bool(payload.get("chart", False)),
    }
    return params, None


def validate_grid_payload(
    payload: dict,
) -> tuple[list[list[tuple[int, int, int]]], str | None]:
    """Validate an editor grid into renderer-ready rows.

    Args:
        payload: Raw JSON body, {width, height, cells: [[r,g,b], ...]}.

    Returns:
        (rows, error) - rows is a list of (r, g, b)-tuple rows, or an
        empty list plus a user-facing error message.
    """
    if not isinstance(payload, dict):
        return [], "请求格式错误"
    try:
        cols = int(payload.get("width", 0))
        row_count = int(payload.get("height", 0))
    except (TypeError, ValueError):
        return [], "网格尺寸必须是整数"
    if not MIN_COLS <= cols <= MAX_COLS:
        return [], f"网格宽度需在 {MIN_COLS}-{MAX_COLS} 之间"
    if not MIN_ROWS <= row_count <= MAX_ROWS:
        return [], f"网格高度需在 {MIN_ROWS}-{MAX_ROWS} 之间"
    if cols * row_count > MAX_GRID_CELLS:
        return [], "网格尺寸超出上限"
    cells = payload.get("cells")
    if not isinstance(cells, list) or len(cells) != cols * row_count:
        return [], "网格数据不完整"
    rows: list[list[tuple[int, int, int]]] = []
    for r in range(row_count):
        row: list[tuple[int, int, int]] = []
        for c in range(cols):
            cell = cells[r * cols + c]
            if (
                not isinstance(cell, (list, tuple))
                or len(cell) != 3
                or any(not isinstance(v, int) or not 0 <= v <= 255 for v in cell)
            ):
                return [], "网格颜色数据无效"
            row.append((cell[0], cell[1], cell[2]))
        rows.append(row)
    return rows, None


def render_for_web(image_path: Path, params: dict) -> dict:
    """Run the studio render and shape the view response.

    Image-form row behavior mirrors main.py `_render`: the row cap never
    shrinks the requested columns (aspect > 6 is already rejected by the
    renderer guard). Chart requests force palette quantization for bead
    mode, same as the chat flow.

    Args:
        image_path: Uploaded source image.
        params: Clamped parameters from `clamp_render_params`.

    Returns:
        Response dict: kind/width/height, preview_b64, grid_b64 (bead),
        chart_b64 + materials + warnings (chart request).

    Raises:
        ValueError: Propagated renderer guards (aspect/size).
        Exception: Any rendering failure.
    """
    mode = params["mode"]
    if mode == "eva":
        out_path = _temp_path("eva")
        render_eva_png(image_path, out_path)
        return {"kind": "eva", "preview_b64": _b64_temp(out_path)}

    width = params["width"]
    palette = params["palette"]
    chart_requested = params["chart"]
    if chart_requested:
        palette = True  # chart needs MARD-quantized cells
    art = render_ascii_art(
        str(image_path),
        mode=mode,
        width=width,
        max_rows=int(width * MAX_ASPECT_RATIO),
        bead_palette=palette,
        bead_dither=params["dither"],
    )
    out_path = _temp_path("studio")
    paint_ascii_art_png(art, out_path)
    result: dict = {
        "kind": art.kind,
        "width": art.width,
        "height": art.height,
        "preview_b64": _b64_temp(out_path),
        "warnings": [],
    }
    # Only bead reaches here (mode enum is bead|eva): always a grid.
    result["grid_b64"] = base64.b64encode(art_to_grid_png_bytes(art)).decode("ascii")
    if chart_requested:
        merged = merge_minor_bead_colors(art)
        if merged:
            result["warnings"].append(f"已合并 {merged} 种少量色")
        if not params["palette"]:
            result["warnings"].append("已按 MARD 色板量化（生成图纸需要）")
        counts = bead_material_counts(art)
        if counts is None:
            result["warnings"].append("无法生成图纸（颜色不在色板中）")
        else:
            chart_path = _temp_path("chart")
            if paint_bead_chart_png(art, chart_path):
                result["chart_b64"] = _b64_temp(chart_path)
            result["materials"] = bead_material_lines(counts)
    return result


def paint_for_web(
    rows: list[list[tuple[int, int, int]]],
    *,
    quantize: bool = False,
    dither: bool = False,
) -> dict:
    """Paint an edited grid and shape the view response.

    Mirrors the chat chart pipeline: minor-color folding happens before
    anything is painted, so preview, chart, and materials all describe the
    same beads. A grid with any off-palette color stays unmerged and gets
    no chart (truecolor cells cannot map to purchasable MARD codes).

    With `quantize` the grid itself is snapped to the MARD palette first
    (optionally with Floyd-Steinberg dithering) - this is how a re-edited
    gallery item applies the palette toggles without its source image. The
    response then carries `grid_b64` so the view can adopt the quantized
    grid.

    Args:
        rows: Validated grid rows from `validate_grid_payload`.
        quantize: Snap every cell to the nearest palette color first.
        dither: Quantize only - diffuse the snapping error across cells.

    Returns:
        Response dict: preview_b64, width, height, quantized; grid_b64
        (quantize requests); and when the grid is fully on the MARD
        palette, chart_b64 + materials.

    Raises:
        Exception: Any rendering failure.
    """
    art = AsciiArt(rows=[[("■", rgb) for rgb in row] for row in rows], kind="bead")
    if quantize:
        cells = [list(rgb) for row in rows for rgb in row]
        colors = quantize_bead_cells(cells, art.width, art.height, True, dither)
        art = AsciiArt(
            rows=[
                [("■", colors[r * art.width + c]) for c in range(art.width)]
                for r in range(art.height)
            ],
            kind="bead",
        )
    counts = bead_material_counts(art)
    merged = 0
    if counts is not None:
        merged = merge_minor_bead_colors(art)
        counts = bead_material_counts(art)  # re-read: merging may remove colors
    out_path = _temp_path("edit")
    paint_ascii_art_png(art, out_path)
    result: dict = {
        "width": art.width,
        "height": art.height,
        "preview_b64": _b64_temp(out_path),
        "quantized": counts is not None,
    }
    if quantize:
        result["grid_b64"] = base64.b64encode(art_to_grid_png_bytes(art)).decode(
            "ascii"
        )
    if counts is None:
        return result
    chart_path = _temp_path("chart")
    if paint_bead_chart_png(art, chart_path):
        result["chart_b64"] = _b64_temp(chart_path)
    result["materials"] = bead_material_lines(counts)
    if merged:
        result["merged_minor"] = merged
    return result


def prune_uploads(uploads_dir: Path, ttl_seconds: int = UPLOAD_TTL_SECONDS) -> None:
    """Delete upload files older than the TTL (called on each upload)."""
    now = time.time()
    try:
        for path in uploads_dir.iterdir():
            if path.is_file() and now - path.stat().st_mtime > ttl_seconds:
                path.unlink(missing_ok=True)
    except OSError:
        pass


# --------------------------------------------------------------------- #
# Route registration (the only astrbot-coupled part)
# --------------------------------------------------------------------- #


def register_web_apis(context, store, uploads_dir: Path) -> None:
    """Register the studio routes on the plugin Web API seam.

    Args:
        context: The plugin Star context (register_web_api carrier).
        store: The GalleryStore instance.
        uploads_dir: Directory for studio uploads (created on demand).
    """
    routes = [
        (f"{API_PREFIX}/upload", ["POST"], _make_upload_handler(uploads_dir)),
        (f"{API_PREFIX}/render", ["POST"], _make_render_handler(uploads_dir)),
        (f"{API_PREFIX}/paint", ["POST"], _make_paint_handler()),
        (f"{API_PREFIX}/gallery/list", ["GET"], _make_gallery_list_handler(store)),
        (f"{API_PREFIX}/gallery/item", ["GET"], _make_gallery_item_handler(store)),
        (
            f"{API_PREFIX}/gallery/delete",
            ["POST"],
            _make_gallery_delete_handler(store),
        ),
        (f"{API_PREFIX}/gallery/save", ["POST"], _make_gallery_save_handler(store)),
    ]
    for route, methods, handler in routes:
        context.register_web_api(route, handler, methods, "拼豆工作室视图接口")


def _make_upload_handler(uploads_dir: Path):
    """Build the image-upload handler (multipart, field name `file`)."""

    async def handle_upload():
        from astrbot.api.web import (
            PluginUploadFile,
            error_response,
            json_response,
            request,
        )

        files = await request.files()
        upload = files.get("file")
        if not isinstance(upload, PluginUploadFile):
            return error_response("缺少文件（字段名 file）", status_code=400)
        ext = Path(upload.filename or "").suffix.lower()
        if ext not in UPLOAD_EXTS:
            return error_response("仅支持 jpg/png/webp/gif/bmp 图片", status_code=400)
        data = await upload.read()
        if len(data) > MAX_UPLOAD_BYTES:
            return error_response("图片过大（上限 20MB）", status_code=400)
        uploads_dir.mkdir(parents=True, exist_ok=True)
        file_id = f"{uuid.uuid4().hex[:12]}{ext}"
        (uploads_dir / file_id).write_bytes(data)
        prune_uploads(uploads_dir)
        return json_response({"file_id": file_id})

    return handle_upload


def _make_render_handler(uploads_dir: Path):
    """Build the render handler (clamped params -> renderer -> b64 payloads)."""

    async def handle_render():
        from astrbot.api import logger
        from astrbot.api.web import error_response, json_response, request

        payload = await request.json(default={})
        params, err = clamp_render_params(payload)
        if err:
            return error_response(err, status_code=400)
        source = _resolve_upload(uploads_dir, str(payload.get("file_id") or ""))
        if source is None:
            return error_response("图片不存在或已过期，请重新上传", status_code=400)
        try:
            result = render_for_web(source, params)
        except ValueError as e:
            return error_response(f"这张图不适合渲染：{e}", status_code=400)
        except Exception as e:
            logger.error(f"[pindouba] studio render failed: {e}")
            return error_response("渲染失败，请重试", status_code=500)
        return json_response(result)

    return handle_render


def _make_paint_handler():
    """Build the edited-grid paint handler (grid JSON -> PNG/chart)."""

    async def handle_paint():
        from astrbot.api import logger
        from astrbot.api.web import error_response, json_response, request

        payload = await request.json(default={})
        rows, err = validate_grid_payload(payload)
        if err:
            return error_response(err, status_code=400)
        try:
            result = paint_for_web(
                rows,
                quantize=bool(payload.get("quantize")),
                dither=bool(payload.get("dither")),
            )
        except Exception as e:
            logger.error(f"[pindouba] studio paint failed: {e}")
            return error_response("生成图片失败，请重试", status_code=500)
        return json_response(result)

    return handle_paint


def _make_gallery_list_handler(store):
    """Build the gallery list handler."""

    async def handle_list():
        from astrbot.api.web import error_response, json_response, request

        try:
            offset = max(0, int(request.query.get("offset", 0)))
            limit = int(request.query.get("limit", 30))
        except (TypeError, ValueError):
            return error_response("分页参数无效", status_code=400)
        return json_response(store.list_items(offset=offset, limit=limit))

    return handle_list


def _make_gallery_item_handler(store):
    """Build the single-item handler."""

    async def handle_item():
        from astrbot.api.web import error_response, json_response, request

        item = store.load_item(str(request.query.get("id") or ""))
        if item is None:
            return error_response("作品不存在", status_code=404)
        return json_response(item)

    return handle_item


def _make_gallery_delete_handler(store):
    """Build the delete handler."""

    async def handle_delete():
        from astrbot.api.web import error_response, json_response, request

        payload = await request.json(default={})
        if not store.delete_item(str(payload.get("id") or "")):
            return error_response("作品不存在", status_code=404)
        return json_response({"ok": True})

    return handle_delete


def _make_gallery_save_handler(store):
    """Build the save handler (studio artifact -> gallery)."""

    async def handle_save():
        from astrbot.api import logger
        from astrbot.api.web import error_response, json_response, request

        payload = await request.json(default={})
        art = _png_bytes_from_b64(payload.get("preview_b64"))
        if art is None:
            return error_response("缺少图片数据", status_code=400)
        meta = payload.get("meta")
        meta = meta if isinstance(meta, dict) else {}
        grid = _png_bytes_from_b64(payload.get("grid_b64"))
        if grid is not None and not _grid_png_within_limits(grid):
            return error_response("网格尺寸超出上限", status_code=400)
        try:
            item_id = store.save(
                art,
                grid_png=grid,
                chart_png=_png_bytes_from_b64(payload.get("chart_b64")),
                meta={
                    "source": "studio",
                    "mode": _clamp_meta_mode(meta.get("mode")),
                    "width": _clamp_meta_number(meta.get("width")),
                    "height": _clamp_meta_number(meta.get("height")),
                    "caption": str(meta.get("caption", ""))[:200],
                },
            )
        except Exception as e:
            logger.error(f"[pindouba] gallery save failed: {e}")
            return error_response("保存失败，请重试", status_code=500)
        return json_response({"id": item_id})

    return handle_save


# --------------------------------------------------------------------- #
# Shared internals
# --------------------------------------------------------------------- #


def _resolve_upload(uploads_dir: Path, file_id: str) -> Path | None:
    """Map a view-supplied file_id onto an upload file, None when unsafe."""
    if not UPLOAD_NAME_RE.match(file_id or ""):
        return None
    path = (uploads_dir / file_id).resolve(strict=False)
    if path.parent != uploads_dir.resolve(strict=False) or not path.is_file():
        return None
    return path


GALLERY_MODES = ("bead", "eva", "braille", "shading", "line")
"""Modes a gallery item's metadata may claim (chat history included)."""


def _clamp_meta_mode(value) -> str:
    """Keep gallery meta.mode inside the known set (view input is untrusted)."""
    mode = str(value or "bead")
    return mode if mode in GALLERY_MODES else "bead"


def _clamp_meta_number(value) -> int:
    """Coerce gallery meta width/height to a sane non-negative int."""
    try:
        return max(0, min(100000, int(value)))
    except (TypeError, ValueError):
        return 0


def _grid_png_within_limits(data: bytes) -> bool:
    """Check a stored grid PNG's pixel count against the codec guard - the
    view decodes these into a per-cell canvas, so a huge one would stall it."""
    import io

    from PIL import Image

    with Image.open(io.BytesIO(data)) as img:
        return img.width * img.height <= MAX_GRID_CELLS


def _png_bytes_from_b64(data) -> bytes | None:
    """Decode a base64 PNG from the view, None on any malformed input."""
    if not isinstance(data, str) or not data:
        return None
    try:
        raw = base64.b64decode(data, validate=True)
    except Exception:
        return None
    if not raw.startswith(b"\x89PNG\r\n\x1a\n") or len(raw) > MAX_UPLOAD_BYTES:
        return None
    return raw


def _temp_path(stem: str) -> Path:
    """A fresh temp-file path for one render output."""
    return Path(tempfile.gettempdir()) / f"{stem}_{uuid.uuid4().hex[:8]}.png"


def _b64_temp(path: Path) -> str:
    """Base64-encode a temp render output, then remove the file."""
    data = Path(path).read_bytes()
    Path(path).unlink(missing_ok=True)
    return base64.b64encode(data).decode("ascii")
