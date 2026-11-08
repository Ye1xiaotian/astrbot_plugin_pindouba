"""Artifact store behind the WebUI gallery.

The gallery records every bead art the plugin produces - chat renders land
here automatically, studio saves land explicitly - and serves it back to
the studio view as base64 payloads.

Storage layout (no database, the directory is the index):

    <root>/<id>.png         art PNG (the shipped image)
    <root>/<id>.grid.png    one-pixel-per-cell bead grid (re-edit source)
    <root>/<id>.chart.png   MARD bead chart (optional)
    <root>/<id>.thumb.jpg   256px JPEG thumbnail (made at save time)
    <root>/<id>.json        metadata (ts, source, mode, caption, ...)

Item ids are `<unix-ts>-<8 hex chars>`; every public method validates the
shape before touching the filesystem, so an id is always a safe relative
filename. Retention is bounded: `save` prunes the oldest items once the
store exceeds `max_items`.
"""

from __future__ import annotations

import base64
import io
import json
import re
import time
import uuid
from pathlib import Path

from PIL import Image

ITEM_ID_RE = re.compile(r"^[0-9]{10}-[0-9a-f]{8}$")
_THUMB_SIZE = 256
_JPEG_QUALITY = 80


class GalleryStore:
    """Directory-backed store of rendered artifacts.

    Args:
        root: Directory holding the artifact files (created on demand).
        max_items: Retention cap; saving beyond it deletes the oldest items.
    """

    def __init__(self, root: Path, max_items: int = 200) -> None:
        self._root = Path(root)
        self._max_items = max(1, int(max_items))

    # -- write side ----------------------------------------------------- #

    def save(
        self,
        png: bytes,
        *,
        grid_png: bytes | None = None,
        chart_png: bytes | None = None,
        meta: dict | None = None,
    ) -> str:
        """Persist one artifact and prune past the retention cap.

        Args:
            png: The art PNG bytes (also the thumbnail source).
            grid_png: Optional one-pixel-per-cell grid PNG (re-edit source).
            chart_png: Optional bead chart PNG.
            meta: Extra metadata fields (mode, caption, session, ...);
                non-string/number values are dropped.

        Returns:
            The new item id.
        """
        self._root.mkdir(parents=True, exist_ok=True)
        item_id = f"{int(time.time())}-{uuid.uuid4().hex[:8]}"
        clean_meta = {
            key: value
            for key, value in (meta or {}).items()
            if isinstance(value, (str, int, float)) and value != ""
        }
        record = {"id": item_id, "ts": int(time.time()), **clean_meta}
        (self._root / f"{item_id}.json").write_text(
            json.dumps(record, ensure_ascii=False), encoding="utf-8"
        )
        (self._root / f"{item_id}.png").write_bytes(png)
        if grid_png:
            (self._root / f"{item_id}.grid.png").write_bytes(grid_png)
        if chart_png:
            (self._root / f"{item_id}.chart.png").write_bytes(chart_png)
        self._write_thumb(item_id, png)
        self._prune()
        return item_id

    def _write_thumb(self, item_id: str, png: bytes) -> None:
        """Pre-render the list-view thumbnail once, at save time."""
        with Image.open(io.BytesIO(png)) as img:
            thumb = img.convert("RGB")
            thumb.thumbnail((_THUMB_SIZE, _THUMB_SIZE))
            buf = io.BytesIO()
            thumb.save(buf, format="JPEG", quality=_JPEG_QUALITY)
        (self._root / f"{item_id}.thumb.jpg").write_bytes(buf.getvalue())

    def _prune(self) -> None:
        """Delete the oldest items while over the retention cap."""
        metas = self._read_metas()
        if len(metas) <= self._max_items:
            return
        metas.sort(key=lambda meta: meta.get("ts", 0))
        for meta in metas[: len(metas) - self._max_items]:
            self.delete_item(str(meta.get("id", "")))

    # -- read side ------------------------------------------------------- #

    def count(self) -> int:
        """Number of stored items."""
        return len(self._read_metas())

    def list_items(self, offset: int = 0, limit: int = 30) -> dict:
        """List items newest first, with thumbnails.

        Args:
            offset: 0-based page start.
            limit: Page size (clamped to 1-50).

        Returns:
            {"total": int, "items": [meta + "thumb_b64"]} - thumb_b64 is
            None when the thumbnail file is missing.
        """
        offset = max(0, int(offset))
        limit = min(50, max(1, int(limit)))
        metas = sorted(
            self._read_metas(), key=lambda meta: meta.get("ts", 0), reverse=True
        )
        items = []
        for meta in metas[offset : offset + limit]:
            item = dict(meta)
            item["thumb_b64"] = self._b64_file(f"{meta.get('id')}.thumb.jpg")
            items.append(item)
        return {"total": len(metas), "items": items}

    def load_item(self, item_id: str) -> dict | None:
        """Load one item with full-size base64 payloads.

        Args:
            item_id: The item id (shape-validated).

        Returns:
            Metadata plus "art_b64", "grid_b64", "chart_b64" (None when the
            artifact was not stored), or None for an unknown id.
        """
        if not ITEM_ID_RE.match(item_id or ""):
            return None
        meta_path = self._root / f"{item_id}.json"
        if not meta_path.is_file():
            return None
        try:
            record = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        record["art_b64"] = self._b64_file(f"{item_id}.png")
        record["grid_b64"] = self._b64_file(f"{item_id}.grid.png")
        record["chart_b64"] = self._b64_file(f"{item_id}.chart.png")
        return record

    def delete_item(self, item_id: str) -> bool:
        """Delete one item's files; True when anything was removed."""
        if not ITEM_ID_RE.match(item_id or ""):
            return False
        removed = False
        for suffix in (".json", ".png", ".grid.png", ".chart.png", ".thumb.jpg"):
            path = self._root / f"{item_id}{suffix}"
            try:
                path.unlink()
                removed = True
            except FileNotFoundError:
                continue
        return removed

    # -- internals -------------------------------------------------------- #

    def _read_metas(self) -> list[dict]:
        """Read every item's metadata JSON, skipping corrupt files."""
        if not self._root.is_dir():
            return []
        metas = []
        for path in self._root.glob("*.json"):
            try:
                record = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(record, dict) and "id" in record:
                    metas.append(record)
            except (OSError, json.JSONDecodeError):
                continue
        return metas

    def _b64_file(self, name: str) -> str | None:
        """Base64-encode one artifact file, None when absent/unreadable."""
        if not ITEM_ID_RE.match(name.split(".")[0] or ""):
            return None
        path = self._root / name
        if not path.is_file():
            return None
        try:
            return base64.b64encode(path.read_bytes()).decode("ascii")
        except OSError:
            return None
