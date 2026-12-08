import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { createApp } from '../app.mjs';
import {
  ValidationError,
  parseClampedPositiveNumber,
  sanitizeOutputBase,
  validateAxes,
  validateGlyphSelection,
  validateOriginalFilename,
} from '../lib/validation.mjs';
import { parseArFontMeta } from './helpers/arfont.mjs';
import { REPO_ROOT, resolvePythonWithFontTools, resolveUsableMsdfBinary } from './helpers/env.mjs';

const execFileAsync = promisify(execFile);
const PYTHON = resolvePythonWithFontTools();
const REAL_MSDF_BINARY = resolveUsableMsdfBinary();
const FONT_BUILDER = path.join(REPO_ROOT, 'test', 'helpers', 'make_test_fonts.py');

// Minimal valid 4-byte TTF header for tests when Python/fontTools isn't needed
const MINIMAL_TTF_BYTES = Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x10]);

const SILENT_LOGGER = {
  log() {},
  warn() {},
  error() {},
};

async function startTestServer(appOptions) {
  const { app, queue, config } = createApp({
    logger: SILENT_LOGGER,
    ...appOptions,
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    server,
    queue,
    config,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function createStubBinary(dir, name, scriptBody) {
  const filePath = path.join(dir, name);
  const content = `#!/usr/bin/env node\n${scriptBody}\n`;
  await fsp.writeFile(filePath, content, { mode: 0o755 });
  return filePath;
}

async function sendMultipartRaw(baseUrl, { filename, fileBytes, fields = {} }) {
  const boundary = '----msdfTestBoundary7MA4YWxkTrZu0gW';
  const chunks = [];
  for (const [key, value] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`
      )
    );
  }
  if (fileBytes !== undefined) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`
      )
    );
    chunks.push(Buffer.from(fileBytes));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  const body = Buffer.concat(chunks);

  return fetch(`${baseUrl}/api/generate`, {
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
    },
    body,
  });
}

describe('validation helpers', () => {
  it('validates axes against the strict regex and rejects malicious values', () => {
    assert.equal(validateAxes(undefined), undefined);
    assert.equal(validateAxes(''), undefined);
    assert.equal(validateAxes('wght=500'), 'wght=500');
    assert.equal(validateAxes('wght=500,slnt=0'), 'wght=500,slnt=0');
    assert.equal(validateAxes('wght=300.5,slnt=-12.25,opsz=14'), 'wght=300.5,slnt=-12.25,opsz=14');

    const invalidAxes = [
      'wght=',
      'wg=500',
      'wghtt=500',
      'wght=500,',
      ',wght=500',
      'wght=abc',
      'wght=500;touch /tmp/pwn',
      'wght=$(id)',
      'wght=`id`',
      'wght="500"',
      "wght='500'",
      '../wght=500',
      'wght=500/etc/passwd',
      'wght=500,wght=600',
      'wght=500\nid',
      'wght=500,'.repeat(40).slice(0, -1),
    ];
    for (const bad of invalidAxes) {
      assert.throws(() => validateAxes(bad), ValidationError, `expected reject for axes=${bad}`);
    }
  });

  it('validates and clamps numeric fields while rejecting injection payloads', () => {
    assert.equal(
      parseClampedPositiveNumber(undefined, { name: 'size', defaultValue: 32, min: 8, max: 256 }),
      32
    );
    assert.equal(
      parseClampedPositiveNumber('64', { name: 'size', defaultValue: 32, min: 8, max: 256 }),
      64
    );
    assert.equal(
      parseClampedPositiveNumber('9999', { name: 'size', defaultValue: 32, min: 8, max: 256 }),
      256
    );
    assert.equal(
      parseClampedPositiveNumber('2', { name: 'size', defaultValue: 32, min: 8, max: 256 }),
      8
    );

    const invalidNums = [
      '0',
      '-5',
      'NaN',
      'Infinity',
      '32; id',
      '32$(id)',
      '32`id`',
      '"32"',
      "'32'",
      '../32',
      '32/etc',
      '1'.repeat(60),
    ];
    for (const bad of invalidNums) {
      assert.throws(
        () => parseClampedPositiveNumber(bad, { name: 'size', defaultValue: 32, min: 8, max: 256 }),
        ValidationError,
        `expected reject for numeric=${bad}`
      );
    }
  });

  it('validates filenames and sanitizes output base names', () => {
    assert.equal(validateOriginalFilename('MyFont.ttf'), '.ttf');
    assert.equal(validateOriginalFilename('MyFont.OTF'), '.otf');
    assert.equal(validateOriginalFilename('MyFont.woff'), '.woff');
    assert.equal(validateOriginalFilename('MyFont.woff2'), '.woff2');

    for (const bad of [
      '',
      '../../etc/passwd.ttf',
      'sub/dir/font.ttf',
      'sub\\dir\\font.ttf',
      'font.sh',
      'font.ttf;id',
      'font\x00.ttf',
      `${'a'.repeat(260)}.ttf`,
    ]) {
      assert.throws(
        () => validateOriginalFilename(bad),
        ValidationError,
        `expected reject for filename=${bad}`
      );
    }

    assert.equal(sanitizeOutputBase('My Font (Bold).woff2'), 'My_Font_Bold');
    assert.equal(sanitizeOutputBase('evil$(id);`ls`.ttf'), 'evil_id_ls');
    assert.equal(sanitizeOutputBase('"""$$$.ttf'), 'font');
  });

  it('validates glyph selection, control chars, length bounds, and bracket ranges', () => {
    const sel = validateGlyphSelection('selectedGlyphs', 'ABC 123');
    assert.equal(sel.mode, 'selectedGlyphs');
    assert.deepEqual(sel.codepoints, [32, 49, 50, 51, 65, 66, 67]);

    const rangeSel = validateGlyphSelection('selectedGlyphs', '[65, 67]');
    assert.deepEqual(rangeSel.codepoints, [65, 66, 67]);

    assert.throws(() => validateGlyphSelection('selectedGlyphs', ''), ValidationError);
    assert.throws(() => validateGlyphSelection('selectedGlyphs', 'AB\nCD'), ValidationError);
    assert.throws(() => validateGlyphSelection('selectedGlyphs', 'AB\x00CD'), ValidationError);
    assert.throws(() => validateGlyphSelection('selectedGlyphs', 'A'.repeat(5000)), ValidationError);
    assert.throws(() => validateGlyphSelection('selectedGlyphs', '[0x20, 0xFFFF]'), ValidationError);
    assert.throws(() => validateGlyphSelection('allGlyphs;id', undefined), ValidationError);
  });
});

describe('HTTP API security, fallback, queue, and timeout', () => {
  let tmpDir;
  let stubBin;
  let invokeLogPath;
  let srv;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'msdf-api-test-'));
    invokeLogPath = path.join(tmpDir, 'invocations.jsonl');

    stubBin = await createStubBinary(
      tmpDir,
      'stub-msdf.mjs',
      `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      const logPath = ${JSON.stringify(invokeLogPath)};
      fs.appendFileSync(logPath, JSON.stringify({ argv: args }) + '\\n');
      const arIdx = args.indexOf('-arfont');
      if (arIdx !== -1 && args[arIdx + 1]) {
        fs.writeFileSync(args[arIdx + 1], Buffer.from('ARTERY/FONT-STUB'));
      }
      `
    );

    srv = await startTestServer({
      msdfBinary: stubBin,
      pythonPath: path.join(tmpDir, 'nonexistent-python-for-stub-tests'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      outputDir: path.join(tmpDir, 'output'),
      tempDir: path.join(tmpDir, 'jobs'),
      outputCleanupMs: 500,
    });
    await fsp.mkdir(path.join(tmpDir, 'jobs'), { recursive: true });
  });

  after(async () => {
    await srv.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('rejects malicious values across fields without executing any command', async () => {
    const sentinel = path.join(tmpDir, 'pwned-sentinel');
    await fsp.rm(invokeLogPath, { force: true });

    const maliciousCases = [
      { label: 'size quotes', fields: { size: `"32"; touch ${sentinel}` } },
      { label: 'size backticks', fields: { size: `\`touch ${sentinel}\`` } },
      { label: 'size $()', fields: { size: `$(touch ${sentinel})` } },
      { label: 'size semicolon', fields: { size: `32; touch ${sentinel}` } },
      { label: 'size path sep', fields: { size: '../32' } },
      { label: 'size oversized', fields: { size: '9'.repeat(100) } },
      { label: 'pxRange $()', fields: { pxRange: `$(touch ${sentinel})` } },
      { label: 'pxRange quotes', fields: { pxRange: `'2'; touch ${sentinel}` } },
      { label: 'axes semicolon', fields: { axes: `wght=500;touch ${sentinel}` } },
      { label: 'axes $()', fields: { axes: `wght=$(touch ${sentinel})` } },
      { label: 'axes backticks', fields: { axes: `wght=\`touch ${sentinel}\`` } },
      { label: 'axes quotes', fields: { axes: 'wght="500"' } },
      { label: 'axes path sep', fields: { axes: '../wght=500' } },
      { label: 'axes oversized', fields: { axes: 'wght=500,'.repeat(40).slice(0, -1) } },
      { label: 'glyphsOption injection', fields: { glyphsOption: `allGlyphs; touch ${sentinel}` } },
      {
        label: 'selectedGlyphs control char',
        fields: { glyphsOption: 'selectedGlyphs', selectedGlyphs: `AB\n$(touch ${sentinel})` },
      },
      {
        label: 'selectedGlyphs oversized',
        fields: { glyphsOption: 'selectedGlyphs', selectedGlyphs: 'A'.repeat(5000) },
      },
      { label: 'filename path traversal', filename: '../../evil.ttf', fields: {} },
      { label: 'filename bad extension', filename: 'evil.sh', fields: {} },
      { label: 'filename semicolon ext', filename: 'font.ttf;id', fields: {} },
      { label: 'non-font magic bytes', filename: 'fake.ttf', fileBytes: Buffer.from('#!/bin/sh\nid\n'), fields: {} },
    ];

    for (const tc of maliciousCases) {
      const res = await sendMultipartRaw(srv.baseUrl, {
        filename: tc.filename ?? 'valid.ttf',
        fileBytes: tc.fileBytes ?? MINIMAL_TTF_BYTES,
        fields: tc.fields,
      });
      assert.equal(res.status, 400, `${tc.label}: expected 400, got ${res.status}`);
    }

    assert.equal(fs.existsSync(sentinel), false, 'sentinel file must never be created');
    assert.equal(fs.existsSync(invokeLogPath), false, 'stub binary must not be executed for rejected inputs');

    // Oversized upload (> 10 MB) -> 413
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 1024, 0);
    MINIMAL_TTF_BYTES.copy(oversized, 0);
    const overRes = await sendMultipartRaw(srv.baseUrl, {
      filename: 'huge.ttf',
      fileBytes: oversized,
    });
    assert.equal(overRes.status, 413, `expected 413 for >10MB upload, got ${overRes.status}`);
    assert.equal(fs.existsSync(invokeLogPath), false, 'stub binary must not run for >10MB upload');
  });

  it('safely neutralizes shell metacharacters in selectedGlyphs and client filenames without execution', async () => {
    const sentinel = path.join(tmpDir, 'pwned-safe-sentinel');
    await fsp.rm(invokeLogPath, { force: true });

    const payload = `"; touch ${sentinel}; "$(touch ${sentinel})\`touch ${sentinel}\`../`;
    const res = await sendMultipartRaw(srv.baseUrl, {
      filename: `font'$(id);\`id\`.ttf`,
      fileBytes: MINIMAL_TTF_BYTES,
      fields: {
        size: '9999', // should clamp to 256
        pxRange: '100', // should clamp to 32
        glyphsOption: 'selectedGlyphs',
        selectedGlyphs: payload,
      },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.config.size, 256);
    assert.equal(body.config.pxRange, 32);
    assert.equal(body.kerning.pairs, 0);
    assert.equal(body.kerning.source, 'fallback');
    assert.ok(body.kerning.reason, 'fallback must include reason');
    assert.equal(fs.existsSync(sentinel), false, 'sentinel must never be created');

    // Output filename must be sanitized
    const outFile = path.basename(new URL(body.output.font).pathname);
    assert.match(outFile, /^[a-zA-Z0-9_-]+-atlas\.arfont$/);

    // Check invoked argv used -charset file (not raw shell string) and UUID upload path
    const logLines = (await fsp.readFile(invokeLogPath, 'utf8')).trim().split('\n');
    const { argv } = JSON.parse(logLines.at(-1));
    assert.ok(argv.includes('-charset'), 'should pass -charset file');
    assert.equal(argv.includes('-chars'), false, 'should not pass raw -chars');
    const fontArg = argv[argv.indexOf('-font') + 1];
    assert.match(path.basename(fontArg), /^[0-9a-f-]{36}\.ttf$/);
    assert.equal(argv[argv.indexOf('-size') + 1], '256');
    assert.equal(argv[argv.indexOf('-pxrange') + 1], '32');

    // Verify CORS header on /output and uploaded file & job temp dir cleanup
    const outRes = await fetch(`${srv.baseUrl}${new URL(body.output.font).pathname}`);
    assert.equal(outRes.status, 200);
    assert.equal(outRes.headers.get('access-control-allow-origin'), 'https://msdf.kansei.graphics');

    const remainingUploads = await fsp.readdir(path.join(tmpDir, 'uploads'));
    const remainingJobs = await fsp.readdir(path.join(tmpDir, 'jobs'));
    assert.deepEqual(remainingUploads, []);
    assert.deepEqual(remainingJobs, []);

    // Verify output file is deleted after outputCleanupMs (500ms)
    await new Promise((r) => setTimeout(r, 700));
    const afterCleanup = await fetch(`${srv.baseUrl}${new URL(body.output.font).pathname}`);
    assert.equal(afterCleanup.status, 404);
  });

  it('enforces concurrency=1 and bounded queue, returning 503 beyond queue limit', async () => {
    const qDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'msdf-queue-test-'));
    const activeLock = path.join(qDir, 'active.lock');
    const overlapFlag = path.join(qDir, 'overlap.flag');

    const slowStub = await createStubBinary(
      qDir,
      'slow-msdf.mjs',
      `
      import fs from 'node:fs';
      const lock = ${JSON.stringify(activeLock)};
      const overlap = ${JSON.stringify(overlapFlag)};
      if (fs.existsSync(lock)) {
        fs.writeFileSync(overlap, 'overlap');
      }
      fs.writeFileSync(lock, String(process.pid));
      await new Promise((r) => setTimeout(r, 250));
      const args = process.argv.slice(2);
      const arIdx = args.indexOf('-arfont');
      if (arIdx !== -1 && args[arIdx + 1]) {
        fs.writeFileSync(args[arIdx + 1], Buffer.from('ARTERY/FONT-SLOW'));
      }
      fs.rmSync(lock, { force: true });
      `
    );

    const qSrv = await startTestServer({
      msdfBinary: slowStub,
      pythonPath: path.join(qDir, 'no-python'),
      uploadsDir: path.join(qDir, 'uploads'),
      outputDir: path.join(qDir, 'output'),
      tempDir: qDir,
      maxQueueSize: 1, // 1 active + 1 queued = 2 accepted, rest 503
      outputCleanupMs: 5000,
    });

    try {
      const requests = Array.from({ length: 4 }, (_, i) =>
        sendMultipartRaw(qSrv.baseUrl, {
          filename: `font${i}.ttf`,
          fileBytes: MINIMAL_TTF_BYTES,
        })
      );
      const responses = await Promise.all(requests);
      const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 200, 503, 503]);

      const rejected = responses.find((r) => r.status === 503);
      assert.ok(rejected.headers.get('retry-after'), '503 response should include Retry-After');
      assert.equal(fs.existsSync(overlapFlag), false, 'jobs must never run concurrently');

      const remainingUploads = await fsp.readdir(path.join(qDir, 'uploads'));
      assert.deepEqual(remainingUploads, [], 'rejected and finished uploads must be deleted');
    } finally {
      await qSrv.close();
      await fsp.rm(qDir, { recursive: true, force: true });
    }
  });

  it('kills timed-out child processes and returns 504 with clean temp directories', async () => {
    const tDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'msdf-timeout-test-'));
    const jobsDir = path.join(tDir, 'jobs');
    await fsp.mkdir(jobsDir, { recursive: true });

    const hangStub = await createStubBinary(
      tDir,
      'hang-msdf.mjs',
      `
      await new Promise((r) => setTimeout(r, 10000));
      `
    );

    const tSrv = await startTestServer({
      msdfBinary: hangStub,
      pythonPath: path.join(tDir, 'no-python'),
      uploadsDir: path.join(tDir, 'uploads'),
      outputDir: path.join(tDir, 'output'),
      tempDir: jobsDir,
      jobTimeoutMs: 200,
    });

    try {
      const start = Date.now();
      const res = await sendMultipartRaw(tSrv.baseUrl, {
        filename: 'hang.ttf',
        fileBytes: MINIMAL_TTF_BYTES,
      });
      const elapsed = Date.now() - start;
      assert.equal(res.status, 504);
      assert.ok(elapsed < 3000, `expected prompt timeout kill, took ${elapsed}ms`);

      const remainingUploads = await fsp.readdir(path.join(tDir, 'uploads'));
      const remainingJobs = await fsp.readdir(jobsDir);
      assert.deepEqual(remainingUploads, []);
      assert.deepEqual(remainingJobs, []);
    } finally {
      await tSrv.close();
      await fsp.rm(tDir, { recursive: true, force: true });
    }
  });

  it('falls back to original upload with scrubbed reason when pre-step exits non-zero', async () => {
    const fDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'msdf-fallback-test-'));
    const failingPy = await createStubBinary(
      fDir,
      'failing-py.mjs',
      `
      console.error('Error: cannot parse GPOS table in /secret/internal/path/font.ttf');
      process.exit(1);
      `
    );
    const okStub = await createStubBinary(
      fDir,
      'ok-msdf.mjs',
      `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      const arIdx = args.indexOf('-arfont');
      if (arIdx !== -1 && args[arIdx + 1]) {
        fs.writeFileSync(args[arIdx + 1], Buffer.from('ARTERY/FONT-FALLBACK'));
      }
      `
    );

    const fSrv = await startTestServer({
      msdfBinary: okStub,
      pythonPath: failingPy,
      uploadsDir: path.join(fDir, 'uploads'),
      outputDir: path.join(fDir, 'output'),
      tempDir: fDir,
      outputCleanupMs: 5000,
    });

    try {
      const res = await sendMultipartRaw(fSrv.baseUrl, {
        filename: 'fallback.ttf',
        fileBytes: MINIMAL_TTF_BYTES,
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.kerning.pairs, 0);
      assert.equal(body.kerning.source, 'fallback');
      assert.match(body.kerning.reason, /cannot parse GPOS table/);
      assert.equal(
        body.kerning.reason.includes('/secret/internal'),
        false,
        'filesystem paths must be scrubbed from user-facing reason'
      );
    } finally {
      await fSrv.close();
      await fsp.rm(fDir, { recursive: true, force: true });
    }
  });
});

