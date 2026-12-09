#!/usr/bin/env python3
"""Draws the toolbar icons (src/static/icons/icon-*.png): indigo rounded square with a white Z,
the same mark as the popup's logo. Run once after changing the design; the PNGs are committed."""
from pathlib import Path
from PIL import Image, ImageDraw

out = Path(__file__).resolve().parent.parent / "src" / "static" / "icons"
out.mkdir(parents=True, exist_ok=True)
S = 512  # draw large, scale down for smooth edges
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)
d.rounded_rectangle([0, 0, S - 1, S - 1], radius=128, fill=(79, 70, 229, 255))
w = 50
pts = [(144, 160), (368, 160), (176, 352), (368, 352)]
d.line(pts, fill="white", width=w, joint="curve")
for p in (pts[0], pts[-1]):
    d.ellipse([p[0] - w / 2, p[1] - w / 2, p[0] + w / 2, p[1] + w / 2], fill="white")
for size in (16, 32, 48, 128):
    img.resize((size, size), Image.LANCZOS).save(out / f"icon-{size}.png")
print("icons written to", out)
