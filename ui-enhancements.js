(() => {
  'use strict';

  const root = document.documentElement;
  const themeKey = 'fourami-theme-preference-v1';
  const themeSelect = document.getElementById('themePreference');
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  const colorScheme = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function readThemePreference() {
    try { return localStorage.getItem(themeKey) || 'system'; } catch { return 'system'; }
  }

  function applyTheme() {
    const preference = readThemePreference();
    const resolved = preference === 'system' ? (colorScheme && colorScheme.matches ? 'dark' : 'light') : preference;
    root.dataset.theme = resolved;
    root.style.colorScheme = resolved;
    if (themeSelect) themeSelect.value = preference;
    if (themeMeta) themeMeta.content = resolved === 'dark' ? '#100E1B' : '#1556D8';
  }

  if (themeSelect) {
    themeSelect.addEventListener('change', () => {
      const value = ['system', 'light', 'dark'].includes(themeSelect.value) ? themeSelect.value : 'system';
      try { localStorage.setItem(themeKey, value); } catch {}
      applyTheme();
    });
  }
  if (colorScheme) {
    const onSchemeChange = () => { if (readThemePreference() === 'system') applyTheme(); };
    if (colorScheme.addEventListener) colorScheme.addEventListener('change', onSchemeChange);
    else if (colorScheme.addListener) colorScheme.addListener(onSchemeChange);
  }
  applyTheme();

  const guide = document.getElementById('startGuide');
  const guideKey = 'fourami-start-guide-seen-v1';
  const finishGuide = document.getElementById('finishStartGuide');
  const reopenGuide = document.getElementById('restartStartGuide');
  if (guide) {
    try { if (localStorage.getItem(guideKey) === 'done') guide.open = false; } catch {}
    const markGuideSeen = () => { try { localStorage.setItem(guideKey, 'done'); } catch {} };
    guide.addEventListener('toggle', () => { if (!guide.open) markGuideSeen(); });
    finishGuide?.addEventListener('click', () => { guide.open = false; markGuideSeen(); guide.querySelector('summary')?.focus(); });
    reopenGuide?.addEventListener('click', () => { guide.open = true; guide.querySelector('summary')?.focus(); });
  }

  let installPrompt = null;
  const installButton = document.getElementById('installAppButton');
  const installStatus = document.getElementById('installStatus');
  const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (installButton) installButton.hidden = isStandalone();
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    installPrompt = event;
    if (installButton && !isStandalone()) installButton.hidden = false;
  });
  installButton?.addEventListener('click', async () => {
    if (!installPrompt) {
      if (installStatus) installStatus.textContent = 'برای نصب، منوی مرورگر را باز کن و «افزودن به صفحهٔ اصلی» را بزن.';
      return;
    }
    installPrompt.prompt();
    const choice = await installPrompt.userChoice;
    installPrompt = null;
    installButton.hidden = true;
    if (installStatus) installStatus.textContent = choice?.outcome === 'accepted' ? 'برنامه به صفحهٔ اصلی افزوده شد.' : 'هر وقت خواستی از منوی مرورگر دوباره نصب را انتخاب کن.';
  });
  window.addEventListener('appinstalled', () => {
    if (installButton) installButton.hidden = true;
    if (installStatus) installStatus.textContent = 'برنامه با موفقیت نصب شد.';
  });

  const readButton = document.getElementById('readCurrentText');
  const readStatus = document.getElementById('readAloudStatus');
  const readTargets = [
    '#bookView:not(.hidden)', '#otherSubjectsView:not(.hidden)', '#assignmentsStudentView:not(.hidden)',
    '#studentReportView:not(.hidden)', '#profileView:not(.hidden)', '#studentHomeView:not(.hidden)', '#remindersView:not(.hidden)'
  ];
  function currentReadableText() {
    const source = readTargets.map(selector => document.querySelector(selector)).find(Boolean);
    if (!source) return '';
    const clone = source.cloneNode(true);
    clone.querySelectorAll('button, input, select, textarea, script, style, [aria-hidden="true"], .hidden').forEach(node => node.remove());
    return String(clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
  }
  readButton?.addEventListener('click', () => {
    if (!('speechSynthesis' in window) || !('SpeechSynthesisUtterance' in window)) {
      if (readStatus) readStatus.textContent = 'خواندن صوتی در این مرورگر پشتیبانی نمی‌شود.';
      return;
    }
    if (window.speechSynthesis.speaking) {
      window.speechSynthesis.cancel();
      readButton.setAttribute('aria-pressed', 'false');
      if (readStatus) readStatus.textContent = 'خواندن متوقف شد.';
      return;
    }
    const text = currentReadableText();
    if (!text) {
      if (readStatus) readStatus.textContent = 'متنی برای خواندن در این بخش پیدا نشد.';
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text.slice(0, 6000));
    utterance.lang = 'fa-IR';
    utterance.rate = 0.9;
    const voices = window.speechSynthesis.getVoices();
    const persianVoice = voices.find(voice => /^fa(?:-|$)/i.test(voice.lang));
    if (persianVoice) utterance.voice = persianVoice;
    utterance.onstart = () => {
      readButton.setAttribute('aria-pressed', 'true');
      if (readStatus) readStatus.textContent = 'در حال خواندن متن این بخش…';
    };
    utterance.onend = utterance.onerror = () => {
      readButton.setAttribute('aria-pressed', 'false');
      if (readStatus) readStatus.textContent = 'خواندن صوتی پایان یافت.';
    };
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && window.speechSynthesis?.speaking) window.speechSynthesis.cancel();
  });
})();
