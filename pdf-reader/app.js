'use strict';
/* قارئ PDF — offline PDF reader with Arabic read-aloud. */
(function () {
  const $ = (s) => document.querySelector(s);

  const cv = $('#cv');
  const textView = $('#textView');
  const modeTextBtn = $('#modeText');
  const modeImageBtn = $('#modeImage');
  const nativeBtn = $('#nativeBtn');
  const ctx = cv.getContext('2d', { alpha: false });
  const viewer = $('#viewer');
  const emptyBox = $('#empty');
  const pageInput = $('#pageInput');
  const pageTotal = $('#pageTotal');
  const prevBtn = $('#prevBtn');
  const nextBtn = $('#nextBtn');
  const zoomInBtn = $('#zoomIn');
  const zoomOutBtn = $('#zoomOut');
  const zoomFitBtn = $('#zoomFit');
  const zoomLabel = $('#zoomLabel');
  const speakBtn = $('#speakBtn');
  const stopBtn = $('#stopBtn');
  const rateSel = $('#rateSel');
  const fileInput = $('#fileInput');
  const openBtn = $('#openBtn');
  const emptyBtn = $('#emptyBtn');
  const toastEl = $('#toast');

  const S = {
    pdf: null,
    fileName: '',
    page: 1,
    pageCount: 0,
    scale: 1,
    fitScale: 1,
    userScale: 1,
    renderTask: null,
    renderToken: 0,
    pageTexts: new Map(),
    fileBlobUrl: null,
    textLooksBroken: false,
    // speech
    speaking: false,
    paused: false,
    rate: 1,
    chunksLeft: 0,
    utterStarted: 0,
    utterEnded: 0,
    speakToken: 0,
    autoNav: false,
    mode: 'text',
    textSize: 23,
    voice: null,
    wakeLock: null
  };
  // test hook
  window.__pdfReader = S;

  if (window.pdfjsLib && !window.__noWorkerFile) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = './pdf.worker.min.js';
  }

  /* ---------------- ui helpers ---------------- */
  let toastTimer = null;
  function toast(msg, warn) {
    toastEl.textContent = msg;
    toastEl.classList.toggle('warn', !!warn);
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3200);
  }

  function setEnabled(on) {
    [prevBtn, nextBtn, zoomInBtn, zoomOutBtn, zoomFitBtn, speakBtn, modeTextBtn, modeImageBtn].forEach((b) => {
      if (b === prevBtn || b === nextBtn) return; // handled in updateNav
      b.disabled = !on;
    });
    pageInput.disabled = !on;
  }

  function updateNav() {
    const has = !!S.pdf;
    pageInput.disabled = !has;
    prevBtn.disabled = !has || S.page <= 1;
    nextBtn.disabled = !has || S.page >= S.pageCount;
    zoomInBtn.disabled = !has;
    zoomOutBtn.disabled = !has;
    zoomFitBtn.disabled = !has;
    speakBtn.disabled = !has;
    modeTextBtn.disabled = !has;
    modeImageBtn.disabled = !has;
    if (nativeBtn) nativeBtn.disabled = !has;
    const dl = document.getElementById('downloadBtn');
    if (dl) dl.disabled = !has;
  }

  /* ---------------- rendering ---------------- */
  async function render() {
    if (!S.pdf) return;
    const token = ++S.renderToken;
    if (S.renderTask) {
      try { S.renderTask.cancel(); } catch (e) {}
      S.renderTask = null;
    }
    let page;
    try {
      page = await S.pdf.getPage(S.page);
    } catch (e) {
      return;
    }
    if (token !== S.renderToken) return;

    const vp = page.getViewport({ scale: S.scale });
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    cv.width = Math.max(1, Math.floor(vp.width * dpr));
    cv.height = Math.max(1, Math.floor(vp.height * dpr));
    cv.style.width = Math.floor(vp.width) + 'px';
    cv.style.height = Math.floor(vp.height) + 'px';

    const task = page.render({
      canvasContext: ctx,
      viewport: vp,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null
    });
    S.renderTask = task;
    try {
      await task.promise;
    } catch (e) {
      if (!e || e.name !== 'RenderingCancelledException') console.warn(e);
      return;
    }
    if (token !== S.renderToken) return;
    S.renderTask = null;
    S.renderedPage = S.page;
    zoomLabel.textContent = Math.round(S.scale * 100) + '%';
    pageInput.value = S.page;
    updateNav();
  }

  async function fitToWidth() {
    if (!S.pdf) return;
    const page = await S.pdf.getPage(S.page);
    const base = page.getViewport({ scale: 1 });
    const avail = Math.max(120, viewer.clientWidth - 22);
    S.fitScale = avail / base.width;
    S.userScale = 1;
    S.scale = S.fitScale;
    await render();
    viewer.scrollTop = 0;
    viewer.scrollLeft = 0;
  }

  async function zoomBy(factor) {
    if (!S.pdf) return;
    const next = Math.min(6, Math.max(0.35, S.userScale * factor));
    if (Math.abs(next - S.userScale) < 0.001) return;
    S.userScale = next;
    S.scale = S.fitScale * S.userScale;
    await render();
  }

  /* ---------------- text view ---------------- */
  const ARABIC_CHAR = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;

  function arabicShare(text) {
    const letters = (text || '').replace(/[^\p{L}]/gu, '');
    if (!letters) return 0;
    const ar = (letters.match(/[\u0600-\u06FF]/g) || []).length;
    return ar / letters.length;
  }

  // A text layer can be present and still be unusable (wrong glyph mapping):
  // lots of one-letter tokens, stray marks, no real words.
  function textLooksBroken(text) {
    const tokens = String(text || '').split(/\s+/).filter(Boolean);
    if (tokens.length < 12) return true;
    let singles = 0, marks = 0, words = 0;
    for (const t of tokens) {
      if (t.length === 1) singles++;
      if (/[\u064B-\u065F\u0670\u0640]/.test(t)) marks++;
      if (t.length >= 2 && /[\u0600-\u06FF]/.test(t)) words++;
    }
    const n = tokens.length;
    if (singles / n > 0.22) return true;
    if (marks / n > 0.3) return true;
    if (words / n < 0.55) return true;
    return false;
  }

  function paragraphsFromText(text) {
    const lines = String(text).split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return [];
    const lens = lines.map((l) => l.length).sort((a, b) => a - b);
    const median = lens[Math.floor(lens.length / 2)] || 40;
    const out = [];
    let cur = '';
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      cur = cur ? cur + ' ' + line : line;
      const endsSentence = /[.!?؟۔:،]\s*$/.test(line);
      const short = line.length < median * 0.55;
      const next = lines[i + 1];
      if (endsSentence || short || !next) {
        out.push(cur);
        cur = '';
      }
    }
    if (cur) out.push(cur);
    return out;
  }

  async function showText() {
    if (!S.pdf) return;
    let text = '';
    try { text = await getPageText(S.page); } catch (e) { text = ''; }
    const paras = paragraphsFromText(text);
    textView.innerHTML = '';
    if (!paras.length) {
      const p = document.createElement('p');
      p.textContent = 'الصفحة دي مافيهاش نص مقروء (يمكن تكون صورة ممسوحة). جرّب "صورة الصفحة".';
      textView.appendChild(p);
    } else {
      for (const t of paras) {
        const p = document.createElement('p');
        p.textContent = t;
        textView.appendChild(p);
      }
    }
    textView.style.fontSize = S.textSize + 'px';
    zoomLabel.textContent = S.textSize + 'px';
    textView.classList.add('show');
    cv.classList.remove('show');
    pageInput.value = S.page;
    updateNav();
  }

  function showImage() {
    textView.classList.remove('show');
    cv.classList.add('show');
    return render();
  }

  function showCurrent() {
    return S.mode === 'text' ? showText() : showImage();
  }

  function setMode(mode) {
    S.mode = mode;
    const hint = document.getElementById('modeHint');
    if (hint) hint.textContent = mode === 'text' ? 'بتشوف النص' : 'بتشوف صورة الصفحة';
    modeTextBtn.classList.toggle('on', mode === 'text');
    modeImageBtn.classList.toggle('on', mode === 'image');
    zoomFitBtn.textContent = mode === 'text' ? 'حجم عادي' : 'ملء العرض';
    if (!S.pdf) return;
    return showCurrent();
  }

  function openBlob(download) {
    if (!S.fileBlobUrl) { toast('افتح ملف الأول'); return; }
    const a = document.createElement('a');
    a.href = S.fileBlobUrl;
    if (download) {
      a.download = S.fileName || 'document.pdf';
    } else {
      a.target = '_blank';
      a.rel = 'noopener';
    }
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast(download ? 'بننزّل الملف… افتحه من التنزيلات' : 'بنفتح الملف في عارض الموبايل…');
  }

  if (nativeBtn) nativeBtn.addEventListener('click', () => openBlob(false));
  const dlBtn = $('#downloadBtn');
  if (dlBtn) dlBtn.addEventListener('click', () => openBlob(true));

  modeTextBtn.addEventListener('click', () => setMode('text'));
  modeImageBtn.addEventListener('click', () => setMode('image'));

  /* ---------------- navigation ---------------- */
  async function goTo(n) {
    if (!S.pdf) return;
    n = Math.round(Number(n));
    if (!isFinite(n)) return;
    n = Math.min(S.pageCount, Math.max(1, n));
    if (n === S.page && S.renderedPage === n) {
      pageInput.value = S.page;
      return;
    }
    S.page = n;
    pageInput.value = n;
    await showCurrent();
    viewer.scrollTop = 0;
    viewer.scrollLeft = 0;
  }

  async function manualGoTo(n) {
    if (S.speaking) stopSpeaking('وقفت القراءة');
    await goTo(n);
  }

  prevBtn.addEventListener('click', () => manualGoTo(S.page - 1));
  nextBtn.addEventListener('click', () => manualGoTo(S.page + 1));
  function textZoom(factor) {
    S.textSize = Math.min(42, Math.max(15, Math.round(S.textSize * factor)));
    textView.style.fontSize = S.textSize + 'px';
    zoomLabel.textContent = S.textSize + 'px';
  }
  zoomInBtn.addEventListener('click', () => { if (S.mode === 'text') textZoom(1.15); else zoomBy(1.25); });
  zoomOutBtn.addEventListener('click', () => { if (S.mode === 'text') textZoom(0.87); else zoomBy(0.8); });
  zoomFitBtn.addEventListener('click', () => {
    if (!S.pdf) return;
    if (S.mode === 'text') { S.textSize = 23; textView.style.fontSize = '23px'; zoomLabel.textContent = '23px'; }
    else fitToWidth();
  });

  pageInput.addEventListener('change', () => manualGoTo(pageInput.value));
  pageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); pageInput.blur(); manualGoTo(pageInput.value); }
  });

  document.addEventListener('keydown', (e) => {
    if (document.activeElement === pageInput) return;
    if (e.key === 'ArrowLeft' || e.key === 'PageDown') { manualGoTo(S.page + 1); }
    else if (e.key === 'ArrowRight' || e.key === 'PageUp') { manualGoTo(S.page - 1); }
  });

  /* ---------------- pinch + swipe ---------------- */
  let pinch = null;
  let swipe = null;

  viewer.addEventListener('touchstart', (e) => {
    if (!S.pdf) return;
    if (e.touches.length === 2) {
      const [a, b] = e.touches;
      pinch = {
        dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
        scale: S.scale,
        fit: S.fitScale
      };
      swipe = null;
    } else if (e.touches.length === 1) {
      const t = e.touches[0];
      swipe = { x: t.clientX, y: t.clientY, t: Date.now() };
    }
  }, { passive: true });

  viewer.addEventListener('touchmove', (e) => {
    if (pinch && e.touches.length === 2) {
      const [a, b] = e.touches;
      const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      if (pinch.dist > 0) {
        const s = Math.min(6, Math.max(0.35, pinch.scale * (d / pinch.dist)));
        S.scale = s;
        S.userScale = s / pinch.fit;
        // live preview: resize canvas in CSS only, re-render crisp on release
        const w = Math.round(cv.width / Math.min(window.devicePixelRatio || 1, 2.5));
        cv.style.width = Math.round(w * S.scale / pinch.scale) + 'px';
        cv.style.height = 'auto';
      }
      e.preventDefault();
    }
  }, { passive: false });

  viewer.addEventListener('touchend', (e) => {
    if (pinch && e.touches.length < 2) {
      pinch = null;
      render();
      return;
    }
    if (swipe && e.changedTouches.length === 1) {
      const t = e.changedTouches[0];
      const dx = t.clientX - swipe.x;
      const dy = t.clientY - swipe.y;
      const dt = Date.now() - swipe.t;
      const zoomed = S.scale > S.fitScale * 1.05;
      if (!zoomed && Math.abs(dx) > 65 && Math.abs(dy) < 55 && dt < 900) {
        if (dx < 0) manualGoTo(S.page + 1); // swipe left -> next page
        else manualGoTo(S.page - 1);
      }
      swipe = null;
    }
  }, { passive: true });

  window.addEventListener('resize', () => {
    if (S.pdf && !pinch) fitToWidth();
  });

  /* ---------------- open file ---------------- */
  openBtn.addEventListener('click', () => fileInput.click());
  emptyBtn.addEventListener('click', () => fileInput.click());

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (!file) return;
    await openFile(file);
  });

  async function openFile(file) {
    const nameOk = /\.pdf$/i.test(file.name || '');
    const typeOk = !file.type || /pdf/i.test(file.type);
    if (!nameOk && !typeOk) {
      toast('الملف ده مش PDF. اختار ملف بينتهي بـ pdf.', true);
      return;
    }
    let buf;
    try {
      buf = await file.arrayBuffer();
    } catch (e) {
      toast('مش قادر أقرا الملف', true);
      return;
    }
    const head = new Uint8Array(buf.slice(0, 5));
    const magic = String.fromCharCode.apply(null, Array.from(head));
    if (magic !== '%PDF-') {
      toast('الملف ده مش PDF حقيقي', true);
      return;
    }
    if (S.speaking) stopSpeaking();
    try {
      if (S.fileBlobUrl) URL.revokeObjectURL(S.fileBlobUrl);
      S.fileBlobUrl = URL.createObjectURL(new Blob([buf], { type: 'application/pdf' }));
      S.fileName = file.name || 'document.pdf';
    } catch (e) { S.fileBlobUrl = null; }
    toast('بفتح الملف…');
    try {
      const doc = await pdfjsLib.getDocument({ data: new Uint8Array(buf), isEvalSupported: false }).promise;
      S.pdf = doc;
      S.pageCount = doc.numPages;
      S.page = 1;
      S.pageTexts.clear();
      S.fileName = file.name || '';
      S.renderedPage = 0;
      emptyBox.style.display = 'none';
      cv.classList.add('show');
      pageTotal.textContent = '/ ' + doc.numPages;
      pageInput.max = doc.numPages;
      pageInput.value = 1;
      updateNav();
      let firstText = '';
      try { firstText = await getPageText(1); } catch (e) { firstText = ''; }
      // Arabic documents: the text view is the reliable one, pdf.js glyph
      // rendering mangles unshaped/ligature-heavy Arabic. But when the PDF's
      // own text layer is broken (wrong glyph mapping) show the page instead.
      S.textLooksBroken = textLooksBroken(firstText);
      S.mode = (arabicShare(firstText) > 0.25 && !S.textLooksBroken) ? 'text' : 'image';
      modeTextBtn.classList.toggle('on', S.mode === 'text');
      modeImageBtn.classList.toggle('on', S.mode === 'image');
      zoomFitBtn.textContent = S.mode === 'text' ? 'حجم عادي' : 'ملء العرض';
      const hint0 = document.getElementById('modeHint');
      if (hint0) hint0.textContent = S.mode === 'text' ? 'بتشوف النص' : 'بتشوف صورة الصفحة';
      await fitToWidth();
      await showCurrent();
      updateNav();
      if (S.textLooksBroken) {
        toast('نص الملف ده مش سليم، فبنعرض الصفحة زي ما هي · لو مش واضحة جرّب "عارض الجهاز"');
      } else {
        toast('الملف اتفتح · ' + doc.numPages + ' صفحة');
      }
    } catch (e) {
      console.warn(e);
      const msg = e && e.name === 'PasswordException'
        ? 'الملف متقفل بكلمة سر، مش قادر أفتحه'
        : 'مش قادر أفتح الملف ده';
      toast(msg, true);
    }
  }

  /* ---------------- text extraction ---------------- */
  const PRESENTATION_FORMS = /[\uFB50-\uFDFF\uFE70-\uFEFF]/;

  // Build readable lines from pdf.js text items. Arabic PDFs are often drawn in
  // visual order (left to right) with presentation-form glyphs, so those lines
  // are reversed back into logical order; latin text is left as it comes.
  function itemsToText(items) {
    if (!items || !items.length) return '';

    // 1. group items into lines by vertical position
    const lines = [];
    for (const it of items) {
      if (!it.transform) continue;
      const x = it.transform[4];
      const y = it.transform[5];
      const h = Math.abs(it.transform[3]) || it.height || 10;
      const str = it.str || '';
      if (!str) continue;
      let line = null;
      for (const l of lines) {
        if (Math.abs(l.y - y) <= Math.max(2, h * 0.45)) { line = l; break; }
      }
      if (!line) { line = { y: y, items: [] }; lines.push(line); }
      line.items.push({ x: x, w: it.width || 0, h: h, str: str });
    }
    if (!lines.length) return '';
    lines.sort((a, b) => b.y - a.y);

    // 2. build each line
    const out = [];
    for (const line of lines) {
      line.items.sort((a, b) => a.x - b.x);
      const its = line.items;
      let presCount = 0;
      for (const it of its) if (PRESENTATION_FORMS.test(it.str)) presCount++;
      const visual = presCount * 3 > its.length; // most glyphs are Arabic presentation forms
      const seq = visual ? its.slice().reverse() : its;
      let text = '';
      let prev = null;
      for (const it of seq) {
        if (prev) {
          const gap = visual ? (prev.x - (it.x + it.w)) : (it.x - (prev.x + prev.w));
          if (gap > Math.max(1.2, 0.22 * it.h)) text += ' ';
        }
        text += it.str;
        prev = it;
      }
      text = (text.normalize ? text.normalize('NFKC') : text)
        .replace(/[ \t]+/g, ' ')
        .replace(/\u0649\u0644/g, '\u0644\u0649')
        .replace(/\u0627\u0625\u0644/g, '\u0627\u0644\u0625')
        .replace(/\u0627\u0623\u0644/g, '\u0627\u0644\u0623')
        .replace(/\u0627\u0622\u0644/g, '\u0627\u0644\u0622')
        .trim();
      if (text) out.push(text);
    }
    return out.join('\n');
  }

  async function getPageText(n) {
    if (S.pageTexts.has(n)) return S.pageTexts.get(n);
    const page = await S.pdf.getPage(n);
    const tc = await page.getTextContent();
    const text = itemsToText(tc.items);
    S.pageTexts.set(n, text);
    return text;
  }

  /* ---------------- speech ---------------- */
  function pickVoice() {
    if (!('speechSynthesis' in window)) return null;
    const voices = speechSynthesis.getVoices() || [];
    if (!voices.length) return null;
    return voices.find((v) => /^ar/i.test(v.lang || '')) ||
           voices.find((v) => /arab/i.test(v.name || '')) ||
           null;
  }

  function chunkText(text, max) {
    const clean = String(text).replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    if (clean.length <= max) return [clean];
    let parts;
    try {
      parts = clean.split(/(?<=[.!?؟۔:،])\s+/);
    } catch (e) {
      parts = clean.split(' ');
    }
    const out = [];
    let cur = '';
    for (const p of parts) {
      const candidate = cur ? cur + ' ' + p : p;
      if (candidate.length > max && cur) {
        out.push(cur);
        cur = p;
      } else {
        cur = candidate;
      }
      while (cur.length > max) {
        out.push(cur.slice(0, max));
        cur = cur.slice(max);
      }
    }
    if (cur.trim()) out.push(cur);
    return out.length ? out : [clean];
  }

  function updateSpeakUI() {
    if (!S.speaking) {
      speakBtn.textContent = '🔊 اسمع';
      speakBtn.classList.remove('on');
      stopBtn.hidden = true;
    } else if (S.paused) {
      speakBtn.textContent = '▶ كمّل';
      speakBtn.classList.add('on');
      stopBtn.hidden = false;
    } else {
      speakBtn.textContent = '⏸ وقّف مؤقت';
      speakBtn.classList.add('on');
      stopBtn.hidden = false;
    }
    updateNav();
  }

  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && navigator.wakeLock.request) {
        S.wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch (e) {}
  }
  function releaseWakeLock() {
    try { if (S.wakeLock) S.wakeLock.release(); } catch (e) {}
    S.wakeLock = null;
  }

  function stopSpeaking(msg, warn) {
    S.speakToken++;
    S.speaking = false;
    S.paused = false;
    S.chunksLeft = 0;
    try { speechSynthesis.cancel(); } catch (e) {}
    releaseWakeLock();
    updateSpeakUI();
    if (msg) toast(msg, !!warn);
  }

  function finishSpeaking() {
    stopSpeaking();
    toast('خلصنا القراءة');
  }

  async function startSpeaking() {
    if (!S.pdf) { toast('افتح ملف PDF الأول'); return; }
    if (!('speechSynthesis' in window)) { toast('المتصفح ده مش بيدعم القراءة الصوتية', true); return; }
    if (S.speaking) return;
    S.rate = parseFloat(rateSel.value) || 1;
    S.speaking = true;
    S.paused = false;
    updateSpeakUI();
    requestWakeLock();
    await speakPage(S.page);
  }

  async function speakPage(n) {
    if (!S.speaking) return;
    if (n > S.pageCount) { finishSpeaking(); return; }
    let text = '';
    try { text = await getPageText(n); } catch (e) { text = ''; }
    if (!S.speaking) return;
    if (!text.trim()) {
      if (n < S.pageCount) {
        S.autoNav = true;
        await goTo(n + 1);
        S.autoNav = false;
        return speakPage(n + 1);
      }
      finishSpeaking();
      return;
    }
    if (n !== S.page) {
      S.autoNav = true;
      await goTo(n);
      S.autoNav = false;
    }
    const token = ++S.speakToken;
    const voice = pickVoice();
    S.voice = voice ? voice.name : '';
    const chunks = chunkText(text, 190);
    S.chunksLeft = chunks.length;
    for (let i = 0; i < chunks.length; i++) {
      const u = new SpeechSynthesisUtterance(chunks[i]);
      if (voice) { try { u.voice = voice; } catch (e) {} }
      u.lang = voice && voice.lang ? voice.lang : 'ar-SA';
      u.rate = S.rate;
      u.pitch = 1;
      u.volume = 1;
      u.onstart = () => { if (token === S.speakToken) S.utterStarted++; };
      u.onend = () => {
        if (token !== S.speakToken) return;
        S.utterEnded++;
        S.chunksLeft--;
        if (S.chunksLeft <= 0) onPageSpoken(n);
      };
      u.onerror = (ev) => {
        if (token !== S.speakToken) return;
        const err = ev && ev.error;
        if (err === 'interrupted' || err === 'canceled') return;
        // nothing ever started: this device/browser has no working speech engine
        if (S.utterStarted === 0) {
          stopSpeaking('الصوت مش شغال على الجهاز ده — مفيش صوت عربي متاح', true);
          return;
        }
        S.utterEnded++;
        S.chunksLeft--;
        if (S.chunksLeft <= 0) onPageSpoken(n);
      };
      try { speechSynthesis.speak(u); } catch (e) { console.warn(e); }
    }
    // watchdog: no voice / blocked synthesis
    setTimeout(() => {
      if (token !== S.speakToken) return;
      if (S.utterStarted === 0 && !speechSynthesis.speaking) {
        toast('الجهاز مفيش فيه صوت عربي متاح — القراءة بالصوت مش هتشتغل', true);
      }
    }, 2500);
  }

  function onPageSpoken(n) {
    if (!S.speaking) return;
    if (n < S.pageCount) {
      S.autoNav = true;
      goTo(n + 1).then(() => {
        S.autoNav = false;
        if (S.speaking) speakPage(n + 1);
      });
    } else {
      finishSpeaking();
    }
  }

  speakBtn.addEventListener('click', async () => {
    if (!S.speaking) { await startSpeaking(); return; }
    if (S.paused) {
      try { speechSynthesis.resume(); } catch (e) {}
      S.paused = false;
    } else {
      try { speechSynthesis.pause(); } catch (e) {}
      S.paused = true;
    }
    updateSpeakUI();
  });

  stopBtn.addEventListener('click', () => stopSpeaking('وقفت القراءة'));

  rateSel.addEventListener('change', async () => {
    S.rate = parseFloat(rateSel.value) || 1;
    if (S.speaking) {
      const at = S.page;
      stopSpeaking();
      S.speaking = true;
      S.paused = false;
      updateSpeakUI();
      requestWakeLock();
      await speakPage(at);
    }
  });

  if ('speechSynthesis' in window) {
    speechSynthesis.addEventListener('voiceschanged', () => { S.voice = pickVoice(); });
    S.voice = pickVoice();
  }

  /* ---------------- boot ---------------- */
  const brandEl = document.querySelector('.brand');
  if (brandEl) brandEl.textContent = 'قارئ PDF · الإصدار ٥';
  updateSpeakUI();
  updateNav();

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js')
        .then((reg) => { if (reg && reg.update) reg.update(); })
        .catch((e) => console.warn('SW', e));
    });
  }

  // test / debug hooks
  S.goTo = goTo;
  S.startSpeaking = startSpeaking;
  S.stopSpeaking = stopSpeaking;
  S.pageFinished = () => onPageSpoken(S.page);
  S.render = render;
  S.setMode = setMode;
  S.showCurrent = showCurrent;
  S.arabicShare = arabicShare;
  S.textLooksBroken = textLooksBroken;
  S.openNative = () => { if (nativeBtn) nativeBtn.click(); };
  S.paragraphsFromText = paragraphsFromText;
  S.chunkText = chunkText;
  S.itemsToText = itemsToText;
})();
