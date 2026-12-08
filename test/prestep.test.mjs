import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { REPO_ROOT, resolvePythonWithFontTools } from './helpers/env.mjs';

const execFileAsync = promisify(execFile);
const PYTHON = resolvePythonWithFontTools();
const PRESTEP_SCRIPT = path.join(REPO_ROOT, 'gpos_to_kern.py');
const FONT_BUILDER = path.join(REPO_ROOT, 'test', 'helpers', 'make_test_fonts.py');

async function readKernTable(fontPath) {
  const { stdout } = await execFileAsync(
    PYTHON,
    [
      '-c',
      [
        'import json, sys',
        'from fontTools.ttLib import TTFont',
        'f = TTFont(sys.argv[1])',
        'pairs = {}',
        'subtables = 0',
        'if "kern" in f:',
        '    subtables = len(f["kern"].kernTables)',
        '    for st in f["kern"].kernTables:',
        '        for (g1, g2), v in st.kernTable.items():',
        '            pairs[f"{g1}:{g2}"] = pairs.get(f"{g1}:{g2}", 0) + v',
        'print(json.dumps({"flavor": f.flavor, "has_fvar": "fvar" in f, "subtables": subtables, "pairs": pairs}))',
      ].join('\n'),
      fontPath,
    ],
    { timeout: 10_000 }
  );
  return JSON.parse(stdout.trim());
}

