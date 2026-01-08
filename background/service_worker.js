// Service Worker - Orchestrates media discovery, download, and transcription

import { discoverMediaUrl, captureVideoUrlViaDebugger } from '../lib/media-discovery.js';
import { downloadMedia } from '../lib/media-downloader.js';
import { transcribeAudio } from '../lib/deepgram.js';
import { formatTranscript, formatAsSrt, formatAsTxt } from '../lib/transcript-formatter.js';

let currentOperation = null;
let offscreenDocumentReady = false;

// Captured video URLs from webRequest (tab ID -> array of URLs)
const capturedVideoUrls = new Map();
const capturedSegmentUrls = new Map(); // tabId -> array of .ts URLs (recent)

// Persistent state for surviving popup close/reopen
async function saveState(state) {
  await chrome.storage.session.set({ transcriptionState: state });
}

async function getState() {
  const { transcriptionState } = await chrome.storage.session.get('transcriptionState');
  return transcriptionState || null;
}

async function clearState() {
  await chrome.storage.session.remove('transcriptionState');
}

// ============ WEBREQUEST VIDEO CAPTURE ============
// Passively captures video URLs from imcvideo.com domains
// This runs continuously in the background

function isVideoUrl(url) {
  const lower = url.toLowerCase();

  // Quick check - must contain video-related patterns
  const hasVideoPattern = lower.includes('.mp4') ||
                          lower.includes('.m3u8') ||
                          lower.includes('.webm') ||
                          lower.includes('.m4v') ||
                          lower.includes('.mpd') ||
                          lower.includes('/master.m3u8') ||
                          lower.includes('/playlist.m3u8') ||
                          lower.includes('/manifest') ||
                          lower.includes('video/') ||
                          lower.includes('/hls/') ||
                          lower.includes('/stream/');

  if (!hasVideoPattern) return false;

  // Exclude non-video URLs that might match patterns
  if (lower.includes('/e/') && !lower.includes('.m3u8')) return false; // embed pages
  if (lower.includes('/dl') && !lower.includes('.m3u8') && !lower.includes('.mp4')) return false; // API endpoints
  if (lower.includes('.jpg') || lower.includes('.png') || lower.includes('.gif')) return false; // images
  if (lower.includes('.srt') || lower.includes('.vtt')) return false; // subtitles
  if (lower.includes('challenge-platform')) return false; // Cloudflare
  if (lower.includes('encryption.key') || lower.includes('.key')) return false; // encryption keys
  // We no longer exclude .ts; we capture them separately for fallback

  return true;
}

// Get the best video URL from captured URLs (prioritize master playlist)
function getBestVideoUrl(urls, exclude = []) {
  if (!urls || urls.length === 0) return null;
  const filtered = urls.filter(u => !exclude.includes(u));
  if (filtered.length === 0) return null;

  // Priority 1: master.m3u8 (HLS master playlist)
  const masterPlaylist = filtered.find(url => url.toLowerCase().includes('master.m3u8'));
  if (masterPlaylist) return masterPlaylist;

  // Priority 2: Any .m3u8 file (could be variant playlist)
  const anyM3u8 = filtered.find(url => url.toLowerCase().includes('.m3u8'));
  if (anyM3u8) return anyM3u8;

  // Priority 3: Direct .mp4 file
  const mp4 = filtered.find(url => url.toLowerCase().includes('.mp4'));
  if (mp4) return mp4;

  // Priority 4: .webm file
  const webm = filtered.find(url => url.toLowerCase().includes('.webm'));
  if (webm) return webm;

  // Priority 5: .mpd (DASH)
  const mpd = filtered.find(url => url.toLowerCase().includes('.mpd'));
  if (mpd) return mpd;

  // Fallback: last URL that looks like video
  return filtered[filtered.length - 1];
}

// Track if webRequest is set up (persists across service worker restarts via flag check)
let webRequestInitialized = false;
let debuggerAttachedTabs = new Set();
const debuggerRequestMap = new Map(); // tabId -> { requestId -> url }
const capturedPlaylistBodies = new Map(); // tabId -> array of { url, body }

function setupWebRequestCapture() {
  // Check if listener already added (avoid duplicates)
  if (webRequestInitialized) {
    console.log('[WebRequest] Listener already initialized, skipping');
    return;
  }

  console.log('[WebRequest] Setting up video capture listener...');

  // Listen for requests to ALL URLs - we'll filter in the callback
  // This is more reliable than trying to match specific patterns
  try {
    chrome.webRequest.onBeforeRequest.addListener(
      handleWebRequest,
      {
        urls: ['<all_urls>']
      }
    );

    webRequestInitialized = true;
    console.log('[WebRequest] ✓ Video capture listener initialized with <all_urls>');
  } catch (error) {
    console.error('[WebRequest] Failed to set up listener:', error);
  }
}

