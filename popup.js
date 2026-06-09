const captureBtn = document.getElementById('captureBtn');

// Console signature
console.log(
  '%c Web2Figma %c v1.4.0 ',
  'background:#e94560;color:#fff;padding:4px 8px;border-radius:4px 0 0 4px;font-weight:bold;',
  'background:#333;color:#fff;padding:4px 8px;border-radius:0 4px 4px 0;'
);
console.log(
  '%c Author: Ryujoxys | GitHub: https://github.com/Ryujoxys/Web2Figma ',
  'color:#888;'
);
const statusEl = document.getElementById('status');
const statusTextEl = document.getElementById('statusText');
const btnTextEl = document.getElementById('btnText');
const progressEl = document.getElementById('progress');
const progressBarEl = document.getElementById('progressBar');
const downloadImagesEl = document.getElementById('downloadImages');
const fontOverrideEl = document.getElementById('fontOverride');

// Persist checkbox state
if (chrome.storage?.local) {
  chrome.storage.local.get(['downloadImages', 'fontOverride'], (data) => {
    if (data.downloadImages !== undefined) downloadImagesEl.checked = data.downloadImages;
    if (data.fontOverride !== undefined) fontOverrideEl.checked = data.fontOverride;
  });
  downloadImagesEl.addEventListener('change', () => {
    chrome.storage.local.set({ downloadImages: downloadImagesEl.checked });
  });
  fontOverrideEl.addEventListener('change', () => {
    chrome.storage.local.set({ fontOverride: fontOverrideEl.checked });
  });
}

function setStatus(text, type = '') {
  statusTextEl.textContent = text;
  statusEl.className = 'status ' + type;
}

function setProgress(percent) {
  if (percent === null) {
    progressEl.classList.remove('show');
    progressBarEl.style.width = '0%';
  } else {
    progressEl.classList.add('show');
    progressBarEl.style.width = Math.max(0, Math.min(100, percent)) + '%';
  }
}

