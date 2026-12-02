(() => {
  if (window.__ntpLoaded) return;
  window.__ntpLoaded = true;

  // ==========================================
  // 0. 공용 헬퍼
  // ==========================================
  const MAX_SUB_TEXT_LEN = 3000000;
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
      const ids = videoPlayer?.getAllPlayerSessionIds?.() || [];
      if (ids.length === 0) return null;
      // 미리보기(motion-billboard 등) 대신 실제 시청 세션(watch-) 우선, 최신 세션 사용
      const watchIds = ids.filter((id) => typeof id === 'string' && id.startsWith('watch-'));
      const sessionId = watchIds.length > 0 ? watchIds[watchIds.length - 1] : ids[ids.length - 1];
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
  const capturedSubtitlesByVideo = {};
  let globalCapturedAt = 0;

  function getSubtitleBucket(vid = getVideoIdFromPath() || '__global__') {
    if (!capturedSubtitlesByVideo[vid]) {
      capturedSubtitlesByVideo[vid] = {};
    }
    return capturedSubtitlesByVideo[vid];
  }

  function migrateAndPruneBuckets(keepVid) {
    // /watch 진입 직전에 __global__로 들어온 자막이 최근 15초 내 것이라면 이관
    const globalBucket = capturedSubtitlesByVideo['__global__'];
    if (keepVid && globalBucket && Date.now() - globalCapturedAt < 15000) {
      const target = getSubtitleBucket(keepVid);
      Object.keys(globalBucket).forEach((k) => {
        if (!target[k] || globalBucket[k].length > target[k].length) {
          target[k] = globalBucket[k];
        }
      });
    }
    Object.keys(capturedSubtitlesByVideo).forEach((k) => {
      if (k !== keepVid) delete capturedSubtitlesByVideo[k];
    });
  }

  // 동시 시작 자막은 화면 세로 위치(y) 기준으로 위→아래 정렬 후 병합
  function normalizeCues(cues) {
    if (cues.length <= 1) return cues;
    cues.sort(
      (a, b) =>
        a.start - b.start ||
        (a.y ?? 999) - (b.y ?? 999) ||
        (a.order ?? 0) - (b.order ?? 0)
    );

    const groups = [];
    for (const cue of cues) {
      const lastGroup = groups[groups.length - 1];
      if (lastGroup && Math.abs(cue.start - lastGroup[0].start) < 0.05) {
        lastGroup.push(cue);
      } else {
        groups.push([cue]);
      }
    }

    const merged = groups.map((group) => {
      if (group.length === 1) {
        const { start, end, text, y } = group[0];
        return { start, end, text, y: y ?? null };
      }

      group.sort(
        (a, b) =>
          (a.y ?? 999) - (b.y ?? 999) ||
          (a.order ?? 0) - (b.order ?? 0)
      );

      const texts = [];
      let minStart = group[0].start;
      let maxEnd = group[0].end;
      let minY = null;
      for (const item of group) {
        if (!texts.includes(item.text)) texts.push(item.text);
        if (item.start < minStart) minStart = item.start;
        if (item.end > maxEnd) maxEnd = item.end;
        if (item.y !== null && item.y !== undefined && (minY === null || item.y < minY)) {
          minY = item.y;
        }
      }
      return { start: minStart, end: maxEnd, text: texts.join('\n'), y: minY };
    });

    for (let i = 0; i < merged.length - 1; i++) {
      const curr = merged[i];
      const next = merged[i + 1];
      if (curr.end > next.start - 0.01) {
        // 다음 자막 시작 시점을 침범하지 않도록 안전하게 절단
        curr.end = Math.max(curr.start + 0.02, Math.min(curr.end, next.start - 0.01));
      }
    }
    return merged;
  }

  function cleanSubtitleText(raw) {
    return (raw || '')
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
  }

  function parseTTML(xmlText) {
    const cues = [];
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(xmlText, 'text/xml');
      const pNodes = doc.querySelectorAll('p');
      if (pNodes.length === 0) return [];

      const ttEl = doc.querySelector('tt');
      const tickRateAttr =
        ttEl?.getAttribute('ttp:tickRate') || ttEl?.getAttribute('tickRate');
      const tickRate = parseInt(tickRateAttr, 10) || 10000000;

      const frameRateAttr =
        ttEl?.getAttribute('ttp:frameRate') || ttEl?.getAttribute('frameRate');
      const frameRate = parseFloat(frameRateAttr) || 24;

      // tts:origin="X% Y%"에서 세로 위치(Y) 추출
      const parseOriginY = (originStr) => {
        if (!originStr) return null;
        const parts = originStr.trim().split(/\s+/);
        const yVal = parseFloat(parts[1]);
        return Number.isFinite(yVal) ? yVal : null;
      };

      const styleYMap = {};
      doc.querySelectorAll('style').forEach((s) => {
        const id = s.getAttribute('xml:id') || s.getAttribute('id');
        const y = parseOriginY(s.getAttribute('tts:origin') || s.getAttribute('origin'));
        if (id && y !== null) styleYMap[id] = y;
      });

      const regionYMap = {};
      doc.querySelectorAll('region').forEach((r) => {
        const id = r.getAttribute('xml:id') || r.getAttribute('id');
        if (!id) return;
        let y = parseOriginY(r.getAttribute('tts:origin') || r.getAttribute('origin'));
        if (y === null) {
          const styleRef = r.getAttribute('style');
          if (styleRef && styleYMap[styleRef] !== undefined) y = styleYMap[styleRef];
        }
        if (y !== null) regionYMap[id] = y;
      });

      const parseTime = (val) => {
        if (!val) return NaN;
        const v = val.trim();
        if (v.endsWith('t')) return parseInt(v.slice(0, -1), 10) / tickRate;
        if (v.endsWith('ms')) return parseFloat(v.slice(0, -2)) / 1000;
        if (v.endsWith('s')) return parseFloat(v.slice(0, -1));
        if (v.endsWith('m')) return parseFloat(v.slice(0, -1)) * 60;
        if (v.endsWith('h')) return parseFloat(v.slice(0, -1)) * 3600;
        const parts = v.split(':');
        if (parts.length === 3) {
          return (
            parseInt(parts[0], 10) * 3600 +
            parseInt(parts[1], 10) * 60 +
            parseFloat(parts[2])
          );
        }
        if (parts.length === 4) {
          return (
            parseInt(parts[0], 10) * 3600 +
            parseInt(parts[1], 10) * 60 +
            parseInt(parts[2], 10) +
            parseInt(parts[3], 10) / frameRate
          );
        }
        return parseFloat(v);
      };

      pNodes.forEach((p, idx) => {
        const start = parseTime(p.getAttribute('begin'));
        let end = parseTime(p.getAttribute('end'));
        if (!Number.isFinite(end)) {
          const dur = parseTime(p.getAttribute('dur'));
          if (Number.isFinite(start) && Number.isFinite(dur)) end = start + dur;
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;

        let y = parseOriginY(p.getAttribute('tts:origin') || p.getAttribute('origin'));
        if (y === null) {
          const regionId = p.getAttribute('region');
          if (regionId && regionYMap[regionId] !== undefined) y = regionYMap[regionId];
        }

        const clone = p.cloneNode(true);
        clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
        const text = cleanSubtitleText(clone.textContent);
        if (text) cues.push({ start, end, text, y, order: idx });
      });
    } catch (e) {}
    return normalizeCues(cues);
  }

  function parseVTT(vttText) {
    const cues = [];
    const blocks = vttText.split(/\r?\n\r?\n/);
    const timeRegex =
      /(\d{1,2}:)?(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(\d{1,2}:)?(\d{2}):(\d{2})[.,](\d{3})/;

    for (const block of blocks) {
      const lines = block.split(/\r?\n/);
      const timeLineIdx = lines.findIndex((l) => timeRegex.test(l));
      if (timeLineIdx === -1) continue;

      const m = lines[timeLineIdx].match(timeRegex);
      const start =
        (m[1] ? parseInt(m[1], 10) : 0) * 3600 +
        parseInt(m[2], 10) * 60 +
        parseInt(m[3], 10) +
        parseInt(m[4], 10) / 1000;
      const end =
        (m[5] ? parseInt(m[5], 10) : 0) * 3600 +
        parseInt(m[6], 10) * 60 +
        parseInt(m[7], 10) +
        parseInt(m[8], 10) / 1000;
      const text = cleanSubtitleText(
        lines
          .slice(timeLineIdx + 1)
          .join('\n')
          .replace(/<[^>]+>/g, '')
      );

      if (text && end > start) cues.push({ start, end, text, y: null });
    }
    return normalizeCues(cues);
  }

  function tryDecodeSubtitleBuffer(buf) {
    if (!buf || buf.byteLength < 50 || buf.byteLength > MAX_SUB_BYTES) return null;
    const bytes = new Uint8Array(buf, 0, Math.min(64, buf.byteLength));
    let i = 0;
    // UTF-8 BOM 건너뛰기
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
    // 앞 공백 건너뛰기
    while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) {
      i++;
    }
    if (i >= bytes.length) return null;
    // '<' (XML/TTML) 또는 'W' (WEBVTT)로 시작하는지 빠른 프리체크
    const first = bytes[i];
    if (first !== 0x3c && first !== 0x57) return null;
    try {
      return new TextDecoder('utf-8').decode(buf);
    } catch (e) {
      return null;
    }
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
      const vid = getVideoIdFromPath() || '__global__';
      if (vid === '__global__') globalCapturedAt = Date.now();
      const bucket = getSubtitleBucket(vid);
      const langMatch = text.match(/xml:lang=["']([^"']+)["']/i);
      const key = langMatch
        ? langMatch[1]
        : getCurrentTrackLang() || `track_${Object.keys(bucket).length + 1}`;

      // Forced Narrative(강제 자막) 등 소량 트랙이 기존 정상 본편 자막을 덮어쓰지 않도록 보호
      const existing = bucket[key];
      if (existing && existing.length >= 50 && cues.length < existing.length * 0.25) {
        return;
      }

      bucket[key] = cues;
      window.dispatchEvent(new CustomEvent('ntp-sub-captured', { detail: { vid, key, cues } }));
    }
  }

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    this._ntpUrl = typeof url === 'string' ? url : String(url || '');
    return origOpen.apply(this, arguments);
  };

  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    this.addEventListener('load', function () {
      try {
        if (this.responseType === '' || this.responseType === 'text') {
          processInterceptedText(this._ntpUrl, this.responseText);
        } else if (this.responseType === 'arraybuffer' && this.response) {
          const decoded = tryDecodeSubtitleBuffer(this.response);
          if (decoded) processInterceptedText(this._ntpUrl, decoded);
        }
      } catch (e) {}
    });
    return origSend.apply(this, arguments);
  };

  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await origFetch.apply(this, args);
    try {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      if (url.includes('nflxvideo') || url.includes('timedtext') || url.includes('?o=')) {
        const ct = res.headers.get('content-type') || '';
        const len = parseInt(res.headers.get('content-length') || '0', 10);
        const isMedia = /^(video|audio|image)\//i.test(ct);
        if (!isMedia && !(len > MAX_SUB_BYTES)) {
          res
            .clone()
            .text()
            .then((txt) => processInterceptedText(url, txt))
            .catch(() => {});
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
      leadPaddingSec: 0.3,
      subSyncOffsetSec: 0.0,
      primaryFontSize: 26,
      secondaryFontSize: 22,
      subBottomPct: 9,
      subBgOpacity: 0.72,
      followNetflixStyle: true
    };

    const VALID_MODES = new Set(['none', 'primary', 'secondary', 'dual']);
    const clampNum = (val, min, max, fallback) =>
      typeof val === 'number' && Number.isFinite(val) ? Math.min(max, Math.max(min, val)) : fallback;

    let settings = { ...defaultSettings };
    try {
      const saved = JSON.parse(localStorage.getItem('ntp_settings_v3'));
      if (saved && typeof saved === 'object') {
        settings = {
          isEnabled: typeof saved.isEnabled === 'boolean' ? saved.isEnabled : defaultSettings.isEnabled,
          primaryLang: typeof saved.primaryLang === 'string' && saved.primaryLang ? saved.primaryLang : defaultSettings.primaryLang,
          secondaryLang: typeof saved.secondaryLang === 'string' && saved.secondaryLang ? saved.secondaryLang : defaultSettings.secondaryLang,
          pass1SubMode: VALID_MODES.has(saved.pass1SubMode) ? saved.pass1SubMode : defaultSettings.pass1SubMode,
          pass2SubMode: VALID_MODES.has(saved.pass2SubMode) ? saved.pass2SubMode : defaultSettings.pass2SubMode,
          leadPaddingSec: clampNum(saved.leadPaddingSec, 0, 1.2, defaultSettings.leadPaddingSec),
          subSyncOffsetSec: clampNum(saved.subSyncOffsetSec, -1.5, 1.5, defaultSettings.subSyncOffsetSec),
          primaryFontSize: clampNum(saved.primaryFontSize, 16, 48, defaultSettings.primaryFontSize),
          secondaryFontSize: clampNum(saved.secondaryFontSize, 14, 42, defaultSettings.secondaryFontSize),
          subBottomPct: clampNum(saved.subBottomPct, 3, 30, defaultSettings.subBottomPct),
          subBgOpacity: clampNum(saved.subBgOpacity, 0, 1, defaultSettings.subBgOpacity),
          followNetflixStyle: typeof saved.followNetflixStyle === 'boolean' ? saved.followNetflixStyle : defaultSettings.followNetflixStyle
        };
      }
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
    let cancelActiveSeek = null;

    // DOM 폴백 상태
    let domCurrentText = '';
    let domStartTime = null;
    let domPass2Seen = false;
    let recentLinesHistory = [];

    // 타임스탬프 상태 & 렌더 캐시
    let activeCueIndex = -1;
    let lastCompletedCueIndex = -1;
    let lastAnchorLang = null;
    let lastRenderKey = '';

    // 자막 트랙 로딩 상태
    let trackLoading = false;
    let loadingPromise = null;
    let loadEpoch = 0;
    let initialPreloadDone = false;
    let preloadTimer = null;
    let currentVideoId = getVideoIdFromPath();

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
        <button id="ntp-reset-settings-btn" class="ntp-mini-btn" type="button" title="설정 기본값으로 되돌리기">초기화</button>
      </div>

      <div class="ntp-menu-col">
        <label class="ntp-menu-label" for="ntp-opt-primary-lang">기본 언어 (넷플릭스 자막)</label>
        <select id="ntp-opt-primary-lang" class="ntp-select"></select>
      </div>

      <div class="ntp-menu-col">
        <label class="ntp-menu-label" for="ntp-opt-secondary-lang">보조 언어 (이중 자막용)</label>
        <select id="ntp-opt-secondary-lang" class="ntp-select"></select>
        <div class="ntp-status-row">
          <span class="ntp-hint" id="ntp-sub-status">자막 상태 확인 중...</span>
          <button id="ntp-reload-sub-btn" class="ntp-mini-btn" type="button" title="자막 다시 불러오기">재로딩</button>
        </div>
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
        <label class="ntp-menu-row" for="ntp-opt-follow-nf">
          <span>넷플릭스 글꼴·상단자막·OSD 회피 연동</span>
          <input type="checkbox" id="ntp-opt-follow-nf" ${settings.followNetflixStyle ? 'checked' : ''} />
        </label>

        <div class="ntp-menu-col">
          <label class="ntp-menu-label" for="ntp-opt-p-size">
            <span>기본 자막 크기</span>
            <strong id="ntp-p-size-val">${settings.primaryFontSize}px</strong>
          </label>
          <input type="range" id="ntp-opt-p-size" min="16" max="48" step="1" value="${settings.primaryFontSize}" />
        </div>

        <div class="ntp-menu-col">
          <label class="ntp-menu-label" for="ntp-opt-s-size">
            <span>보조 자막 크기</span>
            <strong id="ntp-s-size-val">${settings.secondaryFontSize}px</strong>
          </label>
          <input type="range" id="ntp-opt-s-size" min="14" max="42" step="1" value="${settings.secondaryFontSize}" />
        </div>

        <div class="ntp-menu-col">
          <label class="ntp-menu-label" for="ntp-opt-bottom">
            <span>자막 위치 (하단 여백)</span>
            <strong id="ntp-bottom-val">${settings.subBottomPct}%</strong>
          </label>
          <input type="range" id="ntp-opt-bottom" min="3" max="30" step="1" value="${settings.subBottomPct}" />
        </div>

        <div class="ntp-menu-col">
          <label class="ntp-menu-label" for="ntp-opt-bg">
            <span>자막 배경 투명도</span>
            <strong id="ntp-bg-val">${Math.round(settings.subBgOpacity * 100)}%</strong>
          </label>
          <input type="range" id="ntp-opt-bg" min="0" max="1" step="0.05" value="${settings.subBgOpacity}" />
        </div>
      </div>

      <div class="ntp-section-divider">
        <div class="ntp-hint ntp-keys">
          <kbd>←</kbd> 이전 대사 &nbsp; <kbd>→</kbd> 다음 대사<br>
          <kbd>R</kbd> 이 대사 다시 듣기 &nbsp; <kbd>\\</kbd> ON/OFF<br>
          <kbd>Shift</kbd>+<kbd>←</kbd>/<kbd>→</kbd> 10초 이동 (넷플릭스 기본)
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

    const uiNodes = [panel, menu, subWrapper, toast];
    function mountUI() {
      const fe = document.fullscreenElement;
      const useFs = fe && fe !== document.documentElement && fe !== document.body && fe.tagName !== 'VIDEO';
      const host = useFs ? fe : document.body;
      uiNodes.forEach((n) => {
        if (n.parentNode !== host) host.appendChild(n);
      });
    }
    mountUI();
    document.addEventListener('fullscreenchange', () => {
      mountUI();
      syncNetflixStyleAndPosition(null, true);
    });

    const badge = panel.querySelector('#ntp-status-badge');
    const prevBtn = panel.querySelector('#ntp-prev-btn');
    const replayBtn = panel.querySelector('#ntp-replay-btn');
    const nextBtn = panel.querySelector('#ntp-next-btn');
    const toggleBtn = panel.querySelector('#ntp-toggle-btn');
    const menuBtn = panel.querySelector('#ntp-menu-btn');

    const resetSettingsBtn = menu.querySelector('#ntp-reset-settings-btn');
    const reloadSubBtn = menu.querySelector('#ntp-reload-sub-btn');
    const primaryLangSelect = menu.querySelector('#ntp-opt-primary-lang');
    const secondaryLangSelect = menu.querySelector('#ntp-opt-secondary-lang');
    const subStatusHint = menu.querySelector('#ntp-sub-status');
    const pass1Select = menu.querySelector('#ntp-opt-pass1');
    const pass2Select = menu.querySelector('#ntp-opt-pass2');
    const padInput = menu.querySelector('#ntp-opt-pad');
    const padValText = menu.querySelector('#ntp-pad-val');
    const syncInput = menu.querySelector('#ntp-opt-sync');
    const syncValText = menu.querySelector('#ntp-sync-val');
    const followNfInput = menu.querySelector('#ntp-opt-follow-nf');
    const pSizeInput = menu.querySelector('#ntp-opt-p-size');
    const pSizeVal = menu.querySelector('#ntp-p-size-val');
    const sSizeInput = menu.querySelector('#ntp-opt-s-size');
    const sSizeVal = menu.querySelector('#ntp-s-size-val');
    const bottomInput = menu.querySelector('#ntp-opt-bottom');
    const bottomVal = menu.querySelector('#ntp-bottom-val');
    const bgInput = menu.querySelector('#ntp-opt-bg');
    const bgVal = menu.querySelector('#ntp-bg-val');

    function applySubStyle() {
      subWrapper.style.setProperty('--ntp-primary-size', `${settings.primaryFontSize}px`);
      subWrapper.style.setProperty('--ntp-secondary-size', `${settings.secondaryFontSize}px`);
      subWrapper.style.setProperty('--ntp-sub-bottom', `${settings.subBottomPct}%`);
      subWrapper.style.setProperty('--ntp-sub-bg-alpha', `${settings.subBgOpacity}`);
    }
    applySubStyle();

    let cachedNfFontFamily = '';
    let cachedNfFontWeight = '';
    let lastStyleSyncAt = 0;

    function isNetflixOsdVisible() {
      if (document.body.classList.contains('ntp-hide-osd')) return false;
      const ctrl = document.querySelector(
        '[data-uia="controls-standard"], [class*="watch-video--bottom-controls-container"]'
      );
      if (!ctrl) return false;
      const cs = getComputedStyle(ctrl);
      if (cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) return false;
      return ctrl.getBoundingClientRect().height > 20;
    }

    function getNetflixOsdClearancePx(ptRect) {
      if (!isNetflixOsdVisible()) return 0;
      const bar = document.querySelector(
        '[data-uia*="timeline"], [data-uia="controls-standard"], [class*="watch-video--bottom-controls-container"]'
      );
      if (!bar) return 0;
      const r = bar.getBoundingClientRect();
      if (r.height <= 0) return 0;
      const clearance = ptRect.bottom - r.top + 16;
      return Math.min(200, Math.max(85, clearance));
    }

    function syncNetflixStyleAndPosition(currentCue, force = false) {
      const nowMs = Date.now();
      if (!force && nowMs - lastStyleSyncAt < 180) return;
      lastStyleSyncAt = nowMs;

      if (!settings.followNetflixStyle) {
        subWrapper.style.removeProperty('--ntp-font-family');
        subWrapper.style.removeProperty('--ntp-font-weight');
        subWrapper.style.setProperty('--ntp-sub-left', '50%');
        subWrapper.style.setProperty('--ntp-sub-top', 'auto');
        subWrapper.style.setProperty('--ntp-sub-bottom', `${settings.subBottomPct}%`);
        subWrapper.style.setProperty('--ntp-sub-max-width', '82vw');
        return;
      }

      // 1. 넷플릭스 원본 자막 글꼴·굵기 동기화
      const nfSpan = document.querySelector('.player-timedtext-text-container span');
      if (nfSpan) {
        const cs = getComputedStyle(nfSpan);
        if (cs.fontFamily && cs.fontFamily !== cachedNfFontFamily) {
          cachedNfFontFamily = cs.fontFamily;
          subWrapper.style.setProperty('--ntp-font-family', cachedNfFontFamily);
        }
        if (cs.fontWeight && cs.fontWeight !== cachedNfFontWeight) {
          cachedNfFontWeight = cs.fontWeight;
          subWrapper.style.setProperty('--ntp-font-weight', cachedNfFontWeight);
        }
      }

      // 2. 넷플릭스 자막 영역(.player-timedtext) 기준 좌표 계산
      const pt = document.querySelector('.player-timedtext');
      const ptRect = pt ? pt.getBoundingClientRect() : null;
      const hasValidRect = ptRect && ptRect.width > 100 && ptRect.height > 100;

      const frameTop = hasValidRect ? ptRect.top : 0;
      const frameBottom = hasValidRect ? ptRect.bottom : window.innerHeight;
      const frameHeight = hasValidRect ? ptRect.height : window.innerHeight;
      const frameCenterX = hasValidRect ? ptRect.left + ptRect.width / 2 : window.innerWidth / 2;
      const frameWidth = hasValidRect ? ptRect.width : window.innerWidth;

      subWrapper.style.setProperty('--ntp-sub-left', `${frameCenterX}px`);
      subWrapper.style.setProperty('--ntp-sub-max-width', `${Math.round(frameWidth * 0.85)}px`);

      // 3. 상단 자막(y < 40%)이면 상단에, 일반 자막이면 사용자 여백 + OSD 회피 반영
      const cueY = currentCue && typeof currentCue.y === 'number' ? currentCue.y : null;
      if (cueY !== null && cueY < 40) {
        const topPx = frameTop + frameHeight * (Math.max(5, cueY) / 100);
        subWrapper.style.setProperty('--ntp-sub-top', `${Math.round(topPx)}px`);
        subWrapper.style.setProperty('--ntp-sub-bottom', 'auto');
      } else {
        const baseFromFrameBottom = frameHeight * (settings.subBottomPct / 100);
        const osdClearance = hasValidRect ? getNetflixOsdClearancePx(ptRect) : 0;
        const fromViewportBottom =
          (window.innerHeight - frameBottom) + Math.max(baseFromFrameBottom, osdClearance);

        subWrapper.style.setProperty('--ntp-sub-top', 'auto');
        subWrapper.style.setProperty('--ntp-sub-bottom', `${Math.round(fromViewportBottom)}px`);
      }
    }

    function syncMenuControlsFromSettings() {
      pass1Select.value = settings.pass1SubMode;
      pass2Select.value = settings.pass2SubMode;
      padInput.value = String(settings.leadPaddingSec);
      padValText.textContent = `${settings.leadPaddingSec.toFixed(2)}초`;
      syncInput.value = String(settings.subSyncOffsetSec);
      syncValText.textContent = `${settings.subSyncOffsetSec.toFixed(2)}초`;
      followNfInput.checked = settings.followNetflixStyle;
      pSizeInput.value = String(settings.primaryFontSize);
      pSizeVal.textContent = `${settings.primaryFontSize}px`;
      sSizeInput.value = String(settings.secondaryFontSize);
      sSizeVal.textContent = `${settings.secondaryFontSize}px`;
      bottomInput.value = String(settings.subBottomPct);
      bottomVal.textContent = `${settings.subBottomPct}%`;
      bgInput.value = String(settings.subBgOpacity);
      bgVal.textContent = `${Math.round(settings.subBgOpacity * 100)}%`;
    }

    syncMenuControlsFromSettings();

    followNfInput.addEventListener('change', (e) => {
      settings.followNetflixStyle = e.target.checked;
      saveSettings();
      syncNetflixStyleAndPosition(null, true);
    });
    window.addEventListener('resize', () => syncNetflixStyleAndPosition(null, true), { passive: true });

    pSizeInput.addEventListener('input', (e) => {
      settings.primaryFontSize = parseInt(e.target.value, 10);
      pSizeVal.textContent = `${settings.primaryFontSize}px`;
      applySubStyle();
      saveSettings();
    });
    sSizeInput.addEventListener('input', (e) => {
      settings.secondaryFontSize = parseInt(e.target.value, 10);
      sSizeVal.textContent = `${settings.secondaryFontSize}px`;
      applySubStyle();
      saveSettings();
    });
    bottomInput.addEventListener('input', (e) => {
      settings.subBottomPct = parseInt(e.target.value, 10);
      bottomVal.textContent = `${settings.subBottomPct}%`;
      applySubStyle();
      syncNetflixStyleAndPosition(null, true);
      saveSettings();
    });
    bgInput.addEventListener('input', (e) => {
      settings.subBgOpacity = parseFloat(e.target.value);
      bgVal.textContent = `${Math.round(settings.subBgOpacity * 100)}%`;
      applySubStyle();
      saveSettings();
    });

    [pSizeInput, sSizeInput, bottomInput, bgInput].forEach((el) => {
      el.addEventListener('pointerup', () => el.blur());
    });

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
      clearTimeout(idleTimer);
      const v = document.querySelector('video');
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

    panel.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) e.preventDefault();
    });
    [panel, menu].forEach((el) => {
      el.addEventListener('click', (e) => e.stopPropagation());
      el.addEventListener('dblclick', (e) => e.stopPropagation());
    });

    // ---------- 기준 자막(Anchor) 결정 및 정밀 매칭 ----------
    function getOverlap(aStart, aEnd, bStart, bEnd) {
      return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
    }

    // 상대 자막이 현재 대사 소속인지 판별 (이전/다음 대사와 더 많이 겹치면 제외하여 미리 보임 차단)
    function isCompanionOwnedByAnchor(t, anchorCue, prevAnchorCue, nextAnchorCue) {
      const currOverlap = getOverlap(anchorCue.start, anchorCue.end, t.start, t.end);
      if (currOverlap <= 0) return false;

      if (nextAnchorCue) {
        const nextOverlap = getOverlap(nextAnchorCue.start, nextAnchorCue.end, t.start, t.end);
        if (nextOverlap > currOverlap) return false;
      }

      if (prevAnchorCue) {
        const prevOverlap = getOverlap(prevAnchorCue.start, prevAnchorCue.end, t.start, t.end);
        if (prevOverlap > currOverlap) return false;
      }

      return true;
    }

    // 한국어 자막의 개수가 영어 자막보다 적으면 한국어를 반복/탐색 기준으로 사용
    function getAnchorInfo() {
      const pCues = getCuesForLang(settings.primaryLang);
      const sCues = getCuesForLang(settings.secondaryLang);

      const isPrimaryEn = sameLang(settings.primaryLang, 'en');
      const isSecondaryKo = sameLang(settings.secondaryLang, 'ko');

      if (isPrimaryEn && isSecondaryKo && sCues.length > 0 && pCues.length > 0 && sCues.length < pCues.length) {
        return {
          anchorLang: settings.secondaryLang,
          anchorRole: 'secondary',
          anchorCues: sCues,
          primaryCues: pCues,
          secondaryCues: sCues
        };
      }

      if (pCues.length > 0) {
        return {
          anchorLang: settings.primaryLang,
          anchorRole: 'primary',
          anchorCues: pCues,
          primaryCues: pCues,
          secondaryCues: sCues
        };
      }

      if (sCues.length > 0) {
        return {
          anchorLang: settings.secondaryLang,
          anchorRole: 'secondary',
          anchorCues: sCues,
          primaryCues: pCues,
          secondaryCues: sCues
        };
      }

      return {
        anchorLang: null,
        anchorRole: 'primary',
        anchorCues: [],
        primaryCues: [],
        secondaryCues: []
      };
    }

    // 기준 자막이 상대 자막보다 먼저 끝날 때, 현재 대사 소속의 상대 자막 끝까지만 연장
    function getEffectiveEnd(anchorCue, prevAnchorCue, nextAnchorCue, companionCues) {
      let end = anchorCue.end;
      const limit = nextAnchorCue ? nextAnchorCue.start - 0.02 : anchorCue.end + 2.5;

      if (companionCues && companionCues.length > 0) {
        for (const t of companionCues) {
          if (t.end <= anchorCue.start) continue;
          if (t.start >= anchorCue.end) break;
          if (!isCompanionOwnedByAnchor(t, anchorCue, prevAnchorCue, nextAnchorCue)) continue;
          if (t.end > end) {
            end = Math.min(t.end, limit);
          }
        }
      }
      return Math.max(anchorCue.start + 0.04, Math.min(end, limit));
    }

    // 현재 시점(effTime)에 현재 대사 소속으로 나와야 할 상대 언어 자막 1개 반환
    function findMatchedCueAtTime(anchorCue, prevAnchorCue, nextAnchorCue, targetCues, effTime, effectiveEnd) {
      if (!anchorCue || targetCues.length === 0) return null;
      const cStart = anchorCue.start;
      const cEnd = Math.max(anchorCue.end, effectiveEnd ?? anchorCue.end);

      // 현재 대사에 소속된 상대 자막만 필터링
      const owned = [];
      for (const t of targetCues) {
        if (t.end <= cStart) continue;
        if (t.start >= cEnd) break;
        if (isCompanionOwnedByAnchor(t, anchorCue, prevAnchorCue, nextAnchorCue)) {
          owned.push(t);
        }
      }

      if (owned.length === 0) return null;

      // 1. 현재 시점에 실제로 활성화된 자막 최우선
      const live = owned.find((t) => effTime >= t.start && effTime < t.end);
      if (live) return live;

      // 2. 같은 대사 내 여러 분할 자막이 있을 때: 이미 시작된 가장 최근 자막 유지
      for (let i = owned.length - 1; i >= 0; i--) {
        if (effTime >= owned[i].start) return owned[i];
      }

      // 3. 첫 번째 상대 자막이 기준 자막보다 아주 약간 늦게 시작하는 경우(0.35초 이내)만 동기화 표시
      if (effTime >= anchorCue.start && owned[0].start - effTime <= 0.35) {
        return owned[0];
      }

      return null;
    }

    // ---------- 자막 표시 제어 ----------
    function getCurrentSubMode() {
      if (!settings.isEnabled) return 'primary';
      return phase === 'PASS_1' ? settings.pass1SubMode : settings.pass2SubMode;
    }

    function applySubVisibility() {
      document.body.classList.toggle('ntp-enabled', settings.isEnabled);
      if (!settings.isEnabled || isRewinding || trackLoading) {
        primarySubEl.style.display = 'none';
        secondarySubEl.style.display = 'none';
        lastRenderKey = '';
      }
    }

    function renderCustomSubtitles(currentTime = 0, isPaused = false) {
      if (!settings.isEnabled || isRewinding || trackLoading) {
        primarySubEl.style.display = 'none';
        secondarySubEl.style.display = 'none';
        lastRenderKey = '';
        return;
      }

      const mode = getCurrentSubMode();
      const info = getAnchorInfo();
      const effTime = currentTime - settings.subSyncOffsetSec;
      const currentCue =
        info.anchorCues.length > 0 && activeCueIndex !== -1 ? info.anchorCues[activeCueIndex] : null;

      syncNetflixStyleAndPosition(currentCue);

      const showPrimary = mode === 'primary' || mode === 'dual';
      let showSecondary = mode === 'secondary' || mode === 'dual';
      if (sameLang(settings.primaryLang, settings.secondaryLang) && mode === 'dual') {
        showSecondary = false;
      }

      let primaryText = '';
      let secondaryText = '';

      if (info.anchorCues.length > 0) {
        if (currentCue) {
          const prevCue = activeCueIndex > 0 ? info.anchorCues[activeCueIndex - 1] : null;
          const nextCue = info.anchorCues[activeCueIndex + 1] || null;
          const companionCues = info.anchorRole === 'primary' ? info.secondaryCues : info.primaryCues;
          const effEnd = getEffectiveEnd(currentCue, prevCue, nextCue, companionCues);

          // 핵심: 대사 앞 여유 시간(leadPadding) 중에는 아직 대사가 시작되지 않았으므로 자막 미리 표시 차단
          // (단, 일시정지 상태로 사용자가 대사를 확인 중일 때는 예외 허용)
          const hasStarted = isPaused || effTime >= currentCue.start - 0.015;
          const notEnded = effTime <= effEnd + 0.02;

          if (hasStarted && notEnded) {
            if (info.anchorRole === 'primary') {
              primaryText = currentCue.text;
              if (showSecondary) {
                const matched = findMatchedCueAtTime(
                  currentCue,
                  prevCue,
                  nextCue,
                  info.secondaryCues,
                  Math.max(effTime, currentCue.start),
                  effEnd
                );
                if (matched) secondaryText = matched.text;
              }
            } else {
              secondaryText = currentCue.text;
              if (showPrimary) {
                const matched = findMatchedCueAtTime(
                  currentCue,
                  prevCue,
                  nextCue,
                  info.primaryCues,
                  Math.max(effTime, currentCue.start),
                  effEnd
                );
                if (matched) primaryText = matched.text;
              }
            }
          }
        }
      } else {
        primaryText = domCurrentText || '';
      }

      const renderKey = `${showPrimary ? primaryText : ''}|${showSecondary ? secondaryText : ''}`;
      if (renderKey === lastRenderKey) return;
      lastRenderKey = renderKey;

      syncNetflixStyleAndPosition(currentCue, true);

      if (showPrimary && primaryText) {
        primarySubEl.textContent = primaryText;
        primarySubEl.style.display = 'block';
      } else {
        primarySubEl.style.display = 'none';
      }

      if (showSecondary && secondaryText) {
        secondarySubEl.textContent = secondaryText;
        secondarySubEl.style.display = 'block';
      } else {
        secondarySubEl.style.display = 'none';
      }
    }

    function updateUI() {
      lastRenderKey = '';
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
      if (cancelActiveSeek) {
        cancelActiveSeek();
        cancelActiveSeek = null;
      }
      phase = 'PASS_1';
      isRewinding = false;
      domCurrentText = '';
      domStartTime = null;
      domPass2Seen = false;
      activeCueIndex = -1;
      lastCompletedCueIndex = -1;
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

      const byLang = new Map();
      for (const t of tracks) {
        if (!t || !t.bcp47 || t.bcp47 === 'none') continue;
        if (t.isNoneTrack || t.trackType === 'NONE' || t.isForcedNarrative) continue;

        const key = t.bcp47.toLowerCase();
        const existing = byLang.get(key);
        const isAssistive = t.trackType === 'ASSISTIVE' || t.rawTrackType === 'closedcaptions';

        if (!existing) {
          byLang.set(key, { track: t, isAssistive });
        } else if (existing.isAssistive && !isAssistive) {
          byLang.set(key, { track: t, isAssistive });
        }
      }

      return Array.from(byLang.values()).map((v) => v.track);
    }

    function findTrackByLang(langCode) {
      if (!langCode) return null;
      const tracks = getValidTracks();
      return (
        tracks.find((t) => t.bcp47?.toLowerCase() === langCode.toLowerCase()) ||
        tracks.find((t) => sameLang(t.bcp47, langCode)) ||
        null
      );
    }

    function setNetflixTrackByLang(langCode) {
      const player = getNetflixPlayer();
      if (!player || typeof player.setTimedTextTrack !== 'function') return false;
      const match = findTrackByLang(langCode);
      if (match) {
        try {
          player.setTimedTextTrack(match);
          return true;
        } catch (e) {}
      }
      return false;
    }

    function getCuesForLang(langCode) {
      if (!langCode) return [];
      const bucket = getSubtitleBucket(currentVideoId || getVideoIdFromPath() || '__global__');
      const keys = Object.keys(bucket);
      const lc = langCode.toLowerCase();
      const key = keys.find((k) => k.toLowerCase() === lc) || keys.find((k) => sameLang(k, langCode));
      return key ? bucket[key] : [];
    }

    const hasCues = (lang) => getCuesForLang(lang).length > 0;

    function updateSubStatusHint() {
      const mark = (lang) => {
        if (hasCues(lang)) return '✅';
        if (trackLoading) return '⏳';
        return findTrackByLang(lang) ? '❌' : '없음';
      };
      const lines = [`기본 ${settings.primaryLang} ${mark(settings.primaryLang)}`];
      if (sameLang(settings.primaryLang, settings.secondaryLang)) {
        lines.push('보조 언어 동일 (단일 자막)');
      } else {
        lines.push(`보조 ${settings.secondaryLang} ${mark(settings.secondaryLang)}`);
      }

      const info = getAnchorInfo();
      if (info.anchorLang) {
        lines.push(`기준: ${info.anchorLang}`);
      } else if (!trackLoading) {
        lines.push('화면 자막 폴백 동작 중');
      }
      subStatusHint.textContent = lines.join(' · ');
    }

    function waitForCapture(lang, timeoutMs) {
      return new Promise((resolve) => {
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

    function ensureTracksLoaded(forceReload = false) {
      if (loadingPromise && !forceReload) return loadingPromise;

      const primary = settings.primaryLang;
      const secondary = settings.secondaryLang;
      const hasPrimaryTrack = !!findTrackByLang(primary);
      const hasSecondaryTrack = !!findTrackByLang(secondary);

      const needSecondary =
        !sameLang(primary, secondary) && hasSecondaryTrack && (forceReload || !hasCues(secondary));
      const needPrimary = hasPrimaryTrack && (forceReload || !hasCues(primary));

      if (!needSecondary && !needPrimary) {
        updateSubStatusHint();
        return Promise.resolve();
      }

      const epoch = ++loadEpoch;
      trackLoading = true;
      applySubVisibility();
      updateSubStatusHint();

      const p = (async () => {
        try {
          if (needSecondary) {
            if (setNetflixTrackByLang(secondary)) {
              await waitForCapture(secondary, 2600);
            }
          }
          if (epoch !== loadEpoch) return;
          if (hasPrimaryTrack) {
            setNetflixTrackByLang(primary);
            if (!hasCues(primary)) await waitForCapture(primary, 2600);
          }
        } finally {
          if (epoch === loadEpoch) {
            trackLoading = false;
            lastRenderKey = '';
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
        tracks.forEach((t) => {
          const opt = document.createElement('option');
          opt.value = t.bcp47;
          const isCC = t.trackType === 'ASSISTIVE' || t.rawTrackType === 'closedcaptions';
          const name = t.displayName || t.bcp47;
          opt.textContent = `${name}${isCC && !name.includes('CC') ? ' [CC]' : ''} (${t.bcp47})`;
          selectEl.appendChild(opt);
        });
        let idx = tracks.findIndex((t) => t.bcp47.toLowerCase() === selectedLang.toLowerCase());
        if (idx < 0) idx = tracks.findIndex((t) => sameLang(t.bcp47, selectedLang));
        if (idx >= 0) selectEl.selectedIndex = idx;
      };

      populate(primaryLangSelect, settings.primaryLang);
      populate(secondaryLangSelect, settings.secondaryLang);
    }

    window.addEventListener('ntp-sub-captured', () => {
      const info = getAnchorInfo();
      if (info.anchorLang !== lastAnchorLang) {
        lastAnchorLang = info.anchorLang;
        if (!isRewinding) {
          activeCueIndex = -1;
          lastCompletedCueIndex = -1;
          phase = 'PASS_1';
        }
      }
      lastRenderKey = '';
      updateSubStatusHint();
    });

    function onVideoChanged(newVid) {
      migrateAndPruneBuckets(newVid);
      clearTimeout(preloadTimer);
      loadEpoch++;
      loadingPromise = null;
      trackLoading = false;
      initialPreloadDone = false;
      lastAnchorLang = null;
      cachedNfFontFamily = '';
      cachedNfFontWeight = '';
      recentLinesHistory = [];
      resetState();
      updateSubStatusHint();
      wakePanel();
    }

    // ---------- 이동(seek) ----------
    window.addEventListener(
      'mousemove',
      () => {
        if (!location.pathname.startsWith('/watch')) return;
        wakePanel();
        if (!document.body.classList.contains('ntp-hide-osd')) return;
        if (Date.now() - lastSeekAt > 300) {
          clearTimeout(osdHideTimer);
          document.body.classList.remove('ntp-hide-osd');
        }
      },
      { passive: true }
    );

    function seekWithoutOSD(video, targetSec, options = {}) {
      const { autoResume = true, onComplete } = options;

      if (cancelActiveSeek) {
        cancelActiveSeek();
        cancelActiveSeek = null;
      }

      const safeTarget = Math.max(0, targetSec);
      const initialTime = video.currentTime;
      const shouldResume = autoResume && !video.paused;

      isRewinding = true;
      lastSeekAt = Date.now();
      applySubVisibility();

      clearTimeout(osdHideTimer);
      document.body.classList.add('ntp-hide-osd');

      let finished = false;
      let sawSeekStart = false;
      let finishTimer = null;
      const startedAt = Date.now();

      const cleanup = () => {
        finished = true;
        clearInterval(poll);
        clearTimeout(finishTimer);
        video.removeEventListener('seeking', onSeeking);
        video.removeEventListener('seeked', onSeeked);
      };
      cancelActiveSeek = cleanup;

      const finishSeek = () => {
        if (finished) return;
        finished = true;
        clearInterval(poll);
        video.removeEventListener('seeking', onSeeking);
        video.removeEventListener('seeked', onSeeked);

        if (shouldResume && video.paused) video.play().catch(() => {});

        finishTimer = setTimeout(() => {
          if (cancelActiveSeek === cleanup) cancelActiveSeek = null;
          isRewinding = false;
          lastSeekAt = Date.now();
          if (typeof onComplete === 'function') onComplete();
          updateUI();
        }, 60);

        osdHideTimer = setTimeout(() => {
          document.body.classList.remove('ntp-hide-osd');
        }, 4500);
      };

      const onSeeking = () => {
        sawSeekStart = true;
      };

      const onSeeked = () => {
        // 실제 탐색 완료 후 목표와 근접했을 때만 완료 (짧은 대사 조기 종료 방지)
        if (Math.abs(video.currentTime - safeTarget) < 0.8 || sawSeekStart) {
          finishSeek();
        }
      };

      video.addEventListener('seeking', onSeeking);
      video.addEventListener('seeked', onSeeked);

      const poll = setInterval(() => {
        const elapsed = Date.now() - startedAt;
        const moved = Math.abs(video.currentTime - initialTime) > 0.05 || sawSeekStart;
        const nearTarget = Math.abs(video.currentTime - safeTarget) < 0.35;
        const arrived = !video.seeking && nearTarget && (moved || elapsed > 250);
        if (arrived || elapsed > 2500) finishSeek();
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
    // 직전 대사와의 간격이 좁을 때 직전 대사 구간을 과도하게 침범하지 않도록 시작 시점 클램핑
    function getCueSeekTime(cues, idx) {
      const cue = cues[idx];
      if (!cue) return 0;
      let targetStart = cue.start - settings.leadPaddingSec;
      if (idx > 0) {
        const prev = cues[idx - 1];
        const minSafeStart = Math.min(prev.end + 0.01, cue.start - 0.04);
        if (targetStart < minSafeStart) {
          targetStart = minSafeStart;
        }
      }
      return Math.max(0, targetStart + settings.subSyncOffsetSec);
    }

    function findCurrentCueIndex(cues, now) {
      if (activeCueIndex !== -1 && cues[activeCueIndex]) return activeCueIndex;
      const eff = now - settings.subSyncOffsetSec;
      return cues.findIndex((c) => eff >= c.start && eff < c.end);
    }

    function findLastEndedIndex(cues, now) {
      const eff = now - settings.subSyncOffsetSec;
      for (let i = cues.length - 1; i >= 0; i--) {
        if (cues[i].end <= eff) return i;
      }
      return -1;
    }

    function findNextIndex(cues, now) {
      const eff = now - settings.subSyncOffsetSec;
      return cues.findIndex((c) => c.start > eff);
    }

    function jumpToCue(video, cues, idx, label, keepPhase = false) {
      const target = Math.min(Math.max(idx, 0), cues.length - 1);
      if (!keepPhase) phase = 'PASS_1';
      activeCueIndex = target;
      lastCompletedCueIndex = -1;
      seekWithoutOSD(video, getCueSeekTime(cues, target), { autoResume: !video.paused });
      showToast(label);
    }

    function navigateLine(kind) {
      const video = document.querySelector('video');
      if (!video) return false;

      const { anchorCues } = getAnchorInfo();
      const now = video.currentTime;

      if (anchorCues.length > 0) {
        const cur = findCurrentCueIndex(anchorCues, now);

        if (kind === 'prev') {
          const idx = cur !== -1 ? cur - 1 : findLastEndedIndex(anchorCues, now);
          jumpToCue(video, anchorCues, Math.max(0, idx), '◀ 이전 대사');
        } else if (kind === 'replay') {
          const idx = cur !== -1 ? cur : findLastEndedIndex(anchorCues, now);
          if (idx < 0) return false;
          // 2회차 중 R을 누르면 자막이 유지된 채로 다시 듣기
          const keepPhase = cur !== -1 && phase === 'PASS_2';
          jumpToCue(video, anchorCues, idx, keepPhase ? '↻ 2회차 다시 듣기' : '↻ 다시 듣기', keepPhase);
        } else {
          const idx = cur !== -1 ? cur + 1 : findNextIndex(anchorCues, now);
          if (idx === -1 || idx >= anchorCues.length) {
            showToast('마지막 대사예요');
            return true;
          }
          jumpToCue(video, anchorCues, idx, '다음 대사 ▶');
        }
        return true;
      }

      if (kind === 'next') {
        showToast('다음 대사 이동은 자막 데이터가 필요해요');
        return false;
      }

      if (kind === 'replay') {
        const target = domStartTime ?? recentLinesHistory[recentLinesHistory.length - 1]?.start;
        if (target !== undefined && target !== null) {
          const keepPhase = phase === 'PASS_2';
          if (!keepPhase) resetState();
          seekWithoutOSD(video, target, { autoResume: !video.paused });
          showToast('↻ 다시 듣기');
          return true;
        }
        return false;
      }

      if (recentLinesHistory.length > 0) {
        const prev = recentLinesHistory[recentLinesHistory.length - 1];
        if (now - prev.start < 1.2 && recentLinesHistory.length >= 2) {
          recentLinesHistory.pop();
        }
        const target = recentLinesHistory[recentLinesHistory.length - 1];
        if (target) {
          resetState();
          seekWithoutOSD(video, target.start, { autoResume: !video.paused });
          showToast('◀ 이전 대사');
          return true;
        }
      }
      return false;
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
      wakePanel();
    });

    resetSettingsBtn.addEventListener('click', () => {
      settings = { ...defaultSettings };
      saveSettings();
      syncMenuControlsFromSettings();
      refreshTrackSelects();
      applySubStyle();
      syncNetflixStyleAndPosition(null, true);
      resetState();
      ensureTracksLoaded();
      showToast('설정을 기본값으로 초기화했어요');
    });

    reloadSubBtn.addEventListener('click', () => {
      showToast('자막을 다시 불러오는 중...');
      ensureTracksLoaded(true);
    });

    document.addEventListener('click', (e) => {
      if (!menu.contains(e.target) && !menuBtn.contains(e.target)) {
        if (menu.classList.contains('open')) {
          menu.classList.remove('open');
          wakePanel();
        }
      }
    });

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
      resetState();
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
      lastRenderKey = '';
      saveSettings();
    });

    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape' && menu.classList.contains('open')) {
          e.preventDefault();
          e.stopPropagation();
          menu.classList.remove('open');
          wakePanel();
          return;
        }

        const t = e.target;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
        if (!location.pathname.startsWith('/watch')) return;
        // Shift+←/→는 넷플릭스 기본 10초 이동으로 통과
        if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;

        const isBackslash = e.code === 'Backslash' || e.key === '\\' || e.key === '₩';
        const isReplay = e.code === 'KeyR';
        const cuesReady = getAnchorInfo().anchorCues.length > 0;
        const canPrev = cuesReady || recentLinesHistory.length > 0;

        let action = null;
        if (isBackslash) action = 'toggle';
        else if (settings.isEnabled && e.key === 'ArrowLeft' && canPrev) action = 'prev';
        else if (settings.isEnabled && e.key === 'ArrowRight' && cuesReady) action = 'next';
        else if (settings.isEnabled && isReplay) action = 'replay';

        if (!action) return;

        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;

        wakePanel();
        if (action === 'toggle') toggleMode();
        else navigateLine(action);
      },
      true
    );

    function getDomSubtitleText() {
      const container = document.querySelector('.player-timedtext');
      if (!container) return '';
      const clone = container.cloneNode(true);
      clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
      clone.querySelectorAll('div, p').forEach((el) => {
        el.append('\n');
      });
      return cleanSubtitleText(clone.textContent);
    }

    wakePanel();

    // ---------- 프레임 단위(60fps) 정밀 루프 (/watch 페이지에서만 실행) ----------
    let rafRunning = false;

    function cleanupNonWatchUI() {
      panel.style.display = 'none';
      document.body.classList.remove('ntp-enabled', 'ntp-hide-osd');
      primarySubEl.style.display = 'none';
      secondarySubEl.style.display = 'none';
      toast.classList.remove('show');
      menu.classList.remove('open');
      clearTimeout(preloadTimer);
      initialPreloadDone = false;
    }

    function tick() {
      const isWatchPage = location.pathname.startsWith('/watch');
      if (!isWatchPage) {
        rafRunning = false;
        cleanupNonWatchUI();
        return;
      }

      panel.style.display = 'flex';

      const vid = getVideoIdFromPath();
      if (vid && vid !== currentVideoId) {
        currentVideoId = vid;
        onVideoChanged(vid);
      }

      if (!panel.isConnected || !subWrapper.isConnected) mountUI();

      const video = document.querySelector('video');
      if (!video) {
        requestAnimationFrame(tick);
        return;
      }

      if (!initialPreloadDone && settings.isEnabled && getValidTracks().length > 0) {
        initialPreloadDone = true;
        preloadTimer = setTimeout(() => ensureTracksLoaded(false), 1000);
      }

      renderCustomSubtitles(video.currentTime, video.paused);

      if (!video.dataset.ntpBound) {
        video.dataset.ntpBound = '1';
        video.addEventListener('seeking', () => {
          if (isRewinding || Date.now() - lastSeekAt < 450) return;
          resetState();
        });
        // 일시정지 시 넷플릭스 기본 UI(OSD)가 가려지지 않도록 즉시 해제
        video.addEventListener('pause', () => {
          clearTimeout(osdHideTimer);
          document.body.classList.remove('ntp-hide-osd');
          wakePanel();
        });
      }

      if (settings.isEnabled && !video.paused && !isRewinding && !trackLoading) {
        const info = getAnchorInfo();
        const anchorCues = info.anchorCues;
        const companionCues = info.anchorRole === 'primary' ? info.secondaryCues : info.primaryCues;
        const now = video.currentTime;

        // [A] 타임스탬프 기반 정밀 제어
        if (anchorCues.length > 0) {
          const effectiveTime = now - settings.subSyncOffsetSec;

          // 방금 끝낸 대사 구간을 완전히 지났으면 잠금 해제
          if (lastCompletedCueIndex !== -1) {
            const doneCue = anchorCues[lastCompletedCueIndex];
            if (!doneCue || effectiveTime >= doneCue.end + 0.02 || effectiveTime < doneCue.start - 0.5) {
              lastCompletedCueIndex = -1;
            }
          }

          if (phase === 'PASS_1') {
            if (activeCueIndex === -1) {
              // 실제 대사 시작 시점(c.start) 이후에만 진입하여 다음 대사 미리 보임 원천 차단
              const foundIdx = anchorCues.findIndex(
                (c, i) =>
                  i !== lastCompletedCueIndex &&
                  effectiveTime >= c.start &&
                  effectiveTime < c.end - 0.04
              );
              if (foundIdx !== -1) {
                activeCueIndex = foundIdx;
                updateUI();
              }
            } else {
              const cue = anchorCues[activeCueIndex];
              if (!cue) {
                activeCueIndex = -1;
              } else {
                const prevCue = activeCueIndex > 0 ? anchorCues[activeCueIndex - 1] : null;
                const nextCue = anchorCues[activeCueIndex + 1] || null;
                const endBoundary = getEffectiveEnd(cue, prevCue, nextCue, companionCues);

                if (effectiveTime >= endBoundary) {
                  phase = 'PASS_2';
                  seekWithoutOSD(video, getCueSeekTime(anchorCues, activeCueIndex), { autoResume: true });
                }
              }
            }
          } else if (phase === 'PASS_2') {
            const cue = anchorCues[activeCueIndex];
            if (!cue) {
              resetState();
            } else {
              const prevCue = activeCueIndex > 0 ? anchorCues[activeCueIndex - 1] : null;
              const nextCue = anchorCues[activeCueIndex + 1] || null;
              const hideBoundary = getEffectiveEnd(cue, prevCue, nextCue, companionCues) - 0.01;

              if (effectiveTime >= hideBoundary) {
                lastCompletedCueIndex = activeCueIndex;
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
                seekWithoutOSD(video, domStartTime, { autoResume: true });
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

    function ensureWatchLoop() {
      if (location.pathname.startsWith('/watch')) {
        if (!rafRunning) {
          rafRunning = true;
          updateUI();
          requestAnimationFrame(tick);
        }
      } else if (rafRunning) {
        rafRunning = false;
        cleanupNonWatchUI();
      }
    }

    // 비시청 페이지에서는 500ms 저전력 감시, /watch 진입 시 60fps 루프 자동 시작
    setInterval(ensureWatchLoop, 500);
    window.addEventListener('popstate', ensureWatchLoop);
    ensureWatchLoop();
  }

  initApp();
})();