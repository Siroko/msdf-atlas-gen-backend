#!/usr/bin/env python3
"""
Flatten OpenType GPOS PairPos kerning into a legacy TrueType/OpenType `kern`
table (version 0, format 0) so FreeType `FT_Get_Kerning` consumers such as
`msdf-atlas-gen` preserve foundry kerning pairs.

Also unwraps WOFF/WOFF2 containers to sfnt TTF/OTF and optionally instantiates
variable font axes before extracting kerning.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import shutil
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Set, Tuple

from fontTools.ttLib import TTFont, newTable
from fontTools.ttLib.tables._k_e_r_n import KernTable_format_0
from fontTools.varLib.instancer import instantiateVariableFont

# OpenType `kern` version 0 format 0 subtable limits:
# - Header (6 B) + format-0 header (8 B) + 6 B * nPairs must fit uint16 `length`
#   (<= 65535) for strict spec compliance: floor((65535 - 14) / 6) = 10920 pairs.
# - `nPairs` itself is uint16 (<= 65535).
# - FreeType tracks available format-0 subtables in a 32-bit bitmask
#   (`kern_avail_bits`), so at most 32 format-0 subtables are read by FT_Get_Kerning.
MAX_PAIRS_STRICT_SUBTABLE = 10920
MAX_PAIRS_UINT16 = 65535
MAX_FREETYPE_SUBTABLES = 32
INT16_MIN = -32768
INT16_MAX = 32767

AXIS_TAG_RE = re.compile(r"^[a-zA-Z]{4}$")


@dataclass
class ExtractionStats:
    script_used: Optional[str] = None
    language_used: str = "DFLT"
    lookup_indices: List[int] = field(default_factory=list)
    charset_codepoints: int = 0
    mapped_glyphs: int = 0
    missing_codepoints: List[int] = field(default_factory=list)
    existing_kern_pairs: int = 0
    existing_kern_pairs_in_charset: int = 0
    pairs_extracted: int = 0
    pairs_written: int = 0
    subtables_written: int = 0
    min_value: Optional[int] = None
    max_value: Optional[int] = None
    unsupported_lookup_types: List[Tuple[int, int]] = field(default_factory=list)
    skipped_non_xadvance: int = 0
    skipped_out_of_int16: List[Tuple[str, str, int]] = field(default_factory=list)
    dropped_overflow_pairs: int = 0


def parse_axes(axis_specs: Sequence[str]) -> Dict[str, float]:
    """Parse axis specifications like 'wght=500,slnt=0' or 'wght=500&slnt=0'."""
    axes: Dict[str, float] = {}
    for spec in axis_specs:
        for token in re.split(r"[,&]", spec):
            token = token.strip()
            if not token:
                continue
            if "=" not in token:
                raise ValueError(f"Invalid axis setting {token!r}; expected TAG=VALUE")
            tag, raw_val = token.split("=", 1)
            tag = tag.strip()
            if not AXIS_TAG_RE.match(tag):
                raise ValueError(f"Axis tag {tag!r} must be 4 ASCII letters")
            val = float(raw_val.strip())
            if not math.isfinite(val):
                raise ValueError(f"Axis value for {tag!r} must be a finite number")
            axes[tag] = val
    return axes


def parse_msdf_charset_file(path: Path) -> Set[int]:
    """
    Parse an msdf-atlas-gen charset file (ranges `[a, b]`, numbers, `'c'`, `"str"`).
    """
    text = path.read_text(encoding="utf-8")
    codepoints: Set[int] = set()
    i = 0
    n = len(text)

    def read_escaped_char(pos: int) -> Tuple[int, int]:
        if text[pos] == "\\" and pos + 1 < n:
            nxt = text[pos + 1]
            escapes = {"n": "\n", "r": "\r", "t": "\t", "\\": "\\", "'": "'", '"': '"'}
            if nxt in escapes:
                return ord(escapes[nxt]), pos + 2
            if nxt in ("x", "u", "U"):
                m = re.match(r"[0-9a-fA-F]+", text[pos + 2 :])
                if m:
                    return int(m.group(0), 16), pos + 2 + len(m.group(0))
            return ord(nxt), pos + 2
        return ord(text[pos]), pos + 1

    def read_single_codepoint(pos: int) -> Tuple[int, int]:
        while pos < n and text[pos] in " \t\r\n,":
            pos += 1
        if pos >= n:
            raise ValueError("Unexpected end of charset file")
        if text[pos] == "'":
            cp, pos = read_escaped_char(pos + 1)
            if pos < n and text[pos] == "'":
                pos += 1
            return cp, pos
        m = re.match(r"0[xX][0-9a-fA-F]+|\d+", text[pos:])
        if m:
            return int(m.group(0), 0), pos + len(m.group(0))
        raise ValueError(f"Could not parse codepoint at offset {pos}")

    while i < n:
        ch = text[i]
        if ch in " \t\r\n,;":
            i += 1
        elif ch == "#":
            nl = text.find("\n", i)
            i = n if nl == -1 else nl + 1
        elif ch == "[":
            start, i = read_single_codepoint(i + 1)
            end, i = read_single_codepoint(i)
            while i < n and text[i] in " \t\r\n":
                i += 1
            if i < n and text[i] == "]":
                i += 1
            for cp in range(min(start, end), max(start, end) + 1):
                codepoints.add(cp)
        elif ch == '"':
            i += 1
            while i < n and text[i] != '"':
                cp, i = read_escaped_char(i)
                codepoints.add(cp)
            if i < n and text[i] == '"':
                i += 1
        elif ch == "'":
            cp, i = read_single_codepoint(i)
            codepoints.add(cp)
        elif ch.isdigit():
            cp, i = read_single_codepoint(i)
            codepoints.add(cp)
        else:
            raise ValueError(f"Unexpected token in charset file at offset {i}")
    return codepoints


def resolve_target_glyphs(
    font: TTFont,
    codepoints: Optional[Set[int]],
    all_glyphs: bool,
    include_unmapped: bool,
    stats: ExtractionStats,
) -> List[str]:
    """Resolve the ordered list of unique glyph names to extract kerning pairs for."""
    cmap = font.getBestCmap() or {}
    if all_glyphs:
        if include_unmapped:
            glyphs = list(font.getGlyphOrder())
            stats.charset_codepoints = len(cmap)
            stats.mapped_glyphs = len(glyphs)
            return glyphs
        glyphs = list(dict.fromkeys(cmap[cp] for cp in sorted(cmap)))
        stats.charset_codepoints = len(cmap)
        stats.mapped_glyphs = len(glyphs)
        return glyphs

    assert codepoints is not None
    stats.charset_codepoints = len(codepoints)
    glyphs = []
    seen: Set[str] = set()
    for cp in sorted(codepoints):
        gname = cmap.get(cp)
        if gname is None:
            stats.missing_codepoints.append(cp)
            continue
        if gname not in seen:
            seen.add(gname)
            glyphs.append(gname)
    stats.mapped_glyphs = len(glyphs)
    return glyphs


def count_existing_kern_pairs(
    font: TTFont, glyph_set: Set[str]
) -> Tuple[int, int]:
    """
    Count non-zero legacy `kern` format-0 pairs (total and restricted to glyph_set).
    """
    if "kern" not in font:
        return 0, 0
    total_accum: Dict[Tuple[str, str], int] = {}
    for st in getattr(font["kern"], "kernTables", None) or []:
        kt = getattr(st, "kernTable", None)
        if not isinstance(kt, dict):
            continue
        # Only horizontal subtables apply to horizontal text layout
        if getattr(st, "apple", False):
            # Apple format-0 coverage: bit 15 = vertical, bit 14 = cross-stream
            if getattr(st, "coverage", 0) & 0xC000:
                continue
        else:
            # OpenType format-0 coverage: bit 0 = horizontal, bit 2 = cross-stream
            cov = getattr(st, "coverage", 1)
            if not (cov & 0x0001) or (cov & 0x0004):
                continue
        override = (
            bool(getattr(st, "coverage", 0) & 0x0008)
            if not getattr(st, "apple", False)
            else False
        )
        for pair, val in kt.items():
            if not val:
                continue
            if override:
                total_accum[pair] = int(val)
            else:
                total_accum[pair] = total_accum.get(pair, 0) + int(val)

    nonzero = {k: v for k, v in total_accum.items() if v != 0}
    in_charset = sum(
        1 for (g1, g2) in nonzero if g1 in glyph_set and g2 in glyph_set
    )
    return len(nonzero), in_charset


def _get_langsys(script_obj, language_tag: Optional[str]):
    if language_tag:
        padded = language_tag.ljust(4)[:4]
        for lr in getattr(script_obj, "LangSysRecord", None) or []:
            if lr.LangSysTag == padded:
                return lr.LangSys, padded
    if script_obj.DefaultLangSys is not None:
        return script_obj.DefaultLangSys, "DFLT"
    return None, None


def _collect_script_kern_lookups(gpos, script_obj, language: Optional[str]) -> Tuple[Set[int], Optional[str]]:
    langsys, used_lang = _get_langsys(script_obj, language)
    if langsys is None:
        return set(), None
    feature_indices = list(langsys.FeatureIndex or [])
    if getattr(langsys, "ReqFeatureIndex", 0xFFFF) != 0xFFFF:
        feature_indices.append(langsys.ReqFeatureIndex)
    lookups: Set[int] = set()
    feature_records = gpos.FeatureList.FeatureRecord or []
    for fi in feature_indices:
        if 0 <= fi < len(feature_records):
            fr = feature_records[fi]
            if fr.FeatureTag == "kern" and fr.Feature is not None:
                lookups.update(fr.Feature.LookupListIndex or [])
    return lookups, used_lang


def collect_kern_lookup_indices(
    gpos,
    scripts: Sequence[str],
    language: Optional[str],
    merge_scripts: bool,
    allow_fallback_script: bool,
    stats: ExtractionStats,
) -> List[int]:
    """
    Collect GPOS `kern` lookup indices for the requested script(s) and language.
    By default mirrors OpenType shaping: selects the first matching script in
    priority order (`latn`, then `DFLT`), falling back to the first script with a
    `kern` feature if neither is present.
    """
    if not gpos.ScriptList or not gpos.FeatureList or not gpos.LookupList:
        return []

    script_records = gpos.ScriptList.ScriptRecord or []
    script_map = {sr.ScriptTag: sr.Script for sr in script_records}
    chosen_scripts: List[str] = []
    lookup_indices: Set[int] = set()

    for raw_tag in scripts:
        tag = raw_tag.ljust(4)[:4]
        script_obj = script_map.get(tag)
        if script_obj is None:
            continue
        found, used_lang = _collect_script_kern_lookups(gpos, script_obj, language)
        if used_lang is None:
            continue
        chosen_scripts.append(tag)
        stats.language_used = used_lang
        lookup_indices.update(found)
        if not merge_scripts:
            break

    if not lookup_indices and allow_fallback_script:
        for sr in script_records:
            found, used_lang = _collect_script_kern_lookups(gpos, sr.Script, language)
            if found and used_lang is not None:
                chosen_scripts = [sr.ScriptTag]
                stats.language_used = used_lang
                lookup_indices.update(found)
                break

    stats.script_used = ",".join(chosen_scripts) if chosen_scripts else None
    ordered = sorted(lookup_indices)
    stats.lookup_indices = ordered
    return ordered


def _has_non_xadvance_components(value1, value2) -> bool:
    if value1 is not None:
        for attr in ("XPlacement", "YPlacement", "YAdvance"):
            if getattr(value1, attr, 0):
                return True
    if value2 is not None:
        for attr in ("XPlacement", "YPlacement", "XAdvance", "YAdvance"):
            if getattr(value2, attr, 0):
                return True
    return False


def extract_gpos_kern_pairs(
    font: TTFont,
    glyph_names: Sequence[str],
    scripts: Sequence[str],
    language: Optional[str],
    merge_scripts: bool,
    allow_fallback_script: bool,
    stats: ExtractionStats,
) -> Dict[Tuple[str, str], int]:
    """
    Evaluate GPOS `kern` PairPos lookups on `(g1, g2)` in `glyph_names x glyph_names`.

    Semantics match OpenType / HarfBuzz:
    - Unwraps ExtensionPos (LookupType 9) subtables.
    - Applies lookups in LookupList index order.
    - Within each lookup, iterates subtables in order and stops at the FIRST
      matching subtable:
        * Format 1: matches iff `g1 in Coverage` and `g2 in PairSet[cov_idx]`.
        * Format 2: matches iff `g1 in Coverage` (even if the resulting adjustment is 0).
    - Accumulates (sums) `Value1.XAdvance` across lookups.
    """
    if "GPOS" not in font:
        return {}

    gpos = font["GPOS"].table
    lookup_indices = collect_kern_lookup_indices(
        gpos, scripts, language, merge_scripts, allow_fallback_script, stats
    )
    if not lookup_indices:
        return {}

    all_lookups = gpos.LookupList.Lookup or []
    glyph_set = set(glyph_names)
    accum: Dict[Tuple[str, str], int] = {}

    for lu_idx in lookup_indices:
        if not (0 <= lu_idx < len(all_lookups)):
            continue
        lu = all_lookups[lu_idx]
        prepared_subtables = []
        for st in lu.SubTable or []:
            eff_type = lu.LookupType
            eff_st = st
            if eff_type == 9:
                eff_type = st.ExtensionLookupType
                eff_st = st.ExtSubTable
            if eff_type != 2 or eff_st is None:
                stats.unsupported_lookup_types.append((lu_idx, eff_type))
                continue

            coverage_obj = getattr(eff_st, "Coverage", None)
            cov_glyphs = getattr(coverage_obj, "glyphs", None) or []
            cov = {g: i for i, g in enumerate(cov_glyphs) if g in glyph_set}
            if not cov:
                continue

            if eff_st.Format == 1:
                pair_sets = getattr(eff_st, "PairSet", None) or []
                pair_maps: Dict[str, Dict[str, Tuple[int, bool]]] = {}
                for g1, cov_idx in cov.items():
                    if cov_idx >= len(pair_sets) or pair_sets[cov_idx] is None:
                        continue
                    pset = pair_sets[cov_idx]
                    g2_map: Dict[str, Tuple[int, bool]] = {}
                    for pvr in getattr(pset, "PairValueRecord", None) or []:
                        g2 = pvr.SecondGlyph
                        if g2 not in glyph_set or g2 in g2_map:
                            continue
                        val = (
                            (getattr(pvr.Value1, "XAdvance", 0) or 0)
                            if pvr.Value1 is not None
                            else 0
                        )
                        extra = _has_non_xadvance_components(pvr.Value1, pvr.Value2)
                        g2_map[g2] = (int(val), extra)
                    pair_maps[g1] = g2_map
                prepared_subtables.append((1, pair_maps))
            elif eff_st.Format == 2:
                c1_defs = (
                    eff_st.ClassDef1.classDefs
                    if getattr(eff_st, "ClassDef1", None) is not None
                    else {}
                )
                c2_defs = (
                    eff_st.ClassDef2.classDefs
                    if getattr(eff_st, "ClassDef2", None) is not None
                    else {}
                )
                raw_c1_recs = getattr(eff_st, "Class1Record", None) or []
                # Pre-extract (XAdvance, has_extra) tuples to avoid attribute lookups in inner loop
                matrix: List[List[Tuple[int, bool]]] = []
                for c1_rec in raw_c1_recs:
                    row: List[Tuple[int, bool]] = []
                    for c2_rec in getattr(c1_rec, "Class2Record", None) or []:
                        val = (
                            (getattr(c2_rec.Value1, "XAdvance", 0) or 0)
                            if c2_rec.Value1 is not None
                            else 0
                        )
                        extra = _has_non_xadvance_components(
                            c2_rec.Value1, c2_rec.Value2
                        )
                        row.append((int(val), extra))
                    matrix.append(row)
                prepared_subtables.append((2, cov, c1_defs, c2_defs, matrix))
            else:
                stats.unsupported_lookup_types.append((lu_idx, eff_type))

        if not prepared_subtables:
            continue

        for g1 in glyph_names:
            active = []
            for entry in prepared_subtables:
                if entry[0] == 1:
                    g2_map = entry[1].get(g1)
                    if g2_map is not None:
                        active.append((1, g2_map))
                else:
                    if g1 in entry[1]:
                        c1 = entry[2].get(g1, 0)
                        matrix = entry[4]
                        if 0 <= c1 < len(matrix):
                            active.append((2, entry[3], matrix[c1]))
            if not active:
                continue

            for g2 in glyph_names:
                for sub in active:
                    if sub[0] == 1:
                        hit = sub[1].get(g2)
                        if hit is not None:
                            val, extra = hit
                            if extra:
                                stats.skipped_non_xadvance += 1
                            if val:
                                key = (g1, g2)
                                accum[key] = accum.get(key, 0) + val
                            break
                    else:
                        c2 = sub[1].get(g2, 0)
                        row = sub[2]
                        if 0 <= c2 < len(row):
                            val, extra = row[c2]
                            if extra:
                                stats.skipped_non_xadvance += 1
                            if val:
                                key = (g1, g2)
                                accum[key] = accum.get(key, 0) + val
                        break

    return {k: v for k, v in accum.items() if v != 0}


def build_legacy_kern_table(
    font: TTFont,
    pairs: Dict[Tuple[str, str], int],
    max_pairs_per_subtable: int,
    stats: ExtractionStats,
) -> Optional[object]:
    """
    Build an OpenType `kern` version 0 table with one or more format 0 subtables
    (coverage = 0x0001: horizontal, additive, values).
    """
    stats.pairs_extracted = len(pairs)

    valid_pairs: List[Tuple[Tuple[str, str], int]] = []
    reverse_map = font.getReverseGlyphMap()

    for (g1, g2), val in pairs.items():
        if val == 0:
            continue
        if val < INT16_MIN or val > INT16_MAX:
            stats.skipped_out_of_int16.append((g1, g2, val))
            continue
        if g1 not in reverse_map or g2 not in reverse_map:
            continue
        valid_pairs.append(((g1, g2), val))

    if not valid_pairs:
        return None

    # Sort deterministically by (gid1, gid2) to match format 0 binary search order
    valid_pairs.sort(key=lambda item: (reverse_map[item[0][0]], reverse_map[item[0][1]]))

    # Enforce FreeType's 32-subtable ceiling if chunking across subtables
    max_total = max_pairs_per_subtable * MAX_FREETYPE_SUBTABLES
    if len(valid_pairs) > max_total:
        stats.dropped_overflow_pairs = len(valid_pairs) - max_total
        valid_pairs = valid_pairs[:max_total]

    vals = [v for _, v in valid_pairs]
    stats.min_value = min(vals)
    stats.max_value = max(vals)
    stats.pairs_written = len(valid_pairs)

    kern = newTable("kern")
    kern.version = 0
    kern.kernTables = []

    for offset in range(0, len(valid_pairs), max_pairs_per_subtable):
        chunk = valid_pairs[offset : offset + max_pairs_per_subtable]
        sub = KernTable_format_0(apple=False)
        sub.version = 0
        sub.format = 0
        sub.coverage = 1  # horizontal=1, minimum=0, crossStream=0, override=0
        sub.kernTable = dict(chunk)
        kern.kernTables.append(sub)

    stats.subtables_written = len(kern.kernTables)
    return kern


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Instantiate optional variable font axes, unwrap WOFF/WOFF2, and "
            "flatten OpenType GPOS `kern` pairs into a legacy `kern` format-0 "
            "table for FreeType/msdf-atlas-gen."
        )
    )
    parser.add_argument(
        "input", type=Path, help="Source font (.ttf, .otf, .woff, .woff2)"
    )
    parser.add_argument(
        "-o",
        "--output",
        type=Path,
        required=True,
        help="Output patched font (.ttf or .otf)",
    )
    parser.add_argument(
        "-a",
        "--axes",
        action="append",
        default=[],
        help="Variable font axis coordinates, e.g. 'wght=500,slnt=0'",
    )

    charset_group = parser.add_mutually_exclusive_group()
    charset_group.add_argument(
        "--ascii",
        action="store_true",
        help="Use printable ASCII 0x20..0x7E (default when no charset flag is given)",
    )
    charset_group.add_argument(
        "--chars",
        type=str,
        help="Literal string of characters to include in the kerning charset",
    )
    charset_group.add_argument(
        "--chars-file",
        type=Path,
        help="UTF-8 text file whose characters define the kerning charset",
    )
    charset_group.add_argument(
        "--charset",
        type=Path,
        help="msdf-atlas-gen charset specification file",
    )
    charset_group.add_argument(
        "--all-glyphs",
        action="store_true",
        help="Extract kerning pairs for all cmap-mapped glyphs in the font",
    )

    parser.add_argument(
        "--include-unmapped",
        action="store_true",
        help="With --all-glyphs, also include glyphs not mapped in cmap",
    )
    parser.add_argument(
        "--script",
        action="append",
        default=None,
        help="OpenType script tag priority list (default: latn, then DFLT)",
    )
    parser.add_argument(
        "--language",
        type=str,
        default=None,
        help="Optional OpenType language system tag (default: DefaultLangSys)",
    )
    parser.add_argument(
        "--merge-scripts",
        action="store_true",
        help="Union kern lookups across all listed --script tags instead of picking first match",
    )
    parser.add_argument(
        "--max-pairs-per-subtable",
        type=int,
        default=MAX_PAIRS_STRICT_SUBTABLE,
        help=(
            f"Max pairs per format-0 subtable (default {MAX_PAIRS_STRICT_SUBTABLE} "
            f"to keep uint16 subtable length <= 65535; hard uint16 nPairs cap is {MAX_PAIRS_UINT16})"
        ),
    )
    parser.add_argument(
        "--keep-existing-kern",
        action="store_true",
        default=True,
        help="Keep an existing non-empty legacy `kern` table unchanged (default)",
    )
    parser.add_argument(
        "--overwrite-kern",
        action="store_true",
        help="Overwrite an existing legacy `kern` table with GPOS pairs",
    )
    parser.add_argument(
        "--json-stdout",
        action="store_true",
        help="Write structured JSON summary to stdout instead of human-readable text",
    )
    parser.add_argument(
        "--json-summary",
        type=Path,
        default=None,
        help="Optional path to write extraction metadata as JSON",
    )

    args = parser.parse_args(argv)

    if not (1 <= args.max_pairs_per_subtable <= MAX_PAIRS_UINT16):
        parser.error(
            f"--max-pairs-per-subtable must be in [1, {MAX_PAIRS_UINT16}]"
        )

    try:
        axis_coords = parse_axes(args.axes)
    except ValueError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2

    explicit_scripts = args.script is not None
    scripts = args.script if explicit_scripts else ["latn", "DFLT"]

    # Open without recalculating bboxes or timestamps so static font metrics stay untouched
    font = TTFont(args.input, recalcBBoxes=False, recalcTimestamp=False)
    try:
        orig_flavor = font.flavor
        is_variable = "fvar" in font

        # Determine target charset
        codepoints: Optional[Set[int]] = None
        if args.all_glyphs:
            codepoints = None
        elif args.chars is not None:
            codepoints = {ord(ch) for ch in args.chars}
        elif args.chars_file is not None:
            codepoints = {ord(ch) for ch in args.chars_file.read_text(encoding="utf-8")}
        elif args.charset is not None:
            codepoints = parse_msdf_charset_file(args.charset)
        else:
            codepoints = set(range(0x20, 0x7F))

        stats = ExtractionStats()
        resolved_axes: Dict[str, float] = {}
        instantiated = False

        # Resolve glyph names before checking existing kern
        glyph_names = resolve_target_glyphs(
            font, codepoints, args.all_glyphs, args.include_unmapped, stats
        )
        glyph_set = set(glyph_names)

        keep_existing = not args.overwrite_kern
        existing_total, existing_in_charset = count_existing_kern_pairs(font, glyph_set)
        stats.existing_kern_pairs = existing_total
        stats.existing_kern_pairs_in_charset = existing_in_charset

        # Instantiate variable axes when axes were requested or when extracting GPOS
        # from a variable font so GPOS VariationIndex deltas resolve concretely.
        should_instantiate = is_variable and (
            bool(axis_coords) or not (keep_existing and existing_total > 0)
        )
        if should_instantiate:
            fvar_axes = {ax.axisTag: ax for ax in font["fvar"].axes}
            unknown = [tag for tag in axis_coords if tag not in fvar_axes]
            if unknown:
                print(
                    f"Error: Unknown variation axis tag(s) {unknown}; available: {sorted(fvar_axes)}",
                    file=sys.stderr,
                )
                return 2
            for tag, ax in fvar_axes.items():
                raw = axis_coords.get(tag, float(ax.defaultValue))
                clamped = max(float(ax.minValue), min(float(ax.maxValue), raw))
                resolved_axes[tag] = clamped
            instantiateVariableFont(font, resolved_axes, inplace=True)
            instantiated = True
            # Refresh glyph names after instantiation (glyph order is preserved,
            # but cmap/metrics come from the instantiated font).
            stats.missing_codepoints.clear()
            glyph_names = resolve_target_glyphs(
                font, codepoints, args.all_glyphs, args.include_unmapped, stats
            )
            glyph_set = set(glyph_names)
            existing_total, existing_in_charset = count_existing_kern_pairs(
                font, glyph_set
            )
            stats.existing_kern_pairs = existing_total
            stats.existing_kern_pairs_in_charset = existing_in_charset
        elif axis_coords and not is_variable:
            print(
                f"Warning: --axes ignored because {args.input.name} is not a variable font.",
                file=sys.stderr,
            )

        modified = instantiated or (orig_flavor is not None)
        kern_source = "none"
        effective_pairs = 0

        if keep_existing and existing_total > 0:
            kern_source = "kern"
            effective_pairs = existing_in_charset
        else:
            pairs = extract_gpos_kern_pairs(
                font,
                glyph_names,
                scripts,
                args.language,
                args.merge_scripts,
                allow_fallback_script=not explicit_scripts,
                stats=stats,
            )
            kern_table = build_legacy_kern_table(
                font, pairs, args.max_pairs_per_subtable, stats
            )
            if kern_table is not None:
                font["kern"] = kern_table
                if "DSIG" in font:
                    del font["DSIG"]
                modified = True
                kern_source = "gpos"
                effective_pairs = stats.pairs_written

        args.output.parent.mkdir(parents=True, exist_ok=True)
        passthrough = False
        if not modified:
            if args.input.resolve() != args.output.resolve():
                shutil.copyfile(args.input, args.output)
            passthrough = True
        else:
            font.flavor = None
            font.save(args.output)

        summary = {
            "pairs": effective_pairs,
            "source": kern_source,
            "passthrough": passthrough,
            "converted_from": orig_flavor,
            "sfnt_version": "OTF/CFF" if font.sfntVersion == "OTTO" else "TTF",
            "units_per_em": font["head"].unitsPerEm,
            "total_glyphs": len(font.getGlyphOrder()),
            "variable_instantiated": instantiated,
            "axes": resolved_axes,
            "script_used": stats.script_used,
            "language_used": stats.language_used,
            "lookup_indices": stats.lookup_indices,
            "charset_codepoints": stats.charset_codepoints,
            "mapped_glyphs": stats.mapped_glyphs,
            "missing_codepoints": stats.missing_codepoints,
            "existing_kern_pairs": stats.existing_kern_pairs,
            "existing_kern_pairs_in_charset": stats.existing_kern_pairs_in_charset,
            "pairs_extracted": stats.pairs_extracted,
            "pairs_written": stats.pairs_written,
            "subtables_written": stats.subtables_written,
            "min_value": stats.min_value,
            "max_value": stats.max_value,
            "unsupported_lookup_types": stats.unsupported_lookup_types,
            "skipped_non_xadvance": stats.skipped_non_xadvance,
            "skipped_out_of_int16": stats.skipped_out_of_int16,
            "dropped_overflow_pairs": stats.dropped_overflow_pairs,
        }
    finally:
        font.close()

    if args.json_summary:
        args.json_summary.parent.mkdir(parents=True, exist_ok=True)
        args.json_summary.write_text(
            json.dumps(summary, indent=2) + "\n", encoding="utf-8"
        )

    if args.json_stdout:
        print(json.dumps(summary))
    else:
        axes_str = (
            " (" + ", ".join(f"{k}={v:g}" for k, v in resolved_axes.items()) + ")"
            if resolved_axes
            else ""
        )
        print(
            f"{args.input.name}{axes_str} -> {args.output.name}: "
            f"{effective_pairs} kern pairs (source={kern_source}, passthrough={passthrough})"
        )

    if stats.skipped_non_xadvance:
        print(
            f"Note: {stats.skipped_non_xadvance} GPOS pair record(s) had non-XAdvance or Value2 components.",
            file=sys.stderr,
        )
    if stats.skipped_out_of_int16:
        print(
            f"Warning: {len(stats.skipped_out_of_int16)} pair(s) exceeded int16 range and were skipped.",
            file=sys.stderr,
        )
    if stats.dropped_overflow_pairs:
        print(
            f"Warning: {stats.dropped_overflow_pairs} pair(s) dropped past {MAX_FREETYPE_SUBTABLES} format-0 subtable limit.",
            file=sys.stderr,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