describe('gpos_to_kern.py pre-step', { skip: !PYTHON && 'Python with fonttools+brotli not available' }, () => {
  let tmpDir;
  let fontsDir;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'msdf-prestep-test-'));
    fontsDir = path.join(tmpDir, 'fonts');
    await execFileAsync(PYTHON, [FONT_BUILDER, fontsDir], { timeout: 15_000 });
  });

  after(async () => {
    if (tmpDir) {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('extracts GPOS class kerning (ExtensionPos + lookup summation) into legacy kern table', async () => {
    const outPath = path.join(tmpDir, 'out_gpos.ttf');
    const { stdout } = await execFileAsync(PYTHON, [
      PRESTEP_SCRIPT,
      path.join(fontsDir, 'gpos_class.ttf'),
      '-o',
      outPath,
      '--ascii',
      '--json-stdout',
    ]);
    const summary = JSON.parse(stdout.trim());
    assert.equal(summary.source, 'gpos');
    assert.equal(summary.pairs, 4);
    assert.equal(summary.passthrough, false);
    assert.equal(summary.subtables_written, 1);

    const inspected = await readKernTable(outPath);
    assert.equal(inspected.flavor, null);
    assert.equal(inspected.subtables, 1);
    assert.deepEqual(inspected.pairs, {
      'T:A': -60,
      'A:V': -50,
      'L:T': -90,
      'A:T': -40, // -30 (Lookup 0 Format 2) + -10 (Lookup 1 Format 1)
    });
  });

  it('restricts extracted pairs to the requested charset', async () => {
    const outPath = path.join(tmpDir, 'out_charset.ttf');
    const charsetPath = path.join(tmpDir, 'charset.txt');
    await fsp.writeFile(charsetPath, '65\n84\n', 'utf8'); // A, T

    const { stdout } = await execFileAsync(PYTHON, [
      PRESTEP_SCRIPT,
      path.join(fontsDir, 'gpos_class.ttf'),
      '-o',
      outPath,
      '--charset',
      charsetPath,
      '--json-stdout',
    ]);
    const summary = JSON.parse(stdout.trim());
    assert.equal(summary.source, 'gpos');
    assert.equal(summary.pairs, 2);

    const inspected = await readKernTable(outPath);
    assert.deepEqual(inspected.pairs, {
      'T:A': -60,
      'A:T': -40,
    });
  });

  it('unwraps WOFF2 and WOFF inputs to TTF and writes GPOS kern pairs', async () => {
    for (const [ext, expectedFlavor] of [
      ['woff2', 'woff2'],
      ['woff', 'woff'],
    ]) {
      const outPath = path.join(tmpDir, `out_${ext}.ttf`);
      const { stdout } = await execFileAsync(PYTHON, [
        PRESTEP_SCRIPT,
        path.join(fontsDir, `gpos_class.${ext}`),
        '-o',
        outPath,
        '--ascii',
        '--json-stdout',
      ]);
      const summary = JSON.parse(stdout.trim());
      assert.equal(summary.source, 'gpos');
      assert.equal(summary.pairs, 4);
      assert.equal(summary.converted_from, expectedFlavor);
      assert.equal(summary.passthrough, false);

      const inspected = await readKernTable(outPath);
      assert.equal(inspected.flavor, null);
      assert.deepEqual(inspected.pairs, {
        'T:A': -60,
        'A:V': -50,
        'L:T': -90,
        'A:T': -40,
      });
    }
  });

  it('passes through a TTF with an existing legacy kern table byte-for-byte unchanged', async () => {
    const inputPath = path.join(fontsDir, 'legacy_kern.ttf');
    const outPath = path.join(tmpDir, 'out_legacy.ttf');
    const { stdout } = await execFileAsync(PYTHON, [
      PRESTEP_SCRIPT,
      inputPath,
      '-o',
      outPath,
      '--ascii',
      '--json-stdout',
    ]);
    const summary = JSON.parse(stdout.trim());
    assert.equal(summary.source, 'kern');
    assert.equal(summary.pairs, 2);
    assert.equal(summary.passthrough, true);

    const [inBytes, outBytes] = await Promise.all([fsp.readFile(inputPath), fsp.readFile(outPath)]);
    assert.equal(Buffer.compare(inBytes, outBytes), 0, 'output must match input byte-for-byte');

    const inspected = await readKernTable(outPath);
    assert.deepEqual(inspected.pairs, {
      'T:A': -75,
      'A:V': -55,
    });
  });

  it('unwraps a WOFF2 with an existing legacy kern table without overwriting it', async () => {
    const outPath = path.join(tmpDir, 'out_legacy_woff2.ttf');
    const { stdout } = await execFileAsync(PYTHON, [
      PRESTEP_SCRIPT,
      path.join(fontsDir, 'legacy_kern.woff2'),
      '-o',
      outPath,
      '--ascii',
      '--json-stdout',
    ]);
    const summary = JSON.parse(stdout.trim());
    assert.equal(summary.source, 'kern');
    assert.equal(summary.pairs, 2);
    assert.equal(summary.converted_from, 'woff2');
    assert.equal(summary.passthrough, false);

    const inspected = await readKernTable(outPath);
    assert.equal(inspected.flavor, null);
    assert.deepEqual(inspected.pairs, {
      'T:A': -75,
      'A:V': -55,
    });
  });

  it('passes through a TTF with no GPOS and no legacy kern byte-for-byte unchanged', async () => {
    const inputPath = path.join(fontsDir, 'no_kern.ttf');
    const outPath = path.join(tmpDir, 'out_none.ttf');
    const { stdout } = await execFileAsync(PYTHON, [
      PRESTEP_SCRIPT,
      inputPath,
      '-o',
      outPath,
      '--ascii',
      '--json-stdout',
    ]);
    const summary = JSON.parse(stdout.trim());
    assert.equal(summary.source, 'none');
    assert.equal(summary.pairs, 0);
    assert.equal(summary.passthrough, true);

    const [inBytes, outBytes] = await Promise.all([fsp.readFile(inputPath), fsp.readFile(outPath)]);
    assert.equal(Buffer.compare(inBytes, outBytes), 0, 'output must match input byte-for-byte');
  });

  it('instantiates variable font axes before extracting GPOS variation kerning', async () => {
    const outLight = path.join(tmpDir, 'out_var_300.ttf');
    const outMid = path.join(tmpDir, 'out_var_500.ttf');
    const outBold = path.join(tmpDir, 'out_var_700.ttf');

    for (const [wght, outPath, expectedTA, expectedAV, expectedLT] of [
      ['300', outLight, -50, -40, -80],
      ['500', outMid, -70, -60, -100],
      ['700', outBold, -90, -80, -120],
    ]) {
      const { stdout } = await execFileAsync(PYTHON, [
        PRESTEP_SCRIPT,
        path.join(fontsDir, 'var_gpos.ttf'),
        '-o',
        outPath,
        '--axes',
        `wght=${wght}`,
        '--ascii',
        '--json-stdout',
      ]);
      const summary = JSON.parse(stdout.trim());
      assert.equal(summary.source, 'gpos');
      assert.equal(summary.pairs, 4);
      assert.equal(summary.variable_instantiated, true);
      assert.equal(summary.axes.wght, Number(wght));

      const inspected = await readKernTable(outPath);
      assert.equal(inspected.has_fvar, false);
      assert.equal(inspected.pairs['T:A'], expectedTA);
      assert.equal(inspected.pairs['A:V'], expectedAV);
      assert.equal(inspected.pairs['L:T'], expectedLT);
    }
  });

  it('splits pairs across multiple format-0 subtables when exceeding per-subtable limit', async () => {
    const outPath = path.join(tmpDir, 'out_chunked.ttf');
    const { stdout } = await execFileAsync(PYTHON, [
      PRESTEP_SCRIPT,
      path.join(fontsDir, 'gpos_class.ttf'),
      '-o',
      outPath,
      '--ascii',
      '--max-pairs-per-subtable',
      '2',
      '--json-stdout',
    ]);
    const summary = JSON.parse(stdout.trim());
    assert.equal(summary.pairs, 4);
    assert.equal(summary.subtables_written, 2);

    const inspected = await readKernTable(outPath);
    assert.equal(inspected.subtables, 2);
    assert.equal(Object.keys(inspected.pairs).length, 4);
  });
});
