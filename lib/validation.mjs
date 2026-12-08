import fsp from 'node:fs/promises';
import path from 'node:path';

export const ALLOWED_EXTENSIONS = new Set(['.ttf', '.otf', '.woff', '.woff2']);
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

export const SIZE_DEFAULT = 32;
export const SIZE_MIN = 8;
export const SIZE_MAX = 256;

export const PXRANGE_DEFAULT = 2;
export const PXRANGE_MIN = 1;
export const PXRANGE_MAX = 32;

export const AXES_REGEX = /^([a-zA-Z]{4}=-?\d+(\.\d+)?)(,[a-zA-Z]{4}=-?\d+(\.\d+)?)*$/;
export const AXES_MAX_LENGTH = 256;
export const AXES_MAX_COUNT = 16;
export const AXIS_VALUE_MAX_ABS = 100000;

export const SELECTED_GLYPHS_MAX_LENGTH = 4096;
export const CHARSET_MAX_CODEPOINTS = 4096;
export const FILENAME_MAX_LENGTH = 255;
export const OUTPUT_BASE_MAX_LENGTH = 64;

const STRICT_NUMBER_RE = /^[+-]?\d+(?:\.\d+)?$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const BRACKET_RANGES_RE =
  /^\s*\[\s*(?:0[xX][0-9a-fA-F]+|\d+)\s*[,;]\s*(?:0[xX][0-9a-fA-F]+|\d+)\s*\](?:\s*[,;\s]\s*\[\s*(?:0[xX][0-9a-fA-F]+|\d+)\s*[,;]\s*(?:0[xX][0-9a-fA-F]+|\d+)\s*\])*\s*$/;
const SINGLE_RANGE_RE = /\[\s*(0[xX][0-9a-fA-F]+|\d+)\s*[,;]\s*(0[xX][0-9a-fA-F]+|\d+)\s*\]/g;

export class ValidationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = statusCode;
  }
}

export function validateOriginalFilename(originalname) {
  if (typeof originalname !== 'string' || originalname.length === 0) {
    throw new ValidationError('Invalid file name.');
  }
  if (originalname.length > FILENAME_MAX_LENGTH) {
    throw new ValidationError(`File name exceeds maximum length of ${FILENAME_MAX_LENGTH} characters.`);
  }
  if (CONTROL_CHAR_RE.test(originalname)) {
    throw new ValidationError('File name contains disallowed control characters.');
  }
  if (originalname.includes('/') || originalname.includes('\\') || originalname.includes('..')) {
    throw new ValidationError('File name must not contain path separators or traversal sequences.');
  }
  const ext = path.extname(originalname).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new ValidationError('Invalid file type. Only TTF, OTF, WOFF, and WOFF2 files are allowed.');
  }
  return ext;
}

export function sanitizeOutputBase(originalname) {
  const ext = path.extname(originalname || '');
  const base = path.basename(originalname || '', ext);
  const cleaned = base
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, OUTPUT_BASE_MAX_LENGTH);
  return cleaned || 'font';
}

export async function validateFontMagicBytes(filePath) {
  let handle;
  try {
    handle = await fsp.open(filePath, 'r');
    const buf = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buf, 0, 4, 0);
    if (bytesRead < 4) {
      throw new ValidationError('Uploaded file is empty or truncated.');
    }
    const isTtf =
      (buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00) ||
      buf.toString('ascii') === 'true' ||
      buf.toString('ascii') === 'typ1';
    const tag = buf.toString('ascii');
    const isOtf = tag === 'OTTO';
    const isWoff = tag === 'wOFF';
    const isWoff2 = tag === 'wOF2';
    if (!isTtf && !isOtf && !isWoff && !isWoff2) {
      throw new ValidationError('Uploaded file is not a valid TTF, OTF, WOFF, or WOFF2 font.');
    }
  } finally {
    if (handle) {
      await handle.close();
    }
  }
}

export function parseClampedPositiveNumber(raw, { name, defaultValue, min, max }) {
  if (raw === undefined || raw === null || raw === '') {
    return defaultValue;
  }
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new ValidationError(`Invalid ${name}: expected a number.`);
  }
  const str = String(raw).trim();
  if (str.length === 0) {
    return defaultValue;
  }
  if (str.length > 32 || !STRICT_NUMBER_RE.test(str)) {
    throw new ValidationError(`Invalid ${name}: must be a plain positive number.`);
  }
  const val = Number(str);
  if (!Number.isFinite(val) || val <= 0) {
    throw new ValidationError(`Invalid ${name}: must be a finite positive number.`);
  }
  return Math.min(max, Math.max(min, val));
}

