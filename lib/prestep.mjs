import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function sanitizeReason(raw) {
  if (!raw || typeof raw !== 'string') {
    return 'kerning pre-step failed';
  }
  const firstLine = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstLine) {
    return 'kerning pre-step failed';
  }
  // Scrub absolute filesystem paths from user-facing reason
  const scrubbed = firstLine
    .replace(/\/[^\s:'"]+/g, '<path>')
    .replace(/[A-Za-z]:\\[^\s:'"]+/g, '<path>');
  return scrubbed.slice(0, 160);
}

export async function runKerningPrestep({
  pythonPath,
  scriptPath,
  inputPath,
  outputPath,
  axes,
  mode,
  charsetPath,
  timeoutMs = 30_000,
}) {
  const args = [scriptPath, inputPath, '-o', outputPath, '--json-stdout'];
  if (axes) {
    args.push('--axes', axes);
  }
  if (mode === 'allGlyphs') {
    args.push('--all-glyphs');
  } else if (mode === 'selectedGlyphs' && charsetPath) {
    args.push('--charset', charsetPath);
  } else {
    args.push('--ascii');
  }

  try {
    const { stdout } = await execFileAsync(pythonPath, args, {
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: '1',
      },
    });

    let summary;
    try {
      summary = JSON.parse(stdout.trim());
    } catch {
      return {
        ok: false,
        pairs: 0,
        source: 'fallback',
        reason: 'pre-step returned invalid JSON output',
      };
    }

    try {
      await fsp.access(outputPath);
    } catch {
      return {
        ok: false,
        pairs: 0,
        source: 'fallback',
        reason: 'pre-step did not produce output font',
      };
    }

    const pairs =
      typeof summary.pairs === 'number' && Number.isFinite(summary.pairs) && summary.pairs >= 0
        ? Math.floor(summary.pairs)
        : 0;
    const source =
      summary.source === 'gpos' || summary.source === 'kern' || summary.source === 'none'
        ? summary.source
        : 'none';

    return {
      ok: true,
      outputPath,
      pairs,
      source,
    };
  } catch (err) {
    let reason;
    if (err && err.code === 'ENOENT') {
      reason = 'python runtime unavailable';
    } else if (err && (err.killed || err.signal === 'SIGKILL')) {
      reason = 'pre-step timed out';
    } else if (err && typeof err.stderr === 'string' && err.stderr.trim()) {
      reason = sanitizeReason(err.stderr);
    } else if (err && typeof err.code === 'number') {
      reason = `pre-step exited with code ${err.code}`;
    } else {
      reason = sanitizeReason(err?.message);
    }

    return {
      ok: false,
      pairs: 0,
      source: 'fallback',
      reason,
    };
  }
}
