# Video Transcript Downloader - Technical Analysis & Challenges

## Overview

This document explains the architecture of the target website (imarketing.courses with imcvideo.com embeds), the challenges encountered in discovering video URLs without playback, and the current state of implementation attempts.

---

## 1. Website Architecture

### 1.1 Parent Site: imarketing.courses

- **Platform**: WordPress with LearnDash LMS
- **Structure**: Course lessons contain video content embedded via iframes
- **URL Pattern**: `https://imarketing.courses/courses/{course-name}/lessons/{lesson-name}/`
- **Authentication**: User must be logged in to access course content

### 1.2 Video Player: imcvideo.com

The videos are hosted on imcvideo.com, a video hosting service that:
- Embeds videos via iframes
- Uses Cloudflare for protection
- Validates embed context (only allows playback from authorized domains)
- Does NOT expose direct video URLs in the initial embed page

#### Iframe Structure
```html
<iframe src="https://imcvideo.com/e/{video_id}?{optional_hint}"></iframe>
```

Example:
```
https://imcvideo.com/e/aj1recpizsny?s1.imcvideo.com/i/03/00013/aj1recpizsny
```

The query string sometimes contains a hint to the actual video path, but this doesn't work as a direct URL.

---

## 2. How imcvideo.com Player Works

### 2.1 Embed Page Structure (`/e/{id}`)

When the iframe loads `https://imcvideo.com/e/{video_id}`, it returns a minimal HTML page:

```html
<!DOCTYPE html>
<html>
<head>
  <meta name="robots" content="noindex, nofollow, nosnippet, noarchive, noimageindex" />
  <style>/* Styling for play button */</style>
</head>
<body>
  <form id="F1" action="/dl" method="POST">
    <input type="hidden" name="op" value="embed">
    <input type="hidden" name="file_code" value="">
    <input type="hidden" name="auto" value="1">
    <input type="hidden" name="referer" value="">

    <div id='desk'>
      <button id="vid_play">
        <img src="/images2/play-button.png">
      </button>
    </div>
  </form>

  <script>
    var code = /* extracted from URL path */;
    document.forms['F1'].file_code.value = code;
    document.forms['F1'].referer.value = document.referrer;  // KEY: Parent page URL
  </script>

  <!-- Cloudflare Challenge Script -->
  <script>
    window.__CF$cv$params={r:'...',t:'...'};
    // Loads /cdn-cgi/challenge-platform/scripts/jsd/main.js
  </script>
</body>
</html>
```

### 2.2 The /dl Endpoint

When the user clicks the play button, the form POSTs to `/dl` with:

| Field | Value | Description |
|-------|-------|-------------|
| `op` | `embed` | Operation type |
| `file_code` | `{video_id}` | The video identifier |
| `auto` | `1` | Auto-play flag |
| `referer` | `{parent_page_url}` | **Critical**: The URL of the page embedding the iframe |

**Expected Response**: HTML page containing the actual video player with the video source URL.

**Error Response** (what we're getting):
```html
<div class="overdiv">
  Embeds disabled2
</div>
```

### 2.3 Validation Mechanism

imcvideo.com validates requests using multiple factors:

1. **Form Field `referer`**: Must be an authorized domain (imarketing.courses)
2. **HTTP `Referer` Header**: Should be the embed page URL
3. **Cloudflare Cookies**: Set by the challenge script when the page loads in a browser
4. **Session/Timing**: Cloudflare challenge creates time-bound tokens

---

## 3. Discovery Attempts & Why They Failed

### 3.1 Attempt 1: Direct URL Pattern Guessing

**Approach**: Try common URL patterns for the video file.

```javascript
const apiPatterns = [
  `https://imcvideo.com/api/source/${videoId}`,
  `https://s1.imcvideo.com/v/${videoId}.mp4`,
  `https://s2.imcvideo.com/v/${videoId}.mp4`,
];
```

**Result**: All return 404 or 403. The video URLs are not predictable.

### 3.2 Attempt 2: Query String Hint

**Approach**: The iframe URL sometimes has a hint in the query string.

```
https://imcvideo.com/e/aj1recpizsny?s1.imcvideo.com/i/03/00013/aj1recpizsny
```

Tried: `https://s1.imcvideo.com/i/03/00013/aj1recpizsny.mp4`

