#!/usr/bin/env python3
"""
Generate tiny synthetic TTF/WOFF/WOFF2 test fonts for automated tests:
  - gpos_class.ttf / .woff / .woff2: GPOS ExtensionPos(PairPos Format 2) + PairPos Format 1
  - legacy_kern.ttf / .woff2: existing legacy `kern` format-0 table (plus conflicting GPOS)
  - no_kern.ttf: neither GPOS nor legacy `kern`
  - var_gpos.ttf: minimal variable font (wght 300..700, default 400) with GPOS kerning
"""

from __future__ import annotations

import sys
from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont, newTable
from fontTools.ttLib.tables import otTables
from fontTools.ttLib.tables._k_e_r_n import KernTable_format_0
from fontTools.varLib import build as varlib_build
from fontTools.designspaceLib import AxisDescriptor, DesignSpaceDocument, SourceDescriptor

GLYPHS = [".notdef", "space", "A", "T", "V", "L"]
CMAP = {
    0x20: "space",
    0x41: "A",
    0x54: "T",
    0x56: "V",
    0x4C: "L",
}


def make_rect_glyph(x0: int, y0: int, x1: int, y1: int):
    pen = TTGlyphPen(None)
    pen.moveTo((x0, y0))
    pen.lineTo((x0, y1))
    pen.lineTo((x1, y1))
    pen.lineTo((x1, y0))
    pen.closePath()
    return pen.glyph()


def build_base_font(stem_w: int = 400) -> TTFont:
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(GLYPHS)
    fb.setupCharacterMap(CMAP)
    empty_pen = TTGlyphPen(None)
    fb.setupGlyf(
        {
            ".notdef": make_rect_glyph(50, 0, 50 + stem_w, 700),
            "space": empty_pen.glyph(),
            "A": make_rect_glyph(50, 0, 50 + stem_w, 700),
            "T": make_rect_glyph(40, 0, 40 + stem_w, 700),
            "V": make_rect_glyph(60, 0, 60 + stem_w, 700),
            "L": make_rect_glyph(30, 0, 30 + stem_w, 700),
        }
    )
    fb.setupHorizontalMetrics(
        {
            ".notdef": (500, 50),
            "space": (250, 0),
            "A": (100 + stem_w, 50),
            "T": (80 + stem_w, 40),
            "V": (120 + stem_w, 60),
            "L": (60 + stem_w, 30),
        }
    )
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({"familyName": "SynthTest", "styleName": "Regular"})
    fb.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200)
    fb.setupPost()
    return fb.font


def _make_value_record(x_advance: int) -> otTables.ValueRecord:
    vr = otTables.ValueRecord()
    vr.XAdvance = x_advance
    return vr


def _make_pairpos_format2(class1_map, class2_map, matrix) -> otTables.PairPos:
    st = otTables.PairPos()
    st.Format = 2
    st.ValueFormat1 = 0x0004  # XAdvance only
    st.ValueFormat2 = 0x0000

    cov = otTables.Coverage()
    cov.glyphs = sorted(class1_map.keys(), key=GLYPHS.index)
    st.Coverage = cov

    cd1 = otTables.ClassDef()
    cd1.classDefs = dict(class1_map)
    st.ClassDef1 = cd1

    cd2 = otTables.ClassDef()
    cd2.classDefs = dict(class2_map)
    st.ClassDef2 = cd2

    st.Class1Count = len(matrix)
    st.Class2Count = len(matrix[0])
    st.Class1Record = []
    for row in matrix:
        c1r = otTables.Class1Record()
        c1r.Class2Record = []
        for val in row:
            c2r = otTables.Class2Record()
            c2r.Value1 = _make_value_record(val)
            c2r.Value2 = None
            c1r.Class2Record.append(c2r)
        st.Class1Record.append(c1r)
    return st


def _make_pairpos_format1(pair_map) -> otTables.PairPos:
    st = otTables.PairPos()
    st.Format = 1
    st.ValueFormat1 = 0x0004
    st.ValueFormat2 = 0x0000

    first_glyphs = sorted(pair_map.keys(), key=GLYPHS.index)
    cov = otTables.Coverage()
    cov.glyphs = first_glyphs
    st.Coverage = cov

    st.PairSet = []
    for g1 in first_glyphs:
        ps = otTables.PairSet()
        ps.PairValueRecord = []
        for g2, val in sorted(pair_map[g1].items(), key=lambda kv: GLYPHS.index(kv[0])):
            pvr = otTables.PairValueRecord()
            pvr.SecondGlyph = g2
            pvr.Value1 = _make_value_record(val)
            pvr.Value2 = None
            ps.PairValueRecord.append(pvr)
        ps.PairValueCount = len(ps.PairValueRecord)
        st.PairSet.append(ps)
    st.PairSetCount = len(st.PairSet)
    return st


