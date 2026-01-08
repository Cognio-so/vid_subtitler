// Deepgram API Integration for prerecorded transcription
// Updated for Nova-3 support with multilingual and auto-detect features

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
    model = 'nova-3',
    language = 'en',
    detectLanguage = false,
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
    punctuate: punctuate.toString(),
    smart_format: smartFormat.toString(),
    paragraphs: paragraphs.toString(),
    utterances: utterances.toString()
  });

  // Handle language options
  // - 'auto': Use detect_language=true
  // - 'multi': Use language=multi for multilingual transcription
  // - specific code: Use that language
  if (detectLanguage || language === 'auto') {
    params.append('detect_language', 'true');
  } else if (language === 'multi') {
    params.append('language', 'multi');
  } else {
    params.append('language', language);
  }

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
    {
      id: 'nova-3',
      name: 'Nova 3 (Recommended)',
      description: 'Latest model with best accuracy, 31+ languages, multilingual support'
    },
    {
      id: 'nova-3-medical',
      name: 'Nova 3 Medical',
      description: 'Optimized for medical/clinical transcription'
    },
    {
      id: 'nova-2',
      name: 'Nova 2',
      description: 'Previous generation, 36 languages'
    },
    {
      id: 'nova',
      name: 'Nova',
      description: 'Fast and accurate'
    },
    {
      id: 'enhanced',
      name: 'Enhanced',
      description: 'High accuracy for clean audio'
    },
    {
      id: 'base',
      name: 'Base',
      description: 'Basic transcription, lowest cost'
    }
  ];
}

/**
 * Get supported languages
 * Organized by category for better UX
 */
export function getSupportedLanguages() {
  return [
    // Special options first
    { code: 'auto', name: 'Auto-Detect', description: 'Automatically detect language' },
    { code: 'multi', name: 'Multilingual', description: 'Transcribe multiple languages (Nova-2/3)' },

    // Divider for main languages
    { code: '_divider1', name: '── Main Languages ──', disabled: true },

    // Nova-3 Multilingual supported languages (10 languages for code-switching)
    { code: 'en', name: 'English' },
    { code: 'en-US', name: 'English (US)' },
    { code: 'en-GB', name: 'English (UK)' },
    { code: 'en-AU', name: 'English (Australia)' },
    { code: 'en-IN', name: 'English (India)' },
    { code: 'es', name: 'Spanish' },
    { code: 'es-419', name: 'Spanish (Latin America)' },
    { code: 'fr', name: 'French' },
    { code: 'fr-CA', name: 'French (Canada)' },
    { code: 'de', name: 'German' },
    { code: 'de-CH', name: 'German (Switzerland)' },
    { code: 'it', name: 'Italian' },
    { code: 'pt', name: 'Portuguese' },
    { code: 'pt-BR', name: 'Portuguese (Brazil)' },
    { code: 'nl', name: 'Dutch' },
    { code: 'nl-BE', name: 'Flemish (Belgium)' },

    // Divider for Asian languages
    { code: '_divider2', name: '── Asian Languages ──', disabled: true },

    { code: 'ja', name: 'Japanese' },
    { code: 'ko', name: 'Korean' },
    { code: 'zh', name: 'Chinese (Mandarin)' },
    { code: 'zh-CN', name: 'Chinese (Simplified)' },
    { code: 'zh-TW', name: 'Chinese (Traditional)' },
    { code: 'hi', name: 'Hindi' },
    { code: 'id', name: 'Indonesian' },
    { code: 'ms', name: 'Malay' },
    { code: 'th', name: 'Thai' },
    { code: 'vi', name: 'Vietnamese' },
    { code: 'tl', name: 'Tagalog' },

    // Divider for European languages
    { code: '_divider3', name: '── European Languages ──', disabled: true },

    { code: 'ru', name: 'Russian' },
    { code: 'uk', name: 'Ukrainian' },
    { code: 'pl', name: 'Polish' },
    { code: 'cs', name: 'Czech' },
    { code: 'sk', name: 'Slovak' },
    { code: 'hu', name: 'Hungarian' },
    { code: 'ro', name: 'Romanian' },
    { code: 'bg', name: 'Bulgarian' },
    { code: 'el', name: 'Greek' },
    { code: 'tr', name: 'Turkish' },
    { code: 'sv', name: 'Swedish' },
    { code: 'da', name: 'Danish' },
    { code: 'no', name: 'Norwegian' },
    { code: 'fi', name: 'Finnish' },
    { code: 'et', name: 'Estonian' },
    { code: 'lv', name: 'Latvian' },
    { code: 'lt', name: 'Lithuanian' },
    { code: 'ca', name: 'Catalan' },

    // Divider for other languages
    { code: '_divider4', name: '── Other Languages ──', disabled: true },

    { code: 'ar', name: 'Arabic' },
    { code: 'he', name: 'Hebrew' },
    { code: 'ta', name: 'Tamil' },
    { code: 'te', name: 'Telugu' },
    { code: 'bn', name: 'Bengali' },
    { code: 'mr', name: 'Marathi' },
    { code: 'gu', name: 'Gujarati' }
  ];
}

/**
 * Get languages supported for Nova-3 multilingual mode
 */
export function getMultilingualLanguages() {
  return [
    'en', 'es', 'fr', 'de', 'hi', 'ru', 'pt', 'ja', 'it', 'nl'
  ];
}