function handleWebRequest(details) {
  // Skip if not a real tab
  if (details.tabId < 0) return;

  const url = details.url;
  const lower = url.toLowerCase();

  // Debug: log any imcvideo or cloudfront requests
  if (lower.includes('imcvideo') || lower.includes('cloudfront')) {
    console.log('[WebRequest] imcvideo/cloudfront request:', url.substring(0, 120));
  }

  // Capture HLS segments for fallback derivation
  if (lower.endsWith('.ts')) {
    saveCapturedSegment(details.tabId, url);
  }

  // Quick check for video-related URLs (playlists, mp4, etc.)
  if (isVideoUrl(url)) {
    console.log('[WebRequest] ✓ VIDEO URL CAPTURED:', url.substring(0, 150));

    // Store by tab ID
    if (!capturedVideoUrls.has(details.tabId)) {
      capturedVideoUrls.set(details.tabId, []);
    }

    // Avoid duplicates
    const urls = capturedVideoUrls.get(details.tabId);
    if (!urls.includes(url)) {
      urls.push(url);
      console.log('[WebRequest] Stored URL for tab', details.tabId, '- Total:', urls.length);

      // Also save to session storage for persistence
      saveCapturedUrl(details.tabId, url);

      // Notify any waiting operations
      chrome.runtime.sendMessage({
        type: 'VIDEO_URL_CAPTURED',
        tabId: details.tabId,
        url: url
      }).catch(() => {}); // Ignore if no listener
    }
  }
}

// Removed header rewrite path: webRequestBlocking not available for unpacked extensions

// Re-initialize on service worker startup
chrome.runtime.onStartup.addListener(() => {
  console.log('[ServiceWorker] onStartup - reinitializing...');
  setupWebRequestCapture();
});

// Also on install
chrome.runtime.onInstalled.addListener(() => {
  console.log('[ServiceWorker] onInstalled - initializing...');
  setupWebRequestCapture();
});

// Keep-alive alarm to prevent service worker from going inactive during operations
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'keep-alive') {
    console.log('[ServiceWorker] Keep-alive alarm fired');
    // Just the act of receiving this alarm keeps the service worker alive
  }
});

async function startKeepAliveAlarm() {
  // Clear any existing alarm first
  await chrome.alarms.clear('keep-alive');
  // Create alarm that fires every 25 seconds (service worker has 30s timeout)
  chrome.alarms.create('keep-alive', { periodInMinutes: 0.4 });
  console.log('[ServiceWorker] Keep-alive alarm started');
}

async function stopKeepAliveAlarm() {
  await chrome.alarms.clear('keep-alive');
  console.log('[ServiceWorker] Keep-alive alarm stopped');
}

async function saveCapturedUrl(tabId, url) {
  const key = `captured_urls_${tabId}`;
  const { [key]: existing } = await chrome.storage.session.get(key);
  const urls = existing || [];
  if (!urls.includes(url)) {
    urls.push(url);
    await chrome.storage.session.set({ [key]: urls });
  }
}

async function getCapturedUrls(tabId) {
  // Check memory first
  if (capturedVideoUrls.has(tabId)) {
    return capturedVideoUrls.get(tabId);
  }

  // Fall back to session storage
  const key = `captured_urls_${tabId}`;
  const { [key]: urls } = await chrome.storage.session.get(key);
  return urls || [];
}

async function clearCapturedUrls(tabId) {
  capturedVideoUrls.delete(tabId);
  const key = `captured_urls_${tabId}`;
  await chrome.storage.session.remove(key);
}

async function removeCapturedUrl(tabId, url) {
  const urls = await getCapturedUrls(tabId);
  const filtered = urls.filter(u => u !== url);
  capturedVideoUrls.set(tabId, filtered);
  const key = `captured_urls_${tabId}`;
  await chrome.storage.session.set({ [key]: filtered });
}

async function saveCapturedSegment(tabId, url) {
  if (!capturedSegmentUrls.has(tabId)) capturedSegmentUrls.set(tabId, []);
  const arr = capturedSegmentUrls.get(tabId);
  if (!arr.includes(url)) {
    arr.push(url);
    // Keep only recent 50
    if (arr.length > 50) arr.splice(0, arr.length - 50);
  }
  const key = `captured_segments_${tabId}`;
  await chrome.storage.session.set({ [key]: capturedSegmentUrls.get(tabId) });
}

