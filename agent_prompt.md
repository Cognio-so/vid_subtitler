## PROMPT (FROM SCRATCH) — “No Playback” Deepgram Transcript Downloader

You are a senior Chrome Extension engineer (Manifest V3) and backend-leaning engineer.

### Goal

Build a **personal-use** Chrome Extension that generates **full transcripts of course lesson videos without me watching or playing them**.

The extension must:

* **NOT stream audio from the tab**
* **NOT require the user to press play**
* **Fetch the media file/streams directly (in the background)** using the same authenticated session the browser already has
* Send the audio to **Deepgram prerecorded transcription**
* Return a clean, readable transcript with timestamps

### Hard constraints (non-negotiable)

1. **No audio capture / no tabCapture / no “play and record”.**
2. I will **not** play the full video. The extension must fetch the video/audio asset directly.
3. Must work on a paid WordPress + LearnDash course where videos are embedded via **cross-origin iframes**.
4. Must **not** bypass DRM or hack access controls.

   * If the video is DRM protected (Widevine, encrypted segments, EME, etc.) or otherwise not fetchable via normal authenticated requests, the extension must **detect and gracefully refuse** with a message like:
     “This video appears DRM-protected or not directly downloadable; cannot generate transcript without playback.”

---

## Target site & structure

The lesson page is WordPress + LearnDash. Multiple videos can appear on one page.

Example embed:

```html
<h2>01 – Welcome to Parasite SEO 2025</h2>
<p>
  <iframe 
    src="https://imcvideo.com/e/95jkmz4s4evs?s1.imcvideo.com/i/03/00013/95jkmz4s4evs"
    frameborder="0"
    scrolling="no"
    width="640"
    height="360"
    allowfullscreen>
  </iframe>
</p>
```

Key facts:

* Cross-origin iframe player on `imcvideo.com`
* Up to 10–20 videos per lesson page
* Each video has a title in the nearest preceding `<h2>` (fallback `<h3>`)

---

## Required UX (exact)

### Detection UI

When I open a lesson page, the extension detects all iframes that look like video embeds and builds a list:

* Title (from nearest preceding heading)
* Video ID (from iframe `/e/{id}`)
* Iframe `src`
* Status: “Ready / Fetching media / Transcribing / Done / Failed (reason)”

Example list in UI:

* ▢ 01 – Welcome to Parasite SEO 2025  (ID: 95jkmz4s4evs)  [Ready]
* ▢ 02 – Keyword Arbitrage Explained   (ID: abc123…)       [Ready]

### Transcript generation (no playback)

I select one video and click:

**“Download transcript (no playback)”**

Then the extension must:

1. **Discover the underlying media URL(s)** used by that iframe player (mp4 or HLS playlist).
2. **Download/fetch the media audio** using authenticated browser session (cookies/headers) without playing.
3. Send to Deepgram prerecorded endpoint.
4. Display transcript in UI with:

   * paragraphs
   * timestamps per paragraph (or every ~15–30s)
   * clean formatting

### Output actions

* Copy transcript
* Download transcript as `.md` (required)
* Optional: `.txt`, `.srt`

---

## Media URL discovery (critical technical requirement)

Because the video is inside a cross-origin iframe, do NOT rely on reading internal player DOM.

### Required approach: Network inspection of the tab (user-authorized)

Implement media URL discovery by attaching to the current tab’s network activity using **Chrome Debugger API**:

* Permission: `debugger`
* Flow:

  * When user clicks “Download transcript”, attach debugger to the tab
  * Enable Network domain
  * Monitor requests and responses and detect media resources:

    * direct `.mp4` / `.m4a` / `.mp3` URLs
    * HLS `.m3u8` playlists
    * DASH `.mpd` manifests
  * From these, derive the best downloadable audio source.

Important:

* The extension must **not require playback**.
  If the page doesn’t trigger media requests until play, then the extension should attempt to:

  * fetch the iframe `src` HTML
  * discover configuration JSON / script URLs used by the player
  * trigger lightweight “metadata” calls if present
  * or perform a direct fetch to known “manifest” endpoints found in HTML/JS

