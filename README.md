# MSDF Atlas Generator Backend

HTTP API for generating MTSDF `.arfont` (Artery Font) atlases with `msdf-atlas-gen`.

Before calling `msdf-atlas-gen`, a Python pre-step (`gpos_to_kern.py`) unwraps `.woff`/`.woff2` uploads, instantiates optional variable font axes, and flattens OpenType `GPOS` kerning pairs into a legacy TrueType `kern` (version 0, format 0) table so FreeType's `FT_Get_Kerning` preserves foundry kerning in the generated `.arfont`. Fonts that already carry a legacy `kern` table or have no `GPOS` kerning are passed through unchanged (after container unwrapping / axis instantiation when needed). If the pre-step fails for any reason, the service logs the error and falls back to the original upload with `kerning.pairs = 0`.

## Prerequisites

- Node.js 18+
- Python 3.9+ with `requirements.txt` (`fonttools`, `brotli`)
- `msdf-atlas-gen` executable (`msdf-atlas-gen-linux` / `msdf-atlas-gen-macos`, or `MSDF_BINARY`)

## Local Setup

1. Install Node dependencies:
   ```bash
   pnpm install
   # or: npm install
   ```

2. Create a Python virtual environment and install the kerning pre-step dependencies:
   ```bash
   python3 -m venv .venv
   .venv/bin/pip install -r requirements.txt
   ```

3. Start the server:
   ```bash
   PYTHON_PATH="$PWD/.venv/bin/python" npm start
   ```

4. Run the test suite:
   ```bash
   PYTHON_PATH="$PWD/.venv/bin/python" npm test
   ```

## API

### `POST /api/generate`

Generates an MTSDF `.arfont` atlas from an uploaded font file.

- **Content-Type:** `multipart/form-data`
- **Maximum upload size:** 10 MB

#### Form Fields

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `file` | File (`.ttf`, `.otf`, `.woff`, `.woff2`) | Yes | — | Source font file (max 10 MB). |
| `size` | number | No | `32` | Glyph em size in pixels. Clamped to `[8, 256]`. |
| `pxRange` | number | No | `2` | SDF pixel range. Clamped to `[1, 32]`. |
| `glyphsOption` | string | No | `"ascii"` | `"ascii"` (printable ASCII `0x20..0x7E`), `"allGlyphs"`, or `"selectedGlyphs"`. |
| `selectedGlyphs` | string | When `glyphsOption="selectedGlyphs"` | — | Literal characters to include (or bracketed Unicode ranges like `[32, 126]`). Max 4096 characters, no control characters. |
| `axes` | string | No | — | Comma-separated variable font axis coordinates, validated against `^([a-zA-Z]{4}=-?\d+(\.\d+)?)(,[a-zA-Z]{4}=-?\d+(\.\d+)?)*$` (e.g. `wght=500,slnt=0`). Ignored for static fonts. |

#### Success Response (`200 OK`)

```json
{
  "success": true,
  "message": "Atlas generated successfully",
  "output": {
    "font": "https://msdf.kansei.graphics/output/MyFont-a1b2c3d4e5f6-atlas.arfont"
  },
  "kerning": {
    "pairs": 766,
    "source": "gpos"
  },
  "config": {
    "size": 64,
    "pxRange": 2,
    "glyphsOption": "ascii"
  }
}
```

- `kerning.source` is `"gpos"` (extracted from `GPOS`), `"kern"` (preserved existing legacy `kern`), `"none"` (font has no kerning pairs), or `"fallback"` (pre-step failed; includes `kerning.reason` and `kerning.pairs: 0`).
- Generated `.arfont` files are served under `GET /output/<filename>` and deleted automatically 15 seconds after generation.

#### Error Responses

All errors return JSON `{ "error": "..." }`:

- `400 Bad Request` — missing file, unsupported file type/header, or invalid field values (`size`, `pxRange`, `axes`, `glyphsOption`, `selectedGlyphs`).
- `413 Payload Too Large` — upload exceeds 10 MB.
- `503 Service Unavailable` — concurrency queue is full (includes `Retry-After`).
- `504 Gateway Timeout` — atlas generation exceeded `JOB_TIMEOUT_MS`.
- `500 Internal Server Error` — `msdf-atlas-gen` failed to process the font.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `9090` | Listening port. |
| `HOST` | *(all interfaces)* | Bind address (set `127.0.0.1` behind nginx). |
| `PYTHON_PATH` | `python3` | Python executable used for `gpos_to_kern.py`. |
| `MSDF_BINARY` | platform bundled binary | Override path to the `msdf-atlas-gen` binary. |
| `CORS_ORIGIN` | `https://msdf.kansei.graphics` | Allowed `Access-Control-Allow-Origin` value. |
| `JOB_TIMEOUT_MS` | `60000` | Maximum runtime for `msdf-atlas-gen` before killing the child process. |
| `PRESTEP_TIMEOUT_MS` | `30000` | Maximum runtime for `gpos_to_kern.py`. |
| `MAX_QUEUE_SIZE` | `4` | Max queued requests behind the 1 active job (`503` beyond this). |
| `OUTPUT_CLEANUP_MS` | `15000` | Retention time for generated `.arfont` files in `output/`. |
| `UPLOADS_DIR` | `./uploads` | Directory for temporary upload staging. |
| `OUTPUT_DIR` | `./output` | Directory for generated `.arfont` files. |

