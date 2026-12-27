#!/usr/bin/env python3
"""
Cross-file static integrity & contract verifier for dsh-whale-pet Windows Tauri v2 shell.

Stdlib-only Python 3 (uses tomllib on Python 3.11+ with a minimal stdlib fallback; uses Ruby
YAML.safe_load when available).
Verifies:
  1. Cargo.toml (structural parse), build.rs, tauri.conf.json (including strict CSP), capabilities,
     icons, and all 4 built-in V3 1536x3536 8-bit RGBA PNG spritesheets.
  2. Cross-file version parity across package.json, Cargo.toml, tauri.conf.json, and
     lib/release-checksums.json.
  3. Comment-stripped JS <-> Rust IPC cross-reference: commands, generated handlers, whale:// events,
     AND every JS invoke('cmd', { ... }) argument key matched against real non-injected Rust params.
  4. Rust security/platform invariants and delimiter balance across desktop/src-tauri/src/*.rs.
  5. JS syntax (`node --check`), HTML local ./styles/*.css and ./js/*.js wiring, and relative JS
     module imports inside desktop/ui/js/*.js.
  6. GitHub Actions workflow YAML syntax (via ARGV[0]) and required CI/security/release steps.
"""

from __future__ import annotations

import json
import os
import plistlib
import re
import shutil
import struct
import subprocess
import sys
from pathlib import Path
from typing import Any

try:
    import tomllib  # type: ignore[import-not-found]
except ImportError:
    tomllib = None

ROOT = Path(__file__).resolve().parent.parent
UI_DIR = ROOT / "desktop" / "ui"
UI_JS_DIR = UI_DIR / "js"
SPRITES_DIR = UI_DIR / "sprites"
TAURI_DIR = ROOT / "desktop" / "src-tauri"
RUST_SRC_DIR = TAURI_DIR / "src"
WORKFLOW_PATH = ROOT / ".github" / "workflows" / "build-desktop-pet.yml"

EXPECTED_BUILTIN_SPRITES = (
    "whale-chan-spritesheet-v3.png",
    "sakura-whale-spritesheet-v3.png",
    "starlight-whale-spritesheet-v3.png",
    "snow-beluga-spritesheet-v3.png",
)
INJECTED_RUST_PARAM_TYPES = {"State", "AppHandle", "Window", "WebviewWindow"}

passed = 0
failed = 0


def check(name: str, cond: bool, detail: str = "") -> None:
    global passed, failed
    if cond:
        passed += 1
        print(f"  [PASS] {name}" + (f" ({detail})" if detail else ""))
    else:
        failed += 1
        print(f"  [FAIL] {name}" + (f" ({detail})" if detail else ""), file=sys.stderr)


# ---------------------------------------------------------------------------
# Structural TOML loader (tomllib on 3.11+, minimal fallback for < 3.11)
# ---------------------------------------------------------------------------

def _split_toml_top_level(text: str, sep: str) -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    in_str: str | None = None
    esc = False
    depth = 0
    for ch in text:
        if in_str is not None:
            buf.append(ch)
            if in_str == '"' and esc:
                esc = False
            elif in_str == '"' and ch == "\\":
                esc = True
            elif ch == in_str:
                in_str = None
            continue
        if ch in ('"', "'"):
            in_str = ch
            buf.append(ch)
        elif ch in "[{":
            depth += 1
            buf.append(ch)
        elif ch in "]}":
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch == sep and depth == 0:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    parts.append("".join(buf))
    return parts


def _strip_toml_comment(line: str) -> str:
    in_str: str | None = None
    esc = False
    for i, ch in enumerate(line):
        if in_str is not None:
            if in_str == '"' and esc:
                esc = False
            elif in_str == '"' and ch == "\\":
                esc = True
            elif ch == in_str:
                in_str = None
        else:
            if ch in ('"', "'"):
                in_str = ch
            elif ch == "#":
                return line[:i]
    return line


def _parse_toml_value(raw: str) -> Any:
    val = raw.strip()
    if not val:
        return ""
    if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
        return val[1:-1]
    if val == "true":
        return True
    if val == "false":
        return False
    if val.startswith("[") and val.endswith("]"):
        inner = val[1:-1].strip()
        if not inner:
            return []
        return [_parse_toml_value(item) for item in _split_toml_top_level(inner, ",") if item.strip()]
    if val.startswith("{") and val.endswith("}"):
        inner = val[1:-1].strip()
        out: dict[str, Any] = {}
        if not inner:
            return out
        for pair in _split_toml_top_level(inner, ","):
            if "=" not in pair:
                continue
            eq_parts = _split_toml_top_level(pair, "=")
            if len(eq_parts) < 2:
                continue
            k, v = eq_parts[0], "=".join(eq_parts[1:])
            out[k.strip().strip('"').strip("'")] = _parse_toml_value(v)
        return out
    try:
        return int(val)
    except ValueError:
        return val


def _parse_toml_fallback(text: str) -> dict[str, Any]:
    root: dict[str, Any] = {}
    current = root
    lines = [_strip_toml_comment(ln).strip() for ln in text.splitlines()]
    i = 0
    while i < len(lines):
        line = lines[i]
        i += 1
        if not line:
            continue
        if line.startswith("[") and line.endswith("]"):
            header = line[1:-1].strip()
            keys = [k.strip().strip('"').strip("'") for k in _split_toml_top_level(header, ".") if k.strip()]
            node = root
            for k in keys:
                if k not in node or not isinstance(node[k], dict):
                    node[k] = {}
                node = node[k]
            current = node
            continue
        if "=" not in line:
            continue
        eq_parts = _split_toml_top_level(line, "=")
        if len(eq_parts) < 2:
            continue
        key = eq_parts[0].strip().strip('"').strip("'")
        val_str = "=".join(eq_parts[1:]).strip()
        # Accumulate multiline arrays / inline tables.
        while val_str.count("[") > val_str.count("]") or val_str.count("{") > val_str.count("}"):
            if i >= len(lines):
                break
            nxt = lines[i]
            i += 1
            if nxt:
                val_str += " " + nxt
        current[key] = _parse_toml_value(val_str)
    return root


def load_toml(path: Path) -> dict[str, Any]:
    text = path.read_text(encoding="utf-8")
    if tomllib is not None:
        return tomllib.loads(text)
    return _parse_toml_fallback(text)


# ---------------------------------------------------------------------------
# Comment strippers & source parsers
# ---------------------------------------------------------------------------

def strip_rust_comments(src: str) -> str:
    """Strip Rust // and nested /* */ comments while preserving strings and char literals."""
    out: list[str] = []
    i = 0
    n = len(src)
    while i < n:
        ch = src[i]
        nxt = src[i + 1] if i + 1 < n else ""
        # Line comment
        if ch == "/" and nxt == "/":
            i += 2
            while i < n and src[i] != "\n":
                i += 1
            continue
        # Block comment (nested in Rust)
        if ch == "/" and nxt == "*":
            depth = 1
            i += 2
            while i < n and depth > 0:
                if i + 1 < n and src[i] == "/" and src[i + 1] == "*":
                    depth += 1
                    i += 2
                elif i + 1 < n and src[i] == "*" and src[i + 1] == "/":
                    depth -= 1
                    i += 2
                else:
                    if src[i] == "\n":
                        out.append("\n")
                    i += 1
            out.append(" ")
            continue
        # Raw string r#"..."# / br#"..."#
        if (ch == "r" or (ch == "b" and nxt == "r")) and i + 1 < n:
            j = i + (2 if ch == "b" else 1)
            hashes = 0
            while j < n and src[j] == "#":
                hashes += 1
                j += 1
            if j < n and src[j] == '"':
                j += 1
                end_seq = '"' + ("#" * hashes)
                end_idx = src.find(end_seq, j)
                if end_idx == -1:
                    out.append(src[i:])
                    break
                out.append(src[i:end_idx + len(end_seq)])
                i = end_idx + len(end_seq)
                continue
        # Normal string / byte string
        if ch == '"' or (ch == "b" and nxt == '"'):
            start = i
            i += 2 if ch == "b" else 1
            while i < n:
                if src[i] == "\\":
                    i += 2
                elif src[i] == '"':
                    i += 1
                    break
                else:
                    i += 1
            out.append(src[start:i])
            continue
        # Char literal (distinguish from lifetimes like 'a / 'static)
        if ch == "'":
            if i + 2 < n and src[i + 1] == "\\":
                end_q = src.find("'", i + 2)
                if end_q != -1 and end_q - i <= 10:
                    out.append(src[i:end_q + 1])
                    i = end_q + 1
                    continue
            elif i + 2 < n and src[i + 2] == "'" and src[i + 1] != "\n":
                out.append(src[i:i + 3])
                i += 3
                continue
        out.append(ch)
        i += 1
    return "".join(out)