async function getRecentSegmentUrl(tabId) {
  if (capturedSegmentUrls.has(tabId)) {
    const arr = capturedSegmentUrls.get(tabId);
    if (arr.length > 0) return arr[arr.length - 1];
  }
  const key = `captured_segments_${tabId}`;
  const { [key]: arr } = await chrome.storage.session.get(key);
  if (arr && arr.length > 0) return arr[arr.length - 1];
  return null;
}

function deriveHlsCandidatesFromSegment(segmentUrl) {
  try {
    const u = new URL(segmentUrl);
    const base = u.origin + u.pathname.substring(0, u.pathname.lastIndexOf('/') + 1);
    const qs = u.search; // keep tokens
    const names = ['index.m3u8', 'prog_index.m3u8', 'playlist.m3u8', 'master.m3u8', 'chunklist.m3u8'];
    return names.map(n => base + n + qs);
  } catch (e) {
    return [];
  }
}

// Initialize webRequest capture on service worker start
setupWebRequestCapture();

// Poll for captured URLs with timeout
// Also attach Debugger in parallel to improve capture reliability
async function waitForCapturedUrl(tabId, video, timeoutMs = 60000, excludeUrls = []) {
  const startTime = Date.now();
  const pollInterval = 1000; // Check every second

  console.log(`[Polling] Waiting for video URL capture (timeout: ${timeoutMs}ms)...`);

  // Start debugger capture in parallel (best-effort)
  let debuggerResult = null;
  let debuggerError = null;
  try {
    // Fire and forget; we'll read the result via closure variables
    captureVideoUrlViaDebugger(tabId, video)
      .then((res) => { debuggerResult = res; })
      .catch((err) => { debuggerError = err; });
  } catch (e) {
    console.warn('[Polling] Failed to start debugger capture:', e);
  }

  while (Date.now() - startTime < timeoutMs) {
    // Check if operation was cancelled
    if (currentOperation?.cancelled) {
      console.log('[Polling] Operation cancelled');
      return null;
    }

    // If debugger captured first, use it immediately
    if (debuggerResult && debuggerResult.url && !excludeUrls.includes(debuggerResult.url)) {
      console.log('[Polling] Debugger captured URL:', debuggerResult.url);
      return debuggerResult;
    }

    // Check for captured URLs
    const capturedUrls = await getCapturedUrls(tabId);

    if (capturedUrls.length > 0) {
      const url = getBestVideoUrl(capturedUrls, excludeUrls);
      if (url) {
        console.log('[Polling] Found captured URL:', url);
        console.log('[Polling] All captured URLs:', capturedUrls);
        return {
          url: url,
          type: getMediaTypeFromUrl(url),
          isDrm: false
        };
      }
    }

    // Fallback: if no playlist yet, try deriving from recent segments
    const recentSeg = await getRecentSegmentUrl(tabId);
    if (recentSeg) {
      const candidates = deriveHlsCandidatesFromSegment(recentSeg).filter(c => !excludeUrls.includes(c));
      if (candidates.length > 0) {
        console.log('[Polling] Using derived playlist candidates from segment:', candidates);
        return {
          url: candidates[0],
          candidates,
          type: 'hls',
          isDrm: false
        };
      }
    }

    // Update progress to show we're waiting
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    sendProgress('Waiting for playback...', 10, `If already playing: pause then play or seek (+${elapsed}s)`);

    // Wait before next poll
    await new Promise(resolve => setTimeout(resolve, pollInterval));
  }

  console.log('[Polling] Timeout reached, no URL captured');
  return null;
}

function getMediaTypeFromUrl(url) {
  const lower = url.toLowerCase();
  if (lower.includes('.m3u8')) return 'hls';
  if (lower.includes('.mpd')) return 'dash';
  if (lower.includes('.mp4') || lower.includes('.m4v')) return 'mp4';
  if (lower.includes('.webm')) return 'webm';
  if (lower.includes('.mp3')) return 'mp3';
  if (lower.includes('.m4a')) return 'm4a';
  return 'unknown';
}

// ===== CDP HELPERS: Fetch via iframe context =====
async function ensureDebugger(tabId) {
  if (debuggerAttachedTabs.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    // Already attached or failed; proceed
  }
  await chrome.debugger.sendCommand({ tabId }, 'Page.enable');
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');
  await chrome.debugger.sendCommand({ tabId }, 'Network.enable');
  debuggerAttachedTabs.add(tabId);
}

