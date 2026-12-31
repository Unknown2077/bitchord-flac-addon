<div align="center">

# UNK77 Hi-Fi Addon for BitChord

**Self-hosted Hi-Res, Lossless, and Spatial Audio addon for BitChord on Cloudflare Workers.**

[![CI](https://github.com/Unknown2077/bitchord-flac-addon/actions/workflows/ci.yml/badge.svg)](https://github.com/Unknown2077/bitchord-flac-addon/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/tag/Unknown2077/bitchord-flac-addon?label=version&style=flat-square&color=blue)](https://github.com/Unknown2077/bitchord-flac-addon/releases)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?style=flat-square&logo=cloudflareworkers&logoColor=white)](https://workers.cloudflare.com/)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg?style=flat-square)](LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/Unknown2077/bitchord-flac-addon?style=flat-square&logo=github)](https://github.com/Unknown2077/bitchord-flac-addon/stargazers)

[Live Demo](https://bitchord-flac.vercel.app) · [Quick Start](#quick-start) · [Features](#features) · [Sources](#sources) · [Architecture](#architecture) · [Configuration](#configuration) · [API](#api-endpoints)

</div>

---

> [!TIP]
> **Want to test it before deploying?** Try the [hosted 30-day demo](https://bitchord-flac.vercel.app) (100 streams/day, GitHub sign-in). When ready to self-host on your own Cloudflare Worker, use the one-command installer below and consider giving the repo a **Star** to bookmark updates.

---

## Features

- **Verified Lossless FLAC & Opt-In Dolby Atmos:** Probes binary `fLaC` `STREAMINFO` headers (sample rate, bit depth, channels, and actual duration) before serving playback, ranks known 24-bit and 24/96 Hi-Res releases first in 24-bit mode, supports BitChord's native `?atmos=auto` Dolby Atmos (`E-AC-3 JOC` verified via MP4 `dec3` JOC extension with automatic stereo FLAC fallback), and offers a strict native `.flac`-only mode.
- **Multi-Source Failover & Hedged Mirror Racing:** Live per-source and per-mirror EWMA tracking, automatic cooldowns for broken/rate-limited mirrors, and staggered top-2 hedged racing route requests to the fastest healthy catalog while embedding duration-safe fallback chains (within 3 seconds of runtime).
- **Canonical Studio Matching:** Matches exact `artist + title` pairs, demotes concatenated `"Artist - Title"` uploads, preserves Kuwo `SONGNAME` take markers, and penalizes Off-Vocal, Instrumental, Karaoke, Tribute, and TV-size cuts unless explicitly requested.
- **Cross-Script CJK Bridging:** Automatically resolves romanized or translated queries to native CJK catalog releases for both `q+title+artist` and `q`-only BitChord clients, unifying mixed-script artist credits into shared failover chains.
- **Zero-Dependency Edge Runtime:** Runs on Cloudflare Workers Free tier with no paid bindings, optional `ADDON_SECRET` route locking, and zero audio files hosted on your Worker.

## Architecture

```mermaid
flowchart LR
    Client["BitChord Client"] --> Search["GET /search"]
    Search --> Wave1["Parallel Catalog Search (NetEase, Kuwo, Kugou)"]
    Wave1 --> Bridge{"Direct CDN Miss or Short Cut?"}
    Bridge -- "Yes (Latin Query)" --> Meta["Cross-Script Metadata Bridge (Deezer JA+EN / iTunes JP+US)"]
    Meta --> Wave2["Targeted CJK Catalog Lookup"]
    Wave2 --> Rank["Studio Ranking & Duration-Safe Failover Chains"]
    Bridge -- "No" --> Rank
    Rank --> Client
    Client --> Stream["GET /stream/{id}"]
    Stream --> Probe["Resolve Pool & Verify Binary fLaC STREAMINFO"]
    Probe -- "Verified" --> Audio["Direct Lossless FLAC Stream"]
    Probe -- "Miss / Drift" --> Failover["Automatic Embedded Fallback Chain"]
    Failover --> Probe
```

## Quick Start

### 1. Deploy Your Own Worker

Requires a free [Cloudflare account](https://dash.cloudflare.com/sign-up).

**One-command install & update (requires [Node.js 22+](https://nodejs.org/) and `git`):**

- **Linux / macOS:**
  ```bash
  curl -fsSL https://raw.githubusercontent.com/Unknown2077/bitchord-flac-addon/main/scripts/install.sh | bash
  ```
- **Windows (PowerShell):**
  ```powershell
  irm https://raw.githubusercontent.com/Unknown2077/bitchord-flac-addon/main/scripts/install.ps1 | iex
  ```

The script clones (or updates) the repo, installs dependencies, signs you in to Cloudflare, deploys the Worker, generates a private `ADDON_SECRET` by default (preserving any existing secret on updates), and prints your ready-to-paste BitChord manifest URL.

<details>
<summary><strong>Manual install steps</strong></summary>

```bash
git clone https://github.com/Unknown2077/bitchord-flac-addon.git
cd bitchord-flac-addon
npm install
npx wrangler login
npm run deploy
# Recommended: lock all routes behind a private secret token
node -e 'console.log(require("node:crypto").randomBytes(18).toString("base64url"))'
npx wrangler secret put ADDON_SECRET
```

</details>

### 2. Add to BitChord

1. Open **BitChord** -> **Settings** -> **Sources** -> **Add Addon**.
2. Paste your manifest URL:
   ```text
   https://flac-unknown2077.your-subdomain.workers.dev/YOUR_SECRET/manifest.json
   ```
   *(If you skipped `ADDON_SECRET`, omit `/YOUR_SECRET`.)*
3. Pick an **Audio Quality** mode in the addon settings (optional — defaults to **Auto**).

### Quality Modes

| Mode | Setting Value | Behavior |
| --- | --- | --- |
| **Auto (Recommended)** *(default)* | `auto` | Follows BitChord's selected quality (`Hi-Res` -> 24-bit FLAC, `Lossless` -> 16-bit FLAC with HQ fallback). Supports Dolby Atmos when enabled in BitChord. |
| **Lossless** | `lossless` | 16-bit CD-quality FLAC; falls back to 320 kbps HQ if lossless is unavailable. Supports Dolby Atmos when enabled in BitChord. |
| **Hi-Res** | `hires` | Prefers 24-bit / high-sample-rate FLAC when available, with 16-bit FLAC and HQ fallback. Supports Dolby Atmos when enabled in BitChord. |
| **Strict (No Lossy)** | `strict` | Serves only verified native `.flac` files (`audio/flac`); never falls back to lossy audio or Dolby Atmos. |

### 3. Updating Later

Upstream resolvers change periodically. Re-run the one-command installer above, or run:

```bash
cd ~/bitchord-flac-addon && git pull && npm run deploy
```

## Sources

### Audio Catalogs

Enabled out of the box and routed automatically by live latency and health:

| Source | Lossless Tiers | Delivery | Notes |
| --- | --- | --- | --- |
| **NetEase** | 16-bit / 24-bit FLAC · Dolby Atmos (`?atmos=auto`) | Direct CDN | Metadata, artwork, hedged multi-host non-CF resolver pool with per-mirror health tracking, and binary-verified `E-AC-3 JOC` Dolby Atmos when BitChord requests `atmos=auto`. |
| **Kuwo** | 16-bit / 24-bit FLAC | Direct CDN | Independent catalog with cover artwork, `HIRFLAC` 24/96 & `24/48` resolution (`hires -> flac` fallback), `SONGNAME` take-marker preservation, and hedged multi-host failover. |
| **Kugou** | 16-bit / 24-bit FLAC | Direct CDN | Direct-CDN FLAC catalog (`sqhash`-gated with 400px artwork, search-time `qualitymap` 24-bit / 24/96 detection, and automatic `hires -> flac` fallback). |

### Cross-Script Metadata Bridges *(Metadata Only)*

Used strictly as a fallback when Latin-only queries miss native CJK studio releases on direct CDNs. **No audio is streamed from these services.**

| Provider | Role |
| --- | --- |
| **Deezer** | Parallel `ja-JP` / `en-US` title and artist lookup with East-Asian ISRC verification. |
| **iTunes** | JP/US metadata lookup fallback for cross-script title resolution. |

## Configuration

Copy [.dev.vars.example](.dev.vars.example) to `.dev.vars` for local development (`npm run dev`), or configure production secrets via `npx wrangler secret put <KEY>`.

| Variable | Required | Purpose |
| --- | --- | --- |
| `ADDON_SECRET` | No | Locks all routes behind `/YOUR_SECRET/...` so only you can access your Worker. |
| `BITCHORD_AUTH_HOSTS` | No | Comma-separated hostnames requiring BitChord hardware-attested app auth (`bitchordAuth: true`). |
| `INTERNAL_AUTH_SECRET` | No | Optional shared secret (`x-internal-auth`) allowing trusted Service Binding callers to bypass `BITCHORD_AUTH_HOSTS`. |

<details>
<summary><strong>Advanced upstream, bridge, and resolver URL overrides</strong></summary>

All defaults are documented in [.dev.vars.example](.dev.vars.example).

| Variable(s) | Purpose |
| --- | --- |
| `GD_BASE`, `NETEASE_SEARCH_URL`, `KUWO_SEARCH_URL`, `KUGOU_SEARCH_URL` | Override primary catalog search or stream upstream URLs. |
| `DEEZER_BASE`, `ITUNES_BASE` | Override cross-script metadata bridge endpoints. |
| `NETEASE_KXWA_BASE`, `NETEASE_ZDDYR_BASE`, `NETEASE_BILEIZHEN_BASE`, `NETEASE_JFJT_BASE`, `NETEASE_QIJIEYA_BASE`, `KUWO_HAITANGW_BASE`, `KUWO_HAITANGW_CC_BASE`, `KUWO_ZDDYR_BASE`, `KUWO_NXINXZ_BASE`, `KUGOU_KXWA_BASE`, `KUGOU_BACKUP_KXWA_BASE` | Override NetEase, Kuwo, and Kugou stream resolver pool hosts (including `yy1.zddyr.top` and `music.haitangw.cc` backup mirrors). |

</details>

### Protecting Your Cloudflare Quota

> [!WARNING]
> **Never post your Worker URL publicly.** Automated scrapers monitor public repos and Certificate Transparency logs; even `401`/`403`/`404` responses returned by Worker JavaScript **still count** toward Cloudflare Workers' 100,000 requests/day Free-tier limit.

- **Using `*.workers.dev` (no custom domain):** Keep `ADDON_SECRET` enabled (default in the installer) and keep your manifest URL private inside BitChord. Because `*.workers.dev` uses a shared wildcard certificate, bots cannot discover your subdomain unless you share it.
- **Using a Custom Domain (recommended for edge caching + WAF):** Attaching a custom domain publishes the hostname to public Certificate Transparency logs, so lock it at Cloudflare's edge (**`0` Worker invocations** for blocked traffic):
  1. **Disable `workers.dev`** so bots cannot bypass your zone WAF:
     ```bash
     npx wrangler deploy --no-workers-dev
     ```
     *(Or set `"workers_dev": false` in `wrangler.jsonc`.)*
  2. **Add a Custom WAF Rule** (**Cloudflare Dashboard -> Security -> Security rules -> Create rule -> Custom rules -> Edit expression**, Action: **`Block`**), replacing `addon.example.com` and `YOUR_SECRET`:
     ```text
     http.host eq "addon.example.com" and http.request.method ne "OPTIONS" and not starts_with(http.request.uri.path, "/YOUR_SECRET/")
     ```
     *(If you use `BITCHORD_AUTH_HOSTS` without `ADDON_SECRET`, instead block unauthenticated search/stream requests with `http.host eq "addon.example.com" and http.request.method ne "OPTIONS" and ((ends_with(http.request.uri.path, "/search") or http.request.uri.path contains "/stream/") and not any(http.request.headers["x-bitchord-token"][*] ne ""))`.)*
  3. **Add a Free Rate Limiting Rule** (**Security -> Security rules -> Create rule -> Rate limiting rules**):
     - **URI Path** `starts with` `/YOUR_SECRET/` *(Cloudflare Free plan omits `http.host` here; scoping by your secret path keeps other sites on your zone unaffected)*
     - **Rate:** `30` requests per `10 seconds` per `IP` -> **Action:** `Block` for `10 seconds`

> [!NOTE]
> Binding a custom domain also enables Cloudflare's Cache API for edge caching of search results, stream probes, and dynamic mirror rankings.

## API Endpoints

| Endpoint | Description |
| --- | --- |
| `GET /manifest.json` | BitChord addon manifest (`ETag` + `304` supported). |
| `GET /search?q=...&title=...&artist=...&quality=auto\|lossless\|hires\|strict&tier=...&atmos=auto` | Speed- and Hi-Res-ranked lossless search with embedded duration-safe failover chains and top-2 background prewarming. |
| `GET /stream/{id}?quality=auto\|lossless\|hires\|strict&tier=...&atmos=auto` | Resolves and probes the best verified lossless FLAC (or `E-AC-3 JOC` Dolby Atmos when `atmos=auto`) stream URL. |
| `GET /benchmark` | Live source ranking, per-mirror health/cooldown telemetry, and circuit-breaker status (`?probe=1` to actively test). |

## Development & Tests

```bash
npm test      # run unit, ranking, cross-script bridge, and failover tests
npm run dev   # start local Worker with Wrangler
```

## Contributing & Support

- Found a broken upstream resolver or a track-matching edge case? Open an [Issue](https://github.com/Unknown2077/bitchord-flac-addon/issues) or submit a Pull Request.
- If this project saves you time or improves your BitChord playback, **star the repository** (and click **Watch -> Releases only** if you want alerts when new fixes drop).

## Disclaimer

This project is an open-source, self-hosted metadata and stream-resolution addon for BitChord. This repository does not host, store, or distribute any audio files, and it does not bypass DRM or encryption.

All audio content is served directly by independent third-party services. You are solely responsible for deploying your own instance, configuring any upstream endpoints, and ensuring that your use complies with applicable copyright laws and the Terms of Service of any third-party providers you connect to.

Rights holders with concerns about specific audio files should contact the relevant upstream host directly.

This software is provided "as is" under the GNU Affero General Public License v3.0, without warranty of any kind and subject to the limitation of liability in Sections 15 and 16 of the [LICENSE](LICENSE).

## License

Licensed under the [GNU Affero General Public License v3.0](LICENSE).
