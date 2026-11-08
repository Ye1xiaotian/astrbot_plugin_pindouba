"""Tests for the WebUI studio backend: gallery store, grid codec, and the
web-module pure helpers (param clamping, grid validation, render shaping).

Runs with a plain Python interpreter (no astrbot install required);
web.py imports astrbot lazily, so only the pure parts load here.
Pillow required (renderer dependency).

Run: python tests/test_gallery.py
"""

import base64
import sys
import tempfile
import unittest
from pathlib import Path

PLUGIN_DIR = Path(__file__).parent.parent
sys.path.insert(0, str(PLUGIN_DIR))

from gallery import GalleryStore  # noqa: E402
from renderer import (  # noqa: E402
    BEAD_COLORS,
    AsciiArt,
    art_to_grid_png_bytes,
    grid_png_bytes_to_art,
    quantize_bead_cells,
)
from web import (  # noqa: E402
    clamp_render_params,
    paint_for_web,
    render_for_web,
    validate_grid_payload,
)


def make_png_bytes(width: int = 8, height: int = 6, color=(120, 40, 40)) -> bytes:
    """A tiny real PNG, good enough for thumbnails and store round-trips."""
    import io

    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (width, height), color).save(buf, format="PNG")
    return buf.getvalue()


def make_source_image(path: Path, size=(60, 40)) -> None:
    from PIL import Image

    Image.new("RGB", size, (90, 140, 200)).save(path)


class GalleryStoreTests(unittest.TestCase):
    def setUp(self):
        import tempfile

        self.store = GalleryStore(Path(tempfile.mkdtemp()) / "gallery", max_items=3)

    def test_save_list_load_delete_roundtrip(self):
        item_id = self.store.save(make_png_bytes(), meta={"mode": "bead", "width": 8})
        listing = self.store.list_items()
        self.assertEqual(listing["total"], 1)
        item = listing["items"][0]
        self.assertEqual(item["id"], item_id)
        self.assertEqual(item["mode"], "bead")
        self.assertTrue(item["thumb_b64"])  # thumbnail made at save time

        loaded = self.store.load_item(item_id)
        self.assertIsNotNone(loaded)
        art = base64.b64decode(loaded["art_b64"])
        self.assertEqual(art[:4], b"\x89PNG")
        self.assertIsNone(loaded["grid_b64"])

        self.assertTrue(self.store.delete_item(item_id))
        self.assertEqual(self.store.count(), 0)
        self.assertIsNone(self.store.load_item(item_id))

    def test_grid_and_chart_payloads_roundtrip(self):
        grid = make_png_bytes(4, 4, (10, 20, 30))
        chart = make_png_bytes(9, 9, (255, 255, 255))
        item_id = self.store.save(make_png_bytes(), grid_png=grid, chart_png=chart)
        loaded = self.store.load_item(item_id)
        self.assertEqual(base64.b64decode(loaded["grid_b64"]), grid)
        self.assertEqual(base64.b64decode(loaded["chart_b64"]), chart)

    def test_prune_keeps_newest(self):
        for _ in range(5):
            self.store.save(make_png_bytes())
        self.assertEqual(self.store.count(), 3)
        listing = self.store.list_items()
        timestamps = [item["ts"] for item in listing["items"]]
        self.assertEqual(timestamps, sorted(timestamps, reverse=True))

    def test_invalid_ids_are_rejected(self):
        self.assertIsNone(self.store.load_item("../../etc/passwd"))
        self.assertIsNone(self.store.load_item("not-an-id"))
        self.assertFalse(self.store.delete_item("../escape"))

    def test_list_pagination(self):
        import tempfile

        store = GalleryStore(Path(tempfile.mkdtemp()) / "gallery", max_items=10)
        for _ in range(5):
            store.save(make_png_bytes())
        page = store.list_items(offset=1, limit=2)
        self.assertEqual(page["total"], 5)
        self.assertEqual(len(page["items"]), 2)


class GridCodecTests(unittest.TestCase):
    def test_bead_grid_roundtrip_exact(self):
        colors = [(255, 0, 0), (0, 255, 0), (0, 0, 255), (30, 30, 60)]
        rows = [
            [("■", colors[(r * 3 + c) % 4]) for c in range(3)] for r in range(2)
        ]
        art = AsciiArt(rows=rows, kind="bead")
        decoded = grid_png_bytes_to_art(art_to_grid_png_bytes(art))
        self.assertEqual(decoded.kind, "bead")
        self.assertEqual(decoded.width, 3)
        self.assertEqual(decoded.height, 2)
        for r in range(2):
            for c in range(3):
                self.assertEqual(decoded.rows[r][c][1], art.rows[r][c][1])

    def test_rejects_empty_and_oversized(self):
        with self.assertRaises(ValueError):
            art_to_grid_png_bytes(AsciiArt(rows=[], kind="bead"))
        oversized = AsciiArt(
            rows=[[("■", (0, 0, 0))] for _ in range(1)] * 1,
            kind="bead",
        )
        # One row of MAX_GRID_CELLS + 1 cells exceeds the codec guard.
        oversized.rows = [[("■", (0, 0, 0))] * 100_001]
        with self.assertRaises(ValueError):
            art_to_grid_png_bytes(oversized)