def strip_rust_comments_and_strings(src: str) -> str:
    """Strip Rust // and /* */ comments, normal/raw strings, and char literals for delimiter balance."""
    out: list[str] = []
    i = 0
    n = len(src)
    while i < n:
        ch = src[i]
        nxt = src[i + 1] if i + 1 < n else ""
        if ch == "/" and nxt == "/":
            i += 2
            while i < n and src[i] != "\n":
                i += 1
            continue
        if ch == "/" and nxt == "*":
            depth = 1
            i += 2
            while i < n and depth > 0:
                if i + 1 < n and src[i] == "/" and src[i + 1] == "*":
                    depth += 1
                    i += 2
                elif i + 1 < n and src[i] == "*" and src[i + 1] == "/":
                    depth -= 1
                    i += 2
                else:
                    i += 1
            continue
        if (ch == "r" or (ch == "b" and nxt == "r")) and i + 1 < n:
            j = i + (2 if ch == "b" else 1)
            hashes = 0
            while j < n and src[j] == "#":
                hashes += 1
                j += 1
            if j < n and src[j] == '"':
                j += 1
                end_seq = '"' + ("#" * hashes)
                end_idx = src.find(end_seq, j)
                if end_idx == -1:
                    return "".join(out) + "UNCLOSED_RAW_STRING"
                i = end_idx + len(end_seq)
                continue
        if ch == '"' or (ch == "b" and nxt == '"'):
            i += 2 if ch == "b" else 1
            while i < n:
                if src[i] == "\\":
                    i += 2
                elif src[i] == '"':
                    i += 1
                    break
                else:
                    i += 1
            continue
        if ch == "'":
            if i + 2 < n and src[i + 1] == "\\":
                end_q = src.find("'", i + 2)
                if end_q != -1 and end_q - i <= 10:
                    i = end_q + 1
                    continue
            elif i + 2 < n and src[i + 2] == "'" and src[i + 1] != "\n":
                i += 3
                continue
        out.append(ch)
        i += 1
    return "".join(out)


_JS_REGEX_PREFIX_KEYWORDS = {
    "return", "typeof", "void", "delete", "in", "instanceof",
    "new", "throw", "case", "yield", "await", "of", "else",
}


def strip_js_comments(src: str) -> str:
    """Strip JS // and /* */ comments while preserving strings, templates, and regex literals."""
    out: list[str] = []
    i = 0
    n = len(src)
    template_brace_stack: list[int] = []
    last_sig_char = ""
    last_ident = ""

    def can_start_regex() -> bool:
        if not last_sig_char:
            return True
        if last_sig_char in "([{,;:=!&|?+-*%<>~^":
            return True
        if last_ident in _JS_REGEX_PREFIX_KEYWORDS:
            return True
        return False

    while i < n:
        ch = src[i]
        nxt = src[i + 1] if i + 1 < n else ""

        # Resume template literal text after closing brace of ${...}.
        if template_brace_stack and ch == "}" and template_brace_stack[-1] == 0:
            template_brace_stack.pop()
            out.append(ch)
            i += 1
            while i < n:
                tch = src[i]
                out.append(tch)
                if tch == "\\":
                    i += 1
                    if i < n:
                        out.append(src[i])
                    i += 1
                    continue
                if tch == "`":
                    i += 1
                    last_sig_char = "`"
                    last_ident = ""
                    break
                if tch == "$" and i + 1 < n and src[i + 1] == "{":
                    out.append("{")
                    i += 2
                    template_brace_stack.append(0)
                    last_sig_char = "{"
                    last_ident = ""
                    break
                i += 1
            continue

        # Line comment
        if ch == "/" and nxt == "/":
            i += 2
            while i < n and src[i] != "\n":
                i += 1
            continue
        # Block comment
        if ch == "/" and nxt == "*":
            i += 2
            while i < n:
                if src[i] == "*" and i + 1 < n and src[i + 1] == "/":
                    i += 2
                    break
                if src[i] == "\n":
                    out.append("\n")
                i += 1
            out.append(" ")
            continue
        # Regex literal
        if ch == "/" and can_start_regex():
            out.append(ch)
            i += 1
            in_class = False
            while i < n:
                rch = src[i]
                out.append(rch)
                if rch == "\\":
                    i += 1
                    if i < n:
                        out.append(src[i])
                    i += 1
                    continue
                if rch == "[":
                    in_class = True
                elif rch == "]":
                    in_class = False
                elif rch == "/" and not in_class:
                    i += 1
                    while i < n and src[i].isalpha():
                        out.append(src[i])
                        i += 1
                    break
                i += 1
            last_sig_char = "/"
            last_ident = ""
            continue
        # Single / double quoted strings
        if ch in ("'", '"'):
            quote = ch
            out.append(ch)
            i += 1
            while i < n:
                sch = src[i]
                out.append(sch)
                if sch == "\\":
                    i += 1
                    if i < n:
                        out.append(src[i])
                    i += 1
                    continue
                if sch == quote:
                    i += 1
                    break
                i += 1
            last_sig_char = quote
            last_ident = ""
            continue
        # Template literal
        if ch == "`":
            out.append(ch)
            i += 1
            while i < n:
                tch = src[i]
                out.append(tch)
                if tch == "\\":
                    i += 1
                    if i < n:
                        out.append(src[i])
                    i += 1
                    continue
                if tch == "`":
                    i += 1
                    last_sig_char = "`"
                    last_ident = ""
                    break
                if tch == "$" and i + 1 < n and src[i + 1] == "{":
                    out.append("{")
                    i += 2
                    template_brace_stack.append(0)
                    last_sig_char = "{"
                    last_ident = ""
                    break
                i += 1
            continue

        if template_brace_stack:
            if ch == "{":
                template_brace_stack[-1] += 1
            elif ch == "}":
                template_brace_stack[-1] -= 1

        if ch.isalpha() or ch in ("_", "$"):
            start = i
            while i < n and (src[i].isalnum() or src[i] in ("_", "$")):
                i += 1
            ident = src[start:i]
            out.append(ident)
            last_sig_char = ident[-1]
            last_ident = ident
            continue

        out.append(ch)
        if not ch.isspace():
            last_sig_char = ch
            last_ident = ""
        i += 1

    return "".join(out)