export function validateAxes(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw new ValidationError('Invalid axes: expected a string like "wght=500,slnt=0".');
  }
  if (raw.length > AXES_MAX_LENGTH) {
    throw new ValidationError(`Invalid axes: exceeds maximum length of ${AXES_MAX_LENGTH} characters.`);
  }
  if (!AXES_REGEX.test(raw)) {
    throw new ValidationError(
      'Invalid axes format. Expected comma-separated 4-letter axis=value pairs (e.g. "wght=500,slnt=0").'
    );
  }
  const parts = raw.split(',');
  if (parts.length > AXES_MAX_COUNT) {
    throw new ValidationError(`Invalid axes: at most ${AXES_MAX_COUNT} axes may be specified.`);
  }
  const seen = new Set();
  for (const part of parts) {
    const [tag, valStr] = part.split('=');
    if (seen.has(tag)) {
      throw new ValidationError(`Invalid axes: duplicate axis tag "${tag}".`);
    }
    seen.add(tag);
    const val = Number(valStr);
    if (!Number.isFinite(val) || Math.abs(val) > AXIS_VALUE_MAX_ABS) {
      throw new ValidationError(`Invalid axes: value for "${tag}" is out of range.`);
    }
  }
  return raw;
}

function hasUnpairedSurrogates(str) {
  if (typeof str.isWellFormed === 'function') {
    return !str.isWellFormed();
  }
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function parseRangeToken(token) {
  return token.startsWith('0x') || token.startsWith('0X')
    ? Number.parseInt(token.slice(2), 16)
    : Number.parseInt(token, 10);
}

export function validateGlyphSelection(glyphsOptionRaw, selectedGlyphsRaw) {
  if (
    glyphsOptionRaw === undefined ||
    glyphsOptionRaw === null ||
    glyphsOptionRaw === '' ||
    glyphsOptionRaw === 'ascii' ||
    glyphsOptionRaw === 'default'
  ) {
    return {
      mode: 'ascii',
      glyphsOption: typeof glyphsOptionRaw === 'string' && glyphsOptionRaw ? glyphsOptionRaw : 'ascii',
    };
  }

  if (glyphsOptionRaw === 'allGlyphs') {
    return {
      mode: 'allGlyphs',
      glyphsOption: 'allGlyphs',
    };
  }

  if (glyphsOptionRaw !== 'selectedGlyphs') {
    throw new ValidationError(
      'Invalid glyphsOption. Must be "ascii", "allGlyphs", or "selectedGlyphs".'
    );
  }

  if (typeof selectedGlyphsRaw !== 'string' || selectedGlyphsRaw.length === 0) {
    throw new ValidationError('selectedGlyphs is required when glyphsOption is "selectedGlyphs".');
  }
  if (selectedGlyphsRaw.length > SELECTED_GLYPHS_MAX_LENGTH) {
    throw new ValidationError(
      `selectedGlyphs exceeds maximum length of ${SELECTED_GLYPHS_MAX_LENGTH} characters.`
    );
  }
  if (CONTROL_CHAR_RE.test(selectedGlyphsRaw)) {
    throw new ValidationError('selectedGlyphs must not contain control characters.');
  }
  if (hasUnpairedSurrogates(selectedGlyphsRaw)) {
    throw new ValidationError('selectedGlyphs contains invalid Unicode surrogates.');
  }

  const codepoints = new Set();

  if (BRACKET_RANGES_RE.test(selectedGlyphsRaw)) {
    for (const match of selectedGlyphsRaw.matchAll(SINGLE_RANGE_RE)) {
      const start = parseRangeToken(match[1]);
      const end = parseRangeToken(match[2]);
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0x20 ||
        end > 0x10ffff ||
        start > end
      ) {
        throw new ValidationError('selectedGlyphs contains an invalid Unicode range.');
      }
      if (end - start + 1 > CHARSET_MAX_CODEPOINTS) {
        throw new ValidationError(
          `selectedGlyphs range exceeds maximum of ${CHARSET_MAX_CODEPOINTS} codepoints.`
        );
      }
      for (let cp = start; cp <= end; cp++) {
        codepoints.add(cp);
        if (codepoints.size > CHARSET_MAX_CODEPOINTS) {
          throw new ValidationError(
            `selectedGlyphs exceeds maximum of ${CHARSET_MAX_CODEPOINTS} unique codepoints.`
          );
        }
      }
    }
  } else {
    for (const ch of selectedGlyphsRaw) {
      const cp = ch.codePointAt(0);
      if (cp !== undefined) {
        codepoints.add(cp);
        if (codepoints.size > CHARSET_MAX_CODEPOINTS) {
          throw new ValidationError(
            `selectedGlyphs exceeds maximum of ${CHARSET_MAX_CODEPOINTS} unique codepoints.`
          );
        }
      }
    }
  }

  if (codepoints.size === 0) {
    throw new ValidationError('selectedGlyphs must contain at least one valid character.');
  }

  return {
    mode: 'selectedGlyphs',
    glyphsOption: 'selectedGlyphs',
    selectedGlyphs: selectedGlyphsRaw,
    codepoints: Array.from(codepoints).sort((a, b) => a - b),
  };
}
