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
  const capturedRawXmlByVideo = {};
  let globalCapturedAt = 0;

  function getSubtitleBucket(vid = getVideoIdFromPath() || '__global__') {
    if (!capturedSubtitlesByVideo[vid]) {
      capturedSubtitlesByVideo[vid] = {};
    }
    return capturedSubtitlesByVideo[vid];
  }

  function getRawXmlBucket(vid = getVideoIdFromPath() || '__global__') {
    if (!capturedRawXmlByVideo[vid]) {
      capturedRawXmlByVideo[vid] = {};
    }
    return capturedRawXmlByVideo[vid];
  }

  function migrateAndPruneBuckets(keepVid) {
    const globalBucket = capturedSubtitlesByVideo['__global__'];
    const globalRaw = capturedRawXmlByVideo['__global__'];
    if (keepVid && globalBucket && Date.now() - globalCapturedAt < 15000) {
      const target = getSubtitleBucket(keepVid);
      const rawTarget = getRawXmlBucket(keepVid);
      Object.keys(globalBucket).forEach((k) => {
        if (!target[k] || globalBucket[k].length > target[k].length) {
          target[k] = globalBucket[k];
          if (globalRaw?.[k]) rawTarget[k] = globalRaw[k];
        }
      });
    }
    Object.keys(capturedSubtitlesByVideo).forEach((k) => {
      if (k !== keepVid) delete capturedSubtitlesByVideo[k];
    });
    Object.keys(capturedRawXmlByVideo).forEach((k) => {
      if (k !== keepVid) delete capturedRawXmlByVideo[k];
    });
  }

  function formatSrtTime(sec) {
    const msTotal = Math.max(0, Math.round(sec * 1000));
    const h = String(Math.floor(msTotal / 3600000)).padStart(2, '0');
    const m = String(Math.floor((msTotal % 3600000) / 60000)).padStart(2, '0');
    const s = String(Math.floor((msTotal % 60000) / 1000)).padStart(2, '0');
    const ms = String(msTotal % 1000).padStart(3, '0');
    return `${h}:${m}:${s},${ms}`;
  }

  function downloadTextFile(filename, content, mime = 'text/plain;charset=utf-8') {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  window.ntpExport = {
    list() {
      const vid = getVideoIdFromPath() || '__global__';
      const bucket = capturedSubtitlesByVideo[vid] || {};
      const raw = capturedRawXmlByVideo[vid] || {};
      return Object.keys(bucket).map((k) => ({
        videoId: vid,
        lang: k,
        cues: bucket[k].length,
        rawBytes: raw[k]?.length || 0
      }));
    },
    downloadXml(lang = 'en') {
      const vid = getVideoIdFromPath() || '__global__';
      const raw = capturedRawXmlByVideo[vid] || {};
      const key = Object.keys(raw).find((k) => sameLang(k, lang));
      if (!key) return console.warn('캡처된 원본 XML이 없습니다:', lang, Object.keys(raw));
      downloadTextFile(`netflix_${vid}_${key}.xml`, raw[key], 'application/xml;charset=utf-8');
    },
    downloadSrt(lang = 'en') {
      const vid = getVideoIdFromPath() || '__global__';
      const bucket = capturedSubtitlesByVideo[vid] || {};
      const key = Object.keys(bucket).find((k) => sameLang(k, lang));
      if (!key) return console.warn('캡처된 자막이 없습니다:', lang, Object.keys(bucket));
      const srt = bucket[key]
        .map((c, i) => `${i + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text}`)
        .join('\n\n');
      downloadTextFile(`netflix_${vid}_${key}.srt`, srt);
    },
    inspect(rangeSec = 10) {
      const video = document.querySelector('video');
      const now = video ? video.currentTime : 0;
      const vid = getVideoIdFromPath() || '__global__';
      const bucket = capturedSubtitlesByVideo[vid] || {};
      const rows = [];
      Object.entries(bucket).forEach(([lang, cues]) => {
        cues.forEach((c, idx) => {
          if (c.end >= now - rangeSec && c.start <= now + rangeSec) {
            rows.push({
              lang,
              idx,
              start: Number(c.start.toFixed(3)),
              end: Number(c.end.toFixed(3)),
              x: c.x,
              y: c.y,
              w: c.w,
              h: c.h,
              multi: !!c.isMultiSpeaker,
              parts: c.parts ? c.parts.map((p) => p.text.replace(/\n/g, ' ')).join(' || ') : '',
              sentParts: c.sentenceParts ? c.sentenceParts.map((p) => p.text.replace(/\n/g, ' ')).join(' || ') : '',
              text: c.text.replace(/\n/g, ' / ')
            });
          }
        });
      });
      rows.sort((a, b) => a.start - b.start);
      console.table(rows);
      return rows;
    }
  };

  function cleanSubtitleText(raw) {
    return (raw || '')
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
  }

  // 한국어 등 기준 자막이 '- 대사 / - 대사' 형태의 2화자 대화 자막인지 판별
  function isDialogueCueText(text) {
    if (!text) return false;
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 2) {
      return lines.slice(1).some((l) => /^[-–—]/.test(l));
    }
    return /(?:^|\s)[-–—]\s*\S+.*\s[-–—]\s*\S+/.test(lines[0] || '');
  }

  function formatSpeakerParts(parts) {
    return parts
      .map((p) => (/^[-–—]\s*/.test(p.text) ? p.text : `- ${p.text}`))
      .join('\n');
  }

  const SENTENCE_END_STRICT_RE = /(?:[.?!…]["'”’\)\]]*|--|—|♪)\s*$/;
  const SOUND_EFFECT_ONLY_RE = /^[\(\[♪][^)\]]*[\)\]♪]$/;
  const ABBREV_END_RE = /\b(?:MR|MRS|MS|DR|ST|JR|SR|VS)\.\s*$/i;
  const ACRONYM_END_RE = /(?:[A-Z]\.){2,}\s*$/;

  function estimateBoxWidth(text) {
    const firstLineLen = (text || '').split('\n')[0].length;
    return Math.min(75, Math.max(5, firstLineLen * 2.2));
  }

  // 같은 가로 위치에 쌓인 2개 이상의 완결 문장(예: YES, SIR. / DAMN IT.) 분리 후보 생성
  function buildSentenceParts(sortedGroup) {
    if (sortedGroup.length < 2) return null;
    const parts = [];
    let buf = [];

    for (const item of sortedGroup) {
      if (!buf.includes(item.text)) buf.push(item.text);
      const trimmed = item.text.trim();
      const isAbbrev = ABBREV_END_RE.test(trimmed) || ACRONYM_END_RE.test(trimmed);
      if (
        SENTENCE_END_STRICT_RE.test(trimmed) &&
        !isAbbrev &&
        !SOUND_EFFECT_ONLY_RE.test(trimmed)
      ) {
        parts.push({ text: buf.join('\n') });
        buf = [];
      }
    }

    if (buf.length > 0) {
      parts.push({ text: buf.join('\n') });
    }

    if (parts.length < 2) return null;
    if (parts.some((p) => SOUND_EFFECT_ONLY_RE.test(p.text.replace(/\n/g, ' ').trim()))) {
      return null;
    }
    return parts;
  }

  // 동시 시작 자막 그룹을 정확한 박스 좌표(x, y, w, h) + 문장 종결 여부로 화자별 클러스터링
  function clusterSpeakerGroup(group) {
    group.sort(
      (a, b) =>
        (a.y ?? 999) - (b.y ?? 999) ||
        (a.x ?? 999) - (b.x ?? 999) ||
        (a.order ?? 0) - (b.order ?? 0)
    );

    const heights = group.map((g) => g.h).filter((v) => typeof v === 'number' && v > 1 && v < 20);
    const defaultRowH = heights.length > 0 ? Math.min(...heights) : 5.33;

    // Pass 1: 빈 줄 없이(<= 1.45행) 직전 줄과 가로 정렬/겹침이 있는 연속 줄을 같은 화자로 묶기
    const clusters = [];
    for (const item of group) {
      const hasX = typeof item.x === 'number';
      const hasY = typeof item.y === 'number';
      const itemW = typeof item.w === 'number' && item.w > 0 ? item.w : estimateBoxWidth(item.text);
      const itemH = typeof item.h === 'number' && item.h > 1 && item.h < 20 ? item.h : defaultRowH;
      const itemRight = hasX ? item.x + itemW : null;
      const itemCx = hasX ? item.x + itemW / 2 : null;

      let targetCluster = null;

      if (hasX && hasY) {
        for (let i = clusters.length - 1; i >= 0; i--) {
          const c = clusters[i];
          if (c.lastMinX === null || c.lastY === null) continue;
          const rowH = Math.min(c.rowH, itemH);
          const dy = Math.abs(item.y - c.lastY);
          if (dy > rowH * 1.45) continue;

          const hOverlap =
            itemRight !== null && c.lastRight !== null
              ? Math.min(itemRight, c.lastRight) - Math.max(item.x, c.lastMinX)
              : -1;
          const leftMatch = Math.abs(item.x - c.lastMinX) < 10;
          const rightMatch =
            itemRight !== null && c.lastRight !== null && Math.abs(itemRight - c.lastRight) < 10;
          const centerMatch =
            itemCx !== null && c.lastCx !== null && Math.abs(itemCx - c.lastCx) < 14;

          if (hOverlap > 0 || leftMatch || rightMatch || centerMatch) {
            targetCluster = c;
            break;
          }
        }
      } else if (clusters.length > 0 && clusters[clusters.length - 1].lastMinX === null) {
        targetCluster = clusters[clusters.length - 1];
      }

      if (targetCluster) {
        if (!targetCluster.texts.includes(item.text)) {
          targetCluster.texts.push(item.text);
        }
        if (hasX && hasY) {
          targetCluster.minX = Math.min(targetCluster.minX, item.x);
          targetCluster.right = Math.max(targetCluster.right, itemRight);
          targetCluster.cx = (targetCluster.minX + targetCluster.right) / 2;
          targetCluster.lastMinX = item.x;
          targetCluster.lastRight = itemRight;
          targetCluster.lastCx = itemCx;
          targetCluster.lastY = Math.max(targetCluster.lastY, item.y);
          targetCluster.rowH = Math.min(targetCluster.rowH, itemH);
        }
      } else {
        clusters.push({
          texts: [item.text],
          minX: hasX ? item.x : null,
          right: itemRight,
          cx: itemCx,
          lastMinX: hasX ? item.x : null,
          lastRight: itemRight,
          lastCx: itemCx,
          y: hasY ? item.y : null,
          lastY: hasY ? item.y : null,
          rowH: itemH
        });
      }
    }

    // Pass 2: 윗줄이 문장으로 끝나지 않았는데 가로 위치만 어긋난 동일 문장 재병합
    const mergedClusters = [];
    for (const c of clusters) {
      const prev = mergedClusters[mergedClusters.length - 1];
      if (prev) {
        const prevLastLine = (prev.texts[prev.texts.length - 1] || '').trim();
        const currFirstLine = (c.texts[0] || '').trim();
        const dy =
          typeof prev.lastY === 'number' && typeof c.y === 'number'
            ? Math.abs(c.y - prev.lastY)
            : 0;
        const rowH = Math.min(prev.rowH, c.rowH);

        const prevEndsSentence = SENTENCE_END_STRICT_RE.test(prevLastLine);
        const currStartsDash = /^[-–—]\s*/.test(currFirstLine);
        const isSoundEffect =
          SOUND_EFFECT_ONLY_RE.test(prevLastLine) || SOUND_EFFECT_ONLY_RE.test(currFirstLine);

        if (!prevEndsSentence && !currStartsDash && !isSoundEffect && dy <= rowH * 2.2) {
          for (const t of c.texts) {
            if (!prev.texts.includes(t)) prev.texts.push(t);
          }
          if (typeof c.minX === 'number') {
            prev.minX = prev.minX === null ? c.minX : Math.min(prev.minX, c.minX);
            prev.right = prev.right === null ? c.right : Math.max(prev.right, c.right);
            prev.cx = (prev.minX + prev.right) / 2;
            prev.lastMinX = c.lastMinX;
            prev.lastRight = c.lastRight;
            prev.lastCx = c.lastCx;
          }
          if (typeof c.lastY === 'number') {
            prev.lastY = prev.lastY === null ? c.lastY : Math.max(prev.lastY, c.lastY);
          }
          continue;
        }
      }
      mergedClusters.push(c);
    }

    const parts = mergedClusters
      .map((c) => ({
        text: c.texts.join('\n'),
        x: c.minX,
        right: c.right,
        cx: c.cx,
        lastMinX: c.lastMinX,
        lastRight: c.lastRight,
        y: c.y,
        lastY: c.lastY,
        rowH: c.rowH
      }))
      .filter((p) => p.text);

    // Pass 3: 실제 2화자 동시 출력 검증 (문장 경계 + 효과음 제외 + 빈 줄 또는 가로 분리)
    let isMultiSpeaker = false;
    if (parts.length >= 2) {
      const hasSoundEffectOnly = parts.some((p) =>
        SOUND_EFFECT_ONLY_RE.test(p.text.replace(/\n/g, ' ').trim())
      );

      let allValidBoundaries = !hasSoundEffectOnly;
      for (let i = 0; i < parts.length - 1 && allValidBoundaries; i++) {
        const prevText = parts[i].text.trim();
        const nextText = parts[i + 1].text.trim();
        if (!SENTENCE_END_STRICT_RE.test(prevText) && !/^[-–—]\s*/.test(nextText)) {
          allValidBoundaries = false;
        }
      }

      const validYs = parts.map((p) => p.y).filter((v) => typeof v === 'number');
      const ySpread = validYs.length >= 2 ? Math.max(...validYs) - Math.min(...validYs) : 0;

      if (allValidBoundaries && ySpread <= 45) {
        for (let i = 0; i < parts.length - 1; i++) {
          const a = parts[i];
          const b = parts[i + 1];
          const rowH = Math.min(a.rowH || defaultRowH, b.rowH || defaultRowH);
          const gapY =
            typeof b.y === 'number' && typeof a.lastY === 'number' ? b.y - a.lastY : 0;
          const hGap =
            typeof a.lastRight === 'number' &&
            typeof a.lastMinX === 'number' &&
            typeof b.right === 'number' &&
            typeof b.x === 'number'
              ? Math.max(b.x - a.lastRight, a.lastMinX - b.right)
              : -1;
          const dcx =
            typeof a.cx === 'number' && typeof b.cx === 'number' ? Math.abs(a.cx - b.cx) : 0;

          if (gapY >= rowH * 1.6 || hGap >= 4 || dcx >= 22) {
            isMultiSpeaker = true;
            break;
          }
        }
      }
    }

    return { parts, isMultiSpeaker };
  }

  // 롤업(Roll-up) CC 자막에서 이미 끝난 직전 대사가 윗줄에 중복 누적된 부분 제거
  function deduplicateRollUpCues(cues) {
    if (cues.length <= 1) return cues;
    const SENTENCE_END_RE = /[.?!…"'”’\]\)♪—-]\s*$/;
    let prevRawLines = cues[0].text.split('\n');
    let prevRawEnd = cues[0].end;

    for (let i = 1; i < cues.length; i++) {
      const curr = cues[i];
      const currRawLines = curr.text.split('\n');
      const gap = curr.start - prevRawEnd;

      if (!curr.isMultiSpeaker && gap <= 0.15 && currRawLines.length > 1 && prevRawLines.length > 0) {
        const maxK = Math.min(prevRawLines.length, currRawLines.length - 1);
        let matchK = 0;

        for (let k = maxK; k >= 1; k--) {
          let allMatch = true;
          for (let j = 0; j < k; j++) {
            if (prevRawLines[prevRawLines.length - k + j] !== currRawLines[j]) {
              allMatch = false;
              break;
            }
          }
          if (allMatch) {
            matchK = k;
            break;
          }
        }

        if (matchK > 0) {
          const lastMatchedLine = currRawLines[matchK - 1];
          const firstNewLine = currRawLines[matchK];
          const isSentenceBoundary =
            SENTENCE_END_RE.test(lastMatchedLine) || /^[-–—]\s*/.test(firstNewLine);
          const isSafeRollUp =
            matchK >= 2 || lastMatchedLine.length >= 6 || Math.abs(gap) <= 0.05;

          if (isSentenceBoundary && isSafeRollUp) {
            const stripped = currRawLines.slice(matchK).join('\n').trim();
            if (stripped) {
              curr.text = stripped;
              curr.parts = null;
              curr.sentenceParts = null;
              curr.isMultiSpeaker = false;
            }
          }
        }
      }

      prevRawLines = currRawLines;
      prevRawEnd = curr.end;
    }

    return cues;
  }

  // 동시 시작 자막은 화자별 클러스터링 후 위→아래 정렬하여 병합
  function normalizeCues(cues) {
    if (cues.length <= 1) {
      return cues.map(({ start, end, text, x, y, w, h }) => ({
        start,
        end,
        text,
        x: x ?? null,
        y: y ?? null,
        w: w ?? null,
        h: h ?? null,
        parts: null,
        sentenceParts: null,
        isMultiSpeaker: false
      }));
    }

    cues.sort(
      (a, b) =>
        a.start - b.start ||
        (a.y ?? 999) - (b.y ?? 999) ||
        (a.x ?? 999) - (b.x ?? 999) ||
        (a.order ?? 0) - (b.order ?? 0)
    );

    const groups = [];
    for (const cue of cues) {
      const lastGroup = groups[groups.length - 1];
      const startDiff = lastGroup ? Math.abs(cue.start - lastGroup[0].start) : Infinity;
      const sameEndNearStart =
        lastGroup &&
        startDiff < 0.15 &&
        Math.abs(cue.end - lastGroup[0].end) < 0.15;

      if (lastGroup && (startDiff < 0.05 || sameEndNearStart)) {
        lastGroup.push(cue);
      } else {
        groups.push([cue]);
      }
    }

    const merged = groups.map((group) => {
      if (group.length === 1) {
        const { start, end, text, x, y, w, h } = group[0];
        return {
          start,
          end,
          text,
          x: x ?? null,
          y: y ?? null,
          w: w ?? null,
          h: h ?? null,
          parts: null,
          sentenceParts: null,
          isMultiSpeaker: false
        };
      }

      let minStart = group[0].start;
      let maxEnd = group[0].end;
      let minX = null;
      let minY = null;
      let maxW = null;
      let minH = null;
      for (const item of group) {
        if (item.start < minStart) minStart = item.start;
        if (item.end > maxEnd) maxEnd = item.end;
        if (typeof item.x === 'number' && (minX === null || item.x < minX)) minX = item.x;
        if (typeof item.y === 'number' && (minY === null || item.y < minY)) minY = item.y;
        if (typeof item.w === 'number' && (maxW === null || item.w > maxW)) maxW = item.w;
        if (typeof item.h === 'number' && (minH === null || item.h < minH)) minH = item.h;
      }

      const { parts, isMultiSpeaker } = clusterSpeakerGroup(group);

      if (isMultiSpeaker && parts.length >= 2) {
        return {
          start: minStart,
          end: maxEnd,
          text: formatSpeakerParts(parts),
          x: minX,
          y: minY,
          w: maxW,
          h: minH,
          parts,
          sentenceParts: null,
          isMultiSpeaker: true
        };
      }

      const texts = [];
      for (const p of parts) {
        if (!texts.includes(p.text)) texts.push(p.text);
      }
      return {
        start: minStart,
        end: maxEnd,
        text: texts.join('\n'),
        x: minX,
        y: minY,
        w: maxW,
        h: minH,
        parts: null,
        sentenceParts: buildSentenceParts(group),
        isMultiSpeaker: false
      };
    });

    deduplicateRollUpCues(merged);

    for (let i = 0; i < merged.length - 1; i++) {
      const curr = merged[i];
      const next = merged[i + 1];
      if (curr.end > next.start - 0.01) {
        curr.end = Math.max(curr.start + 0.02, Math.min(curr.end, next.start - 0.01));
      }
    }
    return merged;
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
        ttEl?.getAttribute('ttp:tickRate') ||
        ttEl?.getAttribute('tickRate') ||
        ttEl?.getAttributeNS?.('http://www.w3.org/ns/ttml#parameter', 'tickRate');
      const tickRate = parseInt(tickRateAttr, 10) || 10000000;

      const frameRateAttr =
        ttEl?.getAttribute('ttp:frameRate') ||
        ttEl?.getAttribute('frameRate') ||
        ttEl?.getAttributeNS?.('http://www.w3.org/ns/ttml#parameter', 'frameRate');
      const frameRate = parseFloat(frameRateAttr) || 24;

      const parsePair = (str) => {
        if (!str) return null;
        const parts = str.trim().split(/\s+/);
        if (parts.length < 2) return null;
        const a = parseFloat(parts[0]);
        const b = parseFloat(parts[1]);
        if (!Number.isFinite(a) && !Number.isFinite(b)) return null;
        return [Number.isFinite(a) ? a : null, Number.isFinite(b) ? b : null];
      };

      const readBoxFromEl = (el) => {
        const orig = parsePair(el.getAttribute('tts:origin') || el.getAttribute('origin'));
        const ext = parsePair(el.getAttribute('tts:extent') || el.getAttribute('extent'));
        if (!orig && !ext) return null;
        return {
          x: orig ? orig[0] : null,
          y: orig ? orig[1] : null,
          w: ext ? ext[0] : null,
          h: ext ? ext[1] : null
        };
      };

      const mergeBoxes = (primary, fallback) => {
        if (!primary) return fallback || null;
        if (!fallback) return primary;
        return {
          x: primary.x ?? fallback.x,
          y: primary.y ?? fallback.y,
          w: primary.w ?? fallback.w,
          h: primary.h ?? fallback.h
        };
      };

      const styleBoxMap = {};
      doc.querySelectorAll('style').forEach((s) => {
        const id = s.getAttribute('xml:id') || s.getAttribute('id');
        const box = readBoxFromEl(s);
        if (id && box) styleBoxMap[id] = box;
      });

      const lookupStyleBox = (styleAttr) => {
        if (!styleAttr) return null;
        let acc = null;
        for (const id of styleAttr.trim().split(/\s+/)) {
          if (styleBoxMap[id]) acc = mergeBoxes(acc, styleBoxMap[id]);
        }
        return acc;
      };

      const regionBoxMap = {};
      doc.querySelectorAll('region').forEach((r) => {
        const id = r.getAttribute('xml:id') || r.getAttribute('id');
        if (!id) return;
        const box = mergeBoxes(readBoxFromEl(r), lookupStyleBox(r.getAttribute('style')));
        if (box) regionBoxMap[id] = box;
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

      const BR_SENTINEL = '\uE000';
      const normalizeXmlText = (raw) =>
        (raw || '')
          .replace(/\s+/g, ' ')
          .split(BR_SENTINEL)
          .map((line) => line.trim())
          .filter(Boolean)
          .join('\n');

      const extractNodeText = (node) => {
        const clone = node.cloneNode(true);
        clone.querySelectorAll?.('br').forEach((br) => br.replaceWith(BR_SENTINEL));
        return normalizeXmlText(clone.textContent);
      };

      let orderSeq = 0;

      pNodes.forEach((p) => {
        const pStart = parseTime(p.getAttribute('begin'));
        let pEnd = parseTime(p.getAttribute('end'));
        if (!Number.isFinite(pEnd)) {
          const dur = parseTime(p.getAttribute('dur'));
          if (Number.isFinite(pStart) && Number.isFinite(dur)) pEnd = pStart + dur;
        }
        if (!Number.isFinite(pStart) || !Number.isFinite(pEnd) || pEnd <= pStart) return;

        const regionId = p.getAttribute('region') || p.parentElement?.getAttribute?.('region');
        const box = mergeBoxes(
          mergeBoxes(readBoxFromEl(p), regionId ? regionBoxMap[regionId] : null),
          lookupStyleBox(p.getAttribute('style'))
        );
        const x = box ? box.x : null;
        const y = box ? box.y : null;
        const w = box ? box.w : null;
        const h = box ? box.h : null;

        const timedSpans = Array.from(p.querySelectorAll('span')).filter((s) =>
          s.hasAttribute('begin')
        );

        if (timedSpans.length > 0) {
          const segments = [];
          let buf = '';
          let segStart = pStart;

          const flushBuf = (endTime) => {
            const txt = normalizeXmlText(buf);
            if (txt && endTime > segStart) {
              segments.push({ start: segStart, end: endTime, text: txt });
            }
            buf = '';
          };

          const resolveSpanTime = (raw) => {
            if (!Number.isFinite(raw)) return NaN;
            return raw < pStart && pStart + raw <= pEnd + 0.5 ? pStart + raw : raw;
          };

          Array.from(p.childNodes).forEach((child) => {
            if (child.nodeType === 3) {
              buf += child.textContent || '';
            } else if (child.nodeType === 1) {
              const tag = child.localName || child.nodeName.toLowerCase();
              if (tag === 'br') {
                buf += BR_SENTINEL;
              } else if (tag === 'span' && child.hasAttribute('begin')) {
                const sStart = resolveSpanTime(parseTime(child.getAttribute('begin')));
                let sEnd = resolveSpanTime(parseTime(child.getAttribute('end')));
                if (!Number.isFinite(sEnd)) {
                  const sDur = parseTime(child.getAttribute('dur'));
                  if (Number.isFinite(sStart) && Number.isFinite(sDur)) sEnd = sStart + sDur;
                }
                const validStart = Number.isFinite(sStart) ? sStart : segStart;
                if (validStart > segStart + 0.05) {
                  flushBuf(validStart);
                }
                const spanText = extractNodeText(child);
                if (spanText) {
                  segments.push({
                    start: validStart,
                    end: Number.isFinite(sEnd) ? sEnd : pEnd,
                    text: spanText
                  });
                }
                segStart = validStart;
              } else {
                buf += extractNodeText(child).replace(/\n/g, BR_SENTINEL);
              }
            }
          });
          flushBuf(pEnd);

          if (segments.length > 0) {
            segments.forEach((seg, sIdx) => {
              const nextSeg = segments[sIdx + 1];
              const segEnd =
                nextSeg && nextSeg.start > seg.start + 0.05
                  ? Math.min(seg.end, nextSeg.start)
                  : seg.end;
              if (segEnd > seg.start) {
                cues.push({ start: seg.start, end: segEnd, text: seg.text, x, y, w, h, order: orderSeq++ });
              }
            });
            return;
          }
        }

        const text = extractNodeText(p);
        if (text) cues.push({ start: pStart, end: pEnd, text, x, y, w, h, order: orderSeq++ });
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

      const timeLine = lines[timeLineIdx];
      const m = timeLine.match(timeRegex);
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

      const posMatch = timeLine.match(/position:(\d+(?:\.\d+)?)%/i);
      const lineMatch = timeLine.match(/line:(\d+(?:\.\d+)?)%/i);
      const sizeMatch = timeLine.match(/size:(\d+(?:\.\d+)?)%/i);
      const x = posMatch ? parseFloat(posMatch[1]) : null;
      const y = lineMatch ? parseFloat(lineMatch[1]) : null;
      const w = sizeMatch ? parseFloat(sizeMatch[1]) : null;

      const text = cleanSubtitleText(
        lines
          .slice(timeLineIdx + 1)
          .join('\n')
          .replace(/<[^>]+>/g, '')
      );

      if (text && end > start) cues.push({ start, end, text, x, y, w, h: null });
    }
    return normalizeCues(cues);
  }

  function tryDecodeSubtitleBuffer(buf) {
    if (!buf || buf.byteLength < 50 || buf.byteLength > MAX_SUB_BYTES) return null;
    const bytes = new Uint8Array(buf, 0, Math.min(64, buf.byteLength));
    let i = 0;
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
    while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) {
      i++;
    }
    if (i >= bytes.length) return null;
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

      const existing = bucket[key];
      if (existing && existing.length >= 50 && cues.length < existing.length * 0.25) {
        return;
      }

      bucket[key] = cues;
      getRawXmlBucket(vid)[key] = text;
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
    let lastMouseX = null;
    let lastMouseY = null;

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

    function syncNetflixStyleAndPosition(positionCue, force = false) {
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

      const cueY =
        positionCue && !positionCue.isMultiSpeaker && typeof positionCue.y === 'number'
          ? positionCue.y
          : null;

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
      const isGenuinePause = v && v.paused && !isRewinding && Date.now() - lastSeekAt >= 800;
      if (menu.classList.contains('open') || isGenuinePause) {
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

    // ---------- 기준 자막(Anchor) 결정 및 실제 겹침 기반 분할·이월 ----------
    function getOverlap(aStart, aEnd, bStart, bEnd) {
      return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
    }

    // 상대 자막(C)이 실제로 걸쳐 있는 기준 자막(anchor) 목록 계산
    function getSpannedAnchorIndices(companionCue, anchorCues, hintIdx) {
      const startIdx = Math.max(0, hintIdx - 4);
      const endIdx = Math.min(anchorCues.length - 1, hintIdx + 4);
      const cDur = Math.max(0.05, companionCue.end - companionCue.start);

      const spanned = [];
      let bestIdx = -1;
      let bestOverlap = 0;

      for (let i = startIdx; i <= endIdx; i++) {
        const a = anchorCues[i];
        if (a.end <= companionCue.start) continue;
        if (a.start >= companionCue.end) break;

        const ov = getOverlap(a.start, a.end, companionCue.start, companionCue.end);
        if (ov <= 0) continue;

        if (ov > bestOverlap) {
          bestOverlap = ov;
          bestIdx = i;
        }

        const aDur = Math.max(0.05, a.end - a.start);
        const significantAnchorShare = ov / aDur >= 0.3 && ov / cDur >= 0.15;
        const significantDurationShare = ov >= 0.5 && ov / cDur >= 0.2;

        if (significantAnchorShare || significantDurationShare) {
          spanned.push(i);
        }
      }

      if (spanned.length === 0 && bestIdx !== -1 && bestOverlap >= 0.15) {
        spanned.push(bestIdx);
      }

      return spanned;
    }

    // 다중 화자(isMultiSpeaker) 또는 세로 누적 2문장(sentenceParts) 자막의 분할/이월 역할 결정
    function getCueSplitRole(companionCue, anchorCues, anchorIdx) {
      const isMulti =
        companionCue.isMultiSpeaker && companionCue.parts && companionCue.parts.length >= 2;
      const isStackedSentences =
        !isMulti && companionCue.sentenceParts && companionCue.sentenceParts.length >= 2;

      if (!isMulti && !isStackedSentences) return null;

      const spanned = getSpannedAnchorIndices(companionCue, anchorCues, anchorIdx);
      if (spanned.length === 0) return null;

      // 1) 다중 화자 CC 자막
      if (isMulti) {
        const parts = companionCue.parts;

        // 1개 한국어 대사에만 걸쳐 있으면 다음 대사로 이월하지 않고 해당 대사에 함께 출력
        if (spanned.length === 1) {
          return anchorIdx === spanned[0] ? { action: 'full' } : { action: 'skip' };
        }

        // 2개 이상 한국어 대사에 걸쳐 있으면 순서대로 1:1 분할·이월
        const pos = spanned.indexOf(anchorIdx);
        if (pos === -1 || pos >= parts.length) return { action: 'skip' };

        if (pos === 0) {
          return {
            action: 'part',
            text: parts[0].text,
            isLastPart: false
          };
        }

        const isLastSpanned = pos === spanned.length - 1;
        if (isLastSpanned && parts.length > spanned.length) {
          const rem = parts.slice(pos);
          return {
            action: 'carry',
            text: rem.length === 1 ? rem[0].text : formatSpeakerParts(rem),
            isLastPart: true
          };
        }

        return {
          action: 'carry',
          text: parts[pos].text,
          isLastPart: isLastSpanned || pos === parts.length - 1
        };
      }

      // 2) 같은 가로 위치에 쌓인 2문장 자막(예: YES, SIR. / DAMN IT.):
      //    '-' 없는 한국어 큐 개수와 문장 개수가 정확히 일치할 때만 1:1 분할
      const sParts = companionCue.sentenceParts;
      if (spanned.length !== sParts.length) return null;
      if (spanned.some((idx) => isDialogueCueText(anchorCues[idx].text))) return null;

      const pos = spanned.indexOf(anchorIdx);
      if (pos === -1) return { action: 'skip' };

      if (pos === 0) {
        return {
          action: 'part',
          text: sParts[0].text,
          isLastPart: false
        };
      }

      return {
        action: 'carry',
        text: sParts[pos].text,
        isLastPart: pos === sParts.length - 1
      };
    }

    function getSplitTextForMultiSpeakerAnchor(anchorCue, companionCues, effTime) {
      if (!anchorCue || !anchorCue.isMultiSpeaker || !anchorCue.parts || anchorCue.parts.length < 2) {
        return anchorCue?.text || '';
      }
      if (!companionCues || companionCues.length === 0) return anchorCue.text;

      const partCount = anchorCue.parts.length;
      const subCompanions = [];
      for (const c of companionCues) {
        if (c.end <= anchorCue.start - 0.15) continue;
        if (c.start >= anchorCue.end + 0.15) break;
        const ov = getOverlap(anchorCue.start, anchorCue.end, c.start, c.end);
        if (ov <= 0) continue;
        const cDur = Math.max(0.05, c.end - c.start);
        const mid = (c.start + c.end) / 2;
        if ((mid >= anchorCue.start - 0.15 && mid <= anchorCue.end + 0.15) || ov / cDur >= 0.5) {
          subCompanions.push(c);
        }
      }

      if (subCompanions.length !== partCount) return anchorCue.text;
      if (subCompanions.some((c) => isDialogueCueText(c.text))) return anchorCue.text;

      for (let i = subCompanions.length - 1; i >= 0; i--) {
        if (effTime >= subCompanions[i].start) {
          return anchorCue.parts[i].text;
        }
      }
      return anchorCue.parts[0].text;
    }

    function isCompanionOwnedByAnchor(t, anchorCue, prevAnchorCue, nextAnchorCue) {
      const currOverlap = getOverlap(anchorCue.start, anchorCue.end, t.start, t.end);
      if (currOverlap <= 0) return false;

      const tDur = Math.max(0.05, t.end - t.start);

      if (nextAnchorCue) {
        const nextOverlap = getOverlap(nextAnchorCue.start, nextAnchorCue.end, t.start, t.end);
        if (nextOverlap > currOverlap) return false;
      }

      if (prevAnchorCue) {
        const prevOverlap = getOverlap(prevAnchorCue.start, prevAnchorCue.end, t.start, t.end);
        if (prevOverlap > currOverlap) return false;
      }

      if (t.start > anchorCue.start + 0.2 && t.end > anchorCue.end + 0.05) {
        if (currOverlap / tDur < 0.5) return false;
        if (t.start >= anchorCue.end - 0.25 && currOverlap / tDur < 0.65) return false;
      }

      if (t.start < anchorCue.start - 0.15 && t.end - anchorCue.start <= 0.25 && currOverlap / tDur < 0.4) {
        return false;
      }

      return true;
    }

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

    function getEffectiveEnd(anchorCues, anchorIdx, companionCues) {
      const anchorCue = anchorCues[anchorIdx];
      const prevAnchorCue = anchorIdx > 0 ? anchorCues[anchorIdx - 1] : null;
      const nextAnchorCue = anchorCues[anchorIdx + 1] || null;

      let end = anchorCue.end;
      let limit = nextAnchorCue ? nextAnchorCue.start - 0.02 : anchorCue.end + 2.5;

      if (companionCues && companionCues.length > 0) {
        for (const t of companionCues) {
          if (t.end <= anchorCue.start) continue;
          if (t.start >= limit) break;

          const role = getCueSplitRole(t, anchorCues, anchorIdx);
          if (role) {
            if (role.action === 'skip') continue;
            if ((role.action === 'part' || role.action === 'carry') && !role.isLastPart) {
              continue;
            }
            if (t.end > end) {
              end = Math.min(t.end, limit);
            }
            continue;
          }

          if (isCompanionOwnedByAnchor(t, anchorCue, prevAnchorCue, nextAnchorCue)) {
            if (t.end > end) {
              end = Math.min(t.end, limit);
            }
          } else if (t.start > anchorCue.start + 0.2 && t.start < limit) {
            limit = Math.min(limit, Math.max(anchorCue.end, t.start - 0.02));
            end = Math.min(end, limit);
            break;
          }
        }
      }
      return Math.max(anchorCue.start + 0.04, Math.min(end, limit));
    }

    function findMatchedCueAtTime(anchorCues, anchorIdx, targetCues, effTime, effectiveEnd) {
      const anchorCue = anchorCues[anchorIdx];
      if (!anchorCue || targetCues.length === 0) return null;

      const prevAnchorCue = anchorIdx > 0 ? anchorCues[anchorIdx - 1] : null;
      const nextAnchorCue = anchorCues[anchorIdx + 1] || null;
      const cStart = anchorCue.start;
      const cEnd = Math.max(anchorCue.end, effectiveEnd ?? anchorCue.end);

      const owned = [];
      let carryCue = null;

      for (const t of targetCues) {
        if (t.end <= cStart) continue;
        if (t.start >= cEnd) break;

        const role = getCueSplitRole(t, anchorCues, anchorIdx);
        if (role) {
          if (role.action === 'skip') continue;
          if (role.action === 'full') {
            owned.push(t);
          } else if (role.action === 'part') {
            owned.push({ ...t, text: role.text });
          } else if (role.action === 'carry' && !carryCue) {
            carryCue = { ...t, text: role.text };
          }
          continue;
        }

        if (isCompanionOwnedByAnchor(t, anchorCue, prevAnchorCue, nextAnchorCue)) {
          owned.push(t);
        }
      }

      if (carryCue && owned.length === 0) {
        return carryCue;
      }

      if (carryCue && owned.length > 0) {
        const firstNew = owned[0];
        const carryLeadTime = firstNew.start - anchorCue.start;

        // 다음 대사 초반에 이월 자막이 단독으로 나올 시간이 있으면 그대로 보여준 뒤 후속 대사로 자연 전환
        if (effTime < firstNew.start && carryLeadTime > 0.15) {
          return carryCue;
        }

        let matched = owned.find((t) => effTime >= t.start && effTime < t.end) || null;
        if (!matched) {
          for (let i = owned.length - 1; i >= 0; i--) {
            if (effTime >= owned[i].start) {
              matched = owned[i];
              break;
            }
          }
        }
        if (!matched && effTime >= anchorCue.start && firstNew.start - effTime <= 0.35) {
          matched = firstNew;
        }
        if (!matched) return carryCue;

        // 단독 노출 시간이 너무 짧았던 경우(0.35초 미만)에만 첫 후속 자막 위에 합쳐 표시
        if (matched === firstNew && carryLeadTime < 0.35) {
          const normCarry = carryCue.text.trim().toUpperCase();
          const normMatched = matched.text.trim().toUpperCase();
          if (normCarry && !normMatched.includes(normCarry)) {
            return { ...matched, text: `${carryCue.text}\n${matched.text}` };
          }
        }
        return matched;
      }

      if (owned.length === 0) return null;

      const live = owned.find((t) => effTime >= t.start && effTime < t.end);
      if (live) return live;

      for (let i = owned.length - 1; i >= 0; i--) {
        if (effTime >= owned[i].start) return owned[i];
      }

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

      const showPrimary = mode === 'primary' || mode === 'dual';
      let showSecondary = mode === 'secondary' || mode === 'dual';
      if (sameLang(settings.primaryLang, settings.secondaryLang) && mode === 'dual') {
        showSecondary = false;
      }

      let primaryText = '';
      let secondaryText = '';
      let positionCue = currentCue;

      if (info.anchorCues.length > 0) {
        if (currentCue) {
          const companionCues = info.anchorRole === 'primary' ? info.secondaryCues : info.primaryCues;
          const effEnd = getEffectiveEnd(info.anchorCues, activeCueIndex, companionCues);

          const hasStarted = isPaused || effTime >= currentCue.start - 0.015;
          const notEnded = effTime <= effEnd + 0.01;

          if (hasStarted && notEnded) {
            const evalTime = Math.max(effTime, currentCue.start);

            if (info.anchorRole === 'primary') {
              primaryText = getSplitTextForMultiSpeakerAnchor(currentCue, info.secondaryCues, evalTime);
              const matched = findMatchedCueAtTime(
                info.anchorCues,
                activeCueIndex,
                info.secondaryCues,
                evalTime,
                effEnd
              );
              if (matched) {
                if (showSecondary) secondaryText = matched.text;
                if (!matched.isMultiSpeaker && currentCue.isMultiSpeaker) positionCue = matched;
              }
            } else {
              secondaryText = getSplitTextForMultiSpeakerAnchor(currentCue, info.primaryCues, evalTime);
              if (showPrimary) {
                const matched = findMatchedCueAtTime(
                  info.anchorCues,
                  activeCueIndex,
                  info.primaryCues,
                  evalTime,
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

      syncNetflixStyleAndPosition(positionCue);

      const renderKey = `${showPrimary ? primaryText : ''}|${showSecondary ? secondaryText : ''}`;
      if (renderKey === lastRenderKey) return;
      lastRenderKey = renderKey;

      syncNetflixStyleAndPosition(positionCue, true);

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

    // ---------- 이동(seek) & OSD/패널 억제 ----------
    window.addEventListener(
      'mousemove',
      (e) => {
        if (!location.pathname.startsWith('/watch')) return;
        const moved =
          lastMouseX === null ||
          Math.abs(e.clientX - lastMouseX) + Math.abs(e.clientY - lastMouseY) >= 8;
        if (!moved) return;
        lastMouseX = e.clientX;
        lastMouseY = e.clientY;

        wakePanel();
        if (!document.body.classList.contains('ntp-hide-osd')) return;
        if (!isRewinding && Date.now() - lastSeekAt > 350) {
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

        clearTimeout(osdHideTimer);
        osdHideTimer = setTimeout(() => {
          document.body.classList.remove('ntp-hide-osd');
        }, 6500);
      };

      const onSeeking = () => {
        sawSeekStart = true;
      };

      const onSeeked = () => {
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

      if (!video.dataset.ntpBound) {
        video.dataset.ntpBound = '1';
        let pauseConfirmTimer = null;

        video.addEventListener('seeking', () => {
          if (isRewinding || Date.now() - lastSeekAt < 700) return;
          resetState();
        });

        video.addEventListener('pause', () => {
          if (isRewinding || Date.now() - lastSeekAt < 800) return;
          clearTimeout(pauseConfirmTimer);
          pauseConfirmTimer = setTimeout(() => {
            if (!video.paused || isRewinding || Date.now() - lastSeekAt < 800) return;
            clearTimeout(osdHideTimer);
            document.body.classList.remove('ntp-hide-osd');
            wakePanel();
          }, 220);
        });

        video.addEventListener('play', () => {
          clearTimeout(pauseConfirmTimer);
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

          if (lastCompletedCueIndex !== -1) {
            const doneCue = anchorCues[lastCompletedCueIndex];
            if (!doneCue || effectiveTime >= doneCue.end + 0.02 || effectiveTime < doneCue.start - 0.5) {
              lastCompletedCueIndex = -1;
            }
          }

          if (phase === 'PASS_1') {
            if (activeCueIndex === -1) {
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
                const endBoundary = getEffectiveEnd(anchorCues, activeCueIndex, companionCues);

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
              const hideBoundary = getEffectiveEnd(anchorCues, activeCueIndex, companionCues) - 0.01;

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

      renderCustomSubtitles(video.currentTime, video.paused);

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

    setInterval(ensureWatchLoop, 500);
    window.addEventListener('popstate', ensureWatchLoop);
    ensureWatchLoop();
  }

  initApp();
})();