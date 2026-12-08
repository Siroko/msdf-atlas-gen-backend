/**
 * Minimal Artery Font v1 (.arfont) decoder for test assertions.
 * Parses header, variants, glyphs, and kern_pairs without external dependencies.
 */
export function parseArFontMeta(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.length < 112) {
    throw new Error('arfont too short for header');
  }
  const tag = new TextDecoder().decode(buf.subarray(0, 11));
  if (tag !== 'ARTERY/FONT') {
    throw new Error(`invalid arfont header tag: ${tag}`);
  }
  const magic = view.getUint32(16, true);
  if (magic !== 0x4d276a5c) {
    throw new Error(`invalid arfont magic: 0x${magic.toString(16)}`);
  }
  const version = view.getUint32(20, true);
  if (version !== 1) {
    throw new Error(`unsupported arfont version: ${version}`);
  }
  const realType = view.getUint32(28, true);
  if (realType !== 0x14) {
    throw new Error(`unsupported arfont realType: 0x${realType.toString(16)}`);
  }

  const metadataLength = view.getUint32(52, true);
  const variantCount = view.getUint32(56, true);
  let at = 112;

  const readU32 = () => {
    const v = view.getUint32(at, true);
    at += 4;
    return v;
  };
  const readF32 = () => {
    const v = view.getFloat32(at, true);
    at += 4;
    return v;
  };
  const readString = (len) => {
    if (len === 0) return '';
    const str = new TextDecoder().decode(buf.subarray(at, at + len));
    at += ((len + 1 + 3) & ~3);
    return str;
  };

  const metadata = readString(metadataLength);
  const variants = [];

  for (let v = 0; v < variantCount; v++) {
    const flags = readU32();
    const weight = readU32();
    const codepointType = readU32();
    const imageType = readU32();
    const fallbackVariant = readU32();
    const fallbackGlyph = readU32();
    at += 6 * 4; // reserved

    const metricsArr = Array.from({ length: 32 }, () => readF32());
    const nameLen = readU32();
    const metaLen = readU32();
    const glyphCount = readU32();
    const kernPairCount = readU32();

    const name = readString(nameLen);
    const variantMeta = readString(metaLen);

    const glyphs = [];
    for (let i = 0; i < glyphCount; i++) {
      const codepoint = readU32();
      const image = readU32();
      const [pl, pb, pr, pt, il, ib, ir, it, advH, advV] = Array.from({ length: 10 }, () => readF32());
      glyphs.push({
        codepoint,
        image,
        plane_bounds: { left: pl, bottom: pb, right: pr, top: pt },
        image_bounds: { left: il, bottom: ib, right: ir, top: it },
        advance: { horizontal: advH, vertical: advV },
      });
    }

    const kern_pairs = [];
    for (let i = 0; i < kernPairCount; i++) {
      const codepoint1 = readU32();
      const codepoint2 = readU32();
      const horizontal = readF32();
      const vertical = readF32();
      kern_pairs.push({
        codepoint1,
        codepoint2,
        advance: { horizontal, vertical },
      });
    }

    variants.push({
      flags,
      weight,
      codepointType,
      imageType,
      fallbackVariant,
      fallbackGlyph,
      metrics: {
        font_size: metricsArr[0],
        distance_range: metricsArr[1],
        em_size: metricsArr[2],
        ascender: metricsArr[3],
        descender: metricsArr[4],
        line_height: metricsArr[5],
        underline_y: metricsArr[6],
        underline_thickness: metricsArr[7],
      },
      name,
      metadata: variantMeta,
      glyphs,
      kern_pairs,
    });
  }

  return { version, metadata, variants };
}
