// Popup script - handles UI and communication with service worker

const elements = {
  refreshBtn: document.getElementById('refreshBtn'),
  apiKeyWarning: document.getElementById('apiKeyWarning'),
  openSettings: document.getElementById('openSettings'),
  loading: document.getElementById('loading'),
  noVideos: document.getElementById('noVideos'),
  videoList: document.getElementById('videoList'),
  actions: document.getElementById('actions'),
  transcribeBtn: document.getElementById('transcribeBtn'),
  progress: document.getElementById('progress'),
  progressTitle: document.getElementById('progressTitle'),
  progressFill: document.getElementById('progressFill'),
  progressStatus: document.getElementById('progressStatus'),
  cancelBtn: document.getElementById('cancelBtn'),
  transcriptSection: document.getElementById('transcriptSection'),
  transcriptTitle: document.getElementById('transcriptTitle'),
  transcriptContent: document.getElementById('transcriptContent'),
  copyBtn: document.getElementById('copyBtn'),
  downloadMdBtn: document.getElementById('downloadMdBtn'),
  downloadTxtBtn: document.getElementById('downloadTxtBtn'),
  downloadSrtBtn: document.getElementById('downloadSrtBtn'),
  errorSection: document.getElementById('errorSection'),
  errorMessage: document.getElementById('errorMessage'),
  retryBtn: document.getElementById('retryBtn')
};

let currentVideos = [];
let selectedVideo = null;
let currentTranscript = null;
let pageInfo = null;
let isProcessing = false;
let keepAliveInterval = null;

// Initialize
async function init() {
  await checkApiKey();
  setupEventListeners();
  listenForProgress();

  // Verify webRequest is active
  await verifyWebRequestStatus();

  // Check for existing transcription state first
  const existingState = await checkExistingState();
  if (existingState) {
    // Restore UI based on state
    await restoreFromState(existingState);
  } else {
    // Normal flow - load videos
    await loadVideos();
  }
}

// Verify webRequest listener is active
async function verifyWebRequestStatus() {
  try {
    const status = await chrome.runtime.sendMessage({ type: 'CHECK_WEBREQUEST_STATUS' });
    console.log('[Popup] WebRequest status:', status);
    if (!status.initialized) {
      console.warn('[Popup] WebRequest not initialized!');
    }
  } catch (e) {
    console.error('[Popup] Failed to check webRequest status:', e);
  }
}

// Keep service worker alive while waiting for playback
function startKeepAlive() {
  if (keepAliveInterval) return;

  console.log('[Popup] Starting keep-alive pings');
  keepAliveInterval = setInterval(async () => {
    try {
      await chrome.runtime.sendMessage({ type: 'PING' });
    } catch (e) {
      console.log('[Popup] Keep-alive ping failed:', e);
    }
  }, 5000); // Ping every 5 seconds
}

function stopKeepAlive() {
  if (keepAliveInterval) {
    clearInterval(keepAliveInterval);
    keepAliveInterval = null;
    console.log('[Popup] Stopped keep-alive pings');
  }
}

// Check if there's an ongoing or completed transcription
async function checkExistingState() {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'GET_STATE' }, (state) => {
      resolve(state);
    });
  });
}

// Restore UI from saved state
async function restoreFromState(state) {
  console.log('Restoring from state:', state);

  // Always load videos first for context
  await loadVideos();

  switch (state.status) {
    case 'waiting_for_playback':
      // Show waiting for playback UI
      isProcessing = true;
      showProgress();
      updateProgress(state.stage, state.progress, state.message);

      // Find and select the video
      selectVideoById(state.video?.id);

      // Start keep-alive to keep service worker active
      startKeepAlive();
      break;

    case 'discovering':
    case 'captured':
      // Transcription in progress
      isProcessing = true;
      showProgress();
      updateProgress(state.stage, state.progress, state.message);
      selectVideoById(state.video?.id);
      break;

    case 'completed':
      // Show completed transcript
      isProcessing = false;
      currentTranscript = {
        content: state.transcript,
        video: state.video
      };
      selectVideoById(state.video?.id);
      showTranscript(state.transcript);

      // Update video status to done
      setTimeout(() => {
        const selectedItem = elements.videoList.querySelector('.video-item.selected');
        if (selectedItem) {
          const statusEl = selectedItem.querySelector('.video-status');
          if (statusEl) {
            statusEl.className = 'video-status status-done';
            statusEl.textContent = 'Done';
          }
        }
      }, 100);
      break;

    case 'error':
      // Show error
      isProcessing = false;
      selectVideoById(state.video?.id);
      showError(state.error);
      break;

    default:
      // Unknown state, just load normally
      break;
  }
}

