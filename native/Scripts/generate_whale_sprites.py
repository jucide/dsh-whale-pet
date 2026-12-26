#!/usr/bin/env python3
"""Generate 4 original V3 pixel-art spritesheets (1536x3536 RGBA, 8x17 grid of 192x208 cells)
for DeepSeek Harness Little Whale-Girl Pet (萌化小鲸娘).

High-craft 32x34 chibi anime pixel grid (scaled 6x -> 192x204, centered in 192x208):
- Vibrant DeepSeek Whale Hoodie with rounded whale dome, cute hood eyes, white scalloped trim
- Contrasting silky anime hair (ice-silver / cream / rose-gold) with bangs & side locks
- Sparkling anime eyes (16-direction gaze tracking!) + rosy blush + delicate kawaii mouth
- Adorable whale-fin sleeves + scalloped whale belly + bouncy curved whale fluke tail!
"""
import math
import struct
import zlib
from pathlib import Path

CELL_W, CELL_H = 192, 208
COLS, ROWS = 8, 17
IMG_W, IMG_H = CELL_W * COLS, CELL_H * ROWS
GRID_W, GRID_H = 32, 34
SCALE = 6
OFF_X = (CELL_W - GRID_W * SCALE) // 2
OFF_Y = (CELL_H - GRID_H * SCALE) // 2

OUTLINE = (28, 32, 58, 255)
WHITE = (255, 255, 255, 255)
SKIN = (255, 234, 222, 255)
SKIN_SHADE = (244, 208, 192, 255)
BLUSH = (255, 146, 174, 240)
EYE_DARK = (30, 34, 68, 255)
MOUTH_PINK = (232, 108, 138, 255)
GOLD = (255, 214, 72, 255)
AMBER = (255, 168, 46, 255)
MINT = (72, 224, 152, 255)
RED = (242, 82, 92, 255)

PALETTES = {
    "whale-chan": {
        "name": "深海小鲸娘 · DeepWhale",
        "hood_main": (68, 118, 254, 255),      # DeepSeek signature vibrant sapphire blue
        "hood_dark": (42, 80, 212, 255),
        "hood_light": (132, 180, 255, 255),
        "hood_trim": (238, 248, 255, 255),     # Crisp white whale-hood inner trim
        "hair_main": (218, 236, 255, 255),     # Silky ice-silver anime hair (high contrast!)
        "hair_shade": (152, 192, 242, 255),
        "hair_light": (255, 255, 255, 255),
        "belly": (244, 250, 255, 255),
        "belly_line": (196, 220, 248, 255),
        "spout": (106, 234, 255, 255),
        "spout_hi": (218, 252, 255, 255),
        "ribbon": (255, 106, 158, 255),        # Cute coral-pink sailor bow
        "eye_iris": (56, 128, 255, 255),
        "shoe": (46, 84, 206, 255),
    },
    "sakura-whale": {
        "name": "樱花小鲸娘 · Sakura",
        "hood_main": (248, 138, 182, 255),
        "hood_dark": (210, 92, 142, 255),
        "hood_light": (255, 194, 218, 255),
        "hood_trim": (255, 246, 250, 255),
        "hair_main": (255, 236, 214, 255),     # Warm creamy-blonde anime hair
        "hair_shade": (236, 192, 162, 255),
        "hair_light": (255, 252, 244, 255),
        "belly": (255, 248, 252, 255),
        "belly_line": (246, 212, 228, 255),
        "spout": (255, 178, 214, 255),
        "spout_hi": (255, 236, 246, 255),
        "ribbon": (108, 198, 255, 255),
        "eye_iris": (234, 92, 148, 255),
        "shoe": (206, 92, 138, 255),
    },
    "starlight-whale": {
        "name": "星海小鲸娘 · Starlight",
        "hood_main": (118, 96, 246, 255),
        "hood_dark": (74, 56, 190, 255),
        "hood_light": (172, 154, 255, 255),
        "hood_trim": (244, 240, 255, 255),
        "hair_main": (238, 226, 255, 255),     # Lavender-silver starry hair
        "hair_shade": (182, 162, 234, 255),
        "hair_light": (255, 255, 255, 255),
        "belly": (246, 242, 255, 255),
        "belly_line": (212, 202, 248, 255),
        "spout": (255, 220, 102, 255),
        "spout_hi": (255, 246, 204, 255),
        "ribbon": (92, 232, 255, 255),
        "eye_iris": (132, 102, 255, 255),
        "shoe": (76, 60, 186, 255),
    },
    "snow-beluga": {
        "name": "白鲸小团子 · Beluga",
        "hood_main": (234, 244, 255, 255),
        "hood_dark": (166, 196, 232, 255),
        "hood_light": (255, 255, 255, 255),
        "hood_trim": (188, 224, 255, 255),
        "hair_main": (124, 174, 246, 255),     # Soft sky-blue bob hair contrasting white beluga hood!
        "hair_shade": (82, 132, 212, 255),
        "hair_light": (196, 232, 255, 255),
        "belly": (255, 255, 255, 255),
        "belly_line": (206, 228, 248, 255),
        "spout": (96, 226, 248, 255),
        "spout_hi": (228, 252, 255, 255),
        "ribbon": (255, 132, 174, 255),
        "eye_iris": (62, 148, 244, 255),
        "shoe": (132, 178, 228, 255),
    },
}


