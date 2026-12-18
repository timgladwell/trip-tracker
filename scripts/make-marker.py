#!/usr/bin/env python3
"""Builds the position image (a red-nosed reindeer pulling the sleigh) and the favicon.

Layers, all in art/marker/:
  sleigh-east.webp, sleigh-west.webp  the sleigh and its passengers, one per facing.
      The west copy is the east one mirrored with the passengers' faces kept
      upright, so it is a separate layer, not derived. Replace these two files
      when the real art lands, at 192x190, then rerun this script.
  (the reindeer is drawn here, in reindeer(), east-facing; west is its mirror)

Outputs:
  public/img/marker.webp, marker-west.webp   composites at SCALE x the display size
  public/favicon-32.png                      from public/favicon.svg (hand-drawn, in
                                         the same colours) via headless Chrome
  art/marker/anchors.json                    the nose, in image px and CSS px

The nose anchor is measured, not typed: the nose is drawn alone on its own
transparent surface and its alpha-weighted centroid is taken. public/lib.js
MARKER holds the CSS-px numbers from anchors.json; test/node/page-lib.test.ts
checks they agree. Needs: pip install cairocffi pillow numpy.

Usage: python3 scripts/make-marker.py        (from the repo root)
"""
import json
import math
from pathlib import Path

import cairocffi as cairo
import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
LAYERS = ROOT / "art" / "marker"
IMG = ROOT / "public" / "img"
SCALE = 7.2            # image px per CSS px: the display scale (#84, halved in #86)
W, H = 360, 190        # image px; shown at W / SCALE x H / SCALE CSS px
SLEIGH_W = 192
EAST_SLEIGH_X = 0      # sleigh offset in the east image
WEST_SLEIGH_X = W - SLEIGH_W

OUTLINE = (0.24, 0.13, 0.08)
FUR = (0.66, 0.42, 0.22)
FUR_DARK = (0.50, 0.30, 0.15)
BELLY = (0.93, 0.82, 0.62)
ANTLER = (0.86, 0.72, 0.46)
NOSE = (1.0, 0.10, 0.10)
STRAP = (0.78, 0.12, 0.12)
GOLD = (0.98, 0.78, 0.18)

NOSE_C = (344.0, 84.0)   # nose centre in the east image, image px
NOSE_R = 11.0


def path_poly(c, pts):
    c.move_to(*pts[0])
    for p in pts[1:]:
        c.line_to(*p)


def fill_stroke(c, fill, width=3.0):
    c.set_source_rgb(*fill)
    c.fill_preserve()
    c.set_source_rgb(*OUTLINE)
    c.set_line_width(width)
    c.set_line_join(cairo.LINE_JOIN_ROUND)
    c.set_line_cap(cairo.LINE_CAP_ROUND)
    c.stroke()


def leg(c, hip, knee, hoof, fill, w=9.0):
    """A leg as a thick two-segment limb with a dark hoof."""
    c.set_line_cap(cairo.LINE_CAP_ROUND)
    c.set_line_join(cairo.LINE_JOIN_ROUND)
    for col, lw in ((OUTLINE, w + 5), (fill, w)):
        c.set_source_rgb(*col)
        c.set_line_width(lw)
        c.move_to(*hip); c.line_to(*knee); c.line_to(*hoof); c.stroke()
    c.set_source_rgb(*OUTLINE)
    c.arc(hoof[0], hoof[1], 5.5, 0, 2 * math.pi); c.fill()


def antler(c, base, tips):
    c.set_line_cap(cairo.LINE_CAP_ROUND)
    c.set_line_join(cairo.LINE_JOIN_ROUND)
    for col, lw in ((OUTLINE, 9.0), (ANTLER, 4.5)):
        c.set_source_rgb(*col)
        c.set_line_width(lw)
        for path in tips:
            c.move_to(*base)
            for p in path:
                c.line_to(*p)
            c.stroke()


def nose_only(c):
    c.set_source_rgb(*NOSE)
    c.arc(NOSE_C[0], NOSE_C[1], NOSE_R, 0, 2 * math.pi)
    c.fill()