async function getFrameIdForUrl(tabId, targetUrl) {
  try {
    await ensureDebugger(tabId);
    const { frameTree } = await chrome.debugger.sendCommand({ tabId }, 'Page.getFrameTree');
    const targetOrigin = new URL(targetUrl).origin;

    const stack = [frameTree];
    while (stack.length) {
      const node = stack.pop();
      if (node.frame?.url?.startsWith(targetOrigin)) {
        return node.frame.id;
      }
      (node.childFrames || []).forEach(ch => stack.push(ch));
    }
  } catch (e) {
    console.warn('getFrameIdForUrl failed:', e.message);
  }
  return null;
}

async function getExecutionContextForFrame(tabId, frameId) {
  try {
    const { executionContextId } = await chrome.debugger.sendCommand({ tabId }, 'Page.createIsolatedWorld', {
      frameId,
      worldName: 'imc_fetch_world',
      grantUniveralAccess: true
    });
    return executionContextId;
  } catch (e) {
    console.warn('createIsolatedWorld failed:', e.message);
    return null;
  }
}

async function fetchTextViaFrame(tabId, frameId, url) {
  await ensureDebugger(tabId);
  const contextId = await getExecutionContextForFrame(tabId, frameId);
  if (!contextId) throw new Error('No execution context for frame');

  const expression = `
    (async () => {
      const res = await fetch(${JSON.stringify(url)}, { credentials: 'include' });
      const text = await res.text();
      return text;
    })();
  `;

  const result = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression,
    contextId,
    returnByValue: true,
    awaitPromise: true
  });

  if (result?.exceptionDetails) {
    throw new Error('Frame fetch exception');
  }
  return result.result?.value || '';
}

// Start persistent playlist capture via CDP Network API
async function startNetworkPlaylistCapture(tabId) {
  await ensureDebugger(tabId);

  if (!debuggerRequestMap.has(tabId)) {
    debuggerRequestMap.set(tabId, new Map());
  }

  const onEvent = async (source, method, params) => {
    if (source.tabId !== tabId) return;

    try {
      if (method === 'Network.requestWillBeSent') {
        if (!params.request || !params.request.url) return;
        const url = params.request.url;
        const lower = url.toLowerCase();
        if (lower.includes('.m3u8')) {
          debuggerRequestMap.get(tabId).set(params.requestId, url);
        }
      } else if (method === 'Network.loadingFinished') {
        const reqToUrl = debuggerRequestMap.get(tabId);
        if (!reqToUrl) return;
        const url = reqToUrl.get(params.requestId);
        if (url && url.toLowerCase().includes('.m3u8')) {
          try {
            const bodyRes = await chrome.debugger.sendCommand({ tabId }, 'Network.getResponseBody', {
              requestId: params.requestId
            });
            const body = bodyRes.base64Encoded ? atob(bodyRes.body) : bodyRes.body;
            if (!capturedPlaylistBodies.has(tabId)) capturedPlaylistBodies.set(tabId, []);
            capturedPlaylistBodies.get(tabId).push({ url, body });
            // Keep last 5
            const arr = capturedPlaylistBodies.get(tabId);
            if (arr.length > 5) arr.splice(0, arr.length - 5);
            console.log('[CDP] Captured playlist body for', url);
          } catch (e) {
            // ignore
          }
        }
      }
    } catch (e) {
      // ignore
    }
  };

  // Attach listener once per tab
  if (!startNetworkPlaylistCapture._listeners) startNetworkPlaylistCapture._listeners = new Map();
  if (!startNetworkPlaylistCapture._listeners.has(tabId)) {
    chrome.debugger.onEvent.addListener(onEvent);
    startNetworkPlaylistCapture._listeners.set(tabId, onEvent);
  }
}

function getLatestCapturedPlaylist(tabId, excludeUrls = []) {
  const arr = capturedPlaylistBodies.get(tabId) || [];
  for (let i = arr.length - 1; i >= 0; i--) {
    const item = arr[i];
    if (!excludeUrls.includes(item.url)) return item; 
  }
  return null;
}