def strip_js_comments_and_literals(src: str) -> str:
    """Strip JS comments, string literals, regex literals, and template literal static text while preserving ${...} code."""
    out: list[str] = []
    i = 0
    n = len(src)
    template_brace_stack: list[int] = []
    last_sig_char = ""
    last_ident = ""

    def can_start_regex() -> bool:
        if not last_sig_char:
            return True
        if last_sig_char in "([{,;:=!&|?+-*%<>~^":
            return True
        if last_ident in _JS_REGEX_PREFIX_KEYWORDS:
            return True
        return False

    while i < n:
        ch = src[i]
        nxt = src[i + 1] if i + 1 < n else ""

        # Resume template literal text after closing brace of ${...}.
        if template_brace_stack and ch == "}" and template_brace_stack[-1] == 0:
            template_brace_stack.pop()
            out.append(" ")
            i += 1
            while i < n:
                tch = src[i]
                if tch == "\\":
                    i += 2
                    continue
                if tch == "`":
                    out.append(" ")
                    i += 1
                    last_sig_char = "`"
                    last_ident = ""
                    break
                if tch == "$" and i + 1 < n and src[i + 1] == "{":
                    out.append(" ")
                    i += 2
                    template_brace_stack.append(0)
                    last_sig_char = "{"
                    last_ident = ""
                    break
                if tch == "\n":
                    out.append("\n")
                i += 1
            continue

        # Line comment
        if ch == "/" and nxt == "/":
            i += 2
            while i < n and src[i] != "\n":
                i += 1
            continue
        # Block comment
        if ch == "/" and nxt == "*":
            i += 2
            while i < n:
                if src[i] == "*" and i + 1 < n and src[i + 1] == "/":
                    i += 2
                    break
                if src[i] == "\n":
                    out.append("\n")
                i += 1
            out.append(" ")
            continue
        # Regex literal
        if ch == "/" and can_start_regex():
            out.append(" / / ")
            i += 1
            in_class = False
            while i < n:
                rch = src[i]
                if rch == "\\":
                    i += 2
                    continue
                if rch == "[":
                    in_class = True
                elif rch == "]":
                    in_class = False
                elif rch == "/" and not in_class:
                    i += 1
                    while i < n and src[i].isalpha():
                        i += 1
                    break
                i += 1
            last_sig_char = "/"
            last_ident = ""
            continue
        # Single / double quoted strings
        if ch in ("'", '"'):
            quote = ch
            out.append('""')
            i += 1
            while i < n:
                sch = src[i]
                if sch == "\\":
                    i += 2
                    continue
                if sch == quote:
                    i += 1
                    break
                if sch == "\n":
                    out.append("\n")
                i += 1
            last_sig_char = quote
            last_ident = ""
            continue
        # Template literal
        if ch == "`":
            out.append(" ")
            i += 1
            while i < n:
                tch = src[i]
                if tch == "\\":
                    i += 2
                    continue
                if tch == "`":
                    out.append(" ")
                    i += 1
                    last_sig_char = "`"
                    last_ident = ""
                    break
                if tch == "$" and i + 1 < n and src[i + 1] == "{":
                    out.append(" ")
                    i += 2
                    template_brace_stack.append(0)
                    last_sig_char = "{"
                    last_ident = ""
                    break
                if tch == "\n":
                    out.append("\n")
                i += 1
            continue

        if template_brace_stack:
            if ch == "{":
                template_brace_stack[-1] += 1
            elif ch == "}":
                template_brace_stack[-1] -= 1

        if ch.isalpha() or ch in ("_", "$"):
            start = i
            while i < n and (src[i].isalnum() or src[i] in ("_", "$")):
                i += 1
            ident = src[start:i]
            out.append(ident)
            last_sig_char = ident[-1]
            last_ident = ident
            continue

        out.append(ch)
        if not ch.isspace():
            last_sig_char = ch
            last_ident = ""
        i += 1

    return "".join(out)


def extract_js_exports(code_no_literals: str) -> set[str]:
    """Extract named ES module exports from literal-stripped JS source."""
    exports: set[str] = set()
    for m in re.finditer(
        r"\bexport\s+(?:const|let|var|class|(?:async\s+)?function)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b",
        code_no_literals,
    ):
        exports.add(m.group(1))
    for m in re.finditer(r"\bexport\s*\{([^}]*)\}", code_no_literals):
        for raw_spec in m.group(1).split(","):
            spec = raw_spec.strip()
            if not spec:
                continue
            as_match = re.match(r"^[A-Za-z_$][A-Za-z0-9_$]*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$", spec)
            if as_match:
                exports.add(as_match.group(1))
            elif re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", spec):
                exports.add(spec)
    return exports


def extract_js_imports(stripped_src: str) -> tuple[set[str], list[tuple[str, list[str]]]]:
    """Extract (local_imported_names, [(module_spec, [exported_names...])]) from comment-stripped JS."""
    local_names: set[str] = set()
    named_imports: list[tuple[str, list[str]]] = []
    import_stmt_re = re.compile(
        r"""\bimport\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;?"""
    )
    for m in import_stmt_re.finditer(stripped_src):
        clause = m.group(1).strip()
        spec = m.group(2)
        exported_from_mod: list[str] = []

        brace_m = re.search(r"\{([\s\S]*?)\}", clause)
        if brace_m:
            for raw_item in brace_m.group(1).split(","):
                item = raw_item.strip()
                if not item:
                    continue
                as_m = re.match(
                    r"^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$",
                    item,
                )
                if as_m:
                    exported_from_mod.append(as_m.group(1))
                    local_names.add(as_m.group(2))
                elif re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", item):
                    exported_from_mod.append(item)
                    local_names.add(item)
            prefix = clause[:brace_m.start()].strip().rstrip(",").strip()
            if prefix and re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", prefix):
                local_names.add(prefix)
        else:
            ns_m = re.match(r"^\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$", clause)
            if ns_m:
                local_names.add(ns_m.group(1))
            elif re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", clause):
                local_names.add(clause)

        if exported_from_mod:
            named_imports.append((spec, exported_from_mod))
    return local_names, named_imports


def extract_js_local_declarations(code_no_imports: str) -> set[str]:
    """Extract locally declared variable/function/class names from literal- and import-stripped JS."""
    decls: set[str] = set()
    for m in re.finditer(
        r"\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b",
        code_no_imports,
    ):
        decls.add(m.group(1))
    for m in re.finditer(
        r"\b(?:const|let|var)\s*\{([^}]*)\}\s*=",
        code_no_imports,
    ):
        for raw_part in m.group(1).split(","):
            part = raw_part.strip().split("=", 1)[0].strip()
            if not part or part.startswith("..."):
                part = part.lstrip(".").strip()
            if ":" in part:
                part = part.split(":", 1)[1].strip()
            if re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", part):
                decls.add(part)
    for m in re.finditer(
        r"\b(?:const|let|var)\s*\[([^\]]*)\]\s*=",
        code_no_imports,
    ):
        for raw_part in m.group(1).split(","):
            part = raw_part.strip().split("=", 1)[0].strip().lstrip(".").strip()
            if re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", part):
                decls.add(part)
    for m in re.finditer(
        r"\b(?:async\s+)?function\s*\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(",
        code_no_imports,
    ):
        decls.add(m.group(1))
    for m in re.finditer(r"\bclass\s+([A-Za-z_$][A-Za-z0-9_$]*)\b", code_no_imports):
        decls.add(m.group(1))
    return decls


def find_unimported_sibling_references(
    js_files: list[Path],
    js_stripped_by_file: dict[Path, str],
) -> tuple[list[str], list[str], int]:
    """Verify sibling named imports exist and no file references unimported sibling-exported symbols."""
    code_no_lit_by_file: dict[Path, str] = {
        jf: strip_js_comments_and_literals(jf.read_text(encoding="utf-8"))
        for jf in js_files
    }
    exports_by_name: dict[str, set[str]] = {
        jf.name: extract_js_exports(code_no_lit_by_file[jf])
        for jf in js_files
    }
    symbol_owners: dict[str, set[str]] = {}
    for fname, syms in exports_by_name.items():
        for sym in syms:
            symbol_owners.setdefault(sym, set()).add(fname)

    invalid_named_imports: list[str] = []
    unimported_refs: list[str] = []
    checked_named_imports = 0

    import_strip_re = re.compile(r"""\bimport\s+[\s\S]*?\s+from\s+""\s*;?""")
    export_from_strip_re = re.compile(r"""\bexport\s+\{[^}]*\}\s+from\s+""\s*;?""")

    for jf in js_files:
        stripped_src = js_stripped_by_file[jf]
        code_no_lit = code_no_lit_by_file[jf]
        imported_locals, named_imports = extract_js_imports(stripped_src)

        for mod_spec, exported_names in named_imports:
            if not mod_spec.startswith("."):
                continue
            target = (jf.parent / mod_spec).resolve()
            target_exports = exports_by_name.get(target.name)
            if target_exports is None:
                continue
            for sym in exported_names:
                checked_named_imports += 1
                if sym not in target_exports:
                    invalid_named_imports.append(
                        f"{jf.name} imports '{sym}' from '{mod_spec}' (not exported by {target.name})"
                    )

        code_body = import_strip_re.sub(lambda m: "\n" * m.group(0).count("\n") or " ", code_no_lit)
        code_body = export_from_strip_re.sub(lambda m: "\n" * m.group(0).count("\n") or " ", code_body)
        local_decls = extract_js_local_declarations(code_body)
        known_bindings = imported_locals | local_decls | exports_by_name[jf.name]

        reported_for_file: set[str] = set()
        body_len = len(code_body)
        for m in re.finditer(r"\b([A-Za-z_$][A-Za-z0-9_$]*)\b", code_body):
            ident = m.group(1)
            if ident in known_bindings or ident in reported_for_file:
                continue
            owners = symbol_owners.get(ident)
            if not owners or jf.name in owners:
                continue

            # Skip property access (`obj.ident` / `obj?.ident`, but NOT spread `...ident`).
            p = m.start() - 1
            while p >= 0 and code_body[p].isspace():
                p -= 1
            if p >= 0 and code_body[p] == "." and not (p >= 2 and code_body[p - 2:p + 1] == "..."):
                continue

            # Skip non-shorthand object property keys (`{ ident: value }` / `, ident: value`).
            q = m.end()
            while q < body_len and code_body[q].isspace():
                q += 1
            if p >= 0 and code_body[p] in "{," and q < body_len and code_body[q] == ":":
                continue

            reported_for_file.add(ident)
            line_no = code_body.count("\n", 0, m.start()) + 1
            unimported_refs.append(
                f"{jf.name}:{line_no} references '{ident}' (exported by {', '.join(sorted(owners))}) without importing or declaring it"
            )

    return invalid_named_imports, unimported_refs, checked_named_imports