def reindeer(c, head_only=False):
    """East-facing reindeer in a leaping gait, drawn over the sleigh."""
    if not head_only:
        # Traces: sleigh front to the collar, behind the reindeer.
        c.set_line_cap(cairo.LINE_CAP_ROUND)
        for (a, b) in (((160, 120), (268, 104)), ((178, 152), (262, 118))):
            for col, lw in ((OUTLINE, 6.5), (STRAP, 3.6)):
                c.set_source_rgb(*col)
                c.set_line_width(lw)
                c.move_to(*a)
                c.curve_to(a[0] + 30, a[1] + 8, b[0] - 30, b[1] + 6, *b)
                c.stroke()
        # Far legs (darker), then body, then near legs.
        leg(c, (222, 128), (208, 150), (196, 170), FUR_DARK)
        leg(c, (282, 128), (306, 146), (322, 142), FUR_DARK)
        # Tail.
        c.move_to(214, 100); c.curve_to(204, 92, 200, 100, 202, 106)
        c.curve_to(208, 108, 214, 108, 218, 106); c.close_path()
        fill_stroke(c, BELLY, 2.5)
        # Body.
        c.move_to(216, 104)
        c.curve_to(222, 84, 262, 82, 284, 96)
        c.curve_to(298, 106, 292, 130, 270, 134)
        c.curve_to(250, 140, 224, 138, 216, 122)
        c.curve_to(212, 114, 212, 108, 216, 104)
        c.close_path()
        fill_stroke(c, FUR)
        # Belly patch.
        c.move_to(232, 130); c.curve_to(248, 138, 266, 136, 280, 128)
        c.curve_to(268, 126, 246, 126, 232, 130); c.close_path()
        c.set_source_rgb(*BELLY); c.fill()
        # Near legs.
        leg(c, (230, 126), (212, 142), (210, 168), FUR)
        leg(c, (276, 128), (302, 130), (324, 126), FUR)
        # Neck.
        c.move_to(268, 98); c.curve_to(284, 84, 292, 66, 304, 56)
        c.line_to(326, 74); c.curve_to(316, 92, 304, 112, 288, 122)
        c.curve_to(276, 120, 266, 110, 268, 98); c.close_path()
        fill_stroke(c, FUR)
        # Harness collar and bells.
        c.move_to(266, 100); c.curve_to(274, 110, 284, 122, 290, 124)
        c.set_line_width(7); c.set_source_rgb(*OUTLINE); c.stroke_preserve()
        c.set_line_width(4); c.set_source_rgb(*STRAP); c.stroke()
        for p in ((272, 110), (282, 120)):
            c.arc(p[0], p[1] + 5, 4.2, 0, 2 * math.pi)
            c.set_source_rgb(*GOLD); c.fill_preserve()
            c.set_source_rgb(*OUTLINE); c.set_line_width(1.8); c.stroke()
    # Antlers (behind the head).
    antler(c, (300, 54), [[(296, 36), (290, 18)], [(296, 36), (308, 24)], [(290, 28), (278, 24)]])
    antler(c, (310, 56), [[(318, 38), (326, 22)], [(318, 38), (332, 36)]])
    # Far ear, head, near ear.
    c.save(); c.translate(300, 52); c.rotate(-0.9)
    c.move_to(0, 0); c.curve_to(-4, -16, 10, -22, 14, -4); c.close_path()
    c.restore(); fill_stroke(c, FUR_DARK, 2.5)
    c.move_to(298, 60)
    c.curve_to(298, 44, 322, 44, 332, 60)
    c.curve_to(342, 66, 352, 76, 352, 86)
    c.curve_to(350, 96, 336, 98, 324, 94)
    c.curve_to(308, 92, 298, 76, 298, 60)
    c.close_path()
    fill_stroke(c, FUR)
    # Muzzle.
    c.move_to(330, 78); c.curve_to(342, 72, 354, 80, 352, 90)
    c.curve_to(348, 98, 334, 98, 326, 92); c.close_path()
    c.set_source_rgb(*BELLY); c.fill()
    c.save(); c.translate(306, 56); c.rotate(-0.4)
    c.move_to(0, 0); c.curve_to(-4, -16, 12, -22, 16, -4); c.curve_to(10, 2, 4, 4, 0, 0)
    c.restore(); fill_stroke(c, FUR, 2.5)
    # Eye.
    c.arc(322, 70, 4.6, 0, 2 * math.pi); c.set_source_rgb(1, 1, 1); c.fill()
    c.arc(323.5, 70.5, 2.6, 0, 2 * math.pi); c.set_source_rgb(0.1, 0.07, 0.05); c.fill()
    # Smile.
    c.move_to(336, 96); c.curve_to(340, 99, 346, 98, 348, 95)
    c.set_source_rgb(*OUTLINE); c.set_line_width(2); c.stroke()
    # Nose, with outline and highlight.
    c.arc(NOSE_C[0], NOSE_C[1], NOSE_R + 2.2, 0, 2 * math.pi); c.set_source_rgb(*OUTLINE); c.fill()
    nose_only(c)
    c.arc(NOSE_C[0] - 3.5, NOSE_C[1] - 3.8, 3.2, 0, 2 * math.pi)
    c.set_source_rgba(1, 1, 1, 0.75); c.fill()