// Handle messages from popup and content scripts
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.type) {
    case 'VIDEOS_DETECTED':
      // Store detected videos for the tab
      if (sender.tab) {
        chrome.storage.session.set({
          [`videos_${sender.tab.id}`]: message.videos
        });
      }
      break;

    case 'START_TRANSCRIPTION':
      handleTranscription(message.video, message.pageInfo);
      break;

    case 'CANCEL_TRANSCRIPTION':
      cancelCurrentOperation();
      clearState();
      break;

    case 'DOWNLOAD_TRANSCRIPT':
      handleDownload(message.format, message.transcript, message.video, message.pageInfo);
      break;

    case 'OFFSCREEN_READY':
      offscreenDocumentReady = true;
      break;

    case 'AUDIO_EXTRACTED':
      // Audio extraction complete from offscreen document
      break;

    case 'GET_STATE':
      // Return current transcription state to popup
      getState().then(state => sendResponse(state));
      return true; // Keep channel open for async response

    case 'CLEAR_STATE':
      clearState();
      break;

    case 'GET_CAPTURED_URLS':
      // Return captured URLs for a tab
      getCapturedUrls(message.tabId).then(urls => sendResponse(urls));
      return true;

    case 'CLEAR_CAPTURED_URLS':
      // Clear captured URLs for a tab
      clearCapturedUrls(message.tabId);
      break;

    case 'CHECK_WEBREQUEST_STATUS':
      // Return whether webRequest listener is active
      sendResponse({
        initialized: webRequestInitialized,
        capturedUrlsCount: Array.from(capturedVideoUrls.values()).flat().length
      });
      return true;

    case 'PING':
      // Keep service worker alive
      sendResponse({ alive: true, timestamp: Date.now() });
      return true;
  }

  return true;
});