// #9 - Add timeout to image fetch
async function fetchImageAsDataUrl(url, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    const blob = await resp.blob();
    return await new Promise(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

captureBtn.addEventListener('click', async () => {
  captureBtn.disabled = true;
  captureBtn.classList.add('loading');
  btnTextEl.textContent = '捕获中…';
  setStatus('准备中...', 'capturing');

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (tab.url.startsWith('chrome://') || tab.url.startsWith('chrome-extension://') || tab.url.startsWith('about:')) {
      setStatus('无法在浏览器内置页面使用', 'error');
      resetButton();
      return;
    }

    // Step 1: Collect and download images (optional)
    const replacements = [];
    if (downloadImagesEl.checked) {
      setStatus('收集图片资源...', 'capturing');
      const [imgResults] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const imgs = [];
          document.querySelectorAll('img').forEach(img => {
            const src = img.currentSrc || img.src;
            if (src && !src.startsWith('data:') && !src.startsWith('blob:')) {
              imgs.push(src);
            }
          });
          // #8 - Merged: background-image + list-style-image in one pass
          document.querySelectorAll('*').forEach(el => {
            const cs = getComputedStyle(el);
            const bg = cs.backgroundImage;
            if (bg && bg !== 'none') {
              for (const [, u] of bg.matchAll(/url\(["']?(.*?)["']?\)/g)) {
                if (u && !u.startsWith('data:') && !u.startsWith('blob:')) imgs.push(u);
              }
            }
            const ls = cs.listStyleImage;
            if (ls && ls !== 'none') {
              for (const [, u] of ls.matchAll(/url\(["']?(.*?)["']?\)/g)) {
                if (u && !u.startsWith('data:') && !u.startsWith('blob:')) imgs.push(u);
              }
            }
          });
          document.querySelectorAll('[style*="content"]').forEach(el => {
            const c = getComputedStyle(el, '::before').content || getComputedStyle(el, '::after').content;
            for (const [, u] of (c || '').matchAll(/url\(["']?(.*?)["']?\)/g)) {
              if (u && !u.startsWith('data:') && !u.startsWith('blob:')) imgs.push(u);
            }
          });
          return [...new Set(imgs)];
        }
      });

      const images = imgResults.result || [];
      if (images.length > 0) {
        const batchSize = 5;
        for (let i = 0; i < images.length; i += batchSize) {
          const batch = images.slice(i, i + batchSize);
          const done = Math.min(i + batchSize, images.length);
          // #5 - Show percentage + progress bar
          setStatus(`下载图片 ${done}/${images.length}`, 'capturing');
          setProgress(done / images.length * 100);
          const results = await Promise.all(batch.map(src => fetchImageAsDataUrl(src).then(d => ({ src, dataUrl: d }))));
          replacements.push(...results.filter(r => r.dataUrl));
        }
      }
    }

    setProgress(null);

    // Step 2: Pre-process page
    setStatus('预处理页面元素...', 'capturing');
    const fontOverride = fontOverrideEl.checked;
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (replacements, fontOverride) => {
        window.__capturedOriginals = [];
        const origPush = (type, el, data) => window.__capturedOriginals.push({ type, el, ...data });

        // --- Font override ---
        if (fontOverride) {
          const fontCss = document.createElement('style');
          fontCss.id = '__capture_font_override';
          fontCss.textContent = `
            *, *::before, *::after {
              font-family: 'PingFang SC' !important;
            }
          `;
          document.head.appendChild(fontCss);
        }

        // --- Replace <img> src ---
        document.querySelectorAll('img').forEach(img => {
          const src = img.currentSrc || img.src;
          if (src && !src.startsWith('data:')) {
            const rep = replacements.find(r => src.includes(r.src) || r.src.includes(decodeURIComponent(src)));
            if (rep) {
              origPush('img', img, { src: img.src });
              img.src = rep.dataUrl;
              if (img.srcset) {
                origPush('imgSrcset', img, { srcset: img.srcset });
                img.srcset = '';
              }
            }
          }
          if (img.loading === 'lazy') img.loading = 'eager';
        });

        // --- Replace CSS background images ---
        document.querySelectorAll('*').forEach(el => {
          const bg = getComputedStyle(el).backgroundImage;
          if (bg && bg !== 'none') {
            let newBg = bg;
            for (const rep of replacements) {
              if (bg.includes(rep.src) || bg.includes(decodeURIComponent(rep.src))) {
                newBg = newBg.replace(new RegExp(rep.src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), rep.dataUrl);
              }
            }
            if (newBg !== bg) {
              origPush('bg', el, {});
              el.style.setProperty('background-image', newBg, 'important');
            }
          }
        });

        // --- Inline SVG <use> references ---
        document.querySelectorAll('svg use, svg symbol').forEach(el => {
          const href = el.getAttribute('href') || el.getAttribute('xlink:href');
          if (href && !href.startsWith('data:')) {
            if (href.includes('.svg') || href.includes('.svg#')) {
              const id = href.split('#')[1];
              if (id) {
                const symbol = document.getElementById(id) || document.querySelector(`#${CSS.escape(id)}`);
                if (symbol) {
                  const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
                  g.innerHTML = symbol.innerHTML;
                  el.parentNode.replaceChild(g, el);
                }
              }
            }
          }
        });

        // --- Flatten Shadow DOM ---
        document.querySelectorAll('*').forEach(el => {
          if (el.shadowRoot) {
            const slot = document.createElement('slot');
            el.shadowRoot.appendChild(slot);
            const wrapper = document.createElement('div');
            wrapper.setAttribute('data-shadow-host', '');
            Array.from(el.shadowRoot.children).forEach(child => {
              if (child.tagName !== 'SLOT' && child.tagName !== 'STYLE') {
                wrapper.appendChild(child.cloneNode(true));
              }
            });
            el.appendChild(wrapper);
            origPush('shadow', el, { wrapper });
          }
        });

        // --- Convert <canvas> to <img> ---
        document.querySelectorAll('canvas').forEach(canvas => {
          try {
            const dataUrl = canvas.toDataURL('image/png');
            if (dataUrl && dataUrl !== 'data:,') {
              const rect = canvas.getBoundingClientRect();
              const img = document.createElement('img');
              img.src = dataUrl;
              img.style.cssText = canvas.style.cssText;
              img.className = canvas.className;
              // Match the on-screen display size (not intrinsic px) to avoid layout shift
              img.style.width = rect.width + 'px';
              img.style.height = rect.height + 'px';
              img.setAttribute('data-capture-inserted', '');
              origPush('canvas', canvas, { display: canvas.style.display });
              canvas.style.display = 'none';
              canvas.parentNode.insertBefore(img, canvas);
            }
          } catch (e) {}
        });

        // --- Convert <video> to <img> ---
        document.querySelectorAll('video').forEach(video => {
          try {
            const cvs = document.createElement('canvas');
            cvs.width = video.videoWidth || video.clientWidth;
            cvs.height = video.videoHeight || video.clientHeight;
            cvs.getContext('2d').drawImage(video, 0, 0);
            const dataUrl = cvs.toDataURL('image/png');
            if (dataUrl && dataUrl !== 'data:,') {
              const rect = video.getBoundingClientRect();
              const img = document.createElement('img');
              img.src = dataUrl;
              img.style.cssText = video.style.cssText;
              img.className = video.className;
              // Match the on-screen display size to avoid layout shift
              img.style.width = rect.width + 'px';
              img.style.height = rect.height + 'px';
              img.setAttribute('data-capture-inserted', '');
              origPush('video', video, { display: video.style.display });
              video.style.display = 'none';
              video.parentNode.insertBefore(img, video);
            }
          } catch (e) {}
        });

        // --- Icon font placeholders ---
        const iconFontNames = [
          'fontawesome', 'font awesome', 'material icons', 'material symbols',
          'ionicons', 'remixicon', 'iconfont', 'element-icons', 'anticon',
          'el-icon', 'glyphicons', 'icomoon', 'lucide', 'tabler-icons',
          'feather', 'bootstrap-icons', 'heroicons', 'phosphor'
        ];

        function usesIconFont(el) {
          const ff = (getComputedStyle(el).fontFamily || '').toLowerCase();
          return iconFontNames.some(name => ff.includes(name));
        }

        function getIconName(el) {
          const classStr = el.className && typeof el.className === 'string' ? el.className : '';
          const iconClass = classStr.match(/(?:fa-|icon-|iconfont-|anticon-|el-icon-|mdi-)([a-z0-9-]+)/i);
          if (iconClass) return iconClass[1];
          if (el.getAttribute('data-icon')) return el.getAttribute('data-icon');
          if (el.getAttribute('aria-label')) return el.getAttribute('aria-label');
          return classStr ? classStr.split(/\s+/).pop() : el.tagName.toLowerCase();
        }

        const processed = new Set();
        for (const el of document.querySelectorAll('i, span, [class*="icon" i], [data-icon]')) {
          if (processed.has(el)) continue;
          if (el.tagName === 'IMG' || el.tagName === 'SVG') continue;
          if (el.querySelector('svg, img')) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          if (rect.width > 48 || rect.height > 48) continue;
          if (el.textContent.trim().length > 4) continue;
          if (!usesIconFont(el)) continue;
          processed.add(el);

          const name = getIconName(el);
          const wrapper = document.createElement('div');
          wrapper.setAttribute('data-capture-inserted', '');
          wrapper.setAttribute('data-icon-placeholder', name);
          // Exact original box + border-box so the 1px border/padding never
          // expands the footprint -> no reflow / layout shift
          wrapper.style.cssText = `
            display:inline-flex;align-items:center;justify-content:center;
            width:${rect.width}px;height:${rect.height}px;
            background:#f0f0f0;border:1px dashed #ccc;border-radius:3px;
            color:#999;font-size:${Math.min(10, rect.width * 0.4)}px;
            line-height:1;text-align:center;overflow:hidden;
            vertical-align:middle;box-sizing:border-box;padding:1px;
            word-break:break-all;
          `;
          wrapper.textContent = name;
          origPush('iconFont', el, { display: el.style.display });
          el.style.display = 'none';
          el.parentNode.insertBefore(wrapper, el.nextSibling);
        }

        // #4 - Safety net: auto-restore after 30s if popup closes unexpectedly
        window.__captureSafetyNet = setTimeout(() => {
          if (!window.__capturedOriginals) return;
          window.__capturedOriginals.forEach(({ type, el, src, srcset, display }) => {
            try {
              if (type === 'img' && src) el.src = src;
              if (type === 'imgSrcset' && srcset) el.srcset = srcset;
              if (type === 'bg') el.style.removeProperty('background-image');
              if (type === 'iconFont' || type === 'canvas' || type === 'video') {
                el.style.display = display || '';
              }
            } catch (e) {}
          });
          document.querySelectorAll('[data-capture-inserted]').forEach(el => el.remove());
          document.querySelectorAll('[data-shadow-host]').forEach(el => el.remove());
          delete window.__capturedOriginals;
          const fo = document.getElementById('__capture_font_override');
          if (fo) fo.remove();
          const fh = document.getElementById('__figma_capture_toolbar_host__');
          if (fh) fh.remove();
        }, 30000);
      },
      args: [replacements, fontOverride]
    });

    // Step 2.5: Inject console signature into page
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: () => {
        console.log(
          '%c Web2Figma %c v1.4.0 ',
          'background:#e94560;color:#fff;padding:4px 8px;border-radius:4px 0 0 4px;font-weight:bold;',
          'background:#333;color:#fff;padding:4px 8px;border-radius:0 4px 4px 0;'
        );
        console.log(
          '%c Author: Ryujoxys | GitHub: https://github.com/Ryujoxys/Web2Figma ',
          'color:#888;'
        );
      }
    });

    // Step 3: Inject capture.js
    setStatus('注入捕获脚本...', 'capturing');
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      files: ['vendor/capture.js']
    });
    await new Promise(r => setTimeout(r, 500));

    // Step 4: Capture
    setStatus('捕获页面中...', 'capturing');
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: async () => {
        if (!window.figma?.captureForDesign) return;
        // The capture's returned promise only resolves when the user dismisses
        // its success popup (the "X"). Instead, resolve as soon as the data is
        // actually written to the clipboard, so we never hang waiting on a click.
        await new Promise(resolve => {
          let settled = false;
          const orig = navigator.clipboard.write.bind(navigator.clipboard);
          const finish = () => {
            if (settled) return;
            settled = true;
            navigator.clipboard.write = orig;
            resolve();
          };
          navigator.clipboard.write = async (...args) => {
            try { return await orig(...args); }
            finally { setTimeout(finish, 150); }
          };
          // Fire the capture but don't await it (it blocks until popup dismissal)
          Promise.resolve(
            window.figma.captureForDesign({ selector: 'body', delayMs: 500 })
          ).catch(() => {});
          // Fallback if clipboard.write is never reached
          setTimeout(finish, 8000);
        });
      }
    });

    await new Promise(r => setTimeout(r, 300));

    // Step 5: Restore
    setStatus('恢复页面...', 'capturing');
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        // Clear safety net
        if (window.__captureSafetyNet) {
          clearTimeout(window.__captureSafetyNet);
          delete window.__captureSafetyNet;
        }
        if (!window.__capturedOriginals) return;
        window.__capturedOriginals.forEach(({ type, el, src, srcset, display }) => {
          try {
            if (type === 'img' && src) el.src = src;
            if (type === 'imgSrcset' && srcset) el.srcset = srcset;
            if (type === 'bg') el.style.removeProperty('background-image');
            if (type === 'iconFont' || type === 'canvas' || type === 'video') {
              el.style.display = display || '';
            }
          } catch (e) {}
        });
        // Remove inserted elements by marker
        document.querySelectorAll('[data-capture-inserted]').forEach(el => el.remove());
        document.querySelectorAll('[data-shadow-host]').forEach(el => el.remove());
        delete window.__capturedOriginals;
        const fo = document.getElementById('__capture_font_override');
        if (fo) fo.remove();
        // Auto-dismiss Figma capture's own success/toolbar overlay
        const fh = document.getElementById('__figma_capture_toolbar_host__');
        if (fh) fh.remove();
      }
    });

    setStatus('捕获完成！数据已复制到剪贴板', 'done');
    btnTextEl.textContent = '完成 ✓';
    captureBtn.classList.remove('loading');
    setTimeout(() => window.close(), 2000);

  } catch (err) {
    setStatus('错误: ' + err.message, 'error');
    resetButton();
  }
});

function resetButton() {
  captureBtn.disabled = false;
  captureBtn.classList.remove('loading');
  btnTextEl.textContent = '捕获页面';
  setProgress(null);
}