class PixelCanvas:
    def __init__(self, w=GRID_W, h=GRID_H):
        self.w = w
        self.h = h
        self.px = [[(0, 0, 0, 0) for _ in range(w)] for _ in range(h)]

    def set(self, x, y, color):
        ix, iy = int(round(x)), int(round(y))
        if 0 <= ix < self.w and 0 <= iy < self.h:
            self.px[iy][ix] = color

    def rect(self, x0, y0, x1, y1, color):
        for y in range(int(round(y0)), int(round(y1)) + 1):
            for x in range(int(round(x0)), int(round(x1)) + 1):
                self.set(x, y, color)

    def ellipse(self, cx, cy, rx, ry, color):
        for y in range(self.h):
            for x in range(self.w):
                dx = (x - cx) / max(0.1, rx)
                dy = (y - cy) / max(0.1, ry)
                if dx * dx + dy * dy <= 1.0:
                    self.set(x, y, color)

    def add_outline(self, outline_color=OUTLINE):
        to_outline = []
        for y in range(self.h):
            for x in range(self.w):
                if self.px[y][x][3] == 0:
                    for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
                        if 0 <= nx < self.w and 0 <= ny < self.h and self.px[ny][nx][3] > 200:
                            to_outline.append((x, y))
                            break
        for x, y in to_outline:
            self.px[y][x] = outline_color