## Security & Resource Limits

- Subprocesses are invoked via `execFile` with explicit argument arrays (no shell).
- Client filenames are never written to disk or passed to commands; uploads use UUID filenames and output names derive from a sanitized ASCII base plus a random suffix.
- Uploaded files and per-job temporary directories are removed immediately after each job completes or fails; generated `.arfont` files are removed after 15 seconds.
- Concurrency is strictly limited to 1 active job with a bounded queue (`503` when saturated) and child timeouts that kill stalled processes.
- Request bodies are never logged.

## Deployment (systemd + nginx)

PM2 is not needed; use the bundled systemd unit in [`deploy/msdf-backend.service`](deploy/msdf-backend.service).

1. Create a dedicated unprivileged system user:
   ```bash
   sudo useradd --system --no-create-home --shell /usr/sbin/nologin msdf
   ```

2. Install the repository to `/opt/msdf-atlas-gen-backend`, install Node dependencies, and create the Python virtual environment:
   ```bash
   sudo mkdir -p /opt/msdf-atlas-gen-backend
   # Copy or clone the repo into /opt/msdf-atlas-gen-backend, then:
   cd /opt/msdf-atlas-gen-backend
   sudo pnpm install --prod --frozen-lockfile # or: sudo npm install --omit=dev
   sudo python3 -m venv /opt/msdf-atlas-gen-backend/.venv
   sudo /opt/msdf-atlas-gen-backend/.venv/bin/pip install --no-cache-dir -r /opt/msdf-atlas-gen-backend/requirements.txt
   ```

3. Prepare runtime directories and permissions (the systemd unit runs with `ProtectSystem=strict` and only grants write access to `uploads/` and `output/`):
   ```bash
   sudo mkdir -p /opt/msdf-atlas-gen-backend/uploads /opt/msdf-atlas-gen-backend/output
   sudo chown -R root:msdf /opt/msdf-atlas-gen-backend
   sudo chown msdf:msdf /opt/msdf-atlas-gen-backend/uploads /opt/msdf-atlas-gen-backend/output
   sudo chmod 750 /opt/msdf-atlas-gen-backend/uploads /opt/msdf-atlas-gen-backend/output
   sudo chmod 755 /opt/msdf-atlas-gen-backend/msdf-atlas-gen-linux /opt/msdf-atlas-gen-backend/gpos_to_kern.py
   ```

4. Create the environment file from the example:
   ```bash
   sudo mkdir -p /etc/msdf-backend
   sudo cp /opt/msdf-atlas-gen-backend/deploy/msdf-backend.env.example /etc/msdf-backend/msdf-backend.env
   sudo chown root:msdf /etc/msdf-backend/msdf-backend.env
   sudo chmod 640 /etc/msdf-backend/msdf-backend.env
   ```

5. Install and enable the systemd service (verify `which node` matches `ExecStart=/usr/bin/node`; avoid a Node binary inside `/root` or `/home` since `ProtectHome=true` is enabled):
   ```bash
   sudo cp /opt/msdf-atlas-gen-backend/deploy/msdf-backend.service /etc/systemd/system/msdf-backend.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now msdf-backend.service
   sudo systemctl status msdf-backend.service
   ```

### Nginx Reverse Proxy Expectations

Front the service with nginx terminating TLS for `msdf.kansei.graphics` and proxying to `http://127.0.0.1:9090`:

```nginx
server {
    listen 443 ssl http2;
    server_name msdf.kansei.graphics;

    # TLS configuration managed by your certificate setup

    # Slightly above the 10 MB application upload cap
    client_max_body_size 11m;

    location / {
        proxy_pass http://127.0.0.1:9090;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

        # Exceed JOB_TIMEOUT_MS (60s) + queue wait headroom
        proxy_read_timeout 90s;
        proxy_send_timeout 90s;
    }
}
```

## License

MIT