**Result**: 403 Forbidden. The URL structure is correct but requires authentication/session.

### 3.3 Attempt 3: Content Script Fetch (Page Context)

**Approach**: Use content script to fetch from page context (has proper cookies/referer).

```javascript
// In content.js
const response = await fetch('https://imcvideo.com/dl', {
  method: 'POST',
  credentials: 'include',
  body: formData
});
```

**Result**: CORS error. Cross-origin requests from content scripts are blocked.

```
Access to fetch at 'https://imcvideo.com/dl' from origin 'https://imarketing.courses'
has been blocked by CORS policy
```

### 3.4 Attempt 4: Service Worker Fetch

**Approach**: Service workers bypass CORS restrictions.

```javascript
// In service_worker.js / media-discovery.js
const response = await fetch('https://imcvideo.com/dl', {
  method: 'POST',
  credentials: 'include',
  headers: {
    'Content-Type': 'application/x-www-form-urlencoded',
    'Referer': video.src
  },
  body: 'op=embed&file_code={id}&auto=1&referer={parent_url}'
});
```

**Result**: Returns "Embeds disabled2" error.

**Why it fails**:
- Service worker has its own cookie jar, separate from the page
- Cloudflare challenge cookies are not present
- The Cloudflare JavaScript challenge never executes in the service worker context

### 3.5 Attempt 5: Pre-fetch Embed Page Then POST

**Approach**: Fetch the embed page first to establish session/cookies, then POST to /dl.

```javascript
// Step 1: Fetch embed page
await fetch(video.src, { credentials: 'include' });

// Step 2: POST to /dl
const response = await fetch('https://imcvideo.com/dl', {
  method: 'POST',
  credentials: 'include',
  body: formData
});
```

**Result**: Still "Embeds disabled2".