def draw_whale_girl(
    pal,
    bob_y=0,
    face_dx=0,
    face_dy=0,
    gaze_dx=0,
    gaze_dy=0,
    blink=False,
    mood="idle",
    wave_phase=0,
    step_phase=0,
    tail_wag=0,
    lean_x=0,
    spout_phase=0,
    prop=None,
):
    c = PixelCanvas()
    cx = 15.0 + lean_x
    cy_head = 14 + bob_y
    cy_body = 23 + bob_y

    # 1. Iconic Bouncy Whale Fluke Tail sticking out clearly to the right (or left when leaning right)
    tdir = 1 if lean_x <= 0 else -1
    tx = int(round(cx + tdir * 6))
    ty = int(round(cy_body + 2 + tail_wag))
    # Tail stem curving outward
    c.rect(tx, ty, tx + tdir * 2, ty + 2, pal["hood_dark"])
    c.set(tx + tdir, ty + 1, pal["hood_main"])
    c.set(tx + tdir * 2, ty, pal["hood_main"])
    # Distinct twin whale fluke tips!
    c.rect(tx + tdir * 3, ty - 2, tx + tdir * 4, ty - 1, pal["hood_main"])
    c.set(tx + tdir * 4, ty - 2, pal["hood_light"])
    c.set(tx + tdir * 5, ty - 2, pal["hood_main"])
    c.rect(tx + tdir * 3, ty + 1, tx + tdir * 5, ty + 2, pal["hood_main"])
    c.set(tx + tdir * 5, ty + 2, pal["hood_dark"])

    # 2. Cute legs & whale-boots
    l_foot_y = int(round(cy_body + 6 + (1 if step_phase == 1 else (-1 if step_phase == 2 else 0))))
    r_foot_y = int(round(cy_body + 6 + (-1 if step_phase == 1 else (1 if step_phase == 2 else 0))))
    l_foot_x = int(round(cx - 3 + (1 if step_phase == 1 else (-1 if step_phase == 2 else 0))))
    r_foot_x = int(round(cx + 1 + (-1 if step_phase == 1 else (1 if step_phase == 2 else 0))))
    c.rect(l_foot_x, cy_body + 4, l_foot_x + 2, l_foot_y, WHITE)
    c.rect(r_foot_x, cy_body + 4, r_foot_x + 2, r_foot_y, WHITE)
    c.rect(l_foot_x - 1, l_foot_y, l_foot_x + 2, l_foot_y + 1, pal["shoe"])
    c.rect(r_foot_x, r_foot_y, r_foot_x + 3, r_foot_y + 1, pal["shoe"])

    # 3. Oversized Cute Whale Hoodie Torso
    c.ellipse(cx, cy_body + 1, 5.8, 4.4, pal["hood_main"])
    c.rect(cx - 5, cy_body + 1, cx + 5, cy_body + 4, pal["hood_main"])
    c.rect(cx - 5, cy_body + 4, cx + 5, cy_body + 4, pal["hood_dark"])
    # Scalloped white whale-belly apron
    c.rect(cx - 3, cy_body, cx + 3, cy_body + 3, pal["belly"])
    c.rect(cx - 2, cy_body + 4, cx + 2, cy_body + 4, pal["belly"])
    c.set(cx - 1, cy_body + 1, pal["belly_line"])
    c.set(cx - 1, cy_body + 2, pal["belly_line"])
    c.set(cx + 1, cy_body + 1, pal["belly_line"])
    c.set(cx + 1, cy_body + 2, pal["belly_line"])
    # Cute sailor ribbon bow at collar
    c.rect(cx - 2, cy_body - 1, cx + 2, cy_body - 1, pal["ribbon"])
    c.set(cx - 1, cy_body, pal["ribbon"])
    c.set(cx + 1, cy_body, pal["ribbon"])
    c.set(cx, cy_body - 1, WHITE)

    # 4. Whale-Fin Hoodie Sleeves (expressive poses!)
    if mood == "wave":
        # Left sleeve cozy at side; right whale-fin sleeve raised high waving!
        c.rect(cx - 8, cy_body, cx - 5, cy_body + 2, pal["hood_main"])
        c.set(cx - 7, cy_body, pal["hood_light"])
        w_off = -1 if wave_phase % 2 == 1 else 0
        c.rect(cx + 5, cy_body - 1, cx + 7, cy_body + 1, pal["hood_main"])
        c.rect(cx + 7, cy_body - 3 + w_off, cx + 9, cy_body - 1 + w_off, pal["hood_main"])
        c.set(cx + 8, cy_body - 3 + w_off, pal["hood_light"])
        c.rect(cx + 8, cy_body - 4 + w_off, cx + 9, cy_body - 4 + w_off, SKIN)
    elif mood in ("excited", "review"):
        c.rect(cx - 9, cy_body - 3, cx - 6, cy_body, pal["hood_main"])
        c.set(cx - 8, cy_body - 3, pal["hood_light"])
        c.set(cx - 8, cy_body - 4, SKIN)
        c.rect(cx + 6, cy_body - 3, cx + 9, cy_body, pal["hood_main"])
        c.set(cx + 8, cy_body - 3, pal["hood_light"])
        c.set(cx + 8, cy_body - 4, SKIN)
    elif mood == "running":
        la_dy = -1 if step_phase == 1 else 1
        ra_dy = 1 if step_phase == 1 else -1
        c.rect(cx - 8, cy_body - 1 + la_dy, cx - 5, cy_body + 1 + la_dy, pal["hood_main"])
        c.rect(cx + 5, cy_body - 1 + ra_dy, cx + 8, cy_body + 1 + ra_dy, pal["hood_main"])
    elif mood == "waiting":
        c.rect(cx - 8, cy_body, cx - 5, cy_body + 2, pal["hood_main"])
        c.rect(cx + 4, cy_body - 2, cx + 7, cy_body + 1, pal["hood_main"])
        c.set(cx + 4, cy_body - 2, SKIN)
    else:
        c.rect(cx - 8, cy_body, cx - 5, cy_body + 2, pal["hood_main"])
        c.set(cx - 7, cy_body, pal["hood_light"])
        c.rect(cx + 5, cy_body, cx + 8, cy_body + 2, pal["hood_main"])
        c.set(cx + 7, cy_body, pal["hood_light"])

    # 5. Rounded Cute Whale Hoodie Dome
    c.ellipse(cx, cy_head - 1, 9.0, 8.0, pal["hood_main"])
    # Glossy whale dome highlight
    c.ellipse(cx - 1.5, cy_head - 5.5, 4.8, 1.8, pal["hood_light"])
    # Lower hood shadow & cute mini whale ear-fins on hood sides
    c.rect(cx - 8, cy_head + 4, cx - 6, cy_head + 6, pal["hood_dark"])
    c.rect(cx + 6, cy_head + 4, cx + 8, cy_head + 6, pal["hood_dark"])
    c.rect(cx - 10, cy_head - 1, cx - 9, cy_head + 1, pal["hood_main"])
    c.set(cx - 10, cy_head - 1, pal["hood_light"])
    c.rect(cx + 9, cy_head - 1, cx + 10, cy_head + 1, pal["hood_main"])
    c.set(cx + 10, cy_head - 1, pal["hood_light"])

    # Adorable tiny whale eyes on top of the hood!
    c.set(cx - 5, cy_head - 5, EYE_DARK)
    c.set(cx - 5, cy_head - 6, WHITE)
    c.set(cx + 5, cy_head - 5, EYE_DARK)
    c.set(cx + 5, cy_head - 6, WHITE)

    # White scalloped whale-mouth inner hood trim framing her hair!
    c.ellipse(cx + face_dx * 0.6, cy_head + 1 + face_dy * 0.5, 7.2, 6.2, pal["hood_trim"])

    # 6. Contrasting Silky Anime Hair + Cute Face
    fx = cx + face_dx
    fy = cy_head + 1.5 + face_dy
    # Hair back frame inside hood
    c.ellipse(fx, fy - 0.3, 6.5, 5.6, pal["hair_main"])
    # Cute face skin oval
    c.ellipse(fx, fy + 1.0, 5.4, 4.4, SKIN)
    c.rect(fx - 3, fy + 5, fx + 3, fy + 5, SKIN_SHADE)

    # Cute anime bangs with soft shading & glossy highlight
    c.rect(fx - 6, fy - 4, fx + 6, fy - 2, pal["hair_main"])
    for bx, bh in ((-5, 2), (-3, 1), (-1, 2), (1, 1), (3, 2), (5, 2)):
        c.rect(fx + bx, fy - 2, fx + bx, fy - 2 + bh, pal["hair_main"])
        c.set(fx + bx, fy - 2 + bh, pal["hair_shade"])
    # Soft side locks curving down cheeks
    c.rect(fx - 6, fy - 1, fx - 5, fy + 4, pal["hair_main"])
    c.set(fx - 6, fy + 4, pal["hair_shade"])
    c.rect(fx + 5, fy - 1, fx + 6, fy + 4, pal["hair_main"])
    c.set(fx + 6, fy + 4, pal["hair_shade"])
    # Twin hair shine arcs
    c.rect(fx - 4, fy - 3, fx - 2, fy - 3, pal["hair_light"])
    c.rect(fx + 2, fy - 3, fx + 4, fy - 3, pal["hair_light"])

    # 7. Sparkling Anime Eyes (with 16-dir Gaze!) + Rosy Blush + Delicate Kawaii Mouth
    lx = int(round(fx - 3))
    rx = int(round(fx + 2))
    ey = int(round(fy + 0.5))

    # Rosy anime cheeks
    c.rect(lx - 1, ey + 3, lx, ey + 3, BLUSH)
    c.rect(rx + 1, ey + 3, rx + 2, ey + 3, BLUSH)

    if mood == "failed":
        c.set(lx - 1, ey, EYE_DARK); c.set(lx, ey + 1, EYE_DARK); c.set(lx - 1, ey + 2, EYE_DARK)
        c.set(rx + 2, ey, EYE_DARK); c.set(rx + 1, ey + 1, EYE_DARK); c.set(rx + 2, ey + 2, EYE_DARK)
        c.set(lx - 1, ey + 3, pal["spout"])
        c.set(fx - 1, ey + 4, MOUTH_PINK); c.set(fx, ey + 3, MOUTH_PINK); c.set(fx + 1, ey + 4, MOUTH_PINK)
    elif blink or mood in ("happy", "review"):
        # Curved "^ ^" happy eyes
        c.set(lx - 1, ey + 1, EYE_DARK); c.set(lx, ey, EYE_DARK); c.set(lx + 1, ey + 1, EYE_DARK)
        c.set(rx, ey + 1, EYE_DARK); c.set(rx + 1, ey, EYE_DARK); c.set(rx + 2, ey + 1, EYE_DARK)
        # Delicate cute kawaii smile
        c.rect(fx - 1, ey + 3, fx + 1, ey + 3, MOUTH_PINK)
        c.set(fx, ey + 4, MOUTH_PINK)
    else:
        gx = max(-1, min(1, int(round(gaze_dx))))
        gy = max(-1, min(1, int(round(gaze_dy))))
        for ex0 in (lx - 1, rx):
            c.rect(ex0, ey, ex0 + 2, ey + 2, WHITE)
            c.rect(ex0, ey, ex0 + 2, ey, EYE_DARK)
            ix = max(ex0, min(ex0 + 1, ex0 + 1 + gx))
            iy = max(ey, min(ey + 1, ey + 1 + gy))
            c.rect(ix, iy, ix + 1 if ix == ex0 else ix, ey + 2, pal["eye_iris"])
            c.set(ix, iy, EYE_DARK)
            c.set(ex0, ey + 1 if gy > 0 else ey, WHITE)
        # Delicate anime mouth (small & cute, never blocky!)
        if mood in ("excited", "wave"):
            c.rect(fx - 1, ey + 3, fx + 1, ey + 3, MOUTH_PINK)
            c.set(fx, ey + 4, MOUTH_PINK)
        elif mood == "waiting":
            c.set(fx, ey + 3, MOUTH_PINK)
        elif mood == "running":
            c.rect(fx - 1, ey + 3, fx, ey + 3, MOUTH_PINK)
        else:
            # Tiny ":3" kawaii smile
            c.set(fx - 1, ey + 3, MOUTH_PINK)
            c.set(fx, ey + 4, MOUTH_PINK)
            c.set(fx + 1, ey + 3, MOUTH_PINK)

    # 8. Sparkling Water-Spout Ahoge (呆毛水花) on top of Whale Hood!
    sy = int(round(cy_head - 9))
    sx = int(round(cx))
    sp_off = -1 if spout_phase % 2 == 1 else 0
    c.set(sx, sy, pal["spout"])
    c.set(sx, sy - 1 + sp_off, pal["spout"])
    c.set(sx - 1, sy - 2 + sp_off, pal["spout"])
    c.set(sx - 2, sy - 1 + sp_off, pal["spout_hi"])
    c.set(sx + 1, sy - 2 + sp_off, pal["spout"])
    c.set(sx + 2, sy - 1 + sp_off, pal["spout_hi"])

    # 9. Clean Pixel Outline
    c.add_outline(OUTLINE)

    # 10. Floating Status Props
    if prop == "sparkle":
        for px0, py0, col in ((4, 5, GOLD), (27, 6, pal["spout_hi"])):
            c.set(px0, py0, col)
            c.set(px0 - 1, py0, WHITE)
            c.set(px0 + 1, py0, WHITE)
            c.set(px0, py0 - 1, WHITE)
            c.set(px0, py0 + 1, WHITE)
    elif prop == "question":
        qx, qy = 26, 4
        c.rect(qx, qy, qx + 2, qy, AMBER)
        c.set(qx + 2, qy + 1, AMBER)
        c.set(qx + 1, qy + 2, AMBER)
        c.set(qx + 1, qy + 4, AMBER)
    elif prop == "check":
        kx, ky = 25, 4
        c.ellipse(kx + 2, ky + 2, 2.5, 2.5, MINT)
        c.set(kx + 1, ky + 2, WHITE)
        c.set(kx + 2, ky + 3, WHITE)
        c.set(kx + 3, ky + 2, WHITE)
        c.set(kx + 4, ky + 1, WHITE)
    elif prop == "error":
        ex, ey0 = 26, 4
        c.rect(ex, ey0, ex + 1, ey0 + 2, RED)
        c.rect(ex, ey0 + 4, ex + 1, ey0 + 4, RED)
    elif prop == "code":
        bx = 26 if spout_phase % 2 == 0 else 25
        c.rect(bx, 5, bx + 2, 6, pal["spout"])
        c.set(bx + 1, 5, WHITE)
        c.set(4, 7 + (spout_phase % 2), pal["spout_hi"])

    return c