async function handleTranscription(video, pageInfo) {
  currentOperation = { cancelled: false };

  // Save initial state
  await saveState({
    status: 'discovering',
    video: video,
    pageInfo: pageInfo,
    stage: 'Discovering media...',
    progress: 5,
    message: 'Analyzing video embed...'
  });

  try {
    // Stage 1: Discover media URL via content script (has proper page context)
    sendProgress('Discovering media...', 5, 'Analyzing video embed...');

    // Get the active tab to send message to content script
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) {
      throw new Error('No active tab found');
    }

    // Try discovery via content script first (has proper cookies/referer)
    let mediaInfo = null;
    try {
      mediaInfo = await chrome.tabs.sendMessage(tab.id, {
        type: 'DISCOVER_MEDIA',
        video: video
      });
      console.log('Content script discovery result:', mediaInfo);
    } catch (e) {
      console.log('Content script discovery failed:', e.message);
    }

    // Fallback to service worker discovery if content script fails
    if (!mediaInfo || mediaInfo.error || !mediaInfo.url) {
      console.log('Trying service worker discovery as fallback...');
      // Pass pageInfo to help with referer
      mediaInfo = await discoverMediaUrl(video, pageInfo);
    }

    if (currentOperation.cancelled) return;

    // If discovery failed, try webRequest captured URLs first
    if (!mediaInfo || mediaInfo.error || !mediaInfo.url) {
      console.log('Normal discovery failed, checking webRequest captured URLs...');

      // Check if we've already captured a video URL from this tab
      const capturedUrls = await getCapturedUrls(tab.id);
      console.log('Previously captured URLs for tab:', capturedUrls);

      if (capturedUrls.length > 0) {
        // Use the best captured URL (prioritize master.m3u8)
        const capturedUrl = getBestVideoUrl(capturedUrls);
        if (capturedUrl) {
          console.log('Using previously captured URL:', capturedUrl);
          console.log('All captured URLs:', capturedUrls);
          mediaInfo = {
            url: capturedUrl,
            type: getMediaTypeFromUrl(capturedUrl),
            isDrm: false
          };
        }
      }
    }

    // If still no URL, ask user to click play and wait for webRequest to capture
    if (!mediaInfo || mediaInfo.error || !mediaInfo.url) {
      console.log('No captured URLs, waiting for user to click play...');

      // Start keep-alive alarm to keep service worker active
      await startKeepAliveAlarm();

      // Start persistent playlist capture via CDP so we can read playlist bodies from the page
      try {
        await startNetworkPlaylistCapture(tab.id);
      } catch (e) {
        console.warn('Failed to start CDP playlist capture:', e);
      }

      // Save state - this persists across popup close
      await saveState({
        status: 'waiting_for_playback',
        video: video,
        pageInfo: pageInfo,
        tabId: tab.id,
        stage: 'Waiting for playback...',
        progress: 10,
        message: 'Click PLAY (or pause+play/seek), then reopen this popup'
      });

      sendProgress('Waiting for playback...', 10, 'Click PLAY (or pause+play/seek) on the video');

      // Poll for captured URLs or captured playlist bodies
      mediaInfo = await waitForCapturedUrl(tab.id, video, 60000); // 60 second timeout

      // If still none, try using latest captured playlist body directly
      if (!mediaInfo) {
        const latest = getLatestCapturedPlaylist(tab.id);
        if (latest) {
          console.log('[CDP] Using latest captured playlist body directly');
          mediaInfo = {
            url: latest.url,
            type: 'hls',
            preloadedPlaylistContent: latest.body,
            isDrm: false
          };
        }
      }

      // Stop keep-alive alarm
      await stopKeepAliveAlarm();

      if (mediaInfo) {
        console.log('Captured URL via polling:', mediaInfo);

        // Save captured URL to state
        await saveState({
          status: 'captured',
          video: video,
          pageInfo: pageInfo,
          mediaInfo: mediaInfo,
          stage: 'Media captured!',
          progress: 15,
          message: 'Proceeding with download...'
        });
      } else {
        await clearState();
        throw new Error('Timeout waiting for video. Please click play on the video and try again.');
      }
    }

    if (!mediaInfo || !mediaInfo.url) {
      await clearState();
      throw new Error('Could not discover a downloadable media source.');
    }

    if (mediaInfo.isDrm) {
      await clearState();
      throw new Error('This video appears DRM-protected or not directly downloadable; cannot generate transcript.');
    }

    sendProgress('Discovering media...', 15, `Found: ${mediaInfo.type}`);

    // Stage 2: Download media
    sendProgress('Downloading media...', 20, 'Starting download...');

    let mediaBlob;
    try {
      // Ensure frame fetcher is injected in all frames for this tab
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      let imcFrames = [];
      if (tab) {
        try {
          // Get all frames and filter imcvideo.com frames
          const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
          imcFrames = frames.filter(f => {
            try { return f.url && new URL(f.url).hostname.includes('imcvideo.com'); } catch (_) { return false; }
          }).map(f => f.frameId);
        } catch (e) {
          console.warn('getAllFrames failed:', e.message);
        }
        if (imcFrames.length > 0) {
          try {
            await chrome.scripting.executeScript({
              target: { tabId: tab.id, frameIds: imcFrames },
              files: ['content/frame_fetch.js']
            });
            console.log('[FrameFetch] Injected into frames:', imcFrames);
          } catch (e) {
            console.warn('Failed to inject frame_fetch.js:', e.message);
          }
        } else {
          console.warn('[FrameFetch] No imcvideo frames found for injection');
        }
      }

      // For HLS, attempt to fetch playlists/segments via iframe fetch to bypass 403
      let frameFetchText = null;
      let frameFetchArrayBuffer = null;
      let derivedCandidates = undefined;
      if (mediaInfo.type === 'hls') {
        // Build helpers that broadcast a request to content/frame_fetch.js and await first good response
        const makeRequestId = () => 'req_' + Math.random().toString(36).slice(2);
        frameFetchText = (url) => new Promise((resolve, reject) => {
          const requestId = makeRequestId();
          let done = false;
          const timeout = setTimeout(() => {
            if (done) return;
            done = true;
            chrome.runtime.onMessage.removeListener(listener);
            reject(new Error('FRAME_FETCH_TEXT timeout'));
          }, 8000);
          const listener = (msg) => {
            if (msg && msg.type === 'FRAME_FETCH_TEXT_RESULT' && msg.requestId === requestId) {
              if (done) return;
              done = true;
              clearTimeout(timeout);
              chrome.runtime.onMessage.removeListener(listener);
              if (msg.ok) resolve(msg.text);
              else reject(new Error('FRAME_FETCH_TEXT failed: ' + (msg.status || msg.error)));
            }
          };
          chrome.runtime.onMessage.addListener(listener);
          // Send to each imcvideo frame explicitly
          if (imcFrames.length === 0) {
            reject(new Error('No imcvideo frames for FRAME_FETCH_TEXT'));
            return;
          }
          for (const frameId of imcFrames) {
            chrome.tabs.sendMessage(tab.id, { type: 'FRAME_FETCH_TEXT', url, requestId }, { frameId }).catch(() => {});
          }
        });

        frameFetchArrayBuffer = (url) => new Promise((resolve, reject) => {
          const requestId = makeRequestId();
          let done = false;
          const timeout = setTimeout(() => {
            if (done) return;
            done = true;
            chrome.runtime.onMessage.removeListener(listener);
            reject(new Error('FRAME_FETCH_ARRAYBUFFER timeout'));
          }, 12000);
          const listener = (msg) => {
            if (msg && msg.type === 'FRAME_FETCH_ARRAYBUFFER_RESULT' && msg.requestId === requestId) {
              if (done) return;
              done = true;
              clearTimeout(timeout);
              chrome.runtime.onMessage.removeListener(listener);
              if (msg.ok && Array.isArray(msg.data)) resolve(new Uint8Array(msg.data).buffer);
              else reject(new Error('FRAME_FETCH_ARRAYBUFFER failed: ' + (msg.status || msg.error)));
            }
          };
          chrome.runtime.onMessage.addListener(listener);
          if (imcFrames.length === 0) {
            reject(new Error('No imcvideo frames for FRAME_FETCH_ARRAYBUFFER'));
            return;
          }
          for (const frameId of imcFrames) {
            chrome.tabs.sendMessage(tab.id, { type: 'FRAME_FETCH_ARRAYBUFFER', url, requestId }, { frameId }).catch(() => {});
          }
        });

        if (Array.isArray(mediaInfo.candidates)) {
          derivedCandidates = mediaInfo.candidates;
        }
      }

      mediaBlob = await downloadMedia(mediaInfo, (progress) => {
        if (currentOperation.cancelled) return;
        const overallProgress = 20 + (progress * 0.4); // 20-60%
        sendProgress('Downloading media...', overallProgress, `${Math.round(progress * 100)}% downloaded`);
      }, { referer: pageInfo?.url || video?.src, frameFetchText, frameFetchArrayBuffer, candidatePlaylists: derivedCandidates });
    } catch (downloadError) {
      // If download failed with 403/expired, attempt automatic re-capture once
      const isExpired = /403|forbidden|expired|token/i.test(downloadError.message || '');
      if (isExpired) {
        console.log('Download failed with 403/expired, attempting automatic re-capture...');
        // Remove only the tried URL to avoid reusing it; keep others so live playlist refreshes can be caught
        if (mediaInfo?.url) {
          await removeCapturedUrl(tab.id, mediaInfo.url);
        }

        // Save waiting state and keep service worker alive
        await startKeepAliveAlarm();
        await saveState({
          status: 'waiting_for_playback',
          video: video,
          pageInfo: pageInfo,
          tabId: tab.id,
          stage: 'Waiting for playback...',
          progress: 15,
          message: 'Video URL expired. Click PLAY again to refresh link.'
        });
        sendProgress('Waiting for playback...', 15, 'If already playing: pause+play or seek to trigger refresh');

        // Wait for a fresh capture
        const exclude = mediaInfo?.url ? [mediaInfo.url] : [];
        const freshMedia = await waitForCapturedUrl(tab.id, video, 60000, exclude);
        await stopKeepAliveAlarm();

        if (!freshMedia) {
          await clearState();
          throw new Error('Video URL expired. Please click play on the video again, then retry transcription.');
        }

        // Try download again with fresh link
        sendProgress('Downloading media...', 20, 'Retrying with fresh link...');
        // Prepare frame fetch again for retry
        let retryFrameFetch = null;
        let retryCandidates = undefined;
        try {
          const frameId2 = await getFrameIdForUrl(tab.id, video.src);
          if (frameId2) retryFrameFetch = async (url) => await fetchTextViaFrame(tab.id, frameId2, url);
          if (Array.isArray(freshMedia.candidates)) retryCandidates = freshMedia.candidates;
        } catch (e) {}

        mediaBlob = await downloadMedia(freshMedia, (progress) => {
          if (currentOperation?.cancelled) return;
          const overall = 20 + (progress * 0.4);
          sendProgress('Downloading media...', overall, `${Math.round(progress * 100)}% downloaded`);
        }, { referer: pageInfo?.url || video?.src, frameFetchText: retryFrameFetch, candidatePlaylists: retryCandidates });
      } else {
        throw downloadError;
      }
    }

    if (currentOperation.cancelled) return;

    // Stage 3: Extract audio (via offscreen document)
    sendProgress('Extracting audio...', 65, 'Processing video...');

    const audioBlob = await extractAudioViaOffscreen(mediaBlob);

    if (currentOperation.cancelled) return;

    sendProgress('Extracting audio...', 75, 'Audio extracted');

    // Stage 4: Transcribe with Deepgram
    sendProgress('Transcribing...', 80, 'Sending to Deepgram...');

    const { deepgramApiKey, deepgramModel, deepgramDiarize, deepgramLanguage } =
      await chrome.storage.sync.get(['deepgramApiKey', 'deepgramModel', 'deepgramDiarize', 'deepgramLanguage']);

    if (!deepgramApiKey) {
      throw new Error('Deepgram API key not configured. Please go to Settings.');
    }

    const transcriptionResult = await transcribeAudio(audioBlob, {
      apiKey: deepgramApiKey,
      model: deepgramModel || 'nova-3',
      diarize: deepgramDiarize || false,
      language: deepgramLanguage || 'en',
      detectLanguage: deepgramLanguage === 'auto'
    });

    if (currentOperation.cancelled) return;

    sendProgress('Formatting...', 95, 'Creating transcript...');

    // Stage 5: Format transcript
    const formattedTranscript = formatTranscript(transcriptionResult, video, pageInfo);

    sendProgress('Done!', 100, 'Transcript ready');

    // Clear state on success
    await clearState();

    // Save completed transcript to state so popup can retrieve it
    await saveState({
      status: 'completed',
      video: video,
      transcript: formattedTranscript,
      stage: 'Done!',
      progress: 100,
      message: 'Transcript ready'
    });

    // Send completion
    chrome.runtime.sendMessage({
      type: 'TRANSCRIPTION_COMPLETE',
      transcript: formattedTranscript,
      video: video
    });

  } catch (error) {
    console.error('Transcription error:', error);

    // Save error state
    await saveState({
      status: 'error',
      video: video,
      error: error.message,
      stage: 'Error',
      progress: 0,
      message: error.message
    });

    chrome.runtime.sendMessage({
      type: 'TRANSCRIPTION_ERROR',
      error: error.message
    });
  } finally {
    currentOperation = null;
    // Ensure alarm is stopped
    await stopKeepAliveAlarm();
  }
}

