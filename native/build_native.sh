#!/bin/bash
set -euo pipefail

NATIVE_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$NATIVE_DIR/.." && pwd)"
DIST_DIR="$NATIVE_DIR/dist"
APP_BUNDLE="$DIST_DIR/WhalePet.app"
CONTENTS="$APP_BUNDLE/Contents"
MACOS_DIR="$CONTENTS/MacOS"
RES_DIR="$CONTENTS/Resources"

APP_VERSION="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1], encoding="utf-8")).get("version", "1.1.0"))' "$ROOT_DIR/package.json")"

echo "[1/5] Generating 4 Moe Whale-Girl V3 spritesheets..."
python3 "$NATIVE_DIR/Scripts/generate_whale_sprites.py"

echo "[2/5] Compiling Swift 6 release binary (v$APP_VERSION, WMO + dead_strip)..."
mkdir -p "$NATIVE_DIR/.build/release"
BIN_PATH="$NATIVE_DIR/.build/release/WhalePet"
SDK_PATH="$(xcrun --show-sdk-path)"
SWIFT_FILES=()
while IFS= read -r -d '' f; do
    SWIFT_FILES+=("$f")
done < <(find "$NATIVE_DIR/Sources/WhalePet" -name "*.swift" -print0 | sort -z)

swiftc -O -whole-module-optimization -parse-as-library \
    -sdk "$SDK_PATH" \
    -target "arm64-apple-macosx14.0" \
    -swift-version 6 \
    -Xlinker -dead_strip \
    -Xlinker -sectcreate -Xlinker __RESTRICT -Xlinker __restrict -Xlinker /dev/null \
    -framework AppKit \
    -framework SwiftUI \
    -framework Carbon \
    -framework Network \
    -framework ImageIO \
    "${SWIFT_FILES[@]}" \
    -o "$BIN_PATH"

strip -x "$BIN_PATH"

echo "[3/5] Assembling WhalePet.app bundle..."
rm -rf "$APP_BUNDLE"
mkdir -p "$MACOS_DIR" "$RES_DIR/Sprites"

cp "$BIN_PATH" "$MACOS_DIR/WhalePet"
chmod +x "$MACOS_DIR/WhalePet"
cp "$NATIVE_DIR/Resources/Sprites/"*.png "$RES_DIR/Sprites/"

# Generate crisp macOS .icns directly from Little Whale-Girl (whale-chan) idle frame
python3 - "$NATIVE_DIR/Resources/Sprites/whale-chan-spritesheet-v3.png" "$RES_DIR/AppIcon.icns" <<'PY'
import struct, zlib, sys
src, dst = sys.argv[1], sys.argv[2]
with open(src, "rb") as f:
    data = f.read()
pos = 8
w = h = 0
idat = bytearray()
while pos < len(data):
    ln = struct.unpack(">I", data[pos:pos+4])[0]
    tag = data[pos+4:pos+8]
    body = data[pos+8:pos+8+ln]
    pos += 12 + ln
    if tag == b"IHDR":
        w, h = struct.unpack(">II", body[:8])
    elif tag == b"IDAT":
        idat.extend(body)
raw = zlib.decompress(bytes(idat))
stride = w * 4 + 1

def make_square_png(out_sz):
    scale = out_sz // 256
    out = bytearray(out_sz * out_sz * 4)
    for y in range(208):
        row_start = y * stride + 1
        for x in range(192):
            p = raw[row_start + x*4 : row_start + x*4 + 4]
            if p[3] == 0: continue
            ox = (x + 32) * scale
            oy = (y + 24) * scale
            row_rep = p * scale
            for dy in range(scale):
                idx = ((oy + dy) * out_sz + ox) * 4
                out[idx:idx + 4 * scale] = row_rep
    def chunk(tag, d):
        return struct.pack(">I", len(d)) + tag + d + struct.pack(">I", zlib.crc32(tag + d) & 0xFFFFFFFF)
    enc = bytearray()
    for y in range(out_sz):
        enc.append(0)
        enc.extend(out[y*out_sz*4:(y+1)*out_sz*4])
    ihdr = struct.pack(">IIBBBBB", out_sz, out_sz, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(enc), 6)) + chunk(b"IEND", b"")

icns_body = bytearray()
for ostype, sz in ((b"ic08", 256), (b"ic09", 512), (b"ic10", 1024)):
    png_bytes = make_square_png(sz)
    icns_body.extend(ostype)
    icns_body.extend(struct.pack(">I", len(png_bytes) + 8))
    icns_body.extend(png_bytes)

icns = b"icns" + struct.pack(">I", len(icns_body) + 8) + bytes(icns_body)
with open(dst, "wb") as f:
    f.write(icns)
PY

echo "[4/5] Writing Info.plist (version $APP_VERSION)..."
cat > "$CONTENTS/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key>
    <string>zh_CN</string>
    <key>CFBundleDisplayName</key>
    <string>小鲸娘 · DeepSeek Pet</string>
    <key>CFBundleExecutable</key>
    <string>WhalePet</string>
    <key>CFBundleIconFile</key>
    <string>AppIcon</string>
    <key>CFBundleIdentifier</key>
    <string>com.deepseek.dsh.whalepet</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleName</key>
    <string>WhalePet</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>${APP_VERSION}</string>
    <key>CFBundleVersion</key>
    <string>1</string>
    <key>LSMinimumSystemVersion</key>
    <string>14.0</string>
    <key>LSUIElement</key>
    <true/>
    <key>NSHighResolutionCapable</key>
    <true/>
    <key>NSSupportsAutomaticGraphicsSwitching</key>
    <true/>
    <key>NSAppTransportSecurity</key>
    <dict>
        <key>NSAllowsLocalNetworking</key>
        <true/>
    </dict>
</dict>
</plist>
PLIST

echo "[5/5] Code signing bundle (Hardened Runtime + strict verification)..."
SIGN_ID="${WHALE_PET_SIGN_IDENTITY:--}"
SIGN_ARGS=(--force --options runtime --sign "$SIGN_ID")
if [[ "$SIGN_ID" != "-" ]]; then
    SIGN_ARGS+=(--timestamp)
fi
codesign "${SIGN_ARGS[@]}" "$APP_BUNDLE"
codesign --verify --strict --verbose=2 "$APP_BUNDLE"

echo "SUCCESS: Built $APP_BUNDLE (v$APP_VERSION)"
ls -lh "$APP_BUNDLE/Contents/MacOS/WhalePet"