def build_spritesheet(pal_key, pal, out_path):
    buf = bytearray(IMG_W * IMG_H * 4)

    def blit(row, col, canvas):
        base_x = col * CELL_W + OFF_X
        base_y = row * CELL_H + OFF_Y
        for y in range(GRID_H):
            row_px = canvas.px[y]
            for x in range(GRID_W):
                rgba = row_px[x]
                if rgba[3] == 0:
                    continue
                px_bytes = bytes(rgba) * SCALE
                for dy in range(SCALE):
                    py = base_y + y * SCALE + dy
                    if 0 <= py < IMG_H:
                        idx = (py * IMG_W + base_x + x * SCALE) * 4
                        buf[idx : idx + 4 * SCALE] = px_bytes

    for col in range(8):
        bob = -1 if col in (2, 3) else 0
        blink = col == 4
        wag = 1 if col in (1, 2, 5) else 0
        blit(0, col, draw_whale_girl(pal, bob_y=bob, blink=blink, tail_wag=wag, spout_phase=col))

    for col in range(8):
        step = (col % 2) + 1
        bob = -1 if col % 2 == 0 else 0
        blit(1, col, draw_whale_girl(pal, bob_y=bob, face_dx=1, gaze_dx=1, mood="running", step_phase=step, tail_wag=(col % 2), lean_x=1, spout_phase=col))
        blit(2, col, draw_whale_girl(pal, bob_y=bob, face_dx=-1, gaze_dx=-1, mood="running", step_phase=step, tail_wag=(col % 2), lean_x=-1, spout_phase=col))

    for col in range(8):
        bob = -1 if col % 2 == 1 else 0
        blit(3, col, draw_whale_girl(pal, bob_y=bob, mood="wave", wave_phase=col, tail_wag=(col % 2), spout_phase=col, prop="sparkle" if col in (1, 2, 5) else None))

    jump_arc = [0, -2, -4, -3, -1, 0, -2, 0]
    for col in range(8):
        blit(4, col, draw_whale_girl(pal, bob_y=jump_arc[col], mood="excited", tail_wag=-1 if jump_arc[col] < -1 else 0, spout_phase=col, prop="sparkle" if col in (2, 3) else None))

    for col in range(8):
        shake = -1 if col % 2 == 0 else 1
        blit(5, col, draw_whale_girl(pal, bob_y=1, lean_x=shake * 0.5, mood="failed", spout_phase=col, prop="error"))

    for col in range(8):
        bob = -1 if col in (1, 2, 5, 6) else 0
        blit(6, col, draw_whale_girl(pal, bob_y=bob, gaze_dy=-1 if col % 2 == 0 else 0, mood="waiting", tail_wag=(col % 2), spout_phase=col, prop="question"))

    for col in range(8):
        bob = -1 if col % 2 == 0 else 0
        gx = -1 if col % 4 in (0, 1) else 1
        blit(7, col, draw_whale_girl(pal, bob_y=bob, gaze_dx=gx, mood="running", step_phase=(col % 2) + 1, tail_wag=(col % 2), spout_phase=col, prop="code"))

    for col in range(8):
        bob = -2 if col in (1, 2, 5) else 0
        blit(8, col, draw_whale_girl(pal, bob_y=bob, mood="review", tail_wag=1 if col % 2 else -1, spout_phase=col, prop="check"))

    for idx in range(16):
        row = 9 + (idx // 8)
        col = idx % 8
        rad = math.radians(idx * 22.5)
        dx = math.sin(rad)
        dy = -math.cos(rad)
        blit(row, col, draw_whale_girl(
            pal,
            face_dx=dx * 1.1,
            face_dy=dy * 0.7,
            gaze_dx=dx * 1.4,
            gaze_dy=dy * 1.4,
            tail_wag=1 if dx > 0 else 0,
        ))

    dir_specs = [(11, 0, -1), (12, 1, -1), (13, 1, 1), (14, 0, 1), (15, -1, 1), (16, -1, -1)]
    for row, dx, dy in dir_specs:
        for col in range(8):
            step = (col % 2) + 1
            bob = -1 if col % 2 == 0 else 0
            blit(row, col, draw_whale_girl(
                pal,
                bob_y=bob,
                face_dx=dx,
                face_dy=dy * 0.5,
                gaze_dx=dx,
                gaze_dy=dy,
                mood="running",
                step_phase=step,
                tail_wag=(col % 2),
                lean_x=dx,
                spout_phase=col,
            ))

    write_png(out_path, IMG_W, IMG_H, buf)
    print(f"Generated {pal_key} -> {out_path} ({IMG_W}x{IMG_H})")


def write_png(path, w, h, rgba_buf):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = bytearray()
    stride = w * 4
    for y in range(h):
        raw.append(0)
        raw.extend(rgba_buf[y * stride : (y + 1) * stride])

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw), 6)) + chunk(b"IEND", b"")
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_bytes(png)