function sendProgress(stage, progress, status) {
  chrome.runtime.sendMessage({
    type: 'PROGRESS_UPDATE',
    stage: stage,
    progress: progress,
    status: status
  });
}

async function cancelCurrentOperation() {
  if (currentOperation) {
    currentOperation.cancelled = true;
  }
  await stopKeepAliveAlarm();
}

async function ensureOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });

  if (existingContexts.length > 0) {
    return;
  }

  await chrome.offscreen.createDocument({
    url: 'offscreen/offscreen.html',
    reasons: ['AUDIO_PLAYBACK', 'WORKERS'],
    justification: 'Audio extraction using ffmpeg.wasm'
  });
}

async function extractAudioViaOffscreen(mediaBlob) {
  await ensureOffscreenDocument();

  return new Promise((resolve, reject) => {
    const messageHandler = (message) => {
      if (message.type === 'AUDIO_EXTRACTION_RESULT') {
        chrome.runtime.onMessage.removeListener(messageHandler);
        if (message.error) {
          reject(new Error(message.error));
        } else {
          // Convert array buffer back to blob using the correct mimeType
          const audioBlob = new Blob(
            [new Uint8Array(message.audioData)],
            { type: message.mimeType || 'audio/wav' }
          );
          resolve(audioBlob);
        }
      }
    };

    chrome.runtime.onMessage.addListener(messageHandler);

    // Convert blob to array buffer and send to offscreen
    mediaBlob.arrayBuffer().then(arrayBuffer => {
      chrome.runtime.sendMessage({
        type: 'EXTRACT_AUDIO',
        mediaData: Array.from(new Uint8Array(arrayBuffer)),
        mimeType: mediaBlob.type
      });
    }).catch(reject);
  });
}

async function handleDownload(format, transcriptContent, video, pageInfo) {
  let content = transcriptContent;
  let mimeType = 'text/markdown';
  let extension = 'md';

  if (format === 'txt') {
    content = formatAsTxt(transcriptContent);
    mimeType = 'text/plain';
    extension = 'txt';
  } else if (format === 'srt') {
    // Parse the markdown transcript back and convert to SRT
    // This is a simplified conversion
    content = formatAsSrt(transcriptContent);
    mimeType = 'text/srt';
    extension = 'srt';
  }

  // Sanitize filename
  const filename = sanitizeFilename(video.title || video.id) + '.' + extension;

  // Create data URL and download
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);

  try {
    await chrome.downloads.download({
      url: url,
      filename: filename,
      saveAs: true
    });
  } catch (error) {
    console.error('Download error:', error);
  }
}

function sanitizeFilename(name) {
  return name
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, '_')
    .substring(0, 100);
}
