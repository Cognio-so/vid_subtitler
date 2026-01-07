// Service Worker - Orchestrates media discovery, download, and transcription

import { discoverMediaUrl } from '../lib/media-discovery.js';
import { downloadMedia } from '../lib/media-downloader.js';
import { transcribeAudio } from '../lib/deepgram.js';
import { formatTranscript, formatAsSrt, formatAsTxt } from '../lib/transcript-formatter.js';

let currentOperation = null;
let offscreenDocumentReady = false;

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
  }

  return true;
});

async function handleTranscription(video, pageInfo) {
  currentOperation = { cancelled: false };

  try {
    // Stage 1: Discover media URL
    sendProgress('Discovering media...', 5, 'Analyzing video embed...');

    const mediaInfo = await discoverMediaUrl(video);

    if (currentOperation.cancelled) return;

    if (!mediaInfo || !mediaInfo.url) {
      throw new Error('Could not discover a downloadable media source without playback on this site.');
    }

    if (mediaInfo.isDrm) {
      throw new Error('This video appears DRM-protected or not directly downloadable; cannot generate transcript without playback.');
    }

    sendProgress('Discovering media...', 15, `Found: ${mediaInfo.type}`);

    // Stage 2: Download media
    sendProgress('Downloading media...', 20, 'Starting download...');

    const mediaBlob = await downloadMedia(mediaInfo, (progress) => {
      if (currentOperation.cancelled) return;
      const overallProgress = 20 + (progress * 0.4); // 20-60%
      sendProgress('Downloading media...', overallProgress, `${Math.round(progress * 100)}% downloaded`);
    });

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
      model: deepgramModel || 'nova-2',
      diarize: deepgramDiarize || false,
      language: deepgramLanguage || 'en'
    });

    if (currentOperation.cancelled) return;

    sendProgress('Formatting...', 95, 'Creating transcript...');

    // Stage 5: Format transcript
    const formattedTranscript = formatTranscript(transcriptionResult, video, pageInfo);

    sendProgress('Done!', 100, 'Transcript ready');

    // Send completion
    chrome.runtime.sendMessage({
      type: 'TRANSCRIPTION_COMPLETE',
      transcript: formattedTranscript,
      video: video
    });

  } catch (error) {
    console.error('Transcription error:', error);
    chrome.runtime.sendMessage({
      type: 'TRANSCRIPTION_ERROR',
      error: error.message
    });
  } finally {
    currentOperation = null;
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

function cancelCurrentOperation() {
  if (currentOperation) {
    currentOperation.cancelled = true;
  }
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
