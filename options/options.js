// Options page script

import { testApiKey } from '../lib/deepgram.js';

const elements = {
  apiKey: document.getElementById('apiKey'),
  toggleKey: document.getElementById('toggleKey'),
  testKey: document.getElementById('testKey'),
  testResult: document.getElementById('testResult'),
  model: document.getElementById('model'),
  language: document.getElementById('language'),
  diarize: document.getElementById('diarize'),
  punctuate: document.getElementById('punctuate'),
  smartFormat: document.getElementById('smartFormat'),
  paragraphs: document.getElementById('paragraphs'),
  saveBtn: document.getElementById('saveBtn'),
  saveStatus: document.getElementById('saveStatus')
};

// Load saved settings
async function loadSettings() {
  const settings = await chrome.storage.sync.get({
    deepgramApiKey: '',
    deepgramModel: 'nova-3',
    deepgramLanguage: 'en',
    deepgramDiarize: false,
    deepgramPunctuate: true,
    deepgramSmartFormat: true,
    deepgramParagraphs: true
  });

  elements.apiKey.value = settings.deepgramApiKey;
  elements.model.value = settings.deepgramModel;
  elements.language.value = settings.deepgramLanguage;
  elements.diarize.checked = settings.deepgramDiarize;
  elements.punctuate.checked = settings.deepgramPunctuate;
  elements.smartFormat.checked = settings.deepgramSmartFormat;
  elements.paragraphs.checked = settings.deepgramParagraphs;
}

// Save settings
async function saveSettings() {
  const settings = {
    deepgramApiKey: elements.apiKey.value.trim(),
    deepgramModel: elements.model.value,
    deepgramLanguage: elements.language.value,
    deepgramDiarize: elements.diarize.checked,
    deepgramPunctuate: elements.punctuate.checked,
    deepgramSmartFormat: elements.smartFormat.checked,
    deepgramParagraphs: elements.paragraphs.checked
  };

  await chrome.storage.sync.set(settings);

  elements.saveStatus.textContent = 'Settings saved!';
  setTimeout(() => {
    elements.saveStatus.textContent = '';
  }, 3000);
}

// Toggle API key visibility
function toggleKeyVisibility() {
  const isPassword = elements.apiKey.type === 'password';
  elements.apiKey.type = isPassword ? 'text' : 'password';

  // Update icon (could add visual feedback)
  elements.toggleKey.title = isPassword ? 'Hide key' : 'Show key';
}

// Test API key
async function handleTestKey() {
  const apiKey = elements.apiKey.value.trim();

  if (!apiKey) {
    showTestResult('Please enter an API key', 'error');
    return;
  }

  showTestResult('Testing...', 'loading');
  elements.testKey.disabled = true;

  try {
    const result = await testApiKey(apiKey);

    if (result.valid) {
      showTestResult('API key is valid!', 'success');
    } else {
      showTestResult(result.message, 'error');
    }
  } catch (error) {
    showTestResult('Test failed: ' + error.message, 'error');
  } finally {
    elements.testKey.disabled = false;
  }
}

function showTestResult(message, type) {
  elements.testResult.textContent = message;
  elements.testResult.className = 'test-result ' + type;
}

// Event listeners
elements.toggleKey.addEventListener('click', toggleKeyVisibility);
elements.testKey.addEventListener('click', handleTestKey);
elements.saveBtn.addEventListener('click', saveSettings);

// Load settings on page load
loadSettings();
