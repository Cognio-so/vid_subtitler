// Deepgram API Integration for prerecorded transcription

const DEEPGRAM_API_URL = 'https://api.deepgram.com/v1/listen';

/**
 * Transcribe audio using Deepgram's prerecorded API
 * @param {Blob} audioBlob - Audio data as a Blob
 * @param {Object} options - Transcription options
 * @returns {Object} - Deepgram transcription response
 */
export async function transcribeAudio(audioBlob, options = {}) {
  const {
    apiKey,
    model = 'nova-2',
    language = 'en',
    diarize = false,
    punctuate = true,
    smartFormat = true,
    paragraphs = true,
    utterances = true
  } = options;

  if (!apiKey) {
    throw new Error('Deepgram API key is required');
  }

  // Build query parameters
  const params = new URLSearchParams({
    model: model,
    language: language,
    punctuate: punctuate.toString(),
    smart_format: smartFormat.toString(),
    paragraphs: paragraphs.toString(),
    utterances: utterances.toString()
  });

  if (diarize) {
    params.append('diarize', 'true');
  }

  const url = `${DEEPGRAM_API_URL}?${params.toString()}`;

  console.log('Sending to Deepgram:', url);

  // Send audio to Deepgram
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Token ${apiKey}`,
      'Content-Type': audioBlob.type || 'audio/wav'
    },
    body: audioBlob
  });

  if (!response.ok) {
    const errorText = await response.text();
    let errorMessage = `Deepgram API error: ${response.status}`;

    try {
      const errorJson = JSON.parse(errorText);
      errorMessage = errorJson.err_msg || errorJson.message || errorMessage;
    } catch (e) {
      if (errorText) {
        errorMessage += ` - ${errorText}`;
      }
    }

    if (response.status === 401) {
      throw new Error('Invalid Deepgram API key. Please check your settings.');
    }

    if (response.status === 402) {
      throw new Error('Deepgram API quota exceeded. Please check your account.');
    }

    if (response.status === 429) {
      throw new Error('Too many requests to Deepgram. Please try again later.');
    }

    throw new Error(errorMessage);
  }

  const result = await response.json();

  console.log('Deepgram response:', result);

  return result;
}

/**
 * Test Deepgram API key validity
 * @param {string} apiKey - API key to test
 * @returns {Object} - Result with valid flag and message
 */
export async function testApiKey(apiKey) {
  if (!apiKey || apiKey.trim().length === 0) {
    return { valid: false, message: 'API key is empty' };
  }

  try {
    // Use the projects endpoint to validate the key
    const response = await fetch('https://api.deepgram.com/v1/projects', {
      headers: {
        'Authorization': `Token ${apiKey}`
      }
    });

    if (response.ok) {
      return { valid: true, message: 'API key is valid' };
    }

    if (response.status === 401) {
      return { valid: false, message: 'Invalid API key' };
    }

    if (response.status === 403) {
      return { valid: false, message: 'API key does not have required permissions' };
    }

    return { valid: false, message: `API validation failed: ${response.status}` };
  } catch (error) {
    return { valid: false, message: `Connection error: ${error.message}` };
  }
}

/**
 * Get available Deepgram models
 */
export function getAvailableModels() {
  return [
    { id: 'nova-2', name: 'Nova 2 (Recommended)', description: 'Latest and most accurate' },
    { id: 'nova', name: 'Nova', description: 'Fast and accurate' },
    { id: 'enhanced', name: 'Enhanced', description: 'High accuracy for clean audio' },
    { id: 'base', name: 'Base', description: 'Basic transcription' }
  ];
}

/**
 * Get supported languages
 */
export function getSupportedLanguages() {
  return [
    { code: 'en', name: 'English' },
    { code: 'en-US', name: 'English (US)' },
    { code: 'en-GB', name: 'English (UK)' },
    { code: 'es', name: 'Spanish' },
    { code: 'fr', name: 'French' },
    { code: 'de', name: 'German' },
    { code: 'it', name: 'Italian' },
    { code: 'pt', name: 'Portuguese' },
    { code: 'nl', name: 'Dutch' },
    { code: 'ja', name: 'Japanese' },
    { code: 'ko', name: 'Korean' },
    { code: 'zh', name: 'Chinese' },
    { code: 'ru', name: 'Russian' },
    { code: 'hi', name: 'Hindi' }
  ];
}