class ClampTests(unittest.TestCase):
    def test_render_params_valid(self):
        params, err = clamp_render_params(
            {"mode": "eva", "width": 64, "palette": True, "dither": False, "chart": True}
        )
        self.assertIsNone(err)
        self.assertEqual(
            params,
            {"mode": "eva", "width": 64, "palette": True, "dither": False, "chart": True},
        )

    def test_render_params_clamped_rejects(self):
        for payload, why in [
            ({"mode": "hack"}, "mode enum"),
            ({"width": 0}, "width low"),
            ({"width": 999}, "width high"),
            ({"width": "abc"}, "width type"),
            ("nope", "payload type"),
        ]:
            params, err = clamp_render_params(payload)
            self.assertEqual(params, {}, why)
            self.assertTrue(err, why)

    def test_grid_payload_valid(self):
        cells = [[1, 2, 3]] * (8 * 4)
        rows, err = validate_grid_payload({"width": 8, "height": 4, "cells": cells})
        self.assertIsNone(err)
        self.assertEqual(len(rows), 4)
        self.assertEqual(rows[0][0], (1, 2, 3))

    def test_grid_payload_rejects(self):
        bad_inputs = [
            {"width": 4, "height": 4, "cells": [[1, 2, 3]] * 16},  # cols below min
            {"width": 8, "height": 4, "cells": [[1, 2, 3]] * 15},  # wrong length
            {"width": 8, "height": 4, "cells": [[1, 2]] * 32},  # malformed color
            {"width": 8, "height": 4, "cells": [[300, 0, 0]] * 32},  # out of range
            {"width": "x", "height": 4, "cells": []},  # type error
        ]
        for payload in bad_inputs:
            rows, err = validate_grid_payload(payload)
            self.assertEqual(rows, [])
            self.assertTrue(err)


class RenderForWebTests(unittest.TestCase):
    def setUp(self):
        import tempfile

        self.tmp = Path(tempfile.mkdtemp())
        self.source = self.tmp / "src.png"
        make_source_image(self.source)

    def test_bead_render_shape(self):
        params, err = clamp_render_params({"mode": "bead", "width": 16})
        self.assertIsNone(err)
        result = render_for_web(self.source, params)
        self.assertEqual(result["kind"], "bead")
        self.assertEqual(result["width"], 16)
        self.assertTrue(result["preview_b64"])
        self.assertTrue(result["grid_b64"])
        # The grid PNG decodes back to the exact announced grid size.
        grid = grid_png_bytes_to_art(base64.b64decode(result["grid_b64"]))
        self.assertEqual((grid.width, grid.height), (16, grid.height))

    def test_eva_render_has_no_grid(self):
        params, err = clamp_render_params({"mode": "eva"})
        self.assertIsNone(err)
        result = render_for_web(self.source, params)
        self.assertEqual(result["kind"], "eva")
        self.assertNotIn("grid_b64", result)
        self.assertTrue(result["preview_b64"])

    def test_paint_quantized_gets_materials(self):
        import io

        from PIL import Image

        from renderer import BEAD_COLORS

        rgb = BEAD_COLORS[0][1]
        buf = io.BytesIO()
        Image.new("RGB", (8, 8), rgb).save(buf, format="PNG")
        art = grid_png_bytes_to_art(buf.getvalue())
        rows = [[cell[1] for cell in row] for row in art.rows]
        result = paint_for_web(rows)
        self.assertTrue(result["quantized"])
        self.assertIn("materials", result)
        self.assertTrue(result["preview_b64"])

    def test_paint_free_color_has_no_materials(self):
        rows = [[(12, 34, 56) for _ in range(8)] for _ in range(4)]
        result = paint_for_web(rows)
        self.assertFalse(result["quantized"])
        self.assertNotIn("materials", result)

    def test_paint_quantize_snaps_grid_to_palette(self):
        palette = {rgb for _, rgb in BEAD_COLORS}
        rows = [[(12, 34, 56) for _ in range(8)] for _ in range(4)]
        result = paint_for_web(rows, quantize=True, dither=False)
        self.assertTrue(result["quantized"])
        self.assertIn("materials", result)
        self.assertIn("grid_b64", result)
        grid = grid_png_bytes_to_art(base64.b64decode(result["grid_b64"]))
        for row in grid.rows:
            for _, rgb in row:
                self.assertIn(rgb, palette)

    def test_quantize_bead_cells_output_on_palette(self):
        palette = {rgb for _, rgb in BEAD_COLORS}
        cells = [[12, 34, 56], [200, 100, 50], [3, 3, 3]] * 6
        for dither in (False, True):
            colors = quantize_bead_cells(
                [c[:] for c in cells], 3, 6, True, dither
            )
            self.assertEqual(len(colors), 18)
            for rgb in colors:
                self.assertIn(rgb, palette)


if __name__ == "__main__":
    unittest.main()