def check_rust_delimiters(path: Path) -> tuple[bool, str]:
    stripped = strip_rust_comments_and_strings(path.read_text(encoding="utf-8"))
    if "UNCLOSED_RAW_STRING" in stripped:
        return False, "unclosed raw string"
    stack: list[str] = []
    pairs = {")": "(", "]": "[", "}": "{"}
    for ch in stripped:
        if ch in "([{":
            stack.append(ch)
        elif ch in ")]}":
            if not stack or stack[-1] != pairs[ch]:
                return False, f"mismatched {ch}"
            stack.pop()
    if stack:
        return False, f"unclosed {''.join(stack)}"
    return True, "balanced"


def snake_to_camel(name: str) -> str:
    clean = name.removeprefix("r#")
    parts = clean.split("_")
    if len(parts) <= 1:
        return clean
    return parts[0] + "".join(p[:1].upper() + p[1:] for p in parts[1:] if p)


def find_balanced_end(src: str, start_idx: int, open_ch: str, close_ch: str) -> int:
    """Return index of matching close_ch for open_ch at start_idx, or -1."""
    depth = 0
    i = start_idx
    n = len(src)
    in_str: str | None = None
    while i < n:
        ch = src[i]
        if in_str is not None:
            if ch == "\\":
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch in ("'", '"', "`"):
            in_str = ch
        elif ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def extract_js_object_keys(obj_inner: str) -> tuple[list[str], bool]:
    """Extract top-level property keys from a JS object literal body (without outer braces)."""
    keys: list[str] = []
    has_dynamic = False
    i = 0
    n = len(obj_inner)
    expect_key = True
    while i < n:
        # Skip whitespace and commas
        while i < n and (obj_inner[i].isspace() or obj_inner[i] == ","):
            if obj_inner[i] == ",":
                expect_key = True
            i += 1
        if i >= n:
            break
        if expect_key:
            expect_key = False
            if obj_inner.startswith("...", i) or obj_inner[i] == "[":
                has_dynamic = True
            elif obj_inner[i] in ("'", '"'):
                q = obj_inner[i]
                j = i + 1
                while j < n:
                    if obj_inner[j] == "\\":
                        j += 2
                        continue
                    if obj_inner[j] == q:
                        break
                    j += 1
                keys.append(obj_inner[i + 1:j])
                i = j + 1
                continue
            else:
                m = re.match(r"([A-Za-z_$][A-Za-z0-9_$]*)", obj_inner[i:])
                if m:
                    keys.append(m.group(1))
                    i += len(m.group(1))
                    continue
        # Skip value expression until top-level comma
        ch = obj_inner[i]
        if ch in ("'", '"', "`"):
            q = ch
            i += 1
            while i < n:
                if obj_inner[i] == "\\":
                    i += 2
                    continue
                if obj_inner[i] == q:
                    i += 1
                    break
                i += 1
        elif ch == "{":
            end = find_balanced_end(obj_inner, i, "{", "}")
            i = end + 1 if end != -1 else n
        elif ch == "(":
            end = find_balanced_end(obj_inner, i, "(", ")")
            i = end + 1 if end != -1 else n
        elif ch == "[":
            end = find_balanced_end(obj_inner, i, "[", "]")
            i = end + 1 if end != -1 else n
        else:
            i += 1
    return keys, has_dynamic


def extract_js_invoke_calls(js_stripped: str, rel_name: str) -> list[tuple[str, list[str], str, str | None]]:
    """Return list of (cmd_name, arg_keys, source_label, error_reason) for invoke('cmd', ...) calls."""
    calls: list[tuple[str, list[str], str, str | None]] = []
    pattern = re.compile(r"\b(?:invoke|invokeFn)\s*\(\s*(['\"])([a-z0-9_]+)\1\s*([,)])")
    for match in pattern.finditer(js_stripped):
        cmd = match.group(2)
        delim = match.group(3)
        if delim == ")":
            calls.append((cmd, [], f"{rel_name}:{cmd}", None))
            continue
        pos = match.end()
        while pos < len(js_stripped) and js_stripped[pos].isspace():
            pos += 1
        if pos >= len(js_stripped):
            calls.append((cmd, [], f"{rel_name}:{cmd}", "unterminated invoke() call"))
            continue
        if js_stripped[pos] == "{":
            end = find_balanced_end(js_stripped, pos, "{", "}")
            if end == -1:
                calls.append((cmd, [], f"{rel_name}:{cmd}", "unclosed object literal"))
                continue
            tail = js_stripped[end + 1:].lstrip()
            if tail and tail[0] not in (",", ")"):
                snippet = re.sub(r"\s+", " ", tail[:24]).strip()
                calls.append((cmd, [], f"{rel_name}:{cmd}", f"unresolved 2nd argument after object literal ({snippet})"))
                continue
            keys, has_dynamic = extract_js_object_keys(js_stripped[pos + 1:end])
            issue = "dynamic/spread object property" if has_dynamic else None
            calls.append((cmd, keys, f"{rel_name}:{cmd}", issue))
        else:
            id_match = re.match(r"([A-Za-z_$][A-Za-z0-9_$]*)\s*([,)])", js_stripped[pos:])
            if id_match:
                var_name = id_match.group(1)
                if var_name in ("undefined", "null"):
                    calls.append((cmd, [], f"{rel_name}:{cmd}", None))
                    continue
                # Resolve preceding `const/let/var <var_name> = { ... }` in the same file.
                decl_re = re.compile(rf"\b(?:const|let|var)\s+{re.escape(var_name)}\s*=\s*\{{")
                last_decl = None
                for dm in decl_re.finditer(js_stripped, 0, match.start()):
                    last_decl = dm
                if last_decl is not None:
                    brace_pos = last_decl.end() - 1
                    end = find_balanced_end(js_stripped, brace_pos, "{", "}")
                    if end != -1:
                        keys, has_dynamic = extract_js_object_keys(js_stripped[brace_pos + 1:end])
                        issue = f"dynamic/spread object property in '{var_name}'" if has_dynamic else None
                        calls.append((cmd, keys, f"{rel_name}:{cmd}({var_name})", issue))
                        continue
                    calls.append((cmd, [], f"{rel_name}:{cmd}({var_name})", f"unclosed object literal for '{var_name}'"))
                    continue
                calls.append((cmd, [], f"{rel_name}:{cmd}({var_name})", f"unresolved 2nd argument '{var_name}'"))
                continue
            snippet = re.sub(r"\s+", " ", js_stripped[pos:pos + 32]).strip()
            calls.append((cmd, [], f"{rel_name}:{cmd}", f"unresolved 2nd argument ({snippet})"))
    return calls