If none of this yields a media URL without playback:

* Fail gracefully: “Could not discover a downloadable media source without playback on this site.”

---

## Download strategy (must be robust)

Once a downloadable source is found:

### Case A: Direct MP4/M4A URL

* Download via `fetch(url, { credentials: "include" })`
* Stream to disk or memory safely (support large files)
* Extract audio track to a Deepgram-friendly format (prefer `wav` or `flac` or `mp3`)

  * Use `ffmpeg.wasm` if feasible, OR
  * Use a lightweight backend helper (preferred for reliability) that accepts the media URL + user auth token (see security section)

### Case B: HLS (.m3u8)

* Fetch master playlist
* Prefer **audio-only** rendition if available
* Else fetch variant playlist and download segments
* Concatenate segments into a single audio file (or upload segments in chunks, but still **prerecorded**, not “live streaming”)
* If segments are encrypted and cannot be decrypted legitimately → refuse

### Progress feedback

UI must show:

* Discovering media…
* Downloading media (progress % if possible)
* Extracting audio…
* Uploading to Deepgram…
* Transcribing…
* Done

---

## Deepgram integration (mandatory)

### API key

* User enters Deepgram API key in Settings
* Store in `chrome.storage.sync`
* Provide “Test key” button

### API mode

Use Deepgram **prerecorded transcription** (NOT live streaming).

Default options:

* punctuation: true
* smart_format: true
* paragraphs: true
* utterances or paragraph timestamps enabled
* model: a good default (configurable)
  Optional toggles:
* diarize
* language override

### Output formatting rules

* Must return readable paragraphs, not word soup
* Provide timestamps per paragraph or ~every 15–30 seconds

---

## Transcript Markdown format (required)

```md
# 01 – Welcome to Parasite SEO 2025

Source Page: https://imarketing.courses/lesson/xyz
Video ID: 95jkmz4s4evs
Generated: 2026-01-08

---

## Transcript

**[00:00 – 00:28]**
…

**[00:28 – 01:05]**
…
```

---

## Security & privacy requirements

* This is for personal use..
* Prefer these patterns:

  1. Pure client-side download with `fetch(..., credentials: include)` (best)
  2. If backend needed for ffmpeg or large file handling:

     * Extension downloads the media bytes client-side and uploads audio bytes to backend (no cookies)
     * Backend converts and returns audio/transcript
* Never store media permanently; delete temp files.

---

## Extension architecture (expected)

### Required files

1. `manifest.json` (MV3)
2. `content.js`

   * Find all relevant iframes
   * Map iframe to closest heading title
   * Provide structured list to UI
3. `popup.html / popup.js` OR injected panel UI

   * Video selection list
   * Buttons + progress + transcript viewer
4. `service_worker.js`

   * Orchestrate:

     * debugger attach + network discovery
     * media download
     * audio extraction (client-side or via helper)
     * Deepgram prerecorded call
5. `options.html / options.js`

   * Deepgram key, settings toggles

### Permissions

* `activeTab`
* `scripting`
* `storage`
* `downloads`
* `debugger`
* Host permissions (at minimum):

  * `https://imarketing.courses/*`
  * `https://imcvideo.com/*`
  * plus any CDN domains discovered during runtime (handle via broad but safe patterns if needed)

---

## Edge cases to handle

* Multiple videos on one page
* SPA-like navigation / dynamic DOM updates (MutationObserver)
* Some videos discoverable, others not
* Very large videos (avoid memory blowups; stream to file)
* Rate limits / Deepgram errors
* Retry logic
* Clear, human-friendly errors

---

## Deliverables

1. Working Chrome extension (Load Unpacked)
2. Clean code + comments
3. README:

   * install steps
   * add Deepgram key
   * how discovery works
   * limitations (especially DRM / non-discoverable media without playback)
4. Manual test checklist

---

## Definition of Done

* I open a LearnDash lesson page with 10+ iframes
* Extension lists all videos with titles
* I click “Download transcript (no playback)” on any one
* If media is downloadable via authenticated requests, transcript is generated without me playing video
* If media is not discoverable or DRM-protected, extension explains clearly and refuses gracefully

