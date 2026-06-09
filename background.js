import { captureToFigma } from './capture-flow.js';

// --- Toolbar badge as status indicator for non-popup captures ---
function setBadge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
}
function clearBadgeLater(ms = 3000) {
  setTimeout(() => chrome.action.setBadgeText({ text: '' }), ms);
}

async function runCapture(tab, selector) {
  if (!tab?.id) return;
  const { downloadImages = true, fontOverride = false } = await chrome.storage.local.get(['downloadImages', 'fontOverride']);
  setBadge('…', '#f39c12');
  try {
    await captureToFigma({
      tabId: tab.id,
      tabUrl: tab.url,
      downloadImages,
      fontOverride,
      selector,
      onStatus: ({ type }) => { if (type === 'error') setBadge('!', '#e74c3c'); },
    });
    setBadge('✓', '#2ecc71');
  } catch (e) {
    setBadge('!', '#e74c3c');
    console.error('[Web2Figma] capture failed:', e);
  } finally {
    clearBadgeLater();
  }
}

// --- Context menus (#4) ---
function createMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'w2f-capture-page',
      title: '捕获整页到 Figma',
      contexts: ['page', 'selection', 'image', 'link'],
    });
    chrome.contextMenus.create({
      id: 'w2f-pick-element',
      title: '选择元素捕获到 Figma…',
      contexts: ['page', 'selection', 'image', 'link'],
    });
  });
}
chrome.runtime.onInstalled.addListener(createMenus);
chrome.runtime.onStartup.addListener(createMenus);

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'w2f-capture-page') {
    runCapture(tab, 'body');
  } else if (info.menuItemId === 'w2f-pick-element') {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['picker.js'] });
    } catch (e) {
      setBadge('!', '#e74c3c');
      clearBadgeLater();
    }
  }
});

// --- Picker result: capture the marked element (#2) ---
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'w2f-capture-selection' && sender.tab) {
    runCapture(sender.tab, '[data-w2f-target]');
  }
  // Popup asks us to start the picker (popup will close itself)
  if (msg?.type === 'w2f-start-picker' && msg.tabId) {
    chrome.scripting.executeScript({ target: { tabId: msg.tabId }, files: ['picker.js'] }).catch(() => {});
  }
});
