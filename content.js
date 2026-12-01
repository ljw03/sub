(() => {
  if (window.__ntpLoaded) return;
  window.__ntpLoaded = true;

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
    if (!text || text.length < 50) return;
    let cues = [];
    if (text.includes('<tt') || text.includes('http://www.w3.org/ns/ttml')) {
      cues = parseTTML(text);
    } else if (text.includes('WEBVTT')) {
      cues = parseVTT(text);
    }

    if (cues.length > 5) {
      const langMatch = text.match(/xml:lang="([^"]+)"/i);
      const key = langMatch ? langMatch[1] : `track_${Object.keys(capturedSubtitles).length + 1}`;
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
      const clone = res.clone();
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      if (url.includes('nflxvideo') || url.includes('timedtext') || url.includes('?o=')) {
        clone.text().then(txt => processInterceptedText(url, txt)).catch(() => {});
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

    let phase = 'PASS_1';
    let isRewinding = false;
    let osdHideTimer = null;

    // DOM 폴백 상태
    let domCurrentText = '';
    let domStartTime = null;
    let domPass2Seen = false;
    let recentLinesHistory = [];

    // 타임스탬프 상태
    let activeCueIndex = -1;

    const SUB_MODE_LABELS = {
      none: '무자막',
      primary: '기본 자막',
      secondary: '보조 자막',
      dual: '이중 자막'
    };

    // UI 생성
    const panel = document.createElement('div');
    panel.id = 'ntp-control-panel';
    panel.style.display = 'none';
    panel.innerHTML = `
      <span id="ntp-status-badge" class="pass-1">🎧 1회차 · 무자막</span>
      <button id="ntp-prev-btn" class="ntp-btn ntp-btn-icon" title="이전 대사 (단축키: ←)">◀</button>
      <button id="ntp-toggle-btn" class="ntp-btn" title="단축키: \\">ON</button>
      <button id="ntp-menu-btn" class="ntp-btn ntp-btn-icon" title="설정 메뉴">⚙️</button>
    `;
    document.body.appendChild(panel);

    const menu = document.createElement('div');
    menu.id = 'ntp-settings-menu';
    menu.innerHTML = `
      <div class="ntp-menu-title">
        <span>학습 및 자막 설정</span>
        <span style="font-size:11px; color:#a8a29e;">이전: ← / 토글: \\</span>
      </div>

      <div class="ntp-menu-col">
        <label class="ntp-menu-label" for="ntp-opt-primary-lang">기본 언어 (넷플릭스 자막)</label>
        <select id="ntp-opt-primary-lang" class="ntp-select"></select>
      </div>

      <div class="ntp-menu-col">
        <label class="ntp-menu-label" for="ntp-opt-secondary-lang">보조 언어 (이중 자막용)</label>
        <select id="ntp-opt-secondary-lang" class="ntp-select"></select>
        <span class="ntp-hint" id="ntp-sub-status">* 보조 언어 선택 시 자동 로드됩니다.</span>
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
    `;
    document.body.appendChild(menu);

    const subWrapper = document.createElement('div');
    subWrapper.id = 'ntp-sub-wrapper';

    const secondarySubEl = document.createElement('div');
    secondarySubEl.id = 'ntp-secondary-sub';

    const primarySubEl = document.createElement('div');
    primarySubEl.id = 'ntp-primary-sub';

    subWrapper.appendChild(secondarySubEl);
    subWrapper.appendChild(primarySubEl);
    document.body.appendChild(subWrapper);

    const badge = panel.querySelector('#ntp-status-badge');
    const prevBtn = panel.querySelector('#ntp-prev-btn');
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

      // 되감기 진행 중에는 다음 자막이 깜빡이지 않도록 무조건 숨김 유지
      if (isRewinding) {
        document.body.classList.add('ntp-hide-primary');
        secondarySubEl.style.display = 'none';
        return;
      }

      const mode = getCurrentSubMode();
      const showPrimary = mode === 'primary' || mode === 'dual';
      if (showPrimary) {
        document.body.classList.remove('ntp-hide-primary');
      } else {
        document.body.classList.add('ntp-hide-primary');
      }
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
    }

    // Netflix Player API 헬퍼
    function getNetflixPlayer() {
      try {
        const videoPlayer = window.netflix?.appContext?.state?.playerApp?.getAPI()?.videoPlayer;
        const sessionId = videoPlayer?.getAllPlayerSessionIds?.()[0];
        return sessionId ? videoPlayer.getVideoPlayerBySessionId?.(sessionId) : null;
      } catch (e) {
        return null;
      }
    }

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
        tracks.find(t => t.bcp47 === langCode) ||
        tracks.find(t => t.bcp47?.startsWith(langCode.split('-')[0]));
      if (match) {
        try {
          player.setTimedTextTrack(match);
        } catch (e) {}
      }
    }

    function preloadSecondaryTrack() {
      const hasSecondary = Object.keys(capturedSubtitles).some(k =>
        k.toLowerCase().startsWith(settings.secondaryLang.split('-')[0].toLowerCase())
      );
      if (hasSecondary) {
        subStatusHint.textContent = `✅ 보조 자막(${settings.secondaryLang}) 로드 완료`;
        return;
      }

      subStatusHint.textContent = `⏳ 보조 자막(${settings.secondaryLang}) 불러오는 중...`;
      setNetflixTrackByLang(settings.secondaryLang);
      setTimeout(() => {
        setNetflixTrackByLang(settings.primaryLang);
      }, 600);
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
          if (t.bcp47 === selectedLang || t.bcp47.startsWith(selectedLang.split('-')[0])) {
            opt.selected = true;
          }
          selectEl.appendChild(opt);
        });
      };

      populate(primaryLangSelect, settings.primaryLang);
      populate(secondaryLangSelect, settings.secondaryLang);
    }

    window.addEventListener('ntp-sub-captured', (e) => {
      const { key } = e.detail;
      if (key.toLowerCase().startsWith(settings.secondaryLang.split('-')[0].toLowerCase())) {
        subStatusHint.textContent = `✅ 보조 자막(${key}) 로드 완료`;
      }
    });

    function getCuesForLang(langCode) {
      const prefix = langCode.split('-')[0].toLowerCase();
      for (const key of Object.keys(capturedSubtitles)) {
        if (key.toLowerCase().startsWith(prefix)) {
          return capturedSubtitles[key];
        }
      }
      return [];
    }

    // 현재 추적 중인 대사 딱 1개만 화면에 렌더링
    function renderCustomSubtitles(videoTime) {
      const pCues = getCuesForLang(settings.primaryLang);
      const useCustomPrimary = settings.isEnabled && pCues.length > 0;

      if (useCustomPrimary) {
        document.body.classList.add('ntp-custom-primary');
      } else {
        document.body.classList.remove('ntp-custom-primary');
      }

      if (isRewinding || !settings.isEnabled) {
        primarySubEl.style.display = 'none';
        secondarySubEl.style.display = 'none';
        return;
      }

      const mode = getCurrentSubMode();
      const showPrimary = mode === 'primary' || mode === 'dual';
      const showSecondary = mode === 'secondary' || mode === 'dual';

      // 1) 기본 자막: 현재 activeCueIndex의 대사 딱 1개만 출력 (다음 자막 절대 노출 안 됨)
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

    // 사용자가 직접 마우스를 움직이면 숨김 즉시 해제 (조작 편의성 유지)
    let lastMouseMoveAt = 0;
    window.addEventListener('mousemove', () => {
      if (!document.body.classList.contains('ntp-hide-osd')) return;
      // 되감기 직후(0.3초 이내)의 미세한 떨림은 무시
      if (Date.now() - lastMouseMoveAt > 300) {
        clearTimeout(osdHideTimer);
        document.body.classList.remove('ntp-hide-osd');
      }
    }, { passive: true });

    // 재생바(OSD) 및 자막 깜빡임 없이 즉시 이동
    function seekWithoutOSD(video, targetSec, onComplete) {
      isRewinding = true;
      lastMouseMoveAt = Date.now();
      applySubVisibility();

      let finished = false;
      clearTimeout(osdHideTimer);
      document.body.classList.add('ntp-hide-osd');

      const finishSeek = () => {
        if (finished) return;
        finished = true;
        video.removeEventListener('seeked', finishSeek);
        if (video.paused) {
          video.play().catch(() => {});
        }

        setTimeout(() => {
          isRewinding = false;
          if (typeof onComplete === 'function') onComplete();
          updateUI();
        }, 40);

        // 넷플릭스 자체 OSD가 완전히 사라질 때까지(약 4.5초) 숨김 유지
        osdHideTimer = setTimeout(() => {
          document.body.classList.remove('ntp-hide-osd');
        }, 4500);
      };

      video.addEventListener('seeked', finishSeek);
      setTimeout(finishSeek, 350);

      const safeTarget = Math.max(0, targetSec);
      const player = getNetflixPlayer();
      if (player && typeof player.seek === 'function') {
        player.seek(Math.floor(safeTarget * 1000));
        return;
      }
      video.currentTime = safeTarget;
    }

    function goToPreviousLine() {
      const video = document.querySelector('video');
      if (!video) return;

      const pCues = getCuesForLang(settings.primaryLang);
      const now = video.currentTime;

      if (pCues.length > 0) {
        let idx = pCues.findIndex(c => now >= (c.start - settings.leadPaddingSec) && now <= c.end);
        if (idx === -1) {
          for (let i = pCues.length - 1; i >= 0; i--) {
            if (pCues[i].end < now) {
              idx = i;
              break;
            }
          }
        } else if (now - pCues[idx].start < 1.0 && idx > 0) {
          idx = idx - 1;
        }
        if (idx < 0) idx = 0;

        phase = 'PASS_1';
        activeCueIndex = idx;
        seekWithoutOSD(video, pCues[idx].start - settings.leadPaddingSec);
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
        }
      }
    }

    // 이벤트 연결
    toggleBtn.addEventListener('click', toggleMode);
    prevBtn.addEventListener('click', goToPreviousLine);

    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      refreshTrackSelects();
      menu.classList.toggle('open');
    });

    document.addEventListener('click', (e) => {
      if (!menu.contains(e.target) && e.target !== menuBtn) {
        menu.classList.remove('open');
      }
    });

    primaryLangSelect.addEventListener('change', (e) => {
      settings.primaryLang = e.target.value;
      saveSettings();
      setNetflixTrackByLang(settings.primaryLang);
      resetState();
    });

    secondaryLangSelect.addEventListener('change', (e) => {
      settings.secondaryLang = e.target.value;
      saveSettings();
      preloadSecondaryTrack();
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
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
      if (!location.pathname.startsWith('/watch')) return;

      if (e.key === '\\') {
        e.preventDefault();
        e.stopPropagation();
        toggleMode();
      } else if (e.key === 'ArrowLeft') {
        if (settings.isEnabled) {
          e.preventDefault();
          e.stopPropagation();
          goToPreviousLine();
        }
      }
    }, true);

    function getDomSubtitleText() {
      const container = document.querySelector('.player-timedtext');
      if (!container) return '';
      return (container.textContent || '').replace(/\s+/g, ' ').trim();
    }

    let initialPreloadDone = false;

    // 프레임 단위(60fps) 정밀 루프
    function tick() {
      const isWatchPage = location.pathname.startsWith('/watch');
      panel.style.display = isWatchPage ? 'flex' : 'none';

      if (!isWatchPage) {
        document.body.classList.remove('ntp-hide-primary', 'ntp-hide-osd');
        secondarySubEl.style.display = 'none';
        menu.classList.remove('open');
        initialPreloadDone = false;
        requestAnimationFrame(tick);
        return;
      }

      const video = document.querySelector('video');
      if (!video) {
        requestAnimationFrame(tick);
        return;
      }

      if (!initialPreloadDone && getValidTracks().length > 0) {
        initialPreloadDone = true;
        setTimeout(preloadSecondaryTrack, 1500);
      }

      renderCustomSubtitles(video.currentTime);

      if (!video.dataset.ntpBound) {
        video.dataset.ntpBound = '1';
        video.addEventListener('seeking', () => {
          if (!isRewinding) {
            resetState();
          }
        });
      }

      if (settings.isEnabled && !video.paused && !isRewinding) {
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
                  // 주의: 여기서 updateUI()를 먼저 부르지 않고 seekWithoutOSD 완료 후 호출하여 깜빡임 방지
                  const rewindTarget = cue.start + settings.subSyncOffsetSec - settings.leadPaddingSec;
                  seekWithoutOSD(video, rewindTarget);
                }
              }
            }
          } else if (phase === 'PASS_2') {
            const cue = pCues[activeCueIndex];
            if (!cue) {
              resetState();
            } else {
              // 다음 자막이 붙어있을 경우, 다음 자막이 뜨기 0.06초 전에 미리 1회차(숨김)로 전환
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

    requestAnimationFrame(tick);
  }

  initApp();
})();