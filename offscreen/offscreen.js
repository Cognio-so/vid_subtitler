// Offscreen document for audio/media processing
// Deepgram accepts video formats directly, so we primarily just pass through
// Audio conversion is optional for better bandwidth efficiency

// Listen for messages from the service worker
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'EXTRACT_AUDIO') {
    handleMediaProcessing(message.mediaData, message.mimeType);
  }
  return true;
});

// Notify service worker that offscreen document is ready
chrome.runtime.sendMessage({ type: 'OFFSCREEN_READY' });

async function handleMediaProcessing(mediaDataArray, mimeType) {
  try {
    const mediaData = new Uint8Array(mediaDataArray);
    const mediaBlob = new Blob([mediaData], { type: mimeType });

    // Check if it's already an audio format - use as-is
    if (isAudioFormat(mimeType)) {
      console.log('Media is already audio format, passing through');
      sendResult(mediaData, mimeType);
      return;
    }

    // For video formats, Deepgram accepts them directly
    // We can optionally try to extract audio for bandwidth savings
    // but Deepgram handles video/mp4, video/webm, etc.

    // Try to extract audio for efficiency (smaller upload)
    try {
      const audioData = await extractAudioWithAudioContext(mediaBlob);
      if (audioData && audioData.length > 0) {
        console.log('Successfully extracted audio, size:', audioData.length);
        sendResult(audioData, 'audio/webm');
        return;
      }
    } catch (e) {
      console.log('Audio extraction failed, sending video directly:', e.message);
    }

    // Fallback: Send video directly to Deepgram (they support video)
    console.log('Sending video directly to Deepgram');
    sendResult(mediaData, mimeType);

  } catch (error) {
    console.error('Media processing error:', error);
    chrome.runtime.sendMessage({
      type: 'AUDIO_EXTRACTION_RESULT',
      error: error.message
    });
  }
}

function isAudioFormat(mimeType) {
  if (!mimeType) return false;
  const lower = mimeType.toLowerCase();
  return lower.startsWith('audio/') ||
         lower.includes('audio') ||
         ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac'].some(ext =>
           lower.includes(ext.slice(1))
         );
}

async function extractAudioWithAudioContext(mediaBlob) {
  // This creates a silent extraction by decoding the audio track
  // without actually playing it audibly

  return new Promise(async (resolve, reject) => {
    try {
      // Create offline context for processing
      const arrayBuffer = await mediaBlob.arrayBuffer();

      // Try to decode as audio
      const audioContext = new AudioContext();

      try {
        const audioBuffer = await audioContext.decodeAudioData(arrayBuffer.slice(0));

        // Convert to WAV format
        const wavData = audioBufferToWav(audioBuffer);
        await audioContext.close();

        resolve(new Uint8Array(wavData));
      } catch (decodeError) {
        await audioContext.close();
        // If direct decode fails, this is likely a video format
        // that AudioContext can't handle directly
        reject(new Error('Cannot decode as audio: ' + decodeError.message));
      }
    } catch (error) {
      reject(error);
    }
  });
}

function audioBufferToWav(audioBuffer) {
  const numChannels = Math.min(audioBuffer.numberOfChannels, 2); // Max stereo
  const sampleRate = Math.min(audioBuffer.sampleRate, 48000); // Cap sample rate
  const format = 1; // PCM
  const bitDepth = 16;

  const bytesPerSample = bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;

  // Downsample if needed for smaller file size
  const targetSampleRate = 16000; // Good for speech
  const resampleRatio = audioBuffer.sampleRate / targetSampleRate;
  const samples = Math.floor(audioBuffer.length / resampleRatio);

  const dataSize = samples * numChannels * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  // RIFF header
  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, 'WAVE');

  // fmt chunk
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, format, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, targetSampleRate, true);
  view.setUint32(28, targetSampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);

  // data chunk
  writeString(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  // Get channel data
  const channelData = [];
  for (let i = 0; i < numChannels; i++) {
    channelData.push(audioBuffer.getChannelData(i));
  }

  // Write audio data with resampling
  let offset = 44;
  for (let i = 0; i < samples; i++) {
    const sourceIndex = Math.floor(i * resampleRatio);
    for (let channel = 0; channel < numChannels; channel++) {
      const sample = Math.max(-1, Math.min(1, channelData[channel][sourceIndex] || 0));
      const intSample = Math.floor(sample < 0 ? sample * 0x8000 : sample * 0x7FFF);
      view.setInt16(offset, intSample, true);
      offset += 2;
    }
  }

  return buffer;
}

function writeString(view, offset, string) {
  for (let i = 0; i < string.length; i++) {
    view.setUint8(offset + i, string.charCodeAt(i));
  }
}

function sendResult(audioData, mimeType) {
  chrome.runtime.sendMessage({
    type: 'AUDIO_EXTRACTION_RESULT',
    audioData: Array.from(audioData),
    mimeType: mimeType
  });
}
