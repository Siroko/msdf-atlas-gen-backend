import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import cors from 'cors';
import express from 'express';
import multer from 'multer';

import { runKerningPrestep } from './lib/prestep.mjs';
import { JobQueue, QueueFullError } from './lib/queue.mjs';
import {
  ALLOWED_EXTENSIONS,
  MAX_UPLOAD_BYTES,
  PXRANGE_DEFAULT,
  PXRANGE_MAX,
  PXRANGE_MIN,
  SIZE_DEFAULT,
  SIZE_MAX,
  SIZE_MIN,
  ValidationError,
  parseClampedPositiveNumber,
  sanitizeOutputBase,
  validateAxes,
  validateFontMagicBytes,
  validateGlyphSelection,
  validateOriginalFilename,
} from './lib/validation.mjs';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parsePositiveIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function defaultMsdfBinaryPath(baseDir = __dirname) {
  return path.join(
    baseDir,
    process.platform === 'darwin' ? 'msdf-atlas-gen-macos' : 'msdf-atlas-gen-linux'
  );
}

class JobTimeoutError extends Error {
  constructor(message = 'Font atlas generation timed out.') {
    super(message);
    this.name = 'JobTimeoutError';
    this.statusCode = 504;
  }
}

export function createApp(options = {}) {
  const config = {
    msdfBinary: options.msdfBinary ?? process.env.MSDF_BINARY ?? defaultMsdfBinaryPath(),
    pythonPath: options.pythonPath ?? process.env.PYTHON_PATH ?? 'python3',
    prestepScript: options.prestepScript ?? path.join(__dirname, 'gpos_to_kern.py'),
    uploadsDir: options.uploadsDir ?? process.env.UPLOADS_DIR ?? path.join(__dirname, 'uploads'),
    outputDir: options.outputDir ?? process.env.OUTPUT_DIR ?? path.join(__dirname, 'output'),
    tempDir: options.tempDir ?? os.tmpdir(),
    corsOrigin: options.corsOrigin ?? process.env.CORS_ORIGIN ?? 'https://msdf.kansei.graphics',
    maxUploadBytes: options.maxUploadBytes ?? MAX_UPLOAD_BYTES,
    jobTimeoutMs: options.jobTimeoutMs ?? parsePositiveIntEnv('JOB_TIMEOUT_MS', 60_000),
    prestepTimeoutMs: options.prestepTimeoutMs ?? parsePositiveIntEnv('PRESTEP_TIMEOUT_MS', 30_000),
    maxQueueSize: options.maxQueueSize ?? parseNonNegativeIntEnv('MAX_QUEUE_SIZE', 4),
    outputCleanupMs: options.outputCleanupMs ?? parsePositiveIntEnv('OUTPUT_CLEANUP_MS', 15_000),
    logger: options.logger ?? console,
  };

  fs.mkdirSync(config.uploadsDir, { recursive: true });
  fs.mkdirSync(config.outputDir, { recursive: true });

  const queue = new JobQueue({
    concurrency: 1,
    maxQueueSize: config.maxQueueSize,
  });

  const storage = multer.diskStorage({
    destination(_req, _file, cb) {
      cb(null, config.uploadsDir);
    },
    filename(_req, file, cb) {
      const ext = path.extname(file.originalname || '').toLowerCase();
      const safeExt = ALLOWED_EXTENSIONS.has(ext) ? ext : '.bin';
      cb(null, `${crypto.randomUUID()}${safeExt}`);
    },
  });

  const upload = multer({
    storage,
    preservePath: true,
    limits: {
      fileSize: config.maxUploadBytes,
      files: 1,
      fields: 20,
      fieldSize: 64 * 1024,
    },
    fileFilter(_req, file, cb) {
      try {
        validateOriginalFilename(file.originalname);
        cb(null, true);
      } catch (err) {
        cb(err);
      }
    },
  });

  const app = express();
  app.disable('x-powered-by');

  // Preserve HTTPS redirect behind reverse proxy
  app.use((req, res, next) => {
    if (req.headers['x-forwarded-proto'] === 'http') {
      const host = String(req.headers.host || '').replace(/[\r\n]/g, '');
      if (host) {
        return res.redirect(`https://${host}${req.url}`);
      }
    }
    next();
  });

  app.use(
    cors({
      origin: config.corsOrigin,
      credentials: true,
    })
  );

  app.use(
    '/output',
    (_req, res, next) => {
      res.set('Access-Control-Allow-Origin', config.corsOrigin);
      next();
    },
    express.static(config.outputDir)
  );

  function handleUpload(req, res, next) {
    upload.single('file')(req, res, (err) => {
      if (!err) {
        return next();
      }
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          const mb = Math.round(config.maxUploadBytes / (1024 * 1024));
          return res.status(413).json({
            error: `File too large. Maximum upload size is ${mb} MB.`,
          });
        }
        return res.status(400).json({ error: `Upload error: ${err.message}` });
      }
      if (err instanceof ValidationError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      config.logger.error('Unexpected upload error:', err?.message || err);
      return res.status(400).json({ error: 'Invalid upload request.' });
    });
  }

  app.post('/api/generate', handleUpload, async (req, res) => {
    const uploadedFile = req.file;
    let jobDir = null;

    async function cleanupTemp() {
      if (uploadedFile?.path) {
        const p = uploadedFile.path;
        uploadedFile.path = null;
        await fsp.rm(p, { force: true }).catch(() => {});
      }
      if (jobDir) {
        const d = jobDir;
        jobDir = null;
        await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
      }
    }

    try {
      if (!uploadedFile) {
        return res.status(400).json({ error: 'No font file uploaded.' });
      }

      // Validate filename, font header bytes, and all request fields before enqueuing
      validateOriginalFilename(uploadedFile.originalname);
      await validateFontMagicBytes(uploadedFile.path);

      const body = req.body || {};
      const size = parseClampedPositiveNumber(body.size, {
        name: 'size',
        defaultValue: SIZE_DEFAULT,
        min: SIZE_MIN,
        max: SIZE_MAX,
      });
      const pxRange = parseClampedPositiveNumber(body.pxRange, {
        name: 'pxRange',
        defaultValue: PXRANGE_DEFAULT,
        min: PXRANGE_MIN,
        max: PXRANGE_MAX,
      });
      const axes = validateAxes(body.axes);
      const glyphSelection = validateGlyphSelection(body.glyphsOption, body.selectedGlyphs);

      const safeBase = sanitizeOutputBase(uploadedFile.originalname);
      const jobId = crypto.randomBytes(6).toString('hex');
      const outputName = `${safeBase}-${jobId}-atlas`;
      const outputFilePath = path.join(config.outputDir, `${outputName}.arfont`);

      const result = await queue.enqueue(async () => {
        jobDir = await fsp.mkdtemp(path.join(config.tempDir, 'msdf-job-'));

        let charsetPath = null;
        if (glyphSelection.mode === 'selectedGlyphs') {
          charsetPath = path.join(jobDir, 'charset.txt');
          await fsp.writeFile(charsetPath, `${glyphSelection.codepoints.join('\n')}\n`, 'utf8');
        }

        const patchedFontPath = path.join(jobDir, 'patched.ttf');
        const prestep = await runKerningPrestep({
          pythonPath: config.pythonPath,
          scriptPath: config.prestepScript,
          inputPath: uploadedFile.path,
          outputPath: patchedFontPath,
          axes,
          mode: glyphSelection.mode,
          charsetPath,
          timeoutMs: config.prestepTimeoutMs,
        });

        let fontInputPath = uploadedFile.path;
        let kerning;
        if (prestep.ok) {
          fontInputPath = prestep.outputPath;
          kerning = {
            pairs: prestep.pairs,
            source: prestep.source,
          };
        } else {
          config.logger.error(
            `[job ${jobId}] Kerning pre-step failed, falling back to original upload: ${prestep.reason}`
          );
          kerning = {
            pairs: 0,
            source: 'fallback',
            reason: prestep.reason,
          };
        }

        const msdfArgs = [
          '-font',
          fontInputPath,
          '-type',
          'mtsdf',
          '-format',
          'png',
          '-size',
          String(size),
          '-pxrange',
          String(pxRange),
        ];

        if (glyphSelection.mode === 'allGlyphs') {
          msdfArgs.push('-allglyphs');
        } else if (glyphSelection.mode === 'selectedGlyphs' && charsetPath) {
          msdfArgs.push('-charset', charsetPath);
        }

        msdfArgs.push('-arfont', outputFilePath);

        try {
          await execFileAsync(config.msdfBinary, msdfArgs, {
            timeout: config.jobTimeoutMs,
            killSignal: 'SIGKILL',
            maxBuffer: 1024 * 1024,
            windowsHide: true,
          });
        } catch (err) {
          await fsp.rm(outputFilePath, { force: true }).catch(() => {});
          if (err && (err.killed || err.signal === 'SIGKILL')) {
            config.logger.error(`[job ${jobId}] msdf-atlas-gen timed out after ${config.jobTimeoutMs}ms`);
            throw new JobTimeoutError();
          }
          const stderrLine =
            typeof err?.stderr === 'string'
              ? err.stderr.split(/\r?\n/).map((l) => l.trim()).find(Boolean)
              : undefined;
          config.logger.error(
            `[job ${jobId}] msdf-atlas-gen failed (code=${err?.code ?? 'unknown'}): ${stderrLine || err?.message || 'unknown error'}`
          );
          throw new Error('Failed to generate font atlas.');
        }

        await fsp.access(outputFilePath);

        const cleanupTimer = setTimeout(() => {
          fsp.unlink(outputFilePath).catch((err) => {
            if (err && err.code !== 'ENOENT') {
              config.logger.error(`[job ${jobId}] Error removing generated arfont:`, err.message);
            }
          });
        }, config.outputCleanupMs);
        cleanupTimer.unref();

        return { outputName, kerning };
      });

      await cleanupTemp();

      const forwardedProto = req.headers['x-forwarded-proto'];
      const rawProto =
        typeof forwardedProto === 'string'
          ? forwardedProto.split(',')[0].trim().toLowerCase()
          : '';
      const protocol = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
      const host = String(req.get('host') || '').replace(/[\r\n]/g, '');
      const baseUrl = `${protocol}://${host}`;

      const responseConfig = {
        size,
        pxRange,
        glyphsOption: glyphSelection.glyphsOption,
      };
      if (glyphSelection.mode === 'selectedGlyphs') {
        responseConfig.selectedGlyphs = glyphSelection.selectedGlyphs;
      }
      if (axes) {
        responseConfig.axes = axes;
      }

      return res.json({
        success: true,
        message: 'Atlas generated successfully',
        output: {
          font: `${baseUrl}/output/${result.outputName}.arfont`,
        },
        kerning: result.kerning,
        config: responseConfig,
      });
    } catch (err) {
      await cleanupTemp();
      if (err instanceof ValidationError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      if (err instanceof QueueFullError) {
        res.set('Retry-After', '5');
        return res.status(503).json({ error: err.message });
      }
      if (err instanceof JobTimeoutError) {
        return res.status(504).json({ error: err.message });
      }
      config.logger.error('Error processing generate request:', err?.message || 'internal error');
      return res.status(500).json({ error: err?.message || 'Internal server error.' });
    } finally {
      await cleanupTemp();
    }
  });

  // Fallback error handler (never leaks stack traces)
  app.use((err, _req, res, _next) => {
    config.logger.error('Unhandled request error:', err?.message || 'unknown error');
    res.status(err?.statusCode || 500).json({ error: 'Internal server error.' });
  });

  return { app, queue, config };
}
