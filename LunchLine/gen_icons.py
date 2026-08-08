#!/usr/bin/env python3
"""
Generate a clean, recognisable lunch-bowl icon for the Lunch Eligibility
Badge extension at the four sizes Chrome requires (16, 32, 48, 128).

Output: icons/icon-{16,32,48,128}.png  (RGBA, 32-bit, unfiltered)

Design language matches the existing dark-purple glassmorphism palette
(#15,08,30 background, #7df9c2 lunch-green accent, #ffb86b amber
secondary) so the toolbar icon visually rhymes with the inline card and
the Bonjourr widget.

We use only stdlib (struct + zlib) so no Pillow/PIL dependency is needed.
"""
from __future__ import annotations

import os
import struct
import zlib
from pathlib import Path

# ---- Palette (must match the rest of the lunch-tracker UI) ----
BG_TOP    = (45, 27, 91)        # deep purple
BG_BOT    = (21, 8, 38)         # near-black purple
BOWL      = (245, 245, 250)     # off-white porcelain
BOWL_DARK = (180, 180, 195)     # bowl shadow
GREEN     = (125, 249, 194)     # lunch-green accent
AMBER     = (255, 184, 107)     # warm amber secondary
WHITE     = (255, 255, 255)
ALPHA     = 255

SIZES = [16, 32, 48, 128]
OUT_DIR = Path(__file__).resolve().parent / "icons"


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def new_canvas(size):
    return [[(0, 0, 0, 0)] * size for _ in range(size)]


def set_px(canvas, x, y, color):
    s = len(canvas)
    if 0 <= x < s and 0 <= y < s:
        canvas[y][x] = color


def fill_round_rect(canvas, x0, y0, x1, y1, radius, color):
    # Integer-fill rounded rectangle with cheap corner mask.
    for y in range(y0, y1):
        for x in range(x0, x1):
            # Distance to nearest corner for rounded mask.
            dx = 0
            if x < x0 + radius:
                dx = x0 + radius - x
            elif x >= x1 - radius:
                dx = x - (x1 - radius - 1)
            dy = 0
            if y < y0 + radius:
                dy = y0 + radius - y
            elif y >= y1 - radius:
                dy = y - (y1 - radius - 1)
            if dx > 0 and dy > 0 and (dx * dx + dy * dy) > radius * radius:
                continue
            set_px(canvas, x, y, color)


def fill_ellipse(canvas, cx, cy, rx, ry, color):
    # Midpoint ellipse, integer-only.
    rx2, ry2 = rx * rx, ry * ry
    for y in range(-ry, ry + 1):
        for x in range(-rx, rx + 1):
            if x * x * ry2 + y * y * rx2 <= rx2 * ry2:
                set_px(canvas, cx + x, cy + y, color)


def fill_triangle(canvas, p0, p1, p2, color):
    # Barycentric triangle fill.
    (x0, y0), (x1, y1), (x2, y2) = p0, p1, p2
    minx, maxx = min(x0, x1, x2), max(x0, x1, x2)
    miny, maxy = min(y0, y1, y2), max(y0, y1, y2)
    denom = ((y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2))
    if denom == 0:
        return
    for y in range(miny, maxy + 1):
        for x in range(minx, maxx + 1):
            a = ((y1 - y2) * (x - x2) + (x2 - x1) * (y - y2)) / denom
            b = ((y2 - y0) * (x - x2) + (x0 - x2) * (y - y2)) / denom
            c = 1.0 - a - b
            if a >= 0 and b >= 0 and c >= 0:
                set_px(canvas, x, y, color)


def draw_icon(size: int):
    """Render a single icon at the given pixel size."""
    canvas = new_canvas(size)

    # ---- Rounded-square background gradient ----
    r = max(2, size // 6)
    # Draw a vertical gradient by two solid passes with a mid blend row.
    fill_round_rect(canvas, 0, 0, size, size, r, (*BG_TOP, ALPHA))
    # Soft darker bottom half — only for sizes big enough to benefit.
    if size >= 32:
        for y in range(size // 2, size):
            t = (y - size / 2) / max(1, size / 2)
            c = lerp(BG_TOP, BG_BOT, t)
            for x in range(size):
                if canvas[y][x][3] == 0:
                    continue
                canvas[y][x] = (*c, ALPHA)

    if size >= 48:
        # Subtle inner border for the glassmorphism feel.
        border = (*(int(c * 0.35) for c in WHITE), 90)
        for x in range(size):
            for y in range(size):
                edge = (x == 0 or y == 0 or x == size - 1 or y == size - 1)
                if edge and canvas[y][x][3] != 0:
                    canvas[y][x] = border

    # ---- Bowl (a half-circle) ----
    # Coordinates normalised to size, then scaled.
    def s(v):
        return max(1, int(round(v * size / 128)))

    bowl_cx = s(64)
    bowl_cy = s(78)
    bowl_rx = s(46)
    bowl_ry = s(28)

    # Bowl bottom half: clip to the lower semicircle by only drawing y >= cy.
    for y in range(bowl_cy - bowl_ry, bowl_cy + bowl_ry + 1):
        for x in range(bowl_cx - bowl_rx, bowl_cx + bowl_rx + 1):
            dx = (x - bowl_cx) / bowl_rx
            dy = (y - bowl_cy) / bowl_ry
            inside = dx * dx + dy * dy <= 1.0
            if not inside:
                continue
            # Only keep the bottom half of the ellipse (the bowl).
            if y < bowl_cy - 1:
                continue
            # Bowl base darker at the very bottom rim.
            if y >= bowl_cy + bowl_ry - 2:
                set_px(canvas, x, y, (*BOWL_DARK, ALPHA))
            else:
                set_px(canvas, x, y, (*BOWL, ALPHA))

    # Bowl rim — a thin ellipse across the top for the "eligible" green look.
    rim_color = (*GREEN, ALPHA)
    rim_thickness = max(1, size // 32)
    for t in range(rim_thickness):
        fill_ellipse(canvas, bowl_cx, bowl_cy - 1, bowl_rx - t, max(2, bowl_ry // 3), rim_color)

    # ---- Steam (three little rising wisps) ----
    if size >= 32:
        steam_color = (*WHITE, 220)
        # Two short vertical lines above the bowl.
        for sx in (bowl_cx - s(10), bowl_cx, bowl_cx + s(10)):
            # Slight wavy line via 3 segments.
            for i in range(3):
                y0 = bowl_cy - bowl_ry - s(6) - i * s(4)
                if y0 < 0:
                    continue
                x_off = 0 if i % 2 == 0 else 1
                for dy in range(s(3)):
                    for dx in range(max(1, size // 64)):
                        set_px(canvas, sx + x_off + dx, y0 + dy, steam_color)

    # ---- Tiny amber dot (clock-hand / "eligible now" marker) ----
    # Keeps the icon distinguishable from a generic restaurant glyph.
    if size >= 32:
        fill_ellipse(canvas, bowl_cx, bowl_cy - s(4), max(2, s(3)), max(2, s(3)), (*AMBER, ALPHA))

    return canvas


def rgba_to_png_bytes(canvas) -> bytes:
    size = len(canvas)
    raw = bytearray()
    for row in canvas:
        raw.append(0)  # filter byte: None
        for px in row:
            raw.extend(px)

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    idat = zlib.compress(bytes(raw), 9)
    return sig + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def main():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for size in SIZES:
        canvas = draw_icon(size)
        png = rgba_to_png_bytes(canvas)
        path = OUT_DIR / f"icon-{size}.png"
        path.write_bytes(png)
        print(f"wrote {path}  ({len(png)} bytes)")


if __name__ == "__main__":
    main()
