# Lossless FLAC (BitChord Addon `v1.1.2`)

A self-hosted Cloudflare Worker addon for **BitChord** that finds and streams **Lossless FLAC** audio across multiple third-party sources with automatic failover, reliable seeking/resuming, and a strict `.flac` only mode.

## Install & Setup

### 1. Deploy your own Worker

1. Create a free [Cloudflare account](https://dash.cloudflare.com/sign-up) first (required before running `wrangler login`) and make sure [Node.js 22+](https://nodejs.org/) is installed.
2. Clone, log in, and deploy:

```bash
git clone https://github.com/Unknown2077/bitchord-flac-addon.git
cd bitchord-flac-addon
npm install
npx wrangler login
npm run deploy
```

Wrangler will print your live Worker URL (for example):
```text
https://flac-unknown2077.your-subdomain.workers.dev
```

### 2. Add to BitChord

1. Open **BitChord** -> **Settings** -> **Sources** -> **Add Addon**.
2. Paste your manifest URL:
   ```text
   https://flac-unknown2077.your-subdomain.workers.dev/manifest.json
   ```
   *(If you configured `ADDON_SECRET`, use `https://flac-unknown2077.your-subdomain.workers.dev/YOUR_SECRET/manifest.json`.)*
3. Pick your preferred quality in BitChord's addon settings:
   - **Fast 16-bit FLAC (HQ Fallback)** *(default)*: fastest CD-quality lossless, falls back to 320 kbps HQ if unavailable.
   - **Hi-Res 24-bit FLAC (HQ Fallback)**: prefers 24-bit / high-sample-rate FLAC when available.
   - **Strict FLAC Only**: serves only verified native `.flac` files (`audio/flac`).

## Sources

### Audio Catalogs
Enabled out of the box (routed automatically by live speed and health):

- **NetEase**: metadata, artwork, and 16-bit / 24-bit Hi-Res FLAC via a multi-host resolver pool.
- **Kuwo**: independent 16-bit and 24-bit FLAC catalog with direct CDN streaming, resolver failover, and `SONGNAME` take-marker preservation.
- **Monochrome**: 16-bit and 24-bit FLAC catalog.
- **Internet Archive**: direct FLAC for archived albums, classics, and live recordings.
- **PencariMusic** *(optional)*: extra FLAC fallback with self-healing Range proxy when `PENCARI_BASE` is configured.

### Cross-Script Metadata Bridges *(metadata only, no audio streamed)*
Used only as a fallback when Latin-only queries miss native CJK studio releases on direct CDNs:

- **Deezer**: parallel `ja-JP` / `en-US` title and artist lookup with East-Asian ISRC verification.
- **iTunes**: JP/US metadata lookup fallback for cross-script title matching.

## Search Ranking & Failover

- **Canonical studio matching**: single-query searches match exact `artist + title` combinations, demote concatenated `"Artist - Title"` / self-mirroring uploads when a canonical sibling exists, penalize Off-Vocal / Instrumental / Karaoke / TV-size takes unless requested, and prefer tracks corroborated across multiple sources over single-source outlier cuts.
- **Cross-script CJK bridging**: resolves romanized or translated queries to native CJK catalog entries for both `q+title+artist` and `q`-only BitChord clients, unifying mixed-script artist credits into shared failover chains.
- **Duration-safe failover**: cross-source fallback chains only link recordings within 3 seconds of the same runtime, and `/stream` verifies native FLAC `STREAMINFO` headers (sample rate, bit depth, and actual duration) before serving playback.
- **Live speed & health routing**: EWMA latency tracking and half-open circuit breakers route requests to the fastest healthy source while ignoring normal catalog misses.

## Optional Configuration

For local testing (`npm run dev`), copy [.dev.vars.example](.dev.vars.example) to `.dev.vars`.
For production, set secrets with `npx wrangler secret put KEY`:

| Variable | Purpose |
| --- | --- |
| `ADDON_SECRET` | Locks all routes behind `/YOUR_SECRET/...` so only you can use your Worker. |
| `PENCARI_BASE` | Optional PencariMusic API base URL (disabled when unset). |
| `MONO_BASE`, `GD_BASE`, `NETEASE_SEARCH_URL`, `KUWO_SEARCH_URL`, `ARCHIVE_BASE` | Optional catalog and primary upstream URL overrides. |
| `DEEZER_BASE`, `ITUNES_BASE` | Optional cross-script metadata bridge URL overrides. |
| `NETEASE_ZDDYR_BASE`, `NETEASE_BILEIZHEN_BASE`, `NETEASE_KANGQI_BASE`, `WWWWEB_BASE`, `NETEASE_YUTANG_BASE` | Optional NetEase and Kuwo resolver pool URL overrides (defaults in [.dev.vars.example](.dev.vars.example)). |

> **Tip:** Self-host your own Worker instead of sharing a public `*.workers.dev` URL so you don't hit Cloudflare's free daily limit or upstream per-IP rate limits. Connecting a custom domain also enables Cloudflare edge caching.

## Development & Tests

```bash
npm test      # run unit & failover tests
npm run dev   # run locally with Wrangler
```

## Endpoints

- `GET /manifest.json`: BitChord addon manifest
- `GET /search?q=...&title=...&artist=...&quality=lossless|hires|strict`: speed-ranked FLAC search with embedded failover chains
- `GET /stream/{id}?quality=lossless|hires|strict`: resolves and probes the best playable lossless stream
- `GET /play/pm/{id}`: self-healing Range audio proxy (used when `PENCARI_BASE` is enabled)
- `GET /benchmark`: live source latency and circuit-breaker status (`?probe=1` to actively test)

## Disclaimer

This project is an open-source, self-hosted metadata and stream-resolution addon for BitChord. This repository does not host, store, or distribute any audio files, and it does not bypass DRM or encryption.

All audio content is served directly by independent third-party services. You are solely responsible for deploying your own instance, configuring any upstream endpoints, and ensuring that your use complies with applicable copyright laws and the Terms of Service of any third-party providers you connect to.

Rights holders with concerns about specific audio files should contact the relevant upstream host directly.

This software is provided "as is" under the GNU General Public License v3.0, without warranty of any kind and subject to the limitation of liability in Sections 15 and 16 of the [LICENSE](LICENSE).

## License

Licensed under the [GNU General Public License v3.0](LICENSE).
