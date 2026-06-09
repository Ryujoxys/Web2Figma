// Shared capture pipeline used by the popup, the context menu and the element picker.
// onStatus({ text, type, progress }) lets each caller render progress its own way
// (popup UI vs. toolbar badge).

const FIGMA_OVERLAY_HOST = '__figma_capture_toolbar_host__';

// #9 - Add timeout to image fetch
function fetchImageAsDataUrl(url, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { signal: controller.signal })
    .then(resp => resp.blob())
    .then(blob => new Promise(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    }))
    .catch(() => null)
    .finally(() => clearTimeout(timer));
}

export async function captureToFigma({
  tabId,
  tabUrl,
  downloadImages = true,
  fontOverride = false,
  selector = 'body',
  onStatus = () => {},
}) {
  const status = (text, type = 'capturing', progress = null) => onStatus({ text, type, progress });

  if (tabUrl && (tabUrl.startsWith('chrome://') || tabUrl.startsWith('chrome-extension://') || tabUrl.startsWith('about:'))) {
    throw new Error('无法在浏览器内置页面使用');
  }

  // Step 0: Preload lazy-loaded content by scrolling through the page (#1)
  status('预加载页面内容…');
  await chrome.scripting.executeScript({
    target: { tabId },
    func: async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const startY = window.scrollY;
      const step = Math.max(300, window.innerHeight * 0.8);
      let guard = 0;
      for (let y = 0; y < document.documentElement.scrollHeight && guard < 60; y += step, guard++) {
        window.scrollTo(0, y);
        await sleep(120);
      }
      window.scrollTo(0, startY);
      await sleep(250);
    },
  });

  // Step 1: Collect and download images (optional)
  const replacements = [];
  if (downloadImages) {
    status('收集图片资源…');
    const [imgResults] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const imgs = [];
        document.querySelectorAll('img').forEach(img => {
          const src = img.currentSrc || img.src;
          if (src && !src.startsWith('data:') && !src.startsWith('blob:')) imgs.push(src);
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
      },
    });

    const images = imgResults.result || [];
    if (images.length > 0) {
      const batchSize = 5;
      for (let i = 0; i < images.length; i += batchSize) {
        const batch = images.slice(i, i + batchSize);
        const done = Math.min(i + batchSize, images.length);
        status(`下载图片 ${done}/${images.length}`, 'capturing', done / images.length * 100);
        const results = await Promise.all(batch.map(src => fetchImageAsDataUrl(src).then(d => ({ src, dataUrl: d }))));
        replacements.push(...results.filter(r => r.dataUrl));
      }
    }
  }

  // Step 2: Pre-process the page
  status('预处理页面元素…');
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (replacements, fontOverride) => {
      window.__capturedOriginals = [];
      const origPush = (type, el, data) => window.__capturedOriginals.push({ type, el, ...data });

      // --- Font override ---
      if (fontOverride) {
        const fontCss = document.createElement('style');
        fontCss.id = '__capture_font_override';
        fontCss.textContent = `
          *, *::before, *::after { font-family: 'PingFang SC' !important; }
        `;
        document.head.appendChild(fontCss);
      }

      // --- Remove cookie / consent / GDPR banners (#3) ---
      // Only touch fixed/sticky overlays whose id/class/label looks like a consent banner,
      // so real page content is never hidden.
      const consentRe = /cookie|consent|gdpr|cmp|onetrust|truste|didomi|cookiebot|usercentrics|privacy[-_ ]?(banner|notice|bar)/i;
      const knownConsent = '#onetrust-banner-sdk, #onetrust-consent-sdk, #CybotCookiebotDialog, .cc-window, .cookie-banner, .cookie-consent, .cookie-notice, .gdpr, [aria-label*="cookie" i]';
      document.querySelectorAll('div, section, aside, dialog, [role="dialog"]').forEach(el => {
        const cs = getComputedStyle(el);
        if (cs.position !== 'fixed' && cs.position !== 'sticky') return;
        const idClass = (el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '');
        const matched = consentRe.test(idClass) || consentRe.test(el.getAttribute('aria-label') || '') || el.matches(knownConsent);
        if (matched) {
          origPush('hidden', el, { display: el.style.getPropertyValue('display'), prio: el.style.getPropertyPriority('display') });
          el.style.setProperty('display', 'none', 'important');
        }
      });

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
        'feather', 'bootstrap-icons', 'heroicons', 'phosphor',
      ];
      const usesIconFont = el => {
        const ff = (getComputedStyle(el).fontFamily || '').toLowerCase();
        return iconFontNames.some(name => ff.includes(name));
      };
      const getIconName = el => {
        const classStr = el.className && typeof el.className === 'string' ? el.className : '';
        const iconClass = classStr.match(/(?:fa-|icon-|iconfont-|anticon-|el-icon-|mdi-)([a-z0-9-]+)/i);
        if (iconClass) return iconClass[1];
        if (el.getAttribute('data-icon')) return el.getAttribute('data-icon');
        if (el.getAttribute('aria-label')) return el.getAttribute('aria-label');
        return classStr ? classStr.split(/\s+/).pop() : el.tagName.toLowerCase();
      };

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

      // --- De-duplicate fixed elements on long captures (#6) ---
      // position:fixed elements get pinned to the viewport and repeat through a
      // full-page capture; anchor them to the document instead, then restore.
      document.querySelectorAll('*').forEach(el => {
        if (el.hasAttribute('data-capture-inserted')) return;
        if (getComputedStyle(el).position === 'fixed') {
          origPush('fixed', el, { pos: el.style.getPropertyValue('position'), prio: el.style.getPropertyPriority('position') });
          el.style.setProperty('position', 'absolute', 'important');
        }
      });

      // #4 - Safety net: auto-restore after 30s if the caller dies unexpectedly
      window.__captureSafetyNet = setTimeout(() => {
        if (window.__restoreCapture) window.__restoreCapture();
      }, 30000);

      // Single restore routine shared by safety-net and the explicit restore step
      window.__restoreCapture = () => {
        if (!window.__capturedOriginals) return;
        window.__capturedOriginals.forEach(({ type, el, src, srcset, display, prio, pos }) => {
          try {
            if (type === 'img' && src) el.src = src;
            if (type === 'imgSrcset' && srcset) el.srcset = srcset;
            if (type === 'bg') el.style.removeProperty('background-image');
            if (type === 'iconFont' || type === 'canvas' || type === 'video') el.style.display = display || '';
            if (type === 'hidden') {
              el.style.removeProperty('display');
              if (display) el.style.setProperty('display', display, prio || '');
            }
            if (type === 'fixed') {
              el.style.removeProperty('position');
              if (pos) el.style.setProperty('position', pos, prio || '');
            }
          } catch (e) {}
        });
        document.querySelectorAll('[data-capture-inserted]').forEach(el => el.remove());
        document.querySelectorAll('[data-shadow-host]').forEach(el => el.remove());
        document.querySelectorAll('[data-w2f-target]').forEach(el => el.removeAttribute('data-w2f-target'));
        delete window.__capturedOriginals;
        const fo = document.getElementById('__capture_font_override');
        if (fo) fo.remove();
        if (window.__captureSafetyNet) { clearTimeout(window.__captureSafetyNet); delete window.__captureSafetyNet; }
      };
    },
    args: [replacements, fontOverride],
  });

  // Step 2.5: Console signature inside the page
  await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => {
      console.log(
        '%c Web2Figma %c v1.5.0 ',
        'background:#e94560;color:#fff;padding:4px 8px;border-radius:4px 0 0 4px;font-weight:bold;',
        'background:#333;color:#fff;padding:4px 8px;border-radius:0 4px 4px 0;'
      );
      console.log('%c Author: Ryujoxys | GitHub: https://github.com/Ryujoxys/Web2Figma ', 'color:#888;');
    },
  });

  // Step 3: Inject capture.js
  status('注入捕获脚本…');
  await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    files: ['vendor/capture.js'],
  });
  await new Promise(r => setTimeout(r, 500));

  // Step 4: Capture. Resolve as soon as the clipboard is written (success) or
  // capture.js reports a failure — never block on the success popup's "X" (#5).
  status('捕获页面中…');
  const [capRes] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: async (sel) => {
      if (!window.figma?.captureForDesign) return { ok: false, error: '捕获脚本未加载' };
      return await new Promise(resolve => {
        let settled = false;
        const orig = navigator.clipboard.write.bind(navigator.clipboard);
        const finish = res => {
          if (settled) return;
          settled = true;
          navigator.clipboard.write = orig;
          resolve(res);
        };
        navigator.clipboard.write = async (...a) => {
          try { return await orig(...a); }
          finally { setTimeout(() => finish({ ok: true }), 150); }
        };
        Promise.resolve(window.figma.captureForDesign({ selector: sel, delayMs: 500 }))
          .then(r => { if (r && r.success === false) finish({ ok: false, error: r.error || '捕获失败' }); })
          .catch(e => finish({ ok: false, error: String((e && e.message) || e) }));
        setTimeout(() => finish({ ok: false, error: '捕获超时' }), 12000);
      });
    },
    args: [selector],
  });

  await new Promise(r => setTimeout(r, 300));

  // Step 5: Restore page + dismiss Figma's own success overlay
  status('恢复页面…');
  await chrome.scripting.executeScript({
    target: { tabId },
    func: hostId => {
      if (window.__restoreCapture) window.__restoreCapture();
      const fh = document.getElementById(hostId);
      if (fh) fh.remove();
    },
    args: [FIGMA_OVERLAY_HOST],
  });

  if (capRes?.result && capRes.result.ok === false) {
    throw new Error(capRes.result.error || '捕获失败');
  }
}