// Select video by ID in the list
function selectVideoById(videoId) {
  if (!videoId) return;

  const index = currentVideos.findIndex(v => v.id === videoId);
  if (index >= 0) {
    selectedVideo = index;

    // Update UI
    setTimeout(() => {
      const item = elements.videoList.querySelector(`.video-item[data-index="${index}"]`);
      if (item) {
        elements.videoList.querySelectorAll('.video-item').forEach(el => {
          el.classList.remove('selected');
          el.querySelector('input').checked = false;
        });
        item.classList.add('selected');
        item.querySelector('input').checked = true;
      }
      updateTranscribeButton();
    }, 100);
  }
}

async function checkApiKey() {
  const { deepgramApiKey } = await chrome.storage.sync.get('deepgramApiKey');
  if (!deepgramApiKey) {
    elements.apiKeyWarning.classList.remove('hidden');
  } else {
    elements.apiKeyWarning.classList.add('hidden');
  }
}

async function loadVideos() {
  showLoading();

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!tab) {
      showNoVideos();
      return;
    }

    // Request videos from content script
    const response = await chrome.tabs.sendMessage(tab.id, { type: 'GET_VIDEOS' });

    if (response && response.videos && response.videos.length > 0) {
      currentVideos = response.videos;
      pageInfo = {
        url: response.pageUrl,
        title: response.pageTitle
      };
      renderVideoList();
    } else {
      showNoVideos();
    }
  } catch (error) {
    console.error('Error loading videos:', error);
    // Content script might not be injected, try to inject it
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content/content.js']
      });
      // Retry after injection
      setTimeout(loadVideos, 500);
    } catch (e) {
      showNoVideos();
    }
  }
}

function showLoading() {
  elements.loading.classList.remove('hidden');
  elements.noVideos.classList.add('hidden');
  elements.videoList.classList.add('hidden');
  elements.actions.classList.add('hidden');
}

function showNoVideos() {
  elements.loading.classList.add('hidden');
  elements.noVideos.classList.remove('hidden');
  elements.videoList.classList.add('hidden');
  elements.actions.classList.add('hidden');
}

function renderVideoList() {
  elements.loading.classList.add('hidden');
  elements.noVideos.classList.add('hidden');
  elements.videoList.classList.remove('hidden');
  elements.actions.classList.remove('hidden');

  elements.videoList.innerHTML = currentVideos.map((video, index) => `
    <div class="video-item" data-index="${index}">
      <input type="checkbox" id="video-${index}" ${selectedVideo === index ? 'checked' : ''}>
      <div class="video-info">
        <div class="video-title">${escapeHtml(video.title)}</div>
        <div class="video-meta">
          ID: ${video.id} | ${video.platform}
        </div>
      </div>
      <span class="video-status status-ready">Ready</span>
    </div>
  `).join('');

  updateTranscribeButton();
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function updateTranscribeButton() {
  elements.transcribeBtn.disabled = selectedVideo === null || isProcessing;
}

function setupEventListeners() {
  // Refresh button - also clears any existing state
  elements.refreshBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'CLEAR_STATE' });
    selectedVideo = null;
    isProcessing = false;
    currentTranscript = null;
    hideProgress();
    hideError();
    elements.transcriptSection.classList.add('hidden');
    loadVideos();
  });

  // Open settings
  elements.openSettings.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
  });

  // Video selection
  elements.videoList.addEventListener('click', (e) => {
    const item = e.target.closest('.video-item');
    if (!item || isProcessing) return;

    const index = parseInt(item.dataset.index);

    // Deselect all
    elements.videoList.querySelectorAll('.video-item').forEach(el => {
      el.classList.remove('selected');
      el.querySelector('input').checked = false;
    });

    // Select this one
    item.classList.add('selected');
    item.querySelector('input').checked = true;
    selectedVideo = index;

    updateTranscribeButton();
  });

  // Transcribe button
  elements.transcribeBtn.addEventListener('click', startTranscription);

  // Cancel button
  elements.cancelBtn.addEventListener('click', cancelTranscription);

  // Copy button
  elements.copyBtn.addEventListener('click', copyTranscript);

  // Download buttons
  elements.downloadMdBtn.addEventListener('click', () => downloadTranscript('md'));
  elements.downloadTxtBtn.addEventListener('click', () => downloadTranscript('txt'));
  elements.downloadSrtBtn.addEventListener('click', () => downloadTranscript('srt'));

  // Retry button
  elements.retryBtn.addEventListener('click', startTranscription);
}

