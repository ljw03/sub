(() => {
  if (window.__ntpLoaded) return;
  window.__ntpLoaded = true;

  // ==========================================
  // 0. 공용 헬퍼
  // ==========================================
  const MAX_SUB_TEXT_LEN = 3000000; // 자막이 아닌 거대한 응답은 무시
  const MAX_SUB_BYTES = 1500000;

  const sameLang = (a, b) =>
    !!a && !!b && a.toLowerCase().split('-')[0] === b.toLowerCase().split('-')[0];

  function getVideoIdFromPath() {
    const m = location.pathname.match(/^\/watch\/(\d+)/);
    return m ? m[1] : null;
  }

  function getNetflixPlayer() {
    try {
      const videoPlayer = window.netflix?.appContext?.state?.playerApp?.getAPI()?.videoPlayer;
      const sessionId = videoPlayer?.getAllPlayerSessionIds?.()[0];
      return sessionId ? videoPlayer.getVideoPlayerBySessionId?.(sessionId) : null;
    } catch (e) {
      return null;
    }
  }

  function getCurrentTrackLang() {
    try {
      return getNetflixPlayer()?.getTimedTextTrack?.()?.bcp47 || null;
    } catch (e) {
      return null;
    }
  }

  // ==========================================
  // 1. 네트워크 자막 인터셉터 & 타임스탬프 정규화
  // ==========================================
  const capturedSubtitles = {};

  // 맞닿거나 겹치는 자막이 동시에 보이지 않도록 최소 간격(0.02초) 확보
  function normalizeCues(cues) {
    if (cues.length <= 1) return cues;
    cues.sort((a, b) => a.start - b.start);

    const normalized = [];
    for (let i = 0; i < cues.length; i++) {
      const curr = { ...cues[i] };
      const next = cues[i + 1];
      if (next && curr.end >= next.start - 0.02) {
        curr.end = Math.max(curr.start + 0.05, next.start - 0.02);
      }
      normalized.push(curr);
    }
    return normalized;
  }

  function parseTTML(xmlText) {
    const cues = [];
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(xmlText, 'text/xml');
      const pNodes = doc.querySelectorAll('p');
      if (pNodes.length === 0) return [];

      const parseTime = (val) => {
        if (!val) return 0;
        if (val.endsWith('t')) return parseInt(val.slice(0, -1), 10) / 10000000;
        const parts = val.split(':');
        if (parts.length === 3) {
          return parseInt(parts[0]) * 3600 + parseInt(parts[1]) * 60 + parseFloat(parts[2]);
        }
        return parseFloat(val) || 0;
      };

      pNodes.forEach(p => {
        const start = parseTime(p.getAttribute('begin'));
        const end = parseTime(p.getAttribute('end'));
        const clone = p.cloneNode(true);
        clone.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
        const text = (clone.textContent || '').trim();
        if (text && end > start) {
          cues.push({ start, end, text });
        }
      });
    } catch (e) {}
    return normalizeCues(cues);
  }

  function parseVTT(vttText) {
    const cues = [];
    const blocks = vttText.split(/\r?\n\r?\n/);
    const timeRegex = /(\d{2}:)?(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(\d{2}:)?(\d{2}):(\d{2})[.,](\d{3})/;

    for (const block of blocks) {
      const lines = block.split(/\r?\n/);
      const timeLineIdx = lines.findIndex(l => timeRegex.test(l));
      if (timeLineIdx === -1) continue;

      const m = lines[timeLineIdx].match(timeRegex);
      const start = (parseInt(m[1] || 0) * 3600) + (parseInt(m[2]) * 60) + parseInt(m[3]) + (parseInt(m[4]) / 1000);
      const end = (parseInt(m[5] || 0) * 3600) + (parseInt(m[6]) * 60) + parseInt(m[7]) + (parseInt(m[8]) / 1000);
      const text = lines.slice(timeLineIdx + 1).join('\n').replace(/<[^>]+>/g, '').trim();

      if (text && end > start) cues.push({ start, end, text });
    }
    return normalizeCues(cues);
  }

  function processInterceptedText(url, text) {
    if (!text || text.length < 50 || text.length > MAX_SUB_TEXT_LEN) return;
    let cues = [];
    if (text.includes('<tt') || text.includes('http://www.w3.org/ns/ttml')) {
      cues = parseTTML(text);
    } else if (text.includes('WEBVTT')) {
      cues = parseVTT(text);
    }

    if (cues.length > 5) {
      const langMatch = text.match(/xml:lang="([^"]+)"/i);
      // 언어 정보가 없는 VTT는 현재 선택된 넷플릭스 트랙 언어로 키를 정한다
      const key = langMatch
        ? langMatch[1]
        : (getCurrentTrackLang() || `track_${Object.keys(capturedSubtitles).length + 1}`);
      capturedSubtitles[key] = cues;
      window.dispatchEvent(new CustomEvent('ntp-sub-captured', { detail: { key, cues } }));
    }
  }

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url) {
    this._ntpUrl = url;
    return origOpen.apply(this, arguments);
  };

  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function() {
    this.addEventListener('load', function() {
      try {
        if (this.responseType === '' || this.responseType === 'text') {
          processInterceptedText(this._ntpUrl, this.responseText);
        }
      } catch (e) {}
    });
    return origSend.apply(this, arguments);
  };

  const origFetch = window.fetch;
  window.fetch = async function(...args) {
    const res = await origFetch.apply(this, args);
    try {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      if (url.includes('nflxvideo') || url.includes('timedtext') || url.includes('?o=')) {
        // 영상/오디오 조각 같은 큰 바이너리는 text()로 읽지 않는다
        const ct = res.headers.get('content-type') || '';
        const len = parseInt(res.headers.get('content-length') || '0', 10);
        const isMedia = /^(video|audio|image)\//i.test(ct);
        if (!isMedia && !(len > MAX_SUB_BYTES)) {
          res.clone().text().then(txt => processInterceptedText(url, txt)).catch(() => {});
        }
      }
    } catch (e) {}
    return res;
  };

  // ==========================================
  // 2. 메인 앱 초기화
  // ==========================================
  function initApp() {
    if (!document.body) {
      requestAnimationFrame(initApp);
      return;
    }

    const defaultSettings = {
      isEnabled: true,
      primaryLang: 'en',
      secondaryLang: 'ko',
      pass1SubMode: 'none',
      pass2SubMode: 'dual',
      leadPaddingSec: 0.30,
      subSyncOffsetSec: 0.0
    };

    let settings = { ...defaultSettings };
    try {
      const saved = JSON.parse(localStorage.getItem('ntp_settings_v3'));
      if (saved) settings = { ...defaultSettings, ...saved };
    } catch (e) {}

    function saveSettings() {
      try {
        localStorage.setItem('ntp_settings_v3', JSON.stringify(settings));
      } catch (e) {}
    }

    // ---------- 상태 ----------
    let phase = 'PASS_1';
    let isRewinding = false;
    let osdHideTimer = null;
    let lastSeekAt = 0;

    // DOM 폴백 상태
    let domCurrentText = '';
    let domStartTime = null;
    let domPass2Seen = false;
    let recentLinesHistory = [];

    // 타임스탬프 상태
    let activeCueIndex = -1;

    // 자막 트랙 로딩 상태
    let trackLoading = false;
    let loadingPromise = null;
    let loadEpoch = 0;
    let initialPreloadDone = false;
    let currentVideoId = getVideoIdFromPath(); // 첫 로드 때 이미 받은 자막을 지우지 않도록 현재 값으로 시작

    const SUB_MODE_LABELS = {
      none: '무자막',
      primary: '기본 자막',
      secondary: '보조 자막',
      dual: '이중 자막'
    };

    // ---------- UI 생성 ----------
    const panel = document.createElement('div');
    panel.id = 'ntp-control-panel';
    panel.style.display = 'none';
    panel.innerHTML = `
      <span id="ntp-status-badge" class="pass-1">🎧 1회차 · 무자막</span>
      <button id="ntp-prev-btn" class="ntp-btn ntp-btn-icon" tabindex="-1" title="이전 대사 (←)">◀</button>
      <button id="ntp-replay-btn" class="ntp-btn ntp-btn-icon" tabindex="-1" title="이 대사 다시 듣기 (R)">↻</button>
      <button id="ntp-next-btn" class="ntp-btn ntp-btn-icon" tabindex="-1" title="다음 대사 (→)">▶</button>
      <button id="ntp-toggle-btn" class="ntp-btn" tabindex="-1" title="학습 모드 ON/OFF (\\)">ON</button>
      <button id="ntp-menu-btn" class="ntp-btn ntp-btn-icon" tabindex="-1" title="설정 메뉴">⚙️</button>
    `;

    const menu = document.createElement('div');
    menu.id = 'ntp-settings-menu';
    menu.innerHTML = `
      <div class="ntp-menu-title">
        <span>학습 및 자막 설정</span>
      </div>

      <div class="ntp-menu-col">
        <label class="ntp-menu-label" for="ntp-opt-primary-lang">기본 언어 (넷플릭스 자막)</label>
        <select id="ntp-opt-primary-lang" class="ntp-select"></select>
      </div>

      <div class="ntp-menu-col">
        <label class="ntp-menu-label" for="ntp-opt-secondary-lang">보조 언어 (이중 자막용)</label>
        <select id="ntp-opt-secondary-lang" class="ntp-select"></select>
        <span class="ntp-hint" id="ntp-sub-status">자막 상태 확인 중...</span>
      </div>

      <div class="ntp-section-divider">
        <div class="ntp-menu-col">
          <label class="ntp-menu-label" for="ntp-opt-pass1">1회차 대사 재생 자막</label>
          <select id="ntp-opt-pass1" class="ntp-select">
            <option value="none">자막 없음 (무자막)</option>
            <option value="primary">기본 자막만</option>
            <option value="secondary">보조 자막만</option>
            <option value="dual">이중 자막 (기본 + 보조)</option>
          </select>
        </div>

        <div class="ntp-menu-col">
          <label class="ntp-menu-label" for="ntp-opt-pass2">2회차 대사 재생 자막</label>
          <select id="ntp-opt-pass2" class="ntp-select">
            <option value="none">자막 없음 (무자막)</option>
            <option value="primary">기본 자막만</option>
            <option value="secondary">보조 자막만</option>
            <option value="dual">이중 자막 (기본 + 보조)</option>
          </select>
        </div>
      </div>

      <div class="ntp-section-divider">
        <div class="ntp-menu-col">
          <label class="ntp-menu-label" for="ntp-opt-pad">
            <span>대사 앞 여유 시간 (말 잘림 방지)</span>
            <strong id="ntp-pad-val">${settings.leadPaddingSec.toFixed(2)}초</strong>
          </label>
          <input type="range" id="ntp-opt-pad" min="0" max="1.2" step="0.05" value="${settings.leadPaddingSec}" />
        </div>

        <div class="ntp-menu-col">
          <label class="ntp-menu-label" for="ntp-opt-sync">
            <span>자막 싱크 보정 (늦게 나올 때 −로)</span>
            <strong id="ntp-sync-val">${settings.subSyncOffsetSec.toFixed(2)}초</strong>
          </label>
          <input type="range" id="ntp-opt-sync" min="-1.5" max="1.5" step="0.05" value="${settings.subSyncOffsetSec}" />
        </div>
      </div>

      <div class="ntp-section-divider">
        <div class="ntp-hint ntp-keys">
          <kbd>←</kbd> 이전 대사 &nbsp; <kbd>→</kbd> 다음 대사<br>
          <kbd>R</kbd> 이 대사 다시 듣기 &nbsp; <kbd>\\</kbd> ON/OFF
        </div>
      </div>
    `;

    const subWrapper = document.createElement('div');
    subWrapper.id = 'ntp-sub-wrapper';

    const secondarySubEl = document.createElement('div');
    secondarySubEl.id = 'ntp-secondary-sub';

    const primarySubEl = document.createElement('div');
    primarySubEl.id = 'ntp-primary-sub';

    subWrapper.appendChild(secondarySubEl);
    subWrapper.appendChild(primarySubEl);

    const toast = document.createElement('div');
    toast.id = 'ntp-toast';

    // 전체화면일 때는 전체화면 요소 안으로 UI를 옮겨야 보인다
    const uiNodes = [panel, menu, subWrapper, toast];
    function mountUI() {
      const fe = document.fullscreenElement;
      const useFs = fe && fe !== document.documentElement && fe !== document.body && fe.tagName !== 'VIDEO';
      const host = useFs ? fe : document.body;
      uiNodes.forEach(n => {
        if (n.parentNode !== host) host.appendChild(n);
      });
    }
    mountUI();
    document.addEventListener('fullscreenchange', mountUI);

    const badge = panel.querySelector('#ntp-status-badge');
    const prevBtn = panel.querySelector('#ntp-prev-btn');
    const replayBtn = panel.querySelector('#ntp-replay-btn');
    const nextBtn = panel.querySelector('#ntp-next-btn');
    const toggleBtn = panel.querySelector('#ntp-toggle-btn');
    const menuBtn = panel.querySelector('#ntp-menu-btn');

    const primaryLangSelect = menu.querySelector('#ntp-opt-primary-lang');
    const secondaryLangSelect = menu.querySelector('#ntp-opt-secondary-lang');
    const subStatusHint = menu.querySelector('#ntp-sub-status');
    const pass1Select = menu.querySelector('#ntp-opt-pass1');
    const pass2Select = menu.querySelector('#ntp-opt-pass2');
    const padInput = menu.querySelector('#ntp-opt-pad');
    const padValText = menu.querySelector('#ntp-pad-val');
    const syncInput = menu.querySelector('#ntp-opt-sync');
    const syncValText = menu.querySelector('#ntp-sync-val');

    pass1Select.value = settings.pass1SubMode;
    pass2Select.value = settings.pass2SubMode;

    // ---------- 토스트 / 패널 자동 숨김 ----------
    let toastTimer = null;
    function showToast(msg) {
      toast.textContent = msg;
      toast.classList.add('show');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => toast.classList.remove('show'), 1400);
    }

    let idleTimer = null;
    function scheduleIdle() {
      const v = document.querySelector('video');
      // 메뉴가 열려 있거나 일시정지 중이면 패널을 계속 보여준다
      if (menu.classList.contains('open') || (v && v.paused)) {
        idleTimer = setTimeout(scheduleIdle, 1000);
        return;
      }
      panel.classList.add('ntp-idle');
    }
    function wakePanel() {
      panel.classList.remove('ntp-idle');
      clearTimeout(idleTimer);
      idleTimer = setTimeout(scheduleIdle, 3000);
    }

    // 패널을 눌러도 포커스가 버튼에 남지 않게 (이후 Space 입력이 버튼을 누르는 것 방지)
    panel.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) e.preventDefault();
    });
    // 전체화면 컨테이너 안에서 클릭이 넷플릭스 재생/일시정지로 새지 않게
    [panel, menu].forEach(el => {
      el.addEventListener('click', (e) => e.stopPropagation());
      el.addEventListener('dblclick', (e) => e.stopPropagation());
    });

    // ---------- 자막 표시 제어 ----------
    function getCurrentSubMode() {
      if (!settings.isEnabled) return 'primary';
      return phase === 'PASS_1' ? settings.pass1SubMode : settings.pass2SubMode;
    }

    function applySubVisibility() {
      if (!settings.isEnabled) {
        document.body.classList.remove('ntp-hide-primary');
        secondarySubEl.style.display = 'none';
        return;
      }

      // 되감기/트랙 로딩 중에는 자막이 깜빡이지 않도록 숨김 유지
      if (isRewinding || trackLoading) {
        document.body.classList.add('ntp-hide-primary');
        secondarySubEl.style.display = 'none';
        return;
      }

      const mode = getCurrentSubMode();
      const showPrimary = mode === 'primary' || mode === 'dual';
      document.body.classList.toggle('ntp-hide-primary', !showPrimary);
    }

    function updateUI() {
      applySubVisibility();

      if (!settings.isEnabled) {
        badge.textContent = '일반 재생 모드';
        badge.className = 'off';
        toggleBtn.textContent = 'OFF';
        return;
      }

      toggleBtn.textContent = 'ON';
      if (phase === 'PASS_1') {
        badge.textContent = `🎧 1회차 · ${SUB_MODE_LABELS[settings.pass1SubMode]}`;
        badge.className = 'pass-1';
      } else {
        badge.textContent = `👀 2회차 · ${SUB_MODE_LABELS[settings.pass2SubMode]}`;
        badge.className = 'pass-2';
      }
    }

    function resetState() {
      phase = 'PASS_1';
      isRewinding = false;
      domCurrentText = '';
      domStartTime = null;
      domPass2Seen = false;
      activeCueIndex = -1;
      updateUI();
    }

    function toggleMode() {
      settings.isEnabled = !settings.isEnabled;
      saveSettings();
      resetState();
      showToast(settings.isEnabled ? '🎧 반복 학습 모드 ON' : '일반 재생 모드');
      if (settings.isEnabled) ensureTracksLoaded();
    }

    // ---------- 자막 트랙 ----------
    function getValidTracks() {
      const player = getNetflixPlayer();
      if (!player || typeof player.getTimedTextTrackList !== 'function') return [];
      const tracks = player.getTimedTextTrackList() || [];
      return tracks.filter(t => t && t.bcp47 && !t.isForcedNarrative && t.trackType !== 'ASSISTIVE');
    }

    function setNetflixTrackByLang(langCode) {
      const player = getNetflixPlayer();
      if (!player || typeof player.setTimedTextTrack !== 'function') return;
      const tracks = getValidTracks();
      const match =
        tracks.find(t => t.bcp47?.toLowerCase() === langCode.toLowerCase()) ||
        tracks.find(t => sameLang(t.bcp47, langCode));
      if (match) {
        try {
          player.setTimedTextTrack(match);
        } catch (e) {}
      }
    }

    // 정확히 일치하는 언어를 먼저, 없으면 같은 계열(en-US ↔ en)을 사용
    function getCuesForLang(langCode) {
      if (!langCode) return [];
      const keys = Object.keys(capturedSubtitles);
      const lc = langCode.toLowerCase();
      const key = keys.find(k => k.toLowerCase() === lc) || keys.find(k => sameLang(k, langCode));
      return key ? capturedSubtitles[key] : [];
    }

    const hasCues = (lang) => getCuesForLang(lang).length > 0;

    function updateSubStatusHint() {
      const mark = (lang) => hasCues(lang) ? '✅' : (trackLoading ? '⏳' : '❌');
      const lines = [`기본 ${settings.primaryLang} ${mark(settings.primaryLang)}`];
      if (sameLang(settings.primaryLang, settings.secondaryLang)) {
        lines.push('보조 언어가 기본 언어와 같아 이중 자막이 한 줄로만 나와요');
      } else {
        lines.push(`보조 ${settings.secondaryLang} ${mark(settings.secondaryLang)}`);
      }
      if (!trackLoading && !hasCues(settings.primaryLang)) {
        lines.push('기본 자막을 못 가져와 화면 자막 기준(정밀도 낮음)으로 동작해요');
      }
      subStatusHint.textContent = lines.join('  ·  ');
    }

    function waitForCapture(lang, timeoutMs) {
      return new Promise(resolve => {
        if (hasCues(lang)) return resolve(true);
        const t0 = Date.now();
        const timer = setInterval(() => {
          if (hasCues(lang)) {
            clearInterval(timer);
            resolve(true);
          } else if (Date.now() - t0 > timeoutMs) {
            clearInterval(timer);
            resolve(false);
          }
        }, 100);
      });
    }

    // 기본/보조 자막 데이터를 확보한 뒤 항상 기본 언어 트랙으로 복귀
    function ensureTracksLoaded() {
      if (loadingPromise) return loadingPromise;

      const primary = settings.primaryLang;
      const secondary = settings.secondaryLang;
      const needSecondary = !sameLang(primary, secondary) && !hasCues(secondary);
      const needPrimary = !hasCues(primary);

      if (!needSecondary && !needPrimary) {
        updateSubStatusHint();
        return Promise.resolve();
      }

      const epoch = loadEpoch;
      trackLoading = true;
      applySubVisibility();
      updateSubStatusHint();

      const p = (async () => {
        try {
          if (needSecondary) {
            setNetflixTrackByLang(secondary);
            await waitForCapture(secondary, 3000);
          }
          if (epoch !== loadEpoch) return;
          setNetflixTrackByLang(primary);
          if (!hasCues(primary)) await waitForCapture(primary, 3000);
        } finally {
          if (epoch === loadEpoch) {
            trackLoading = false;
            applySubVisibility();
            updateSubStatusHint();
          }
        }
      })();

      loadingPromise = p;
      p.finally(() => {
        if (loadingPromise === p) loadingPromise = null;
      });
      return p;
    }

    function refreshTrackSelects() {
      const tracks = getValidTracks();
      if (tracks.length === 0) return;

      const populate = (selectEl, selectedLang) => {
        selectEl.innerHTML = '';
        tracks.forEach(t => {
          const opt = document.createElement('option');
          opt.value = t.bcp47;
          opt.textContent = `${t.displayName || t.bcp47} (${t.bcp47})`;
          selectEl.appendChild(opt);
        });
        let idx = tracks.findIndex(t => t.bcp47.toLowerCase() === selectedLang.toLowerCase());
        if (idx < 0) idx = tracks.findIndex(t => sameLang(t.bcp47, selectedLang));
        if (idx >= 0) selectEl.selectedIndex = idx;
      };

      populate(primaryLangSelect, settings.primaryLang);
      populate(secondaryLangSelect, settings.secondaryLang);
    }

    window.addEventListener('ntp-sub-captured', updateSubStatusHint);

    // 새 영상(다른 회차)으로 넘어가면 이전 회차 자막 데이터를 버린다
    function onVideoChanged() {
      Object.keys(capturedSubtitles).forEach(k => delete capturedSubtitles[k]);
      loadEpoch++;
      loadingPromise = null;
      trackLoading = false;
      initialPreloadDone = false;
      recentLinesHistory = [];
      resetState();
      updateSubStatusHint();
      wakePanel();
    }

    // ---------- 커스텀 자막 렌더링 ----------
    // 현재 추적 중인 대사 딱 1개만 화면에 렌더링
    function renderCustomSubtitles(videoTime) {
      const pCues = getCuesForLang(settings.primaryLang);
      const useCustomPrimary = settings.isEnabled && pCues.length > 0;
      document.body.classList.toggle('ntp-custom-primary', useCustomPrimary);

      if (isRewinding || trackLoading || !settings.isEnabled) {
        primarySubEl.style.display = 'none';
        secondarySubEl.style.display = 'none';
        return;
      }

      const mode = getCurrentSubMode();
      const showPrimary = mode === 'primary' || mode === 'dual';
      let showSecondary = mode === 'secondary' || mode === 'dual';
      // 기본/보조 언어가 같으면 같은 문장이 두 번 나오지 않게
      if (sameLang(settings.primaryLang, settings.secondaryLang) && useCustomPrimary && mode === 'dual') {
        showSecondary = false;
      }

      // 1) 기본 자막: 현재 activeCueIndex의 대사 딱 1개만 출력
      if (useCustomPrimary && showPrimary && activeCueIndex !== -1 && pCues[activeCueIndex]) {
        const text = pCues[activeCueIndex].text;
        if (primarySubEl.textContent !== text) primarySubEl.textContent = text;
        primarySubEl.style.display = 'block';
      } else {
        primarySubEl.style.display = 'none';
      }

      // 2) 보조 자막: 현재 시점에 해당하는 단일 자막 1개만 출력
      const secCues = getCuesForLang(settings.secondaryLang);
      if (showSecondary && secCues.length > 0) {
        const adjustedTime = videoTime - settings.subSyncOffsetSec;
        const activeSec = secCues.find(c => adjustedTime >= c.start && adjustedTime < c.end);
        if (activeSec) {
          if (secondarySubEl.textContent !== activeSec.text) secondarySubEl.textContent = activeSec.text;
          secondarySubEl.style.display = 'block';
        } else {
          secondarySubEl.style.display = 'none';
        }
      } else {
        secondarySubEl.style.display = 'none';
      }
    }

    // ---------- 이동(seek) ----------
    // 마우스를 움직이면 숨겨둔 재생바(OSD)와 패널을 다시 보여준다
    window.addEventListener('mousemove', () => {
      if (!location.pathname.startsWith('/watch')) return;
      wakePanel();
      if (!document.body.classList.contains('ntp-hide-osd')) return;
      // 되감기 직후(0.3초 이내)의 미세한 떨림은 무시
      if (Date.now() - lastSeekAt > 300) {
        clearTimeout(osdHideTimer);
        document.body.classList.remove('ntp-hide-osd');
      }
    }, { passive: true });

    // 재생바(OSD)와 자막 깜빡임 없이 이동. 실제로 도착한 뒤에만 다음 판정을 재개한다.
    function seekWithoutOSD(video, targetSec, onComplete) {
      const safeTarget = Math.max(0, targetSec);
      isRewinding = true;
      lastSeekAt = Date.now();
      applySubVisibility();

      clearTimeout(osdHideTimer);
      document.body.classList.add('ntp-hide-osd');

      let finished = false;
      const startedAt = Date.now();

      const finishSeek = () => {
        if (finished) return;
        finished = true;
        clearInterval(poll);
        if (video.paused) video.play().catch(() => {});

        setTimeout(() => {
          isRewinding = false;
          lastSeekAt = Date.now();
          if (typeof onComplete === 'function') onComplete();
          updateUI();
        }, 60);

        // 넷플릭스 자체 OSD가 완전히 사라질 때까지(약 4.5초) 숨김 유지
        osdHideTimer = setTimeout(() => {
          document.body.classList.remove('ntp-hide-osd');
        }, 4500);
      };

      // 느린 seek에서 도착 전에 다음 단계로 넘어가 반복이 생략되는 것을 막는다
      const poll = setInterval(() => {
        const arrived = !video.seeking && Math.abs(video.currentTime - safeTarget) < 1.0;
        if (arrived || Date.now() - startedAt > 2500) finishSeek();
      }, 50);

      try {
        const player = getNetflixPlayer();
        if (player && typeof player.seek === 'function') {
          player.seek(Math.floor(safeTarget * 1000));
          return;
        }
      } catch (e) {}
      video.currentTime = safeTarget;
    }

    // ---------- 대사 이동 ----------
    const cueSeekTime = (cue) => cue.start + settings.subSyncOffsetSec - settings.leadPaddingSec;

    function findCurrentCueIndex(pCues, now) {
      if (activeCueIndex !== -1 && pCues[activeCueIndex]) return activeCueIndex;
      const eff = now - settings.subSyncOffsetSec;
      return pCues.findIndex(c => eff >= c.start - settings.leadPaddingSec && eff < c.end);
    }

    function findLastEndedIndex(pCues, now) {
      const eff = now - settings.subSyncOffsetSec;
      for (let i = pCues.length - 1; i >= 0; i--) {
        if (pCues[i].end <= eff) return i;
      }
      return -1;
    }

    function findNextIndex(pCues, now) {
      const eff = now - settings.subSyncOffsetSec;
      return pCues.findIndex(c => c.start - settings.leadPaddingSec > eff);
    }

    function jumpToCue(video, pCues, idx, label) {
      const target = Math.min(Math.max(idx, 0), pCues.length - 1);
      phase = 'PASS_1';
      activeCueIndex = target;
      seekWithoutOSD(video, cueSeekTime(pCues[target]));
      showToast(label);
    }

    // kind: 'prev' | 'next' | 'replay'
    function navigateLine(kind) {
      const video = document.querySelector('video');
      if (!video) return;

      const pCues = getCuesForLang(settings.primaryLang);
      const now = video.currentTime;

      if (pCues.length > 0) {
        const cur = findCurrentCueIndex(pCues, now);

        if (kind === 'prev') {
          const idx = cur !== -1 ? cur - 1 : findLastEndedIndex(pCues, now);
          jumpToCue(video, pCues, idx, '◀ 이전 대사');
        } else if (kind === 'replay') {
          const idx = cur !== -1 ? cur : findLastEndedIndex(pCues, now);
          jumpToCue(video, pCues, idx, '↻ 다시 듣기');
        } else {
          const idx = cur !== -1 ? cur + 1 : findNextIndex(pCues, now);
          if (idx === -1 || idx >= pCues.length) {
            showToast('마지막 대사예요');
            return;
          }
          jumpToCue(video, pCues, idx, '다음 대사 ▶');
        }
        return;
      }

      // DOM 폴백: 화면에서 본 대사 기록만 사용 가능
      if (kind === 'next') {
        showToast('다음 대사 이동은 자막 데이터가 필요해요');
        return;
      }

      if (kind === 'replay') {
        const target = domStartTime ?? recentLinesHistory[recentLinesHistory.length - 1]?.start;
        if (target !== undefined && target !== null) {
          resetState();
          seekWithoutOSD(video, target);
          showToast('↻ 다시 듣기');
        }
        return;
      }

      if (recentLinesHistory.length > 0) {
        const prev = recentLinesHistory[recentLinesHistory.length - 1];
        if (now - prev.start < 1.2 && recentLinesHistory.length >= 2) {
          recentLinesHistory.pop();
        }
        const target = recentLinesHistory[recentLinesHistory.length - 1];
        if (target) {
          resetState();
          seekWithoutOSD(video, target.start);
          showToast('◀ 이전 대사');
        }
      }
    }

    // ---------- 이벤트 연결 ----------
    toggleBtn.addEventListener('click', toggleMode);
    prevBtn.addEventListener('click', () => navigateLine('prev'));
    replayBtn.addEventListener('click', () => navigateLine('replay'));
    nextBtn.addEventListener('click', () => navigateLine('next'));

    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      refreshTrackSelects();
      updateSubStatusHint();
      menu.classList.toggle('open');
    });

    document.addEventListener('click', (e) => {
      if (!menu.contains(e.target) && !menuBtn.contains(e.target)) {
        menu.classList.remove('open');
      }
    });

    // 설정 조작 후에는 포커스를 풀어서 단축키/Space가 다시 영상에 먹히게 한다
    menu.addEventListener('change', (e) => {
      if (e.target && typeof e.target.blur === 'function') e.target.blur();
    });
    padInput.addEventListener('pointerup', () => padInput.blur());
    syncInput.addEventListener('pointerup', () => syncInput.blur());

    primaryLangSelect.addEventListener('change', (e) => {
      settings.primaryLang = e.target.value;
      saveSettings();
      setNetflixTrackByLang(settings.primaryLang);
      resetState();
      ensureTracksLoaded();
    });

    secondaryLangSelect.addEventListener('change', (e) => {
      settings.secondaryLang = e.target.value;
      saveSettings();
      ensureTracksLoaded();
    });

    pass1Select.addEventListener('change', (e) => {
      settings.pass1SubMode = e.target.value;
      saveSettings();
      updateUI();
    });

    pass2Select.addEventListener('change', (e) => {
      settings.pass2SubMode = e.target.value;
      saveSettings();
      updateUI();
    });

    padInput.addEventListener('input', (e) => {
      settings.leadPaddingSec = parseFloat(e.target.value);
      padValText.textContent = `${settings.leadPaddingSec.toFixed(2)}초`;
      saveSettings();
    });

    syncInput.addEventListener('input', (e) => {
      settings.subSyncOffsetSec = parseFloat(e.target.value);
      syncValText.textContent = `${settings.subSyncOffsetSec.toFixed(2)}초`;
      saveSettings();
    });

    window.addEventListener('keydown', (e) => {
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (!location.pathname.startsWith('/watch')) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      // 한글 입력 상태에서도 동작하도록 e.code 사용 (한국 키보드의 ₩ 포함)
      const isBackslash = e.code === 'Backslash' || e.key === '\\' || e.key === '₩';
      const isReplay = e.code === 'KeyR';
      const cuesReady = getCuesForLang(settings.primaryLang).length > 0;

      let action = null;
      if (isBackslash) action = 'toggle';
      else if (settings.isEnabled && e.key === 'ArrowLeft') action = 'prev';
      else if (settings.isEnabled && e.key === 'ArrowRight' && cuesReady) action = 'next';
      else if (settings.isEnabled && isReplay) action = 'replay';

      if (!action) return;

      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return; // 키를 꾹 눌러도 한 번만 실행

      wakePanel();
      if (action === 'toggle') toggleMode();
      else navigateLine(action);
    }, true);

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && menu.classList.contains('open')) {
        menu.classList.remove('open');
      }
    });

    function getDomSubtitleText() {
      const container = document.querySelector('.player-timedtext');
      if (!container) return '';
      return (container.textContent || '').replace(/\s+/g, ' ').trim();
    }

    wakePanel();

    // ---------- 프레임 단위(60fps) 정밀 루프 ----------
    function tick() {
      const isWatchPage = location.pathname.startsWith('/watch');
      panel.style.display = isWatchPage ? 'flex' : 'none';

      if (!isWatchPage) {
        document.body.classList.remove('ntp-hide-primary', 'ntp-hide-osd', 'ntp-custom-primary');
        primarySubEl.style.display = 'none';
        secondarySubEl.style.display = 'none';
        toast.classList.remove('show');
        menu.classList.remove('open');
        initialPreloadDone = false;
        requestAnimationFrame(tick);
        return;
      }

      const vid = getVideoIdFromPath();
      if (vid && vid !== currentVideoId) {
        currentVideoId = vid;
        onVideoChanged();
      }

      if (!panel.isConnected || !subWrapper.isConnected) mountUI();

      const video = document.querySelector('video');
      if (!video) {
        requestAnimationFrame(tick);
        return;
      }

      if (!initialPreloadDone && settings.isEnabled && getValidTracks().length > 0) {
        initialPreloadDone = true;
        setTimeout(ensureTracksLoaded, 1200);
      }

      renderCustomSubtitles(video.currentTime);

      if (!video.dataset.ntpBound) {
        video.dataset.ntpBound = '1';
        video.addEventListener('seeking', () => {
          // 우리가 직접 일으킨 seek(및 그 직후의 재-seek)는 무시
          if (isRewinding || Date.now() - lastSeekAt < 800) return;
          resetState();
        });
      }

      if (settings.isEnabled && !video.paused && !isRewinding && !trackLoading) {
        const pCues = getCuesForLang(settings.primaryLang);
        const now = video.currentTime;

        // [A] 타임스탬프 기반 정밀 제어
        if (pCues.length > 0) {
          const effectiveTime = now - settings.subSyncOffsetSec;

          if (phase === 'PASS_1') {
            if (activeCueIndex === -1) {
              const foundIdx = pCues.findIndex(
                c => effectiveTime >= (c.start - settings.leadPaddingSec) && effectiveTime < c.end - 0.08
              );
              if (foundIdx !== -1) {
                activeCueIndex = foundIdx;
                updateUI();
              }
            } else {
              const cue = pCues[activeCueIndex];
              if (!cue) {
                activeCueIndex = -1;
              } else {
                // 다음 대사가 화면에 뜨기 직전(0.05초 전)에 즉시 2회차로 되감기
                const nextCue = pCues[activeCueIndex + 1];
                const endBoundary = nextCue ? Math.min(cue.end, nextCue.start - 0.05) : cue.end;

                if (effectiveTime >= endBoundary) {
                  phase = 'PASS_2';
                  seekWithoutOSD(video, cueSeekTime(cue));
                }
              }
            }
          } else if (phase === 'PASS_2') {
            const cue = pCues[activeCueIndex];
            if (!cue) {
              resetState();
            } else {
              // 다음 자막이 붙어있을 경우, 다음 자막이 뜨기 0.06초 전에 미리 1회차로 전환
              const nextCue = pCues[activeCueIndex + 1];
              const hideBoundary = nextCue ? Math.min(cue.end, nextCue.start - 0.06) : cue.end;

              if (effectiveTime >= hideBoundary) {
                phase = 'PASS_1';
                activeCueIndex = -1;
                updateUI();
              }
            }
          }
        }
        // [B] DOM 기반 폴백 제어
        else {
          const text = getDomSubtitleText();

          if (phase === 'PASS_1') {
            if (domCurrentText === '' && text !== '') {
              domCurrentText = text;
              domStartTime = Math.max(0, now - settings.leadPaddingSec);
              recentLinesHistory.push({ start: domStartTime, text });
              if (recentLinesHistory.length > 30) recentLinesHistory.shift();
            } else if (domCurrentText !== '' && text !== domCurrentText) {
              const duration = now - (domStartTime ?? now);
              if (duration > 0.4 && domStartTime !== null) {
                phase = 'PASS_2';
                domPass2Seen = false;
                seekWithoutOSD(video, domStartTime);
              } else {
                domCurrentText = text;
                domStartTime = text ? Math.max(0, now - settings.leadPaddingSec) : null;
              }
            }
          } else if (phase === 'PASS_2') {
            if (text !== '') {
              domPass2Seen = true;
            }
            if (domPass2Seen && text !== domCurrentText) {
              phase = 'PASS_1';
              domPass2Seen = false;
              updateUI();

              if (text !== '') {
                domCurrentText = text;
                domStartTime = Math.max(0, now - settings.leadPaddingSec);
                recentLinesHistory.push({ start: domStartTime, text });
                if (recentLinesHistory.length > 30) recentLinesHistory.shift();
              } else {
                domCurrentText = '';
                domStartTime = null;
              }
            }
          }
        }
      }

      requestAnimationFrame(tick);
    }

    updateUI();
    requestAnimationFrame(tick);
  }

  initApp();
})();