def _split_rust_params(params_text: str) -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    angle = paren = bracket = brace = 0
    for ch in params_text:
        if ch == "<":
            angle += 1
        elif ch == ">":
            angle = max(0, angle - 1)
        elif ch == "(":
            paren += 1
        elif ch == ")":
            paren = max(0, paren - 1)
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            bracket = max(0, bracket - 1)
        elif ch == "{":
            brace += 1
        elif ch == "}":
            brace = max(0, brace - 1)
        elif ch == "," and angle == 0 and paren == 0 and bracket == 0 and brace == 0:
            parts.append("".join(buf))
            buf = []
            continue
        buf.append(ch)
    if "".join(buf).strip():
        parts.append("".join(buf))
    return parts


def _rust_type_base_name(type_str: str) -> str:
    cleaned = type_str.strip().lstrip("&").strip()
    cleaned = re.sub(r"^'[A-Za-z0-9_]+\s+", "", cleaned)
    cleaned = re.sub(r"^mut\s+", "", cleaned)
    cleaned = cleaned.split("<", 1)[0].strip()
    return cleaned.rsplit("::", 1)[-1].strip()


def find_balanced_end_rust(src: str, start_idx: int, open_ch: str, close_ch: str) -> int:
    """Return index of matching close_ch in Rust source, ignoring lifetimes like '_ or 'static."""
    depth = 0
    i = start_idx
    n = len(src)
    while i < n:
        ch = src[i]
        nxt = src[i + 1] if i + 1 < n else ""
        if (ch == "r" or (ch == "b" and nxt == "r")) and i + 1 < n:
            j = i + (2 if ch == "b" else 1)
            hashes = 0
            while j < n and src[j] == "#":
                hashes += 1
                j += 1
            if j < n and src[j] == '"':
                end_seq = '"' + ("#" * hashes)
                end_idx = src.find(end_seq, j + 1)
                if end_idx == -1:
                    return -1
                i = end_idx + len(end_seq)
                continue
        if ch == '"' or (ch == "b" and nxt == '"'):
            i += 2 if ch == "b" else 1
            while i < n:
                if src[i] == "\\":
                    i += 2
                elif src[i] == '"':
                    i += 1
                    break
                else:
                    i += 1
            continue
        if ch == "'":
            if i + 2 < n and src[i + 1] == "\\":
                end_q = src.find("'", i + 2)
                if end_q != -1 and end_q - i <= 10:
                    i = end_q + 1
                    continue
            elif i + 2 < n and src[i + 2] == "'" and src[i + 1] != "\n":
                i += 3
                continue
            i += 1
            continue
        if ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _is_optional_rust_type(type_str: str) -> bool:
    """Return True iff the outer Rust type is Option<...> or std::option::Option<...>."""
    cleaned = type_str.strip()
    m = re.match(r"^(?:(?:::)?std::option::)?Option\s*<", cleaned)
    if not m:
        return False
    angle_idx = m.end() - 1
    close_idx = find_balanced_end_rust(cleaned, angle_idx, "<", ">")
    return close_idx == len(cleaned) - 1


def extract_rust_commands_and_params(rust_stripped: str) -> dict[str, tuple[set[str], set[str]]]:
    """Extract #[tauri::command] fn names and (required_keys, optional_keys) JS parameter sets."""
    cmd_re = re.compile(
        r"#\[tauri::command([^\]]*)\](?:\s*#\[[^\]]+\])*\s*(?:pub\s+)?(?:async\s+)?fn\s+([a-z0-9_]+)\s*\("
    )
    commands: dict[str, tuple[set[str], set[str]]] = {}
    for m in cmd_re.finditer(rust_stripped):
        attr_args = m.group(1)
        fn_name = m.group(2)
        keep_snake = bool(re.search(r'rename_all\s*=\s*"snake_case"', attr_args))
        open_idx = m.end() - 1
        close_idx = find_balanced_end_rust(rust_stripped, open_idx, "(", ")")
        if close_idx == -1:
            commands[fn_name] = (set(), set())
            continue
        params_text = rust_stripped[open_idx + 1:close_idx]
        required_keys: set[str] = set()
        optional_keys: set[str] = set()
        for raw_param in _split_rust_params(params_text):
            param = raw_param.strip()
            if not param or ":" not in param:
                continue
            lhs, rhs = param.split(":", 1)
            if _rust_type_base_name(rhs) in INJECTED_RUST_PARAM_TYPES:
                continue
            ident = lhs.strip().removeprefix("mut ").strip()
            ident = ident.rsplit(None, 1)[-1] if ident else ""
            if not ident or ident == "_":
                continue
            js_key = ident.removeprefix("r#") if keep_snake else snake_to_camel(ident)
            if _is_optional_rust_type(rhs):
                optional_keys.add(js_key)
            else:
                required_keys.add(js_key)
        commands[fn_name] = (required_keys, optional_keys)
    return commands


def check_png_rgba_header(path: Path, expected_w: int, expected_h: int) -> tuple[bool, str]:
    if not path.is_file():
        return False, "missing file"
    data = path.read_bytes()[:33]
    if len(data) < 26:
        return False, f"too short ({len(data)} bytes)"
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        return False, "invalid PNG signature"
    if data[8:16] != b"\x00\x00\x00\rIHDR":
        return False, "missing/invalid IHDR chunk"
    width, height, bit_depth, color_type = struct.unpack(">IIBB", data[16:26])
    ok = width == expected_w and height == expected_h and bit_depth == 8 and color_type == 6
    return ok, f"{width}x{height} {bit_depth}-bit color_type={color_type}"


def parse_csp_directives(csp: str) -> dict[str, list[str]]:
    directives: dict[str, list[str]] = {}
    for raw_part in csp.split(";"):
        tokens = raw_part.strip().split()
        if not tokens:
            continue
        directives[tokens[0].lower()] = tokens[1:]
    return directives


def _cargo_target_has_crt_static(tbl: Any) -> bool:
    if not isinstance(tbl, dict):
        return False
    flags = tbl.get("rustflags")
    if isinstance(flags, list):
        return any("+crt-static" in str(item) for item in flags)
    if isinstance(flags, str):
        return "+crt-static" in flags
    return False