def build_preview(out_path):
    pw, ph = 860, 260
    buf = bytearray(pw * ph * 4)
    for y in range(ph):
        t = y / max(1, ph - 1)
        r = int(236 + t * 12)
        g = int(244 + t * 8)
        b = 255
        buf[y * pw * 4 : (y + 1) * pw * 4] = bytes((r, g, b, 255)) * pw

    keys = ["whale-chan", "sakura-whale", "starlight-whale", "snow-beluga"]
    for i, k in enumerate(keys):
        pal = PALETTES[k]
        canvas = draw_whale_girl(pal, mood="wave", wave_phase=1, tail_wag=1, spout_phase=1, prop="sparkle")
        bx = 22 + i * 212
        by = 28
        for y in range(GRID_H):
            for x in range(GRID_W):
                rgba = canvas.px[y][x]
                if rgba[3] == 0:
                    continue
                for dy in range(SCALE):
                    py = by + y * SCALE + dy
                    for dx in range(SCALE):
                        px = bx + x * SCALE + dx
                        if 0 <= px < pw and 0 <= py < ph:
                            idx = (py * pw + px) * 4
                            a = rgba[3] / 255.0
                            inv = 1.0 - a
                            buf[idx] = int(rgba[0] * a + buf[idx] * inv)
                            buf[idx + 1] = int(rgba[1] * a + buf[idx + 1] * inv)
                            buf[idx + 2] = int(rgba[2] * a + buf[idx + 2] * inv)
                            buf[idx + 3] = 255
    write_png(out_path, pw, ph, buf)
    print(f"Generated preview -> {out_path}")


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[2]
    sprites_dir = root / "native" / "Resources" / "Sprites"
    sprites_dir.mkdir(parents=True, exist_ok=True)
    for key, pal in PALETTES.items():
        build_spritesheet(key, pal, sprites_dir / f"{key}-spritesheet-v3.png")
    build_preview(root / "assets" / "pets-preview.png")
