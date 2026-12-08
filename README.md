# Nuvync

**Personal Google Drive streaming addon for Nuvio & Stremio** (`org.nuvync.gdrive`)

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520%20ESM-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0%20zero--overhead-38bdf8)](#architecture)
[![Protocol](https://img.shields.io/badge/protocol-Nuvio%20%2F%20Stremio-2563eb)](#endpoints)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Nuvync turns a single private folder in your Google Drive (e.g., `My Drive / nuvio`) into a fast, ultralight, self-hosted Nuvio & Stremio addon. Built with **pure zero-dependency Node.js (ESM)**, it is specifically optimized for low-RAM devices like old Android phones running **Termux**, Raspberry Pi, or micro-VPS instances.

---

## Features

- **100% Stremio / Nuvio Protocol Compatible:** Exposes `/manifest.json`, `/catalog/...`, `/meta/...`, and `/stream/...` with open CORS (`Access-Control-Allow-Origin: *`) for Android TV, Google TV, Fire TV, WebOS, Tizen, desktop, and mobile apps.
- **Zero External Dependencies:** Pure Node.js built-ins only (`node:http`, `node:stream`, native `fetch`), keeping idle RAM around ~35–45 MB.
- **Private Drive Support via OAuth2:** Automatic `access_token` renewal using `GDRIVE_REFRESH_TOKEN` — keep your Drive files completely private (no public sharing links required).
- **Scoped Recursive Indexing:** Scans **exclusively** your configured root folder (default: `nuvio`) and all nested subfolders for video files (`.mkv`, `.mp4`, `.avi`, `.mov`, `.webm`, `.m4v`), ignoring the rest of your Google Drive.
- **Always-On Quality + Size Tags:** Accurately detects resolution from video pixel dimensions (including cinemascope ratios like `1920x804` = `1080p` and `1280x534` = `720p`), probes MP4/MKV binary headers via tiny Range reads when Drive hasn't finished processing newly uploaded videos, and guarantees both quality and size badges on every stream.
- **Automatic Spanish Renaming & Folder Organization:** Drop raw files anywhere in your Drive folder (even `"loki cap2 temp1.mp4"` or `"Avengers End Game.mp4"`) and Nuvync automatically renames them to official Spanish titles and moves them into `Películas/` or `Series/<Serie>/Temporada <N>/` (requires `https://www.googleapis.com/auth/drive` OAuth scope).
- **Smart Bilingual Title Matching (EN + ES):** Parses both filenames and parent folders (supporting Spanish & English episode patterns like `S01E02`, `1x02`, `cap2 temp1`, `temporada 1 capitulo 2`), normalizes quality/codec noise, and resolves English & Spanish titles via Cinemeta + TMDB metadata (cached in an in-memory LRU cache) to match IMDb queries cleanly.
- **Built-in Catalogs:** Browse your Drive library directly inside Nuvio via **Nuvync Movies** and **Nuvync Series** (with search support).
- **Two TV-Friendly Playback Modes:**
  - **`direct` (default):** Returns direct Google Drive API media URLs with fresh `Authorization: Bearer` headers inside `behaviorHints.proxyHeaders` — uses **zero upload bandwidth** on your host device.
  - **`proxy` (fallback):** Streams through `/stream/proxy/:fileId` with full HTTP `Range` (`206 Partial Content`) seeking support for TV players that do not support custom `proxyHeaders`.
- **Background Auto-Rescan + Manual Trigger:** Refreshes the index every 15 minutes automatically (with local JSON backup in `data/index.json` for instant restarts) plus a lightweight web status page & `POST /rescan` endpoint.

---

## Architecture

```mermaid
flowchart LR
    TV["Nuvio / Stremio<br/>(Smart TV / Mobile)"] -->|"/manifest.json<br/>/catalog /meta /stream"| Nuvync["Nuvync Server<br/>(Node.js ESM · Port 7001)"]
    Nuvync -->|"IMDb -> EN/ES Titles<br/>(LRU Cached)"| Meta["Cinemeta + TMDB"]
    Nuvync -->|"OAuth2 Refresh Token<br/>Exclusive Recursive Scan"| DriveAPI["Google Drive API v3<br/>(Only 'nuvio' folder)"]
    Nuvync -.->|"STREAM_MODE=direct<br/>URL + Bearer proxyHeaders"| TV
    TV -->|"Direct Playback<br/>(Zero Host Bandwidth)"| DriveAPI
    TV -.->|"STREAM_MODE=proxy<br/>HTTP Range 206"| Proxy["/stream/proxy/:fileId"]
    Proxy --> DriveAPI
```

---

## Project Structure

```text
nuvync/
├── src/
│   ├── server.js     # HTTP server, Stremio/Nuvio routes, status UI & rescan API
│   ├── drive.js      # OAuth2 auto-refresh, recursive folder scanner & Range 206 proxy
│   ├── organizer.js  # Automatic Spanish renamer & Películas/Series folder organizer
│   ├── probe.js      # Zero-dependency MP4/MKV Range binary resolution prober
│   ├── parser.js     # Filename + parent-folder parser (title, year, ES/EN episodes, quality)
│   ├── matcher.js    # Flexible EN/ES fuzzy title, year & episode matcher
│   ├── cinemeta.js   # Cinemeta + localized title lookup with LRU caching
│   ├── manifest.js   # Stremio/Nuvio manifest builder (org.nuvync.gdrive)
│   ├── cache.js      # Memory-bounded LRU + TTL cache
│   └── config.js     # Zero-dependency .env loader and config validation
├── scripts/
│   ├── run-nuvync.sh # Auto-restart wrapper loop for tmux
│   ├── start.sh      # Starts persistent tmux session (with termux-wake-lock)
│   ├── stop.sh       # Stops tmux session
│   └── status.sh     # Displays live session and health status
├── .env.example      # Documented environment template (no secrets)
├── .gitignore
├── package.json
└── LICENSE
```

---

## Step-by-Step: Google Cloud OAuth2 Setup

To let Nuvync read private videos from your Drive folder without making them public, generate an OAuth2 `CLIENT_ID`, `CLIENT_SECRET`, and `REFRESH_TOKEN`:

1. **Create a Google Cloud Project:**
   - Go to [Google Cloud Console](https://console.cloud.google.com/) and create a new project (e.g., `Nuvync`).
2. **Enable Google Drive API:**
   - Navigate to **APIs & Services → Library**, search for **Google Drive API**, and click **Enable**.
3. **Configure the OAuth Consent Screen:**
   - Go to **APIs & Services → OAuth consent screen** (or **Google Auth Platform → Audience**).
   - Select **External**, fill in an app name (`Nuvync`) and your email.
   - Add your Google account email under **Test users** (or publish the app to avoid 7-day test token expiration).
4. **Create OAuth2 Credentials:**
   - Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**.
   - Application type: **Web application**.
   - Add Authorized Redirect URI: `https://developers.google.com/oauthplayground`
   - Copy your **Client ID** (`GDRIVE_CLIENT_ID`) and **Client Secret** (`GDRIVE_CLIENT_SECRET`).
5. **Generate a `REFRESH_TOKEN` via OAuth 2.0 Playground:**
   - Open [Google OAuth 2.0 Playground](https://developers.google.com/oauthplayground/).
   - Click the gear icon (⚙️) in the top-right corner, check **Use your own OAuth credentials**, and paste your Client ID and Client Secret.
   - In **Step 1**, enter the scope:
     ```text
     https://www.googleapis.com/auth/drive
     ```
     *(Use `https://www.googleapis.com/auth/drive` to enable automatic Spanish renaming & folder organization, or `https://www.googleapis.com/auth/drive.readonly` if you only want read-only indexing.)*
     Click **Authorize APIs** and sign in with your Google account.
   - In **Step 2**, click **Exchange authorization code for tokens**.
   - Copy the **Refresh token** (`GDRIVE_REFRESH_TOKEN`).
6. **Create your Drive folder:**
   - In **Google Drive → My Drive**, create a folder named `nuvio` (or any name matching `GDRIVE_ROOT_FOLDER_NAME`) and place your movies/series inside it.

---

## Installation & Deployment

### Option 1: Local / Linux Server (Node.js ≥ 20)

```bash
git clone https://github.com/<your-username>/nuvync.git
cd nuvync
cp .env.example .env
# Edit .env and fill in GDRIVE_CLIENT_ID, GDRIVE_CLIENT_SECRET, and GDRIVE_REFRESH_TOKEN
npm start
```

Your addon manifest will be available at:
`http://localhost:7001/manifest.json`

### Option 2: Old Android Phone (Termux + `tmux` + Cloudflare Tunnel)

1. Install packages in Termux:
   ```bash
   pkg update && pkg install -y nodejs-lts tmux cloudflared git
   ```
2. Clone and configure:
   ```bash
   git clone https://github.com/<your-username>/nuvync.git ~/nuvync
   cd ~/nuvync
   cp .env.example .env
   nano .env   # Paste your Google Drive OAuth2 credentials
   chmod 600 .env
   chmod +x scripts/*.sh
   ```
3. Start Nuvync in a persistent `tmux` session with `termux-wake-lock` and auto-restart:
   ```bash
   ~/nuvync/scripts/start.sh
   ~/nuvync/scripts/status.sh
   ```
4. Expose remotely via HTTPS using Cloudflare Tunnel (optional, for TVs outside your Wi-Fi):
   ```bash
   # Quick Tunnel (temporary URL)
   cloudflared tunnel --no-autoupdate --protocol http2 --url http://127.0.0.1:7001

   # Or Named Tunnel with your own domain
   cloudflared tunnel --no-autoupdate --protocol http2 run --token <YOUR_TUNNEL_TOKEN>
   ```

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `7001` | HTTP port to listen on |
| `HOST` | `0.0.0.0` | Network interface bind address |
| `PUBLIC_URL` | *(empty)* | Optional public HTTPS base URL (used in `proxy` mode) |
| `GDRIVE_CLIENT_ID` | *(required)* | Google Cloud OAuth2 Client ID |
| `GDRIVE_CLIENT_SECRET` | *(required)* | Google Cloud OAuth2 Client Secret |
| `GDRIVE_REFRESH_TOKEN` | *(required)* | Google OAuth2 Refresh Token (`drive` scope for auto-organize, or `drive.readonly`) |
| `GDRIVE_ROOT_FOLDER_NAME` | `nuvio` | Root folder name in My Drive scanned exclusively |
| `STREAM_MODE` | `direct` | `direct` (Google Drive URL + Bearer header) or `proxy` (`/stream/proxy/:fileId`) |
| `AUTO_ORGANIZE` | `true` | Automatically rename in Spanish and organize into `Películas/` and `Series/<Serie>/Temporada <N>/` |
| `ORGANIZE_LANGUAGE` | `es-MX` | Preferred Spanish localization for auto-renaming (`es-MX` or `es-ES`) |
| `TMDB_API_KEY` | *(empty)* | Optional TMDB v3 API key (works without a key via public metadata) |
| `SCAN_INTERVAL_MIN` | `15` | Background rescan interval in minutes |
| `CACHE_MAX_ENTRIES` | `500` | Max LRU cache entries for Cinemeta/TMDB lookups |
| `RESCAN_TOKEN` | *(empty)* | Optional secret token required for `POST /rescan` |

---

## Endpoints

| Route | Description |
|---|---|
| `GET /manifest.json` | Nuvio / Stremio addon manifest (`org.nuvync.gdrive`) |
| `GET /catalog/movie/nuvync_movies.json` | All indexed movies inside your Drive folder (supports `search=...`) |
| `GET /catalog/series/nuvync_series.json` | All indexed series grouped by title (supports `search=...`) |
| `GET /meta/:type/:id.json` | Metadata & episode listings for items opened from Nuvync catalogs |
| `GET /stream/:type/:id.json` | Stream resolver for IMDb IDs (`tt...`) and direct Nuvync catalog IDs |
| `GET /stream/proxy/:fileId` | HTTP `Range` (`206 Partial Content`) proxy restricted to indexed Drive files |
| `POST /rescan` | Triggers an immediate recursive rescan of your Google Drive folder |
| `GET /` & `GET /health` | Lightweight status page with manual Rescan button and JSON health check |

---

## Recommended File & Folder Naming Conventions

Nuvync reads **both filenames and parent folder names**, so flexible structures work out of the box:

```text
My Drive/
└── nuvio/
    ├── Interstellar (2014).1080p.LAT.mkv
    ├── Marvel/
    │   ├── Thor Un Mundo Oscuro (2013)/
    │   │   └── pelicula.mkv                  # Title & year inferred from parent folder!
    │   └── Capitán America y el Soldado del Invierno.mp4
    └── Series/
        └── Breaking Bad/
            └── Temporada 1/
                ├── E01.1080p.Dual.mkv        # Series + Season inferred from parent folders!
                └── Breaking.Bad.S01E02.mkv
```

- Including `(YYYY)` improves disambiguation for remakes or identically named movies.
- Supported episode patterns: `S01E01`, `1x01`, `Temporada 1 Episodio 1`, or `Season 1 / E01.mkv`.

---

## License

Released under the [MIT License](LICENSE).