def main() -> int:
    print("== 1. Tauri v2 Config, Cargo, Sprites & Version Parity ==")
    cargo_data = load_toml(TAURI_DIR / "Cargo.toml")
    features = cargo_data.get("features", {})
    default_features = features.get("default", [])
    custom_protocol_features = features.get("custom-protocol", [])
    check(
        "Cargo.toml enables default custom-protocol feature",
        isinstance(default_features, list)
        and "custom-protocol" in default_features
        and isinstance(custom_protocol_features, list)
        and "tauri/custom-protocol" in custom_protocol_features,
    )

    deps = cargo_data.get("dependencies", {})
    tauri_dep = deps.get("tauri", {})
    tauri_features = tauri_dep.get("features", []) if isinstance(tauri_dep, dict) else []
    tauri_version = str(tauri_dep.get("version", "")) if isinstance(tauri_dep, dict) else str(tauri_dep)
    check(
        "Cargo.toml enables tauri v2 tray-icon and image-png features",
        tauri_version.startswith("2")
        and isinstance(tauri_features, list)
        and "tray-icon" in tauri_features
        and "image-png" in tauri_features,
        f"tauri={tauri_version}, features={tauri_features}",
    )

    target_section = cargo_data.get("target", {})
    win_deps = target_section.get("cfg(windows)", {}).get("dependencies", {}) if isinstance(target_section, dict) else {}
    required_base_deps = ("tauri-plugin-global-shortcut", "tauri-plugin-dialog", "fs2", "dirs")
    missing_deps = [d for d in required_base_deps if d not in deps]
    if "windows-sys" not in win_deps:
        missing_deps.append("windows-sys (windows)")
    has_libc = (
        "libc" in deps
        or "libc" in cargo_data.get("build-dependencies", {})
        or "libc" in cargo_data.get("dev-dependencies", {})
        or (
            isinstance(target_section, dict)
            and any(
                isinstance(tbl, dict)
                and any(
                    "libc" in tbl.get(section, {})
                    for section in ("dependencies", "build-dependencies", "dev-dependencies")
                    if isinstance(tbl.get(section), dict)
                )
                for tbl in target_section.values()
            )
        )
    )
    has_linux_target = isinstance(target_section, dict) and any(
        "linux" in str(k).lower() for k in target_section.keys()
    )
    check(
        "Cargo.toml includes global-shortcut, dialog, fs2, dirs, windows-sys and excludes libc",
        not missing_deps and not has_libc and not has_linux_target,
        "all required Windows deps present, no libc/linux"
        if not missing_deps and not has_libc and not has_linux_target
        else f"missing={missing_deps}, has_libc={has_libc}, has_linux_target={has_linux_target}",
    )

    crate_types = cargo_data.get("lib", {}).get("crate-type", [])
    check(
        "Cargo.toml [lib] includes rlib crate-type",
        isinstance(crate_types, list) and "rlib" in crate_types,
        f"crate-type={crate_types}",
    )

    cargo_cfg_path = TAURI_DIR / ".cargo" / "config.toml"
    crt_static_ok = False
    crt_static_detail = "missing desktop/src-tauri/.cargo/config.toml"
    if cargo_cfg_path.is_file():
        try:
            cargo_cfg = load_toml(cargo_cfg_path)
            target_tbl = cargo_cfg.get("target", {})
            if isinstance(target_tbl, dict):
                msvc_cfg_keys = [
                    str(k)
                    for k, v in target_tbl.items()
                    if "cfg(" in str(k) and "msvc" in str(k) and _cargo_target_has_crt_static(v)
                ]
                x64_ok = _cargo_target_has_crt_static(target_tbl.get("x86_64-pc-windows-msvc"))
                arm64_ok = _cargo_target_has_crt_static(target_tbl.get("aarch64-pc-windows-msvc"))
                if msvc_cfg_keys:
                    crt_static_ok = True
                    crt_static_detail = f"configured via {msvc_cfg_keys}"
                elif x64_ok and arm64_ok:
                    crt_static_ok = True
                    crt_static_detail = "x86_64-pc-windows-msvc & aarch64-pc-windows-msvc"
                else:
                    crt_static_detail = f"x64={x64_ok}, arm64={arm64_ok}, msvc_cfg={msvc_cfg_keys}"
            else:
                crt_static_detail = "missing [target] table"
        except Exception as exc:
            crt_static_detail = f"TOML parse error: {exc}"
    workflow_text_for_cargo = (ROOT / ".github" / "workflows" / "build-desktop-pet.yml").read_text(encoding="utf-8")
    ci_uses_tauri_workdir = (
        "working-directory: desktop/src-tauri" in workflow_text_for_cargo
        and "--manifest-path desktop/src-tauri/Cargo.toml" not in workflow_text_for_cargo
    )
    check(
        ".cargo/config.toml configures +crt-static for Windows MSVC targets & CI activates it via working-directory",
        crt_static_ok and ci_uses_tauri_workdir,
        f"{crt_static_detail}; ci_workdir={ci_uses_tauri_workdir}",
    )

    build_rs = (TAURI_DIR / "build.rs").read_text(encoding="utf-8")
    check(
        "build.rs watches ../ui and invokes tauri_build::build()",
        "cargo:rerun-if-changed=../ui" in build_rs and "tauri_build::build()" in build_rs,
    )

    tauri_conf = json.loads((TAURI_DIR / "tauri.conf.json").read_text(encoding="utf-8"))
    check(
        "tauri.conf.json sets build.frontendDist = ../ui and omits devUrl",
        tauri_conf.get("build", {}).get("frontendDist") == "../ui"
        and "devUrl" not in tauri_conf.get("build", {}),
    )
    check(
        "tauri.conf.json enables app.withGlobalTauri = true",
        tauri_conf.get("app", {}).get("withGlobalTauri") is True,
    )

    csp = tauri_conf.get("app", {}).get("security", {}).get("csp", "")
    csp_map = parse_csp_directives(csp) if isinstance(csp, str) else {}
    default_vals = csp_map.get("default-src", [])
    script_vals = csp_map.get("script-src", [])
    style_vals = csp_map.get("style-src", [])
    img_vals = csp_map.get("img-src", [])
    connect_vals = csp_map.get("connect-src", [])
    object_vals = csp_map.get("object-src", [])
    base_uri_vals = csp_map.get("base-uri", [])
    form_action_vals = csp_map.get("form-action", [])
    connect_exact_ok = (
        set(connect_vals) == {"ipc:", "http://ipc.localhost"}
        or connect_vals == ["'none'"]
    )
    connect_no_broad = not any(
        tok == "*" or tok.startswith("https:") or (tok.startswith("http:") and tok != "http://ipc.localhost")
        for tok in connect_vals
    )
    no_unsafe_csp = isinstance(csp, str) and "'unsafe-inline'" not in csp and "'unsafe-eval'" not in csp
    img_ok = bool(img_vals) and set(img_vals) <= {"'self'", "data:", "blob:"}
    check(
        "tauri.conf.json locks down CSP (self-only script/style, restricted img/connect, no unsafe-*)",
        isinstance(csp, str)
        and no_unsafe_csp
        and default_vals == ["'self'"]
        and script_vals == ["'self'"]
        and style_vals == ["'self'"]
        and img_ok
        and object_vals == ["'none'"]
        and base_uri_vals == ["'none'"]
        and form_action_vals == ["'none'"]
        and connect_exact_ok
        and connect_no_broad,
        f"default-src={default_vals}, script-src={script_vals}, style-src={style_vals}, img-src={img_vals}, connect-src={connect_vals}",
    )

    windows = tauri_conf.get("app", {}).get("windows", [])
    check(
        "tauri.conf.json declares only static 'main' window (settings is lazy)",
        len(windows) == 1 and windows[0].get("label") == "main",
    )
    main_win = windows[0] if windows else {}
    browser_args = str(main_win.get("additionalBrowserArgs", ""))
    check(
        "main window is 400x580 transparent frameless shadowless alwaysOnTop skipTaskbar hidden/no-focus startup",
        main_win.get("width") == 400
        and main_win.get("height") == 580
        and main_win.get("transparent") is True
        and main_win.get("decorations") is False
        and main_win.get("shadow") is False
        and main_win.get("alwaysOnTop") is True
        and main_win.get("skipTaskbar") is True
        and main_win.get("dragDropEnabled") is True
        and main_win.get("visible") is False
        and main_win.get("focus") is False
        and "--autoplay-policy=no-user-gesture-required" in browser_args
        and "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection" in browser_args,
    )
    icons = tauri_conf.get("bundle", {}).get("icon", [])
    missing_icons = [ic for ic in icons if not (TAURI_DIR / ic).is_file()]
    check(
        "All icons referenced in tauri.conf.json exist",
        len(icons) >= 4 and not missing_icons,
        f"{len(icons)} icons" if not missing_icons else f"missing: {missing_icons}",
    )

    cap = json.loads((TAURI_DIR / "capabilities" / "default.json").read_text(encoding="utf-8"))
    allowed_perms = {"core:event:default", "core:event:allow-listen", "core:event:allow-unlisten"}
    cap_perms = cap.get("permissions", [])
    cap_perms_ok = (
        isinstance(cap_perms, list)
        and len(cap_perms) >= 1
        and all(isinstance(p, str) for p in cap_perms)
        and set(cap_perms) <= allowed_perms
        and "core:event:default" in cap_perms
    )
    check(
        "capabilities/default.json covers ['main', 'settings'] with minimal event-only permissions",
        set(cap.get("windows", [])) == {"main", "settings"} and cap_perms_ok,
        f"perms={cap_perms}",
    )

    # Built-in V3 spritesheets (1536x3536 8-bit RGBA PNG)
    for sprite_name in EXPECTED_BUILTIN_SPRITES:
        ok, detail = check_png_rgba_header(SPRITES_DIR / sprite_name, 1536, 3536)
        check(f"Built-in V3 spritesheet {sprite_name} is 1536x3536 8-bit RGBA", ok, detail)

    # Cross-file version parity (+ macOS Info.plist + release-checksums.json schema/hex)
    pkg_data = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    checksums_data = json.loads((ROOT / "lib" / "release-checksums.json").read_text(encoding="utf-8"))
    pkg_ver = pkg_data.get("version")
    cargo_ver = cargo_data.get("package", {}).get("version")
    tauri_ver = tauri_conf.get("version")
    plist_path = ROOT / "native" / "dist" / "WhalePet.app" / "Contents" / "Info.plist"
    plist_ver = None
    if plist_path.is_file():
        with plist_path.open("rb") as pf:
            plist_ver = plistlib.load(pf).get("CFBundleShortVersionString")
    releases = checksums_data.get("releases", {})
    schema_ok = checksums_data.get("schemaVersion") == 1
    has_checksum_key = isinstance(releases, dict) and pkg_ver in releases and isinstance(releases[pkg_ver], dict)
    digests_ok = has_checksum_key and all(
        isinstance(k, str) and isinstance(v, str) and bool(re.fullmatch(r"[0-9a-f]{64}", v))
        for k, v in releases[pkg_ver].items()
    )
    check(
        "Version parity across package.json, Cargo.toml, tauri.conf.json, Info.plist & release-checksums.json",
        bool(pkg_ver)
        and pkg_ver == cargo_ver == tauri_ver == plist_ver
        and schema_ok
        and has_checksum_key
        and digests_ok,
        f"pkg={pkg_ver}, cargo={cargo_ver}, tauri={tauri_ver}, plist={plist_ver}, schema={checksums_data.get('schemaVersion')}, digests_ok={digests_ok}",
    )

    print("\n== 2. Frontend <-> Rust IPC Command, Arg Keys & Event Cross-Reference ==")
    js_files = sorted(UI_JS_DIR.glob("*.js"))
    js_stripped_by_file = {p: strip_js_comments(p.read_text(encoding="utf-8")) for p in js_files}
    js_all = "\n".join(js_stripped_by_file.values())
    js_invoked = set(re.findall(r"(?:\binvoke|\binvokeFn)\s*\(\s*['\"]([a-z0-9_]+)['\"]", js_all))
    js_listened = set(re.findall(r"\blisten\s*\(\s*['\"](whale://[a-z0-9\-]+)['\"]", js_all))

    rust_files = sorted(RUST_SRC_DIR.glob("*.rs"))
    rust_stripped_by_file = {p: strip_rust_comments(p.read_text(encoding="utf-8")) for p in rust_files}
    rust_all = "\n".join(rust_stripped_by_file.values())
    rust_cmd_params = extract_rust_commands_and_params(rust_all)
    rust_cmd_defs = set(rust_cmd_params.keys())

    handler_match = re.search(r"tauri::generate_handler!\s*\[([^\]]+)\]", rust_all, re.S)
    rust_registered: set[str] = set()
    if handler_match:
        for token in re.findall(r"([a-z0-9_]+)\s*(?:,|$)", handler_match.group(1)):
            rust_registered.add(token)

    rust_emitted = set(re.findall(r"emit(?:_to)?\s*\([^;]*?\"(whale://[a-z0-9\-]+)\"", rust_all))

    missing_in_handler = sorted(js_invoked - rust_registered)
    missing_in_defs = sorted(js_invoked - rust_cmd_defs)
    unregistered_defs = sorted(rust_cmd_defs - rust_registered)
    missing_events = sorted(js_listened - rust_emitted)
    unused_events = sorted(rust_emitted - js_listened)

    check(
        "All frontend invoke() commands exist in tauri::generate_handler![]",
        len(js_invoked) == 27 and not missing_in_handler,
        f"{len(js_invoked)}/27" if not missing_in_handler else f"missing={missing_in_handler}",
    )
    check(
        "All frontend invoke() commands have #[tauri::command] fn definitions",
        not missing_in_defs,
        f"{len(rust_cmd_defs)} defs" if not missing_in_defs else f"missing={missing_in_defs}",
    )
    check(
        "No orphaned #[tauri::command] left unregistered",
        not unregistered_defs,
        "0 orphaned" if not unregistered_defs else f"orphaned={unregistered_defs}",
    )

    arg_mismatches: list[str] = []
    verified_call_count = 0
    for jf, stripped_src in js_stripped_by_file.items():
        for cmd, arg_keys, label, arg_issue in extract_js_invoke_calls(stripped_src, jf.name):
            verified_call_count += 1
            if cmd not in rust_cmd_params:
                continue
            if arg_issue is not None:
                arg_mismatches.append(f"{label}: {arg_issue}")
                continue
            required, optional = rust_cmd_params[cmd]
            allowed = required | optional
            arg_key_set = set(arg_keys)
            unexpected = sorted(arg_key_set - allowed)
            missing = sorted(required - arg_key_set)
            if unexpected or missing:
                parts = []
                if unexpected:
                    parts.append(f"unexpected={unexpected}")
                if missing:
                    parts.append(f"missing_required={missing}")
                arg_mismatches.append(
                    f"{label}: {', '.join(parts)}, allowed={sorted(allowed)}, required={sorted(required)}"
                )
    check(
        "All JS invoke() argument keys match Rust command params (required & optional, static)",
        verified_call_count > 0 and not arg_mismatches,
        f"{verified_call_count} calls checked" if not arg_mismatches else "; ".join(arg_mismatches),
    )

    check(
        "All frontend listen('whale://...') events are emitted by Rust",
        len(js_listened) == 11 and not missing_events,
        f"{len(js_listened)}/11" if not missing_events else f"missing={missing_events}",
    )
    check(
        "No Rust whale:// events are unsubscribed on frontend",
        not unused_events,
        "0 unused" if not unused_events else f"unused={unused_events}",
    )

    print("\n== 3. Rust Security, Platform & Delimiter Checks ==")
    main_rs = rust_stripped_by_file[RUST_SRC_DIR / "main.rs"]
    bridge_rs = rust_stripped_by_file[RUST_SRC_DIR / "bridge.rs"]
    platform_rs = rust_stripped_by_file[RUST_SRC_DIR / "platform.rs"]
    sprites_rs = rust_stripped_by_file[RUST_SRC_DIR / "sprites.rs"]
    models_rs = rust_stripped_by_file[RUST_SRC_DIR / "models.rs"]

    check(
        'main.rs declares windows_subsystem = "windows" for release builds',
        '#![' 'cfg_attr(not(debug_assertions), windows_subsystem = "windows")]' in main_rs,
    )
    check(
        'main.rs removes DSH_WHALE_PET_TOKEN from process env after reading',
        'std::env::remove_var("DSH_WHALE_PET_TOKEN")' in main_rs,
    )
    check(
        "bridge.rs & models.rs enforce fail-closed empty token check & sessions_cache_v2.json",
        "sessions_cache_v2.json" in models_rs
        and "sessions_cache_path()" in bridge_rs
        and "expected_token.is_empty()" in bridge_rs
        and 'HttpReject::new(401, "Unauthorized"' in bridge_rs,
    )
    check(
        "platform.rs implements Windows ShellExecuteW, OpenProcess, and GetAsyncKeyState",
        all(k in platform_rs for k in ("ShellExecuteW", "OpenProcess", "GetAsyncKeyState")),
    )
    linux_leftovers = [
        k for k in ("WEBKIT_DISABLE_DMABUF_RENDERER", "GDK_BACKEND", "slurp")
        if k in rust_all
    ]
    check(
        "Rust sources contain no Linux runtime leftovers (WEBKIT_DISABLE_DMABUF_RENDERER, GDK_BACKEND, slurp)",
        not linux_leftovers,
        "clean" if not linux_leftovers else f"found={linux_leftovers}",
    )
    check(
        "sprites.rs validates PNG IHDR and WebP VP8/VP8L/VP8X headers before full decode",
        all(k in sprites_rs for k in ("IHDR", "VP8X", "VP8L", "VP8 ")),
    )

    host_index_js = strip_js_comments((ROOT / "lib" / "index.js").read_text(encoding="utf-8"))
    protocol_cli_and_env = ("--bridge-port", "--push-port", "--parent-pid", "DSH_WHALE_PET_TOKEN")
    protocol_endpoints = ("/api/state", "/api/approval", "/api/quick-chat", "/api/focus", "/shutdown")
    missing_host_proto = [
        tok for tok in (*protocol_cli_and_env, *protocol_endpoints) if tok not in host_index_js
    ]
    missing_rust_cli_env = [tok for tok in protocol_cli_and_env if tok not in main_rs]
    missing_rust_endpoints = [tok for tok in protocol_endpoints if tok not in bridge_rs]
    missing_rust_proto = missing_rust_cli_env + missing_rust_endpoints
    check(
        "Host (lib/index.js) <-> Rust (main.rs/bridge.rs) protocol contract parity",
        not missing_host_proto and not missing_rust_proto,
        "9/9 CLI flags, env & endpoints matched"
        if not missing_host_proto and not missing_rust_proto
        else f"missing_host={missing_host_proto}, missing_rust={missing_rust_proto}",
    )

    for rfile in rust_files:
        ok, msg = check_rust_delimiters(rfile)
        check(f"Rust delimiter balance: {rfile.name}", ok, msg)

    print("\n== 4. JavaScript Syntax, HTML Asset Wiring & Relative Imports ==")
    all_js = sorted(UI_JS_DIR.glob("*.js")) + [
        ROOT / "lib" / "index.js",
        ROOT / "lib" / "client.js",
        ROOT / "lib" / "runtime-downloader.js",
        ROOT / "scripts" / "test_desktop_core.mjs",
        ROOT / "scripts" / "test_downloader.mjs",
        ROOT / "scripts" / "test_suite.mjs",
    ]
    for jf in all_js:
        res = subprocess.run(["node", "--check", str(jf)], capture_output=True, text=True)
        check(
            f"node --check {jf.relative_to(ROOT)}",
            res.returncode == 0,
            res.stderr.strip() if res.returncode != 0 else "",
        )

    for html_name in ("index.html", "settings.html"):
        html_path = UI_DIR / html_name
        html_text = re.sub(r"<!--.*?-->", "", html_path.read_text(encoding="utf-8"), flags=re.S)
        check(
            f"desktop/ui/{html_name} exists & loads module script",
            'type="module"' in html_text,
        )
        local_refs = re.findall(r"""(?:href|src)\s*=\s*["'](\./[^"'#?]+)["']""", html_text)
        css_refs = [r for r in local_refs if r.endswith(".css")]
        js_refs = [r for r in local_refs if r.endswith(".js")]
        missing_refs = []
        for ref in local_refs:
            resolved = (html_path.parent / ref).resolve()
            if not resolved.is_file() or not resolved.is_relative_to(UI_DIR.resolve()):
                missing_refs.append(ref)
        check(
            f"desktop/ui/{html_name} local ./styles/*.css & ./js/*.js references resolve",
            bool(css_refs) and bool(js_refs) and not missing_refs,
            f"{len(local_refs)} refs ({len(css_refs)} css, {len(js_refs)} js)"
            if not missing_refs
            else f"missing/escaped={missing_refs}",
        )

    import_re = re.compile(
        r"""\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.\.?/[^'"]+)['"]"""
    )
    missing_imports: list[str] = []
    total_imports = 0
    for jf, stripped_src in js_stripped_by_file.items():
        for imp in import_re.findall(stripped_src):
            total_imports += 1
            resolved = (jf.parent / imp).resolve()
            if not resolved.is_file() or not resolved.is_relative_to(UI_DIR.resolve()):
                missing_imports.append(f"{jf.name} -> {imp}")
    check(
        "All relative ES module imports in desktop/ui/js/*.js resolve on disk",
        total_imports > 0 and not missing_imports,
        f"{total_imports} imports" if not missing_imports else f"missing/escaped={missing_imports}",
    )

    invalid_named_imports, unimported_refs, checked_named_imports = find_unimported_sibling_references(
        js_files, js_stripped_by_file
    )
    check(
        "All named ES module imports in desktop/ui/js/*.js exist in target sibling exports",
        checked_named_imports > 0 and not invalid_named_imports,
        f"{checked_named_imports} bindings" if not invalid_named_imports else "; ".join(invalid_named_imports),
    )
    check(
        "No desktop/ui/js/*.js file references unimported sibling-exported symbols",
        not unimported_refs,
        "clean" if not unimported_refs else "; ".join(unimported_refs),
    )

    # HTML id vs document.getElementById cross-check + DOM XSS sink ban
    for html_name, js_name in (("index.html", "overlay-app.js"), ("settings.html", "settings-app.js")):
        html_raw = re.sub(r"<!--.*?-->", "", (UI_DIR / html_name).read_text(encoding="utf-8"), flags=re.S)
        html_ids = set(re.findall(r"""\bid\s*=\s*["']([^"']+)["']""", html_raw))
        js_src = js_stripped_by_file[UI_JS_DIR / js_name]
        queried_ids = set(re.findall(r"""\bdocument\.getElementById\s*\(\s*['"]([^'"]+)['"]\s*\)""", js_src))
        missing_ids = sorted(queried_ids - html_ids)
        check(
            f"{js_name} getElementById() references all exist in {html_name}",
            bool(queried_ids) and not missing_ids,
            f"{len(queried_ids)} ids" if not missing_ids else f"missing={missing_ids}",
        )

    unsafe_dom_hits: list[str] = []
    for jf, stripped_src in js_stripped_by_file.items():
        for sink in ("innerHTML", "outerHTML", "insertAdjacentHTML"):
            if re.search(rf"\b{sink}\b", stripped_src):
                unsafe_dom_hits.append(f"{jf.name}:{sink}")
    check(
        "desktop/ui/js/*.js contains zero innerHTML/outerHTML/insertAdjacentHTML sinks",
        not unsafe_dom_hits,
        "clean" if not unsafe_dom_hits else f"found={unsafe_dom_hits}",
    )

    client_js_stripped = strip_js_comments((ROOT / "lib" / "client.js").read_text(encoding="utf-8"))
    client_unsafe_dom_hits = [
        sink for sink in ("innerHTML", "outerHTML", "insertAdjacentHTML")
        if re.search(rf"\b{sink}\b", client_js_stripped)
    ]
    check(
        "lib/client.js contains zero innerHTML/outerHTML/insertAdjacentHTML sinks",
        not client_unsafe_dom_hits,
        "clean" if not client_unsafe_dom_hits else f"found={client_unsafe_dom_hits}",
    )

    print("\n== 5. GitHub Actions CI Workflow Checks ==")
    wf_text = WORKFLOW_PATH.read_text(encoding="utf-8")
    linux_wf_leftovers = [
        k for k in (
            "ubuntu-22.04",
            "ubuntu-24.04-arm",
            "libwebkit2gtk",
            "libayatana-appindicator3-dev",
            "libappindicator3-dev",
            "libxtst-dev",
            "whale-pet-linux-x64",
            "whale-pet-linux-arm64",
        )
        if k in wf_text
    ]
    check(
        "Workflow excludes Ubuntu GTK/WebKitGTK Linux build matrix and Linux artifacts",
        not linux_wf_leftovers,
        "clean" if not linux_wf_leftovers else f"found={linux_wf_leftovers}",
    )
    setup_python_matches = re.findall(r"actions/setup-python@v\d+", wf_text)
    check(
        "Workflow defines concurrency, setup-python, macOS test job, and release parity guards",
        all(k in wf_text for k in (
            "concurrency:",
            "cancel-in-progress:",
            "test-macos:",
            "macos-latest",
            "x86_64-pc-windows-msvc",
            "aarch64-pc-windows-msvc",
            "Verify release tag and manifest version parity",
            "release-checksums.json",
        ))
        and len(setup_python_matches) >= 2,
    )
    check(
        "Workflow builds windows-latest and publishes SHA256SUMS.txt",
        all(k in wf_text for k in (
            "windows-latest",
            "whale-pet-win32-x64.exe",
            "SHA256SUMS.txt",
            "sync_desktop_assets.py",
            "verify_tauri_static.py",
        )),
    )
    if shutil.which("ruby"):
        res = subprocess.run(
            ["ruby", "-ryaml", "-e", "YAML.safe_load(File.read(ARGV[0]), aliases: true)", str(WORKFLOW_PATH)],
            capture_output=True,
            text=True,
        )
        check(
            "Workflow parses cleanly with Ruby YAML.safe_load",
            res.returncode == 0,
            res.stderr.strip() if res.returncode != 0 else "",
        )
    elif os.environ.get("CI") == "true":
        check(
            "Workflow parses cleanly with Ruby YAML.safe_load",
            False,
            "ruby is unavailable while CI=true",
        )
    else:
        print("  [SKIP] Workflow parses cleanly with Ruby YAML.safe_load (ruby not found; CI!=true)")

    print(f"\nSUMMARY: {passed} passed, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
