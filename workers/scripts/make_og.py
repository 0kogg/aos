#!/usr/bin/env python3
"""Render the 1200x630 Open Graph card embedded in src/assets/og.ts.

Requires Pillow (`pip install pillow`). Downloads Archivo + Montserrat (SIL OFL)
to a temporary directory, renders the PNG, and prints the base64 needed for
src/assets/og.ts.

Usage:
    python3 workers/scripts/make_og.py [output.png]
"""

import base64
import io
import pathlib
import sys
import tempfile
import urllib.request

from PIL import Image, ImageDraw, ImageFont

W, H = 1200, 630
INK = (11, 12, 10)
PAPER = (243, 238, 226)
ACCENT = (216, 255, 62)
MUTED = (155, 153, 141)

FONTS = {
    "Archivo.ttf": "https://raw.githubusercontent.com/google/fonts/main/ofl/archivo/Archivo%5Bwdth%2Cwght%5D.ttf",
    "Montserrat.ttf": "https://raw.githubusercontent.com/google/fonts/main/ofl/montserrat/Montserrat%5Bwght%5D.ttf",
}


def fetch_fonts(directory: pathlib.Path) -> None:
    for name, url in FONTS.items():
        target = directory / name
        if target.exists():
            continue
        with urllib.request.urlopen(url, timeout=60) as response:
            target.write_bytes(response.read())


def render(font_dir: pathlib.Path) -> Image.Image:
    # Background with soft lime glow at bottom center.
    base = Image.new("RGB", (W, H), INK)
    gw, gh = 96, 50
    glow = Image.new("RGB", (gw, gh))
    gp = glow.load()
    cx, cy, rad = 48.0, 68.0, 46.0
    for y in range(gh):
        for x in range(gw):
            d = ((x - cx) ** 2 + (y - cy) ** 2) ** 0.5
            a = max(0.0, 1.0 - d / rad) ** 2 * 0.16
            gp[x, y] = (
                round(INK[0] + (ACCENT[0] - INK[0]) * a),
                round(INK[1] + (ACCENT[1] - INK[1]) * a),
                round(INK[2] + (ACCENT[2] - INK[2]) * a),
            )
    base.paste(glow.resize((W, H), Image.BICUBIC))
    img = base.convert("RGBA")

    # Stretched AURORA wordmark (Archivo variable: weight 900, width 125).
    font = ImageFont.truetype(str(font_dir / "Archivo.ttf"), 240)
    font.set_variation_by_axes([900, 125])
    tmp = Image.new("RGBA", (2200, 500), (0, 0, 0, 0))
    ImageDraw.Draw(tmp).text((40, 40), "AURORA", font=font, fill=PAPER + (255,))
    word = tmp.crop(tmp.getbbox()).resize((1120, 214), Image.LANCZOS)
    img.alpha_composite(word, (40, 168))

    draw = ImageDraw.Draw(img)
    draw.rectangle([40, 438, 1160, 443], fill=ACCENT + (255,))

    mont = ImageFont.truetype(str(font_dir / "Montserrat.ttf"), 19)
    mont.set_variation_by_axes([800])

    def tracked(x, y, text, fill):
        for ch in text:
            draw.text((x, y), ch, font=mont, fill=fill)
            x += draw.textlength(ch, font=mont) + 4.0

    tracked(40, 468, "AURORA", ACCENT + (255,))
    label = "INVITE ONLY - 2026"
    tw = sum(draw.textlength(ch, font=mont) + 4.0 for ch in label) - 4.0
    tracked(1160 - tw, 468, label, MUTED + (255,))
    return img.convert("RGB")


def main() -> None:
    out = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "og.png")
    with tempfile.TemporaryDirectory() as tmp:
        font_dir = pathlib.Path(tmp)
        fetch_fonts(font_dir)
        img = render(font_dir)
    buffer = io.BytesIO()
    img.save(buffer, "PNG", optimize=True)
    data = buffer.getvalue()
    out.write_bytes(data)
    print(f"wrote {out} ({len(data)} bytes)")
    print("base64 for src/assets/og.ts:")
    print(base64.b64encode(data).decode())


if __name__ == "__main__":
    main()
