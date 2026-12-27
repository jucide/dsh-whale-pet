#!/usr/bin/env python3
"""
Sync built-in V3 Moe Whale-Girl spritesheets into desktop/ui/sprites/ and
generate crisp pixel-art Tauri v2 PNG/ICO icons from whale-chan idle frame (0, 0).

Zero external Python packages required (stdlib only: os, pathlib, struct, sys, tempfile, zlib).
Supports `--check` to verify existing synced assets match generated output without writing.
"""

from __future__ import annotations

import os
import struct
import sys
import tempfile
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SPRITE_NAMES = (
    "whale-chan-spritesheet-v3.png",
    "sakura-whale-spritesheet-v3.png",
    "starlight-whale-spritesheet-v3.png",
    "snow-beluga-spritesheet-v3.png",
)
EXPECTED_W = 1536
EXPECTED_H = 3536
CELL_W = 192
CELL_H = 208


def atomic_write_bytes(dst: Path, payload: bytes) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{dst.name}.", suffix=".tmp", dir=str(dst.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(payload)
            f.flush()
        os.replace(tmp_path, dst)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def locate_source_sprites_dir() -> Path:
    dist_dir = ROOT / "native" / "dist" / "WhalePet.app" / "Contents" / "Resources" / "Sprites"
    res_dir = ROOT / "native" / "Resources" / "Sprites"
    dist_ok = all((dist_dir / name).is_file() for name in SPRITE_NAMES)
    res_ok = all((res_dir / name).is_file() for name in SPRITE_NAMES)

    if dist_ok and res_ok:
        for name in SPRITE_NAMES:
            if (dist_dir / name).read_bytes() != (res_dir / name).read_bytes():
                raise ValueError(
                    f"Sprite drift detected between {dist_dir / name} and {res_dir / name}; "
                    f"re-run native/build_native.sh"
                )
        return dist_dir
    if dist_ok:
        return dist_dir
    if res_ok:
        return res_dir
    raise FileNotFoundError(
        "Could not locate all 4 built-in V3 spritesheets in native/dist/WhalePet.app or native/Resources/Sprites"
    )


def verify_png_v3_rgba(path: Path) -> bytes:
    data = path.read_bytes()
    if len(data) < 33 or data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"Invalid PNG signature: {path}")

    pos = 8
    seen_ihdr = False
    seen_iend = False
    idat_bytes = 0
    while pos + 12 <= len(data):
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        tag = data[pos + 4 : pos + 8]
        body_start = pos + 8
        body_end = body_start + length
        crc_end = body_end + 4
        if crc_end > len(data):
            raise ValueError(f"Truncated PNG chunk {tag!r} in {path}")
        body = data[body_start:body_end]
        expected_crc = struct.unpack(">I", data[body_end:crc_end])[0]
        actual_crc = zlib.crc32(tag + body) & 0xFFFFFFFF
        if actual_crc != expected_crc:
            raise ValueError(f"CRC mismatch in chunk {tag!r} of {path}")

        if not seen_ihdr:
            if tag != b"IHDR" or length != 13:
                raise ValueError(f"First PNG chunk must be 13-byte IHDR: {path}")
            w, h, bit_depth, color_type, comp, filt, interlace = struct.unpack(">IIBBBBB", body)
            if (w, h, bit_depth, color_type, comp, filt, interlace) != (
                EXPECTED_W,
                EXPECTED_H,
                8,
                6,
                0,
                0,
                0,
            ):
                raise ValueError(
                    f"Unexpected PNG spec for {path.name}: {w}x{h} bd={bit_depth} ct={color_type}"
                )
            seen_ihdr = True
        elif tag == b"IDAT":
            idat_bytes += length
        elif tag == b"IEND":
            if length != 0:
                raise ValueError(f"Non-empty IEND chunk in {path}")
            seen_iend = True
            pos = crc_end
            break
        pos = crc_end

    if not seen_ihdr or not seen_iend or idat_bytes == 0:
        raise ValueError(f"Incomplete PNG structure in {path}")
    return data


def decode_png_rgba(data: bytes, label: str) -> tuple[int, int, bytes]:
    """Minimal stdlib PNG decoder supporting 8-bit RGBA (color_type=6, filters 0-4)."""
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"Not a PNG: {label}")
    pos = 8
    width = height = 0
    idat = bytearray()
    while pos + 12 <= len(data):
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        tag = data[pos + 4 : pos + 8]
        body = data[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if tag == b"IHDR":
            width, height, bit_depth, color_type, comp, filt, interlace = struct.unpack(
                ">IIBBBBB", body[:13]
            )
            if (bit_depth, color_type, comp, filt, interlace) != (8, 6, 0, 0, 0):
                raise ValueError(f"Unsupported PNG format in {label}")
        elif tag == b"IDAT":
            idat.extend(body)
        elif tag == b"IEND":
            break

    raw = zlib.decompress(bytes(idat))
    bpp = 4
    stride = width * bpp
    out = bytearray(height * stride)
    prev_row = bytearray(stride)

    def paeth(a: int, b: int, c: int) -> int:
        p = a + b - c
        pa = abs(p - a)
        pb = abs(p - b)
        pc = abs(p - c)
        if pa <= pb and pa <= pc:
            return a
        if pb <= pc:
            return b
        return c

    for y in range(height):
        src_off = y * (stride + 1)
        filter_type = raw[src_off]
        row = bytearray(raw[src_off + 1 : src_off + 1 + stride])
        if filter_type == 1:  # Sub
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 0xFF
        elif filter_type == 2:  # Up
            for i in range(stride):
                row[i] = (row[i] + prev_row[i]) & 0xFF
        elif filter_type == 3:  # Average
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + ((left + prev_row[i]) >> 1)) & 0xFF
        elif filter_type == 4:  # Paeth
            for i in range(stride):
                a = row[i - bpp] if i >= bpp else 0
                b = prev_row[i]
                c = prev_row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + paeth(a, b, c)) & 0xFF
        elif filter_type != 0:
            raise ValueError(f"Unsupported PNG filter type {filter_type}")
        out[y * stride : (y + 1) * stride] = row
        prev_row = row

    return width, height, bytes(out)