async function startTranscription() {
  if (selectedVideo === null || isProcessing) return;

  const video = currentVideos[selectedVideo];
  if (!video) return;

  // Check API key first
  const { deepgramApiKey } = await chrome.storage.sync.get('deepgramApiKey');
  if (!deepgramApiKey) {
    showError('Please configure your Deepgram API key in settings.');
    return;
  }

  // Clear any previous state before starting new transcription
  chrome.runtime.sendMessage({ type: 'CLEAR_STATE' });

  isProcessing = true;
  updateTranscribeButton();
  showProgress();
  hideError();
  elements.transcriptSection.classList.add('hidden');

  // Start keep-alive to keep service worker active during operation
  startKeepAlive();

  try {
    // Send transcription request to service worker
    chrome.runtime.sendMessage({
      type: 'START_TRANSCRIPTION',
      video: video,
      pageInfo: pageInfo
    });
  } catch (error) {
    showError('Failed to start transcription: ' + error.message);
    isProcessing = false;
    stopKeepAlive();
    updateTranscribeButton();
  }
}

function cancelTranscription() {
  chrome.runtime.sendMessage({ type: 'CANCEL_TRANSCRIPTION' });
  hideProgress();
  isProcessing = false;
  stopKeepAlive();
  updateTranscribeButton();
}

function listenForProgress() {
  chrome.runtime.onMessage.addListener((message) => {
    switch (message.type) {
      case 'PROGRESS_UPDATE':
        updateProgress(message.stage, message.progress, message.status);
        break;

      case 'TRANSCRIPTION_COMPLETE':
        handleTranscriptionComplete(message.transcript, message.video);
        break;

      case 'TRANSCRIPTION_ERROR':
        handleTranscriptionError(message.error);
        break;
    }
  });
}

function showProgress() {
  elements.progress.classList.remove('hidden');
  elements.progressFill.style.width = '0%';
  elements.progressStatus.textContent = 'Starting...';
}

function hideProgress() {
  elements.progress.classList.add('hidden');
}

function updateProgress(stage, progress, status) {
  elements.progressTitle.textContent = stage;
  elements.progressFill.style.width = `${progress}%`;
  elements.progressStatus.textContent = status;

  // Update video item status
  if (selectedVideo !== null) {
    const statusEl = elements.videoList.querySelector(
      `.video-item[data-index="${selectedVideo}"] .video-status`
    );
    if (statusEl) {
      statusEl.className = 'video-status status-fetching';
      statusEl.textContent = stage;
    }
  }
}

function handleTranscriptionComplete(transcript, video) {
  isProcessing = false;
  stopKeepAlive();
  updateTranscribeButton();
  hideProgress();

  currentTranscript = {
    content: transcript,
    video: video
  };

  // Update video item status
  if (selectedVideo !== null) {
    const statusEl = elements.videoList.querySelector(
      `.video-item[data-index="${selectedVideo}"] .video-status`
    );
    if (statusEl) {
      statusEl.className = 'video-status status-done';
      statusEl.textContent = 'Done';
    }
  }

  showTranscript(transcript);
}

function handleTranscriptionError(error) {
  isProcessing = false;
  stopKeepAlive();
  updateTranscribeButton();
  hideProgress();

  // Update video item status
  if (selectedVideo !== null) {
    const statusEl = elements.videoList.querySelector(
      `.video-item[data-index="${selectedVideo}"] .video-status`
    );
    if (statusEl) {
      statusEl.className = 'video-status status-failed';
      statusEl.textContent = 'Failed';
    }
  }

  showError(error);
}

function showTranscript(content) {
  elements.transcriptSection.classList.remove('hidden');
  elements.transcriptTitle.textContent = currentVideos[selectedVideo]?.title || 'Transcript';

  // Format the transcript with HTML for display
  const formatted = content
    .replace(/\*\*\[([^\]]+)\]\*\*/g, '<span class="timestamp">[$1]</span>')
    .replace(/\n\n/g, '</p><p>')
    .replace(/^/, '<p>')
    .replace(/$/, '</p>');

  elements.transcriptContent.innerHTML = formatted;
}

function showError(message) {
  elements.errorSection.classList.remove('hidden');
  elements.errorMessage.textContent = message;
}

function hideError() {
  elements.errorSection.classList.add('hidden');
}

async function copyTranscript() {
  if (!currentTranscript) return;

  try {
    await navigator.clipboard.writeText(currentTranscript.content);
    elements.copyBtn.textContent = 'Copied!';
    setTimeout(() => {
      elements.copyBtn.textContent = 'Copy';
    }, 2000);
  } catch (error) {
    console.error('Failed to copy:', error);
  }
}

function downloadTranscript(format) {
  if (!currentTranscript) return;

  chrome.runtime.sendMessage({
    type: 'DOWNLOAD_TRANSCRIPT',
    format: format,
    transcript: currentTranscript.content,
    video: currentTranscript.video,
    pageInfo: pageInfo
  });
}

// Start the app
init();