def attach_gpos(font: TTFont, ta: int = -60, av: int = -50, lt: int = -90, at_cls: int = -30, at_extra: int = -10):
    # Lookup 0: ExtensionPos (type 9) wrapping PairPos Format 2 (class-based)
    # Class1: 0=other, 1=T, 2=A, 3=L
    # Class2: 0=other, 1=A, 2=V, 3=T
    pp2 = _make_pairpos_format2(
        {"T": 1, "A": 2, "L": 3},
        {"A": 1, "V": 2, "T": 3},
        [
            [0, 0, 0, 0],        # class1 0
            [0, ta, 0, 0],       # class1 1 (T): TA
            [0, 0, av, at_cls],  # class1 2 (A): AV, AT
            [0, 0, 0, lt],       # class1 3 (L): LT
        ],
    )
    ext = otTables.ExtensionPos()
    ext.Format = 1
    ext.ExtensionLookupType = 2
    ext.ExtSubTable = pp2

    lu0 = otTables.Lookup()
    lu0.LookupType = 9
    lu0.LookupFlag = 0
    lu0.SubTable = [ext]
    lu0.SubTableCount = 1

    # Lookup 1: PairPos Format 1 adding extra adjustment on (A, T) to test lookup summation
    lookups = [lu0]
    if at_extra != 0:
        pp1 = _make_pairpos_format1({"A": {"T": at_extra}})
        lu1 = otTables.Lookup()
        lu1.LookupType = 2
        lu1.LookupFlag = 0
        lu1.SubTable = [pp1]
        lu1.SubTableCount = 1
        lookups.append(lu1)

    gpos_table = otTables.GPOS()
    gpos_table.Version = 0x00010000

    gpos_table.LookupList = otTables.LookupList()
    gpos_table.LookupList.Lookup = lookups
    gpos_table.LookupList.LookupCount = len(lookups)

    feat = otTables.Feature()
    feat.FeatureParams = None
    feat.LookupListIndex = list(range(len(lookups)))
    feat.LookupCount = len(lookups)
    fr = otTables.FeatureRecord()
    fr.FeatureTag = "kern"
    fr.Feature = feat

    gpos_table.FeatureList = otTables.FeatureList()
    gpos_table.FeatureList.FeatureRecord = [fr]
    gpos_table.FeatureList.FeatureCount = 1

    script_records = []
    for tag in ("DFLT", "latn"):
        ls = otTables.LangSys()
        ls.LookupOrder = None
        ls.ReqFeatureIndex = 0xFFFF
        ls.FeatureIndex = [0]
        ls.FeatureCount = 1
        sc = otTables.Script()
        sc.DefaultLangSys = ls
        sc.LangSysRecord = []
        sc.LangSysCount = 0
        sr = otTables.ScriptRecord()
        sr.ScriptTag = tag
        sr.Script = sc
        script_records.append(sr)

    gpos_table.ScriptList = otTables.ScriptList()
    gpos_table.ScriptList.ScriptRecord = script_records
    gpos_table.ScriptList.ScriptCount = len(script_records)

    gpos = newTable("GPOS")
    gpos.table = gpos_table
    font["GPOS"] = gpos


def attach_legacy_kern(font: TTFont, pairs: dict):
    kern = newTable("kern")
    kern.version = 0
    sub = KernTable_format_0(apple=False)
    sub.version = 0
    sub.format = 0
    sub.coverage = 1
    sub.kernTable = dict(pairs)
    kern.kernTables = [sub]
    font["kern"] = kern


def build_variable_gpos_font(out_dir: Path) -> Path:
    light_path = out_dir / "_master_light.ttf"
    bold_path = out_dir / "_master_bold.ttf"

    f_light = build_base_font(stem_w=360)
    attach_gpos(f_light, ta=-50, av=-40, lt=-80, at_cls=-20, at_extra=0)
    f_light.save(light_path)

    f_bold = build_base_font(stem_w=480)
    attach_gpos(f_bold, ta=-90, av=-80, lt=-120, at_cls=-40, at_extra=0)
    f_bold.save(bold_path)

    doc = DesignSpaceDocument()
    axis = AxisDescriptor()
    axis.tag = "wght"
    axis.name = "Weight"
    axis.minimum = 300
    axis.default = 300
    axis.maximum = 700
    doc.addAxis(axis)

    s1 = SourceDescriptor()
    s1.path = str(light_path)
    s1.location = {"Weight": 300}
    s1.familyName = "SynthVar"
    s1.styleName = "Light"
    doc.addSource(s1)

    s2 = SourceDescriptor()
    s2.path = str(bold_path)
    s2.location = {"Weight": 700}
    s2.familyName = "SynthVar"
    s2.styleName = "Bold"
    doc.addSource(s2)

    vf, _, _ = varlib_build(doc)
    var_path = out_dir / "var_gpos.ttf"
    vf.save(var_path)
    vf.close()

    light_path.unlink(missing_ok=True)
    bold_path.unlink(missing_ok=True)
    return var_path


def main() -> int:
    if len(sys.argv) != 2:
        print("Usage: make_test_fonts.py <output_dir>", file=sys.stderr)
        return 2
    out_dir = Path(sys.argv[1])
    out_dir.mkdir(parents=True, exist_ok=True)

    # 1. GPOS class kerning (TTF, WOFF, WOFF2)
    f_gpos = build_base_font()
    attach_gpos(f_gpos)
    f_gpos.save(out_dir / "gpos_class.ttf")
    f_gpos.flavor = "woff"
    f_gpos.save(out_dir / "gpos_class.woff")
    f_gpos.flavor = "woff2"
    f_gpos.save(out_dir / "gpos_class.woff2")
    f_gpos.close()

    # 2. Legacy kern font (with conflicting GPOS to verify legacy kern is preserved untouched)
    f_legacy = build_base_font()
    attach_gpos(f_legacy, ta=-10, av=-10, lt=-10, at_cls=0, at_extra=0)
    attach_legacy_kern(f_legacy, {("T", "A"): -75, ("A", "V"): -55})
    f_legacy.save(out_dir / "legacy_kern.ttf")
    f_legacy.flavor = "woff2"
    f_legacy.save(out_dir / "legacy_kern.woff2")
    f_legacy.close()

    # 3. No kerning font (neither GPOS nor kern)
    f_none = build_base_font()
    f_none.save(out_dir / "no_kern.ttf")
    f_none.close()

    # 4. Variable font with varying GPOS kerning across wght=300..700
    build_variable_gpos_font(out_dir)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
