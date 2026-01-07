// Transcript Formatter - Converts Deepgram response to various formats

/**
 * Format Deepgram response as Markdown transcript
 * @param {Object} deepgramResult - Raw Deepgram API response
 * @param {Object} video - Video info
 * @param {Object} pageInfo - Page info
 * @returns {string} - Formatted markdown transcript
 */
export function formatTranscript(deepgramResult, video, pageInfo) {
  const results = deepgramResult.results;

  if (!results || !results.channels || results.channels.length === 0) {
    throw new Error('No transcription results received');
  }

  const channel = results.channels[0];
  const alternative = channel.alternatives?.[0];

  if (!alternative) {
    throw new Error('No transcription alternative found');
  }

  // Build header
  const lines = [
    `# ${video.title || video.id}`,
    '',
    `Source Page: ${pageInfo?.url || 'N/A'}`,
    `Video ID: ${video.id}`,
    `Generated: ${new Date().toISOString().split('T')[0]}`,
    '',
    '---',
    '',
    '## Transcript',
    ''
  ];

  // Format based on available data
  if (alternative.paragraphs?.paragraphs) {
    // Use paragraph-based formatting
    lines.push(...formatParagraphs(alternative.paragraphs.paragraphs));
  } else if (alternative.words) {
    // Fall back to word-based formatting with time windows
    lines.push(...formatWords(alternative.words));
  } else if (alternative.transcript) {
    // Just use the plain transcript
    lines.push(alternative.transcript);
  }

  return lines.join('\n');
}

function formatParagraphs(paragraphs) {
  const lines = [];

  for (const paragraph of paragraphs) {
    const startTime = formatTimestamp(paragraph.start);
    const endTime = formatTimestamp(paragraph.end);

    lines.push(`**[${startTime} – ${endTime}]**`);

    // Combine sentences in the paragraph
    if (paragraph.sentences) {
      const text = paragraph.sentences.map(s => s.text).join(' ');
      lines.push(text);
    } else if (paragraph.text) {
      lines.push(paragraph.text);
    }

    lines.push('');
  }

  return lines;
}

function formatWords(words, intervalSeconds = 30) {
  const lines = [];
  let currentChunk = [];
  let chunkStart = 0;
  let lastEnd = 0;

  for (const word of words) {
    if (currentChunk.length === 0) {
      chunkStart = word.start;
    }

    currentChunk.push(word.punctuated_word || word.word);
    lastEnd = word.end;

    // Check if we should start a new chunk
    if (lastEnd - chunkStart >= intervalSeconds) {
      const startTime = formatTimestamp(chunkStart);
      const endTime = formatTimestamp(lastEnd);

      lines.push(`**[${startTime} – ${endTime}]**`);
      lines.push(currentChunk.join(' '));
      lines.push('');

      currentChunk = [];
    }
  }

  // Add remaining words
  if (currentChunk.length > 0) {
    const startTime = formatTimestamp(chunkStart);
    const endTime = formatTimestamp(lastEnd);

    lines.push(`**[${startTime} – ${endTime}]**`);
    lines.push(currentChunk.join(' '));
    lines.push('');
  }

  return lines;
}

function formatTimestamp(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);

  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(secs)}`;
  }

  return `${pad(minutes)}:${pad(secs)}`;
}

function pad(num) {
  return num.toString().padStart(2, '0');
}

/**
 * Convert markdown transcript to plain text
 * @param {string} markdown - Markdown transcript
 * @returns {string} - Plain text transcript
 */
export function formatAsTxt(markdown) {
  return markdown
    // Remove markdown headers
    .replace(/^#+ /gm, '')
    // Remove bold markers but keep timestamps
    .replace(/\*\*\[([^\]]+)\]\*\*/g, '[$1]')
    // Remove horizontal rules
    .replace(/^---$/gm, '')
    // Clean up extra newlines
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Convert markdown transcript to SRT format
 * @param {string} markdown - Markdown transcript
 * @returns {string} - SRT formatted subtitles
 */
export function formatAsSrt(markdown) {
  const lines = [];
  let index = 1;

  // Extract timestamp blocks from markdown
  const regex = /\*\*\[(\d+:\d+(?::\d+)?) – (\d+:\d+(?::\d+)?)\]\*\*\n([^\*]+?)(?=\n\n|\n\*\*|$)/g;
  let match;

  while ((match = regex.exec(markdown)) !== null) {
    const startTime = convertToSrtTime(match[1]);
    const endTime = convertToSrtTime(match[2]);
    const text = match[3].trim();

    if (text) {
      lines.push(index.toString());
      lines.push(`${startTime} --> ${endTime}`);
      lines.push(text);
      lines.push('');
      index++;
    }
  }

  return lines.join('\n');
}

function convertToSrtTime(timestamp) {
  // Convert MM:SS or HH:MM:SS to SRT format 00:00:00,000
  const parts = timestamp.split(':').map(Number);

  let hours = 0, minutes = 0, seconds = 0;

  if (parts.length === 3) {
    [hours, minutes, seconds] = parts;
  } else if (parts.length === 2) {
    [minutes, seconds] = parts;
  }

  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)},000`;
}

/**
 * Extract just the transcript text without timestamps or metadata
 * @param {Object} deepgramResult - Raw Deepgram API response
 * @returns {string} - Plain transcript text
 */
export function extractPlainText(deepgramResult) {
  const results = deepgramResult.results;

  if (!results || !results.channels || results.channels.length === 0) {
    return '';
  }

  const alternative = results.channels[0].alternatives?.[0];

  if (!alternative) {
    return '';
  }

  return alternative.transcript || '';
}