def encode_png_rgba(width: int, height: int, rgba: bytes) -> bytes:
    def chunk(tag: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(tag + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", crc)

    stride = width * 4
    scanlines = bytearray(height * (stride + 1))
    for y in range(height):
        dst_off = y * (stride + 1)
        scanlines[dst_off] = 0
        scanlines[dst_off + 1 : dst_off + 1 + stride] = rgba[y * stride : (y + 1) * stride]

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(scanlines), 6))
        + chunk(b"IEND", b"")
    )


def render_centered_square_icon(sheet_w: int, sheet_rgba: bytes, out_size: int) -> bytes:
    """Nearest-neighbor scale cell (0, 0) (192x208) centered into out_size x out_size."""
    canvas = 224
    pad_x = (canvas - CELL_W) // 2  # 16
    pad_y = (canvas - CELL_H) // 2  # 8
    out = bytearray(out_size * out_size * 4)
    sheet_stride = sheet_w * 4

    for y in range(out_size):
        vy = (y * canvas) // out_size
        sy = vy - pad_y
        if sy < 0 or sy >= CELL_H:
            continue
        src_row = sy * sheet_stride
        dst_row = y * out_size * 4
        for x in range(out_size):
            vx = (x * canvas) // out_size
            sx = vx - pad_x
            if sx < 0 or sx >= CELL_W:
                continue
            soff = src_row + sx * 4
            doff = dst_row + x * 4
            out[doff : doff + 4] = sheet_rgba[soff : soff + 4]

    return encode_png_rgba(out_size, out_size, bytes(out))


def build_ico(png_entries: list[tuple[int, bytes]]) -> bytes:
    """Create a multi-resolution Windows ICO container embedding PNG frames."""
    count = len(png_entries)
    header = struct.pack("<HHH", 0, 1, count)
    dir_entries = bytearray()
    payloads = bytearray()
    offset = 6 + count * 16
    for size, png_bytes in png_entries:
        dim = 0 if size >= 256 else size
        dir_entries.extend(
            struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(png_bytes), offset)
        )
        payloads.extend(png_bytes)
        offset += len(png_bytes)
    return header + bytes(dir_entries) + bytes(payloads)


def main() -> int:
    check_only = "--check" in sys.argv[1:]
    src_dir = locate_source_sprites_dir()
    dst_sprites = ROOT / "desktop" / "ui" / "sprites"
    dst_icons = ROOT / "desktop" / "src-tauri" / "icons"

    sprite_bytes: dict[str, bytes] = {}
    for name in SPRITE_NAMES:
        sprite_bytes[name] = verify_png_v3_rgba(src_dir / name)

    whale_bytes = sprite_bytes["whale-chan-spritesheet-v3.png"]
    sheet_w, _, sheet_rgba = decode_png_rgba(whale_bytes, "whale-chan-spritesheet-v3.png")

    png_32 = render_centered_square_icon(sheet_w, sheet_rgba, 32)
    png_48 = render_centered_square_icon(sheet_w, sheet_rgba, 48)
    png_128 = render_centered_square_icon(sheet_w, sheet_rgba, 128)
    png_256 = render_centered_square_icon(sheet_w, sheet_rgba, 256)
    ico_bytes = build_ico([(32, png_32), (48, png_48), (128, png_128), (256, png_256)])

    outputs: list[tuple[Path, bytes]] = [
        (dst_sprites / name, payload) for name, payload in sprite_bytes.items()
    ] + [
        (dst_icons / "32x32.png", png_32),
        (dst_icons / "128x128.png", png_128),
        (dst_icons / "128x128@2x.png", png_256),
        (dst_icons / "icon.png", png_256),
        (dst_icons / "icon.ico", ico_bytes),
    ]

    if check_only:
        drifted: list[str] = []
        for dst, expected in outputs:
            if not dst.is_file() or dst.read_bytes() != expected:
                drifted.append(str(dst.relative_to(ROOT)))
        if drifted:
            print(
                f"[sync_desktop_assets] Asset drift detected: {', '.join(drifted)}",
                file=sys.stderr,
            )
            return 1
        print(f"[sync_desktop_assets] Verified {len(outputs)} synced sprites/icons are up to date.")
        return 0

    for dst, payload in outputs:
        if dst.is_file() and dst.read_bytes() == payload:
            continue
        atomic_write_bytes(dst, payload)

    print(
        f"[sync_desktop_assets] Synced {len(SPRITE_NAMES)} V3 sprites -> {dst_sprites.relative_to(ROOT)} "
        f"and generated 5 Tauri icons -> {dst_icons.relative_to(ROOT)}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
