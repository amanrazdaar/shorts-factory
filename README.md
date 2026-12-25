# Shorts Factory — Android-First Local AI Shorts Studio

A zero-backend, Android-first Progressive Web App (PWA) that converts MP4 videos into **25–30 second vertical 1080p YouTube Shorts** locally inside **Android Chrome** using **FFmpeg.wasm**, **open-source Whisper speech recognition**, **audio + motion highlight detection**, **procedural CC0 background music**, and **local YouTube metadata generation**.

No laptop, no paid API, no subscription, and no cloud video rendering server required.

---

## Features Built Into This Prototype

1. **Simple Mobile MP4 Upload** — Large thumb-friendly upload target + instant metadata readout (resolution, duration, file size, RAM safety badge) + built-in **Generate Test MP4 (FFmpeg)** button to test everything instantly.
2. **Local Browser Processing** — Zero video uploads. Uses Emscripten **`WORKERFS`** zero-copy mounting so input MP4 files stream on demand instead of duplicating entirely into WebAssembly linear memory.
3. **Real FFmpeg (`@ffmpeg/ffmpeg@0.12.15`)** — Single-threaded `@ffmpeg/core@0.12.10` (safest RAM on Android) + optional multi-threaded `@ffmpeg/core-mt@0.12.10` when `crossOriginIsolated` (`COOP`/`COEP`) is active.
4. **Automatic 25–30s Vertical Shorts** — Audio RMS energy + transient onset peaks + low-resolution (`64×36`) visual motion delta scoring to auto-pick the top 3 non-overlapping highlight windows.
5. **Automatic English Captions (Open-Source AI)** — Uses **Transformers.js v3.8.1** + **`Xenova/whisper-tiny.en`** (quantized ONNX, ~40 MB, Apache 2.0/MIT). Downloaded once and cached in the browser Cache API. Includes editable cue list and `.SRT` export.
6. **Opening Hook Generator** — Generates punchy 3.2-second opening hook cards anchored safely near the top of the 9:16 frame.
7. **Original Audio + Licensed Music** — Preserves original audio at 100%, includes **3 built-in procedural CC0 background tracks** (synthesized locally via `OfflineAudioContext`), allows uploading your own licensed MP3/WAV/M4A, and auto-ducks music under speech using FFmpeg `sidechaincompress`.
8. **Three Selectable Editing Styles** — **Sports**, **Documentary**, and **Viral** presets with matching live CSS previews, FFmpeg color grading (`eq`, `colorbalance`, `unsharp`, `vignette`), and styled **libass (`.ass`)** burned captions.
9. **1080p MP4 Export (+ 720p Safe Mode)** — Encodes H.264/AAC (`libx264 -preset ultrafast -crf 23 -movflags +faststart`) at `1080×1920` (or `720×1280` Safe Mode for 3–4 GB RAM phones).
10. **YouTube Metadata Generator** — Offline keyword extraction generates 3 title ideas, a formatted description, and up to 10 hashtags with one-tap copy.
11. **Zero Mandatory Costs** — 100% client-side, open-source stack.
12. **Android Chrome Optimized** — `>= 48px` tap targets, sticky bottom action bar, `Wake Lock API` to keep the screen awake during renders, Web Share API to share directly to YouTube, and unified `sw.js` Service Worker for PWA installability.

---

## Android Chrome Feasibility & Memory Guide

| Android Phone Tier | Recommended Input Size | Export Setting | Engine Mode |
| --- | --- | --- | --- |
| 3–4 GB RAM (budget) | ≤ 40–60 MB H.264 MP4 | **720p Safe Mode** | Single-Thread (ST) |
| 6–8 GB RAM (mid-range) | ≤ 100–120 MB MP4 | **1080p Full HD** | ST or Multi-Thread (MT) |
| 8–12+ GB RAM (flagship) | ≤ 150–250 MB MP4 | **1080p Full HD** | Multi-Thread (MT) |

> **Why `ffmpeg-core.wasm` is loaded from jsDelivr CDN:** Cloudflare Pages limits individual static assets to **25 MiB**, and `ffmpeg-core.wasm` is ~31 MiB uncompressed. Loading it from jsDelivr keeps this repository under 1 MB so it deploys cleanly on **every** free static host while running locally on the user's device.

---

## Free Deployment Options (No Laptop Needed)

| Host | Free Tier | Multi-Thread (`COOP/COEP`) | Best For |
| --- | --- | --- | --- |
| **Cloudflare Pages** (Recommended) | Unlimited static bandwidth, 500 builds/mo | **Native** via included [`_headers`](_headers) | Fastest multi-threaded Shorts rendering |
| **Netlify** | 100 GB/mo free | **Native** via included [`_headers`](_headers) | Simple drag-and-drop or GitHub deploy |
| **GitHub Pages** | Unlimited static (public repos) | Via included [`sw.js`](sw.js) header injection (reload once) | Direct phone-only setup via GitHub mobile web |

---

## Local Testing (If Using a Dev Box)

```bash
python3 serve.py 8080
```

Open `http://localhost:8080` (includes `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless`).

---

## Mobile-Only Installation & Usage Guide

1. Open the deployed HTTPS URL in **Android Chrome**.
2. Tap **⋮ Menu → Add to Home screen → Install app**.
3. Open **Shorts Factory** from your home screen.
4. **Step 01 (Import):** Tap to select an H.264 MP4 (or tap **Generate Test MP4**).
5. **Step 02 (Analyze):** Tap **Find Exciting Moments** to auto-select the best 25–30s clip, then tap **Generate Captions** (first run caches Whisper Tiny EN ~40 MB over Wi-Fi).
6. **Step 03 (Style):** Choose **Sports**, **Documentary**, or **Viral**, pick **Center Crop** or **Blur Fill**, adjust the opening hook, and select built-in CC0 or your own licensed music.
7. **Step 04 (Export):** Keep Chrome in the foreground, choose **1080p Full HD** (or **720p Safe Mode**), and tap **Render Vertical MP4**.
8. Tap **Save MP4** or **Share → YouTube**, then paste your generated title, description, and hashtags.

---

## Limitations

- Single-threaded WebAssembly video encoding is **CPU-bound** and significantly slower than native mobile editors (e.g., expect roughly 1.5–4× real-time on mid-range Android devices for 1080p).
- Android Chrome may kill a background tab during encoding — always keep the screen active until export finishes.
- First-time caption generation downloads the quantized Whisper model (~40 MB).
- `Xenova/whisper-tiny.en` is English-only and compact; heavy background music or overlapping speech can reduce transcription accuracy (all caption lines are editable before burning).
