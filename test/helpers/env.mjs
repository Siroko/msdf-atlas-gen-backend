import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defaultMsdfBinaryPath } from '../../app.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

export function resolvePythonWithFontTools() {
  const candidates = [];
  if (process.env.PYTHON_PATH !== undefined && process.env.PYTHON_PATH !== '') {
    candidates.push(process.env.PYTHON_PATH);
  } else {
    const localVenv = path.join(REPO_ROOT, '.venv', 'bin', 'python');
    if (fs.existsSync(localVenv)) {
      candidates.push(localVenv);
    }
    candidates.push('python3', 'python');
  }

  for (const bin of candidates) {
    try {
      execFileSync(bin, ['-c', 'import fontTools, brotli'], {
        stdio: 'ignore',
        timeout: 5000,
      });
      return bin;
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function resolveUsableMsdfBinary() {
  const candidates =
    process.env.MSDF_BINARY !== undefined && process.env.MSDF_BINARY !== ''
      ? [process.env.MSDF_BINARY]
      : [defaultMsdfBinaryPath(REPO_ROOT)];

  for (const bin of candidates) {
    try {
      if (!fs.existsSync(bin)) continue;
      execFileSync(bin, ['-version'], {
        stdio: 'ignore',
        timeout: 5000,
      });
      return bin;
    } catch {
      // try next candidate
    }
  }
  return null;
}