describe(
  'real msdf-atlas-gen integration',
  {
    skip:
      (!REAL_MSDF_BINARY && 'No executable msdf-atlas-gen binary available for this platform') ||
      (!PYTHON && 'Python with fonttools+brotli not available'),
  },
  () => {
    let tmpDir;
    let fontsDir;
    let srv;

    before(async () => {
      tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'msdf-real-bin-test-'));
      fontsDir = path.join(tmpDir, 'fonts');
      await execFileAsync(PYTHON, [FONT_BUILDER, fontsDir], { timeout: 15_000 });

      srv = await startTestServer({
        msdfBinary: REAL_MSDF_BINARY,
        pythonPath: PYTHON,
        uploadsDir: path.join(tmpDir, 'uploads'),
        outputDir: path.join(tmpDir, 'output'),
        tempDir: path.join(tmpDir, 'jobs'),
        outputCleanupMs: 10_000,
      });
      await fsp.mkdir(path.join(tmpDir, 'jobs'), { recursive: true });
    });

    after(async () => {
      await srv.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    async function generateAndParse(filePath, fields = {}) {
      const bytes = await fsp.readFile(filePath);
      const res = await sendMultipartRaw(srv.baseUrl, {
        filename: path.basename(filePath),
        fileBytes: bytes,
        fields,
      });
      assert.equal(res.status, 200, `expected 200 for ${path.basename(filePath)}, got ${res.status}`);
      const json = await res.json();
      const arfontPath = new URL(json.output.font).pathname;
      const dl = await fetch(`${srv.baseUrl}${arfontPath}`);
      assert.equal(dl.status, 200);
      const arfontBytes = new Uint8Array(await dl.arrayBuffer());
      const parsed = parseArFontMeta(arfontBytes);
      const pairMap = new Map();
      for (const kp of parsed.variants[0].kern_pairs) {
        const key = String.fromCodePoint(kp.codepoint1) + String.fromCodePoint(kp.codepoint2);
        pairMap.set(key, Math.round(kp.advance.horizontal * 1000));
      }
      return { json, parsed, pairMap };
    }

    it('generates kerned .arfont from GPOS WOFF2 font with exact pairs', async () => {
      const { json, pairMap } = await generateAndParse(path.join(fontsDir, 'gpos_class.woff2'), {
        size: '32',
        pxRange: '2',
      });
      assert.deepEqual(json.kerning, { pairs: 4, source: 'gpos' });
      assert.equal(pairMap.size, 4);
      assert.equal(pairMap.get('TA'), -60);
      assert.equal(pairMap.get('AV'), -50);
      assert.equal(pairMap.get('LT'), -90);
      assert.equal(pairMap.get('AT'), -40);
    });

    it('restricts kern pairs when glyphsOption=selectedGlyphs', async () => {
      const { json, pairMap } = await generateAndParse(path.join(fontsDir, 'gpos_class.ttf'), {
        size: '32',
        pxRange: '2',
        glyphsOption: 'selectedGlyphs',
        selectedGlyphs: 'TA',
      });
      assert.deepEqual(json.kerning, { pairs: 2, source: 'gpos' });
      assert.equal(pairMap.size, 2);
      assert.equal(pairMap.get('TA'), -60);
      assert.equal(pairMap.get('AT'), -40);
    });

    it('preserves existing legacy kern table in .arfont', async () => {
      const { json, pairMap } = await generateAndParse(path.join(fontsDir, 'legacy_kern.ttf'));
      assert.deepEqual(json.kerning, { pairs: 2, source: 'kern' });
      assert.equal(pairMap.size, 2);
      assert.equal(pairMap.get('TA'), -75);
      assert.equal(pairMap.get('AV'), -55);
    });

    it('passes through font without kerning cleanly', async () => {
      const { json, pairMap } = await generateAndParse(path.join(fontsDir, 'no_kern.ttf'));
      assert.deepEqual(json.kerning, { pairs: 0, source: 'none' });
      assert.equal(pairMap.size, 0);
    });

    it('instantiates variable font axes and bakes axis-specific GPOS kerning into .arfont', async () => {
      const light = await generateAndParse(path.join(fontsDir, 'var_gpos.ttf'), {
        axes: 'wght=300',
      });
      assert.deepEqual(light.json.kerning, { pairs: 4, source: 'gpos' });
      assert.equal(light.pairMap.get('TA'), -50);
      assert.equal(light.pairMap.get('AV'), -40);
      assert.equal(light.pairMap.get('LT'), -80);

      const bold = await generateAndParse(path.join(fontsDir, 'var_gpos.ttf'), {
        axes: 'wght=700',
      });
      assert.deepEqual(bold.json.kerning, { pairs: 4, source: 'gpos' });
      assert.equal(bold.pairMap.get('TA'), -90);
      assert.equal(bold.pairMap.get('AV'), -80);
      assert.equal(bold.pairMap.get('LT'), -120);
    });
  }
);