def surface_to_image(s):
    s.flush()
    buf = s.get_data()
    a = np.frombuffer(buf, dtype=np.uint8).reshape(s.get_height(), s.get_stride() // 4, 4)[:, : s.get_width()]
    a = a[..., [2, 1, 0, 3]].astype(np.float32)   # BGRA premultiplied -> RGBA
    al = a[..., 3:4]
    rgb = np.where(al > 0, a[..., :3] * 255.0 / np.maximum(al, 1), 0)
    return Image.fromarray(np.concatenate([rgb, al], axis=-1).clip(0, 255).astype(np.uint8), "RGBA")


def render_reindeer():
    s = cairo.ImageSurface(cairo.FORMAT_ARGB32, W, H)
    c = cairo.Context(s)
    c.set_antialias(cairo.ANTIALIAS_BEST)
    reindeer(c)
    return surface_to_image(s)


def measure_nose():
    s = cairo.ImageSurface(cairo.FORMAT_ARGB32, W, H)
    c = cairo.Context(s)
    c.set_antialias(cairo.ANTIALIAS_BEST)
    nose_only(c)
    s.flush()
    a = np.array(surface_to_image(s).getchannel("A"), dtype=np.float64)
    ys, xs = np.mgrid[0:H, 0:W]
    # Pixel centres are at +0.5; the anchor is a point on the image's px grid.
    return (float((a * (xs + 0.5)).sum() / a.sum()), float((a * (ys + 0.5)).sum() / a.sum()))


def composite(facing):
    deer = render_reindeer()
    sleigh = Image.open(LAYERS / f"sleigh-{facing}.webp").convert("RGBA")
    out = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    if facing == "west":
        deer = deer.transpose(Image.FLIP_LEFT_RIGHT)
    sx = EAST_SLEIGH_X if facing == "east" else WEST_SLEIGH_X
    out.alpha_composite(sleigh, (sx, 0))
    out.alpha_composite(deer)
    return out


def favicon():
    """Rasterise public/favicon.svg to the 32px PNG fallback with headless Chrome."""
    import subprocess, tempfile
    with tempfile.TemporaryDirectory() as t:
        big = Path(t) / "f.png"
        subprocess.run(["google-chrome", "--headless=new", "--no-sandbox", "--disable-gpu",
                        "--default-background-color=00000000", "--window-size=256,256",
                        f"--screenshot={big}", (ROOT / "public" / "favicon.svg").as_uri()],
                       check=True, capture_output=True)
        Image.open(big).convert("RGBA").crop((0, 0, 256, 256)).resize((32, 32), Image.LANCZOS).save(
            ROOT / "public" / "favicon-32.png", optimize=True)


def main():
    nx, ny = measure_nose()
    anchors = {
        "scale": SCALE, "size_css": [W / SCALE, round(H / SCALE, 1)], "size_px": [W, H],
        "east": {"px": [round(nx, 2), round(ny, 2)]},
        "west": {"px": [round(W - nx, 2), round(ny, 2)]},
    }
    for k in ("east", "west"):
        px = anchors[k]["px"]
        anchors[k]["css"] = [round(px[0] / SCALE, 1), round(px[1] / SCALE, 1)]
    (LAYERS / "anchors.json").write_text(json.dumps(anchors, indent=2) + "\n")
    for facing, name in (("east", "marker.webp"), ("west", "marker-west.webp")):
        composite(facing).save(IMG / name, lossless=True, method=6)
    favicon()
    print(json.dumps(anchors))


if __name__ == "__main__":
    main()