**Why it fails**:
- Fetching the embed page returns HTML with Cloudflare challenge JavaScript
- The JavaScript never executes (service worker can't run JS from fetched pages)
- Therefore, Cloudflare cookies are never set
- The subsequent POST request fails validation

### 3.6 Attempt 6: Chrome Debugger API (Current Implementation)

**Approach**: Attach Chrome Debugger to the tab, listen for network requests, and capture the video URL when the user clicks play.

```javascript
export async function captureVideoUrlViaDebugger(tabId, video) {
  await chrome.debugger.attach({ tabId }, '1.3');
  await chrome.debugger.sendCommand({ tabId }, 'Network.enable');

  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (method === 'Network.requestWillBeSent') {
      if (params.request.url.includes('.mp4')) {
        // Captured the video URL!
      }
    }
  });
}
```

**Result**: Partially works but causes a critical UX issue (see Section 4).

---

## 4. Current Critical Issue: Popup Reset Loop

### 4.1 The Problem

When the debugger fallback activates and the user clicks play on the video:

1. User opens extension popup
2. User selects a video and clicks "Generate Transcript"
3. Discovery fails, debugger attaches
4. Popup shows "Click play on the video"
5. User clicks play button **inside the iframe**
6. **The popup closes/resets**
7. User has to start over from step 1
8. Loop repeats infinitely

### 4.2 Why This Happens

When the user clicks the play button in the iframe:
- The form submits and the iframe navigates to the `/dl` response
- This may trigger a page focus change
- Chrome extension popups close when they lose focus
- When the popup closes, any state (selected video, progress) is lost
- When reopened, it starts fresh

### 4.3 The Underlying Architecture Problem

```
┌─────────────────────────────────────────────────────────────────┐
│                     Browser Tab                                  │
│  ┌─────────────────────────────────────────────────────────┐   │
│  │              imarketing.courses page                      │   │
│  │  ┌─────────────────────────────────────────────────┐     │   │
│  │  │           imcvideo.com iframe                    │     │   │
│  │  │  ┌─────────────────────────────────────────┐    │     │   │
│  │  │  │         [PLAY BUTTON]                    │    │     │   │
│  │  │  │   Click triggers form POST to /dl        │    │     │   │
│  │  │  │   Iframe navigates → popup loses focus   │    │     │   │
│  │  │  └─────────────────────────────────────────┘    │     │   │
│  │  └─────────────────────────────────────────────────┘     │   │
│  └─────────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────┘

┌──────────────────┐
│  Extension Popup │  ← Closes when iframe navigates/focus changes
│  [Select Video]  │
│  [Transcribe]    │
└──────────────────┘
```

---

## 5. Implemented Solution: State Persistence with chrome.storage.session

### 5.1 The Fix (IMPLEMENTED)

We implemented Solution B: Using `chrome.storage.session` to persist state across popup opens/closes.

**Service Worker (service_worker.js)**:
```javascript
// Save state at key points
async function saveState(state) {
  await chrome.storage.session.set({ transcriptionState: state });
}

// Before debugger capture
await saveState({
  status: 'waiting_for_playback',
  video: video,
  pageInfo: pageInfo,
  tabId: tab.id,
  stage: 'Waiting for playback...',
  progress: 10,
  message: 'Click play on the video, then reopen this popup'
});

// Handle GET_STATE message from popup
case 'GET_STATE':
  getState().then(state => sendResponse(state));
  return true;
```

**Popup (popup.js)**:
```javascript
// On init, check for existing state
async function init() {
  const existingState = await checkExistingState();
  if (existingState) {
    await restoreFromState(existingState);
  } else {
    await loadVideos();
  }
}

// Restore UI based on state
async function restoreFromState(state) {
  switch (state.status) {
    case 'waiting_for_playback':
      isProcessing = true;
      showProgress();
      updateProgress(state.stage, state.progress, state.message);
      break;
    case 'completed':
      showTranscript(state.transcript);
      break;
    case 'error':
      showError(state.error);
      break;
  }
}
```

### 5.2 How It Works Now (Updated with webRequest)

**The New Flow:**

1. User starts transcription
2. Normal discovery methods are tried (POST to /dl, etc.) - these fail due to Cloudflare
3. Check if webRequest has already captured a video URL from previous playback
4. If yes, use that URL immediately
5. If no, save state as `waiting_for_playback`
6. **webRequest listener runs in background** - passively captures any video URLs
7. Service worker polls every second for captured URLs (60 second timeout)
8. User clicks play → popup may close (this is OK)
9. webRequest captures the video URL when browser loads it
10. Polling finds the captured URL
11. Transcription proceeds with download, audio extraction, Deepgram
12. When user reopens popup, state is restored (progress, completed, or error)

**Why webRequest is Better Than Debugger:**

| Debugger Approach | webRequest Approach |
|-------------------|---------------------|
| Requires precise timing | Runs continuously in background |
| Attaches/detaches per session | Always active |
| 30 second timeout | 60 second polling with clear feedback |
| Complex event handling | Simple URL pattern matching |
| User sees debugger warning | No visible indication |

**webRequest Capture Code:**
```javascript
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (isVideoUrl(details.url)) {
      saveCapturedUrl(details.tabId, details.url);
    }
  },
  { urls: ['*://*.imcvideo.com/*', '*://*.cloudfront.net/*'] }
);
```

**Key Benefit**: If the user has EVER played a video on the current tab, we have the URL cached. No need to click play again.

### 5.3 Alternative Solutions (Not Implemented)

**Solution C: Dedicated Tab/Window**
```javascript
chrome.tabs.create({ url: chrome.runtime.getURL('progress/progress.html') });
```

**Solution D: webRequest API**
```javascript
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.url.includes('.mp4')) {
      capturedVideoUrls[tabId] = details.url;
    }
  },
  { urls: ['*://*.imcvideo.com/*'] }
);
```

**Solution F: Manual Cookie Injection**
```javascript
const cookies = await chrome.cookies.getAll({ domain: 'imcvideo.com' });
const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');
```

---

## 6. File Structure & Key Code Locations

```
vid_subtitle/
├── manifest.json                 # Extension config, permissions
├── background/
│   └── service_worker.js         # Main orchestration (lines 47-153: handleTranscription)
├── content/
│   └── content.js                # Iframe detection, page context fetches
├── lib/
│   ├── media-discovery.js        # All discovery strategies (lines 65-220: tryImcvideoApi)
│   ├── media-downloader.js       # Download logic for MP4/HLS
│   ├── hls-parser.js             # HLS playlist parsing
│   ├── deepgram.js               # Deepgram API integration
│   └── transcript-formatter.js   # Output formatting
├── popup/
│   ├── popup.html                # Main UI
│   ├── popup.js                  # UI logic, message handling
│   └── popup.css                 # Styling
├── options/
│   ├── options.html              # Settings page
│   ├── options.js                # Settings logic
│   └── options.css               # Styling
└── offscreen/
    ├── offscreen.html            # For ffmpeg.wasm (SharedArrayBuffer)
    └── offscreen.js              # Audio extraction
```

---

## 7. Current Discovery Flow

```
┌─────────────────────────────────────────────────────────────────┐
│                    DISCOVERY FLOW                                │
└─────────────────────────────────────────────────────────────────┘

1. Content Script detects iframes
   └── Sends video list to popup via chrome.runtime.sendMessage

2. User selects video in popup, clicks "Generate Transcript"
   └── Sends START_TRANSCRIPTION to service worker

3. Service Worker: handleTranscription()
   │
   ├── Try content script discovery (DISCOVER_MEDIA message)
   │   └── FAILS: CORS blocks cross-origin fetch
   │
   ├── Fallback to service worker discovery
   │   │
   │   ├── Strategy 1: Query string hint URL
   │   │   └── FAILS: 403 Forbidden
   │   │
   │   ├── Strategy 2: Pre-fetch embed + POST to /dl
   │   │   └── FAILS: "Embeds disabled2" (no Cloudflare cookies)
   │   │
   │   └── Strategy 3: Try direct API patterns
   │       └── FAILS: 404 Not Found
   │
   └── Fallback to Debugger capture
       │
       ├── Attach debugger to tab
       ├── Enable Network monitoring
       ├── Show "Click play on video"
       │
       └── User clicks play → POPUP RESETS → LOOP
```

---

## 8. The Core Challenge

**The fundamental problem is**:

imcvideo.com uses Cloudflare protection that requires:
1. JavaScript execution to pass the challenge
2. Cookies set by that JavaScript
3. Proper referer validation

**Extensions cannot**:
1. Execute arbitrary JavaScript from fetched pages
2. Access cookies set in iframe contexts from service workers
3. Make cross-origin requests from content scripts

**The only reliable way** to get the video URL is to capture it when it's actually requested by the browser during legitimate playback - but this conflicts with the "no playback" requirement.

---

## 9. Recommended Next Steps

1. **Fix the popup reset issue first** - Implement state persistence (Solution B: chrome.storage.session)

2. **Consider hybrid approach** - Accept that ONE click on play is needed, but capture the URL immediately before significant playback occurs

3. **Investigate webRequest interception** - May be able to capture URLs from previous playback sessions

4. **Consider server-side proxy** - A server that can handle Cloudflare challenges might work, but adds infrastructure complexity

5. **Contact imcvideo.com** - Some video hosts provide API access for authorized integrations

---

## 10. Environment & Testing

- **Browser**: Chrome (MV3 extension)
- **Test URL**: `https://imarketing.courses/courses/danny-postma-seo-blueprint/lessons/02-research/`
- **Video ID Example**: `aj1recpizsny`
- **Embed URL**: `https://imcvideo.com/e/aj1recpizsny`

---

## 11. Console Log Reference

When testing, look for these key log messages:

```
// Success indicators
"SUCCESS! Found video at: ..."
"Found media URL from /dl: ..."
"[Debugger] Captured potential video URL: ..."

// Failure indicators
"/dl returned Embeds disabled"
"All discovery strategies failed"
"CORS policy" errors
"Transcription error: Could not discover..."

// State tracking
"Content script discovery result: ..."
"Trying service worker discovery as fallback..."
"Parent page URL: ..."
"POST body: ..."
"/dl response status: ..."
```

---

## 12. Current Implementation Status

### What's Working:
- Content script detects video iframes correctly
- Popup displays video list and selection
- State persistence across popup close/reopen
- webRequest captures video URLs when user plays video
- Polling mechanism to wait for captured URLs
- Deepgram integration with Nova-3 and language options

### Current Flow:
1. **First attempt**: Normal discovery (fails due to Cloudflare)
2. **Second attempt**: Check webRequest cache (works if video was played before)
3. **Third attempt**: Wait for user to click play (webRequest captures URL)
4. **Then**: Download → Extract audio → Transcribe → Show result

### Remaining Challenges:
1. **No true "no playback" solution** for Cloudflare-protected sites
2. **User must click play at least once** to capture the video URL
3. **URL cache is per-tab** - new tab requires new capture
4. **HLS content is encrypted** - uses AES-128 encryption (encryption.key)

### URL Filtering Fix (Latest):
The webRequest was capturing too many URLs including:
- Embed pages (`/e/{id}`) - NOT video
- API calls (`/dl`, `/api/`) - NOT video
- Image thumbnails (`.jpg`) - NOT video
- HLS segments (`seg-X.ts`) - Can't use alone, need playlist
- Encryption keys - NOT video

**Solution**: Added `isVideoUrl()` filter and `getBestVideoUrl()` prioritizer:
```javascript
function isVideoUrl(url) {
  // Exclude non-video URLs
  if (url.includes('/e/')) return false;
  if (url.includes('/dl')) return false;
  if (url.includes('.ts') && url.includes('seg-')) return false; // segments

  // Include actual video URLs
  return url.includes('.mp4') || url.includes('.m3u8') || url.includes('.mpd');
}

function getBestVideoUrl(urls) {
  // Priority 1: master.m3u8 (HLS master playlist)
  const master = urls.find(u => u.includes('master.m3u8'));
  if (master) return master;

  // Priority 2: Any .m3u8
  // Priority 3: .mp4
  // etc.
}
```

Now the extension will correctly select `master.m3u8` instead of segment files.

### AES-128 HLS Decryption (Latest Fix):
The HLS content uses AES-128 encryption. Previously, segments were downloaded but contained encrypted garbage.

**Solution**: Added AES-128 decryption using Web Crypto API:
```javascript
// Fetch encryption key
const keyResponse = await fetch(playlist.encryption.uri);
const keyData = await keyResponse.arrayBuffer();
const cryptoKey = await crypto.subtle.importKey('raw', keyData, 'AES-CBC', false, ['decrypt']);

// Decrypt each segment
for (const segment of segments) {
  const iv = /* segment sequence number or explicit IV */;
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, encryptedData);
}
```

The encryption key URL is captured by webRequest (e.g., `encryption.key?t=...`), fetched, and used to decrypt all segments.

### 403 Forbidden Error Handling:
HLS URLs have time-limited tokens and may require specific session cookies. If 403 occurs:
1. Cached URLs are cleared automatically
2. User is prompted to play the video again
3. Fresh URLs are captured with valid tokens
4. Transcription retried with new URLs

**Key insight**: The HLS URLs contain authentication parameters:
```
master.m3u8?t={token}&s={start_timestamp}&e={expiration_seconds}&v={version}
```
These tokens are generated when the browser plays the video and may not work from the service worker context if cookies differ.

### Testing Checklist:
- [ ] Reload extension after changes
- [ ] Open service worker console (chrome://extensions → Inspect views)
- [ ] Navigate to course page
- [ ] Watch for "[WebRequest] Video capture listener initialized"
- [ ] Click play on a video - watch for "[WebRequest] Captured video URL"
- [ ] Open popup, select video, click Generate Transcript
- [ ] Should see "Using previously captured URL" in console

---

*Document created: January 2025*
*Last updated: Added webRequest capture approach and state persistence fix*
