// Element picker injected into the page (isolated world). Highlights the hovered
// element; click marks it with [data-w2f-target] and tells the background to
// capture just that element. Esc cancels.
(() => {
  if (window.__w2fPickerActive) return;
  window.__w2fPickerActive = true;

  const overlay = document.createElement('div');
  overlay.style.cssText = `
    position:fixed;z-index:2147483646;pointer-events:none;
    border:2px solid #e94560;background:rgba(233,69,96,0.12);
    border-radius:3px;transition:all 0.05s ease;display:none;
    box-shadow:0 0 0 1px rgba(255,255,255,0.5);
  `;
  const tip = document.createElement('div');
  tip.textContent = '点击选择元素捕获 · Esc 取消';
  tip.style.cssText = `
    position:fixed;z-index:2147483647;left:50%;top:16px;transform:translateX(-50%);
    background:#1a1a28;color:#fff;font:600 13px -apple-system,sans-serif;
    padding:8px 16px;border-radius:999px;pointer-events:none;
    box-shadow:0 4px 16px rgba(0,0,0,0.4);
  `;
  document.body.appendChild(overlay);
  document.body.appendChild(tip);

  let current = null;

  const onMove = e => {
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el || el === overlay || el === tip) return;
    current = el;
    const r = el.getBoundingClientRect();
    overlay.style.display = 'block';
    overlay.style.left = r.left + 'px';
    overlay.style.top = r.top + 'px';
    overlay.style.width = r.width + 'px';
    overlay.style.height = r.height + 'px';
  };

  const cleanup = () => {
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    tip.remove();
    delete window.__w2fPickerActive;
  };

  const onClick = e => {
    if (!current) return;
    e.preventDefault();
    e.stopPropagation();
    document.querySelectorAll('[data-w2f-target]').forEach(el => el.removeAttribute('data-w2f-target'));
    current.setAttribute('data-w2f-target', '');
    cleanup();
    chrome.runtime.sendMessage({ type: 'w2f-capture-selection' });
  };

  const onKey = e => {
    if (e.key === 'Escape') { cleanup(); }
  };

  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey, true);
})();
