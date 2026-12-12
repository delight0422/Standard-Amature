// 타임라인 패널: 캔버스에 눈금·클립·파형을 그리고 마우스 조작(선택/이동/트리밍/자르기)을 처리한다.
import { store } from './store.js';
import * as model from './model.js';
import * as actions from './actions.js';
import { fpsValue, timecode } from './timecode.js';
import { contextMenu, closeContextMenu, el, icon } from './ui.js';
import { openSpeedDialog } from './speedDialog.js';

// styles.css 의 --row-* 값과 같아야 한다.
export const GEOM = { ruler: 26, video: 62, divider: 4, audio: 54 };
const EDGE_PX = 6;
const SNAP_PX = 9;
const MAX_PPF = 28;

const COLORS = {
  bg: '#181818',
  rowVideo: '#202024',
  rowAudio: '#1c2120',
  rowLine: '#0f0f0f',
  ruler: '#1b1b1b',
  rulerText: '#8e8e8e',
  rulerTick: '#4a4a4a',
  video: '#8f86e3',
  videoSel: '#dcd8ff',
  videoBar: '#6f66c9',
  videoText: '#14112e',
  audio: '#2fa37c',
  audioSel: '#c6f1e1',
  audioWave: 'rgba(8, 48, 34, 0.78)',
  audioText: '#04241a',
  offline: '#9c3b3f',
  accent: '#2d8ceb',
  throughEdit: '#ffd84d',
};

export class Timeline {
  /** @param {{player: import('./player.js').Player, onSeek?:()=>void}} deps */
  constructor(deps) {
    this.player = deps.player;
    this.host = document.getElementById('tl-right');
    this.canvas = document.getElementById('tl-canvas');
    this.overlay = document.getElementById('tl-overlay');
    this.ctx = this.canvas.getContext('2d');
    this.octx = this.overlay.getContext('2d');
    this.headers = document.getElementById('track-headers');
    this.scrollTrack = document.getElementById('tl-scroll');
    this.scrollThumb = document.getElementById('tl-scroll-thumb');
    this.zoomSlider = document.getElementById('zoom-slider');
    this.tcLabel = document.getElementById('tl-timecode');

    this.width = 100;
    this.height = 100;
    this.dpr = window.devicePixelRatio || 1;
    this.ppf = 3; // 프레임당 픽셀
    this.scrollX = 0;
    this.dirty = true;
    this.drag = null;
    this.hover = null;
    this.snapLine = null;
    this.dropLine = null;
    this.thumbs = new Map();
    this.userZoomed = false;
    /** 다른 창(프로젝트 패널)에서 끌고 오는 미디어 id 들 */
    this.incoming = null;

    this.buildHeaders();
    this.bind();
    new ResizeObserver(() => this.resize()).observe(this.host);
    this.resize();

    store.on((kind) => {
      if (kind === 'project' || kind === 'selection' || kind === 'media') {
        this.dirty = true;
        if (kind !== 'selection') this.syncHeaders();
        this.clampScroll();
        this.updateScrollbar();
      }
      if (kind === 'playhead') {
        this.tcLabel.textContent = timecode(store.playhead, store.fps);
        this.revealPlayhead();
      }
      if (kind === 'tool') this.updateCursor();
    });

    const loop = () => {
      requestAnimationFrame(loop);
      if (this.dirty) {
        this.dirty = false;
        this.draw();
      }
      this.drawOverlay();
    };
    requestAnimationFrame(loop);
  }

  // ---------- 좌표 ----------
  rows() {
    const out = [];
    let y = GEOM.ruler;
    const tracks = store.project.tracks;
    for (const t of tracks.filter((x) => x.kind === 'video')) {
      out.push({ id: t.id, kind: 'video', y, h: GEOM.video, track: t });
      y += GEOM.video;
    }
    y += GEOM.divider;
    for (const t of tracks.filter((x) => x.kind === 'audio')) {
      out.push({ id: t.id, kind: 'audio', linked: !!t.linked, y, h: GEOM.audio, track: t });
      y += GEOM.audio;
    }
    return out;
  }

  xOf(frame) {
    return frame * this.ppf - this.scrollX;
  }

  frameAt(x) {
    return (x + this.scrollX) / this.ppf;
  }

  seqEnd() {
    return model.sequenceEnd(store.project.clips);
  }

  minPpf() {
    const fps = fpsValue(store.fps);
    const span = Math.max(this.seqEnd() * 2, fps * 30);
    return Math.min(MAX_PPF, this.width / span);
  }

  contentWidth() {
    const fps = fpsValue(store.fps);
    const pad = Math.max((this.width / this.ppf) * 0.6, fps * 4);
    return (this.seqEnd() + pad) * this.ppf;
  }

  clampScroll() {
    const max = Math.max(0, this.contentWidth() - this.width);
    this.scrollX = Math.max(0, Math.min(this.scrollX, max));
  }

  setZoom(ppf, anchorX = this.width / 2) {
    const frame = this.frameAt(anchorX);
    this.ppf = Math.max(this.minPpf(), Math.min(MAX_PPF, ppf));
    this.scrollX = frame * this.ppf - anchorX;
    this.clampScroll();
    this.userZoomed = true;
    this.dirty = true;
    this.updateScrollbar();
  }

  zoomBy(factor) {
    const px = this.xOf(store.playhead);
    const anchor = px >= 0 && px <= this.width ? px : this.width / 2;
    this.setZoom(this.ppf * factor, anchor);
  }

  fit() {
    const end = this.seqEnd();
    const fps = fpsValue(store.fps);
    const span = end > 0 ? end * 1.06 : fps * 60;
    this.ppf = Math.max(this.minPpf(), Math.min(MAX_PPF, (this.width - 8) / span));
    this.scrollX = 0;
    this.userZoomed = false;
    this.dirty = true;
    this.updateScrollbar();
  }

  /** 아직 직접 확대/축소한 적이 없으면 내용에 맞춰 다시 맞춘다. */
  autoFit() {
    if (!this.userZoomed) this.fit();
  }

  revealPlayhead() {
    if (this.drag) return;
    const x = this.xOf(store.playhead);
    if (this.player.playing) {
      if (x > this.width - 24 || x < 0) {
        this.scrollX = store.playhead * this.ppf - this.width * 0.08;
        this.clampScroll();
        this.dirty = true;
        this.updateScrollbar();
      }
    } else if (x < 0 || x > this.width) {
      this.scrollX = store.playhead * this.ppf - this.width / 2;
      this.clampScroll();
      this.dirty = true;
      this.updateScrollbar();
    }
  }

  resize() {
    const r = this.host.getBoundingClientRect();
    this.width = Math.max(50, Math.floor(r.width));
    this.height = Math.max(50, Math.floor(r.height));
    this.dpr = window.devicePixelRatio || 1;
    for (const c of [this.canvas, this.overlay]) {
      c.width = Math.round(this.width * this.dpr);
      c.height = Math.round(this.height * this.dpr);
      c.style.width = `${this.width}px`;
      c.style.height = `${this.height}px`;
    }
    if (!this.userZoomed) this.fit();
    this.ppf = Math.max(this.minPpf(), this.ppf);
    this.clampScroll();
    this.dirty = true;
    this.updateScrollbar();
  }

  // ---------- 트랙 머리 ----------
  buildHeaders() {
    this.headers.innerHTML = '';
    this.headerRefs = {};
    const tracks = store.project.tracks;
    const names = { V1: '비디오 1', A1: '원본 오디오', A2: '오디오 2', A3: '오디오 3' };
    let dividerAdded = false;
    for (const t of tracks) {
      if (t.kind === 'audio' && !dividerAdded) {
        this.headers.append(el('div', { class: 'track-divider' }));
        dividerAdded = true;
      }
      const row = el('div', { class: `track-header ${t.kind}` });
      row.append(el('div', { class: 'track-tag', text: t.id }));
      const info = el('div', { class: 'track-info' });
      if (t.kind === 'video') {
        info.append(el('div', { class: 'track-line' }, [el('span', { class: 'track-label', text: names[t.id] || t.id })]));
      } else {
        const mute = el('button', { class: 'tbtn mute', text: 'M', title: '음소거 (이 트랙 소리 끄기/켜기)' });
        const solo = el('button', { class: 'tbtn solo', text: 'S', title: '솔로 (이 트랙만 듣기)' });
        const vol = el('input', { class: 'track-vol', type: 'range', min: '0', max: '200', step: '1', title: '트랙 음량' });
        mute.addEventListener('click', () => store.setTrack(t.id, { muted: !this.trackState(t.id).muted }));
        solo.addEventListener('click', () => store.setTrack(t.id, { solo: !this.trackState(t.id).solo }));
        vol.addEventListener('input', () => store.setTrack(t.id, { volume: Number(vol.value) / 100 }));
        vol.addEventListener('dblclick', () => store.setTrack(t.id, { volume: 1 }));
        info.append(
          el('div', { class: 'track-line' }, [
            el('span', { class: 'track-label', text: names[t.id] || t.id }),
            mute,
            solo,
          ]),
          el('div', { class: 'track-line' }, [el('span', { html: icon('speaker'), class: 'muted', style: 'display:flex;width:14px;height:14px' }), vol])
        );
        this.headerRefs[t.id] = { mute, solo, vol };
      }
      row.append(info);
      this.headers.append(row);
    }
    this.syncHeaders();
  }

  trackState(id) {
    return store.project.tracks.find((t) => t.id === id) || {};
  }

  syncHeaders() {
    for (const [id, refs] of Object.entries(this.headerRefs || {})) {
      const t = this.trackState(id);
      refs.mute.classList.toggle('on', !!t.muted);
      refs.solo.classList.toggle('on', !!t.solo);
      const v = Math.round((t.volume === undefined ? 1 : t.volume) * 100);
      if (document.activeElement !== refs.vol || Number(refs.vol.value) !== v) refs.vol.value = String(v);
      refs.vol.title = `트랙 음량 ${v}% (더블클릭: 100%)`;
    }
  }

  // ---------- 스크롤 막대 / 확대 슬라이더 ----------
  updateScrollbar() {
    const trackW = this.scrollTrack.clientWidth || 1;
    const content = Math.max(this.contentWidth(), this.width);
    const w = Math.max(24, (this.width / content) * trackW);
    const max = Math.max(1, content - this.width);
    const left = (this.scrollX / max) * (trackW - w);
    this.scrollThumb.style.width = `${w}px`;
    this.scrollThumb.style.left = `${Math.max(0, left)}px`;
    const min = this.minPpf();
    const v = MAX_PPF > min ? (Math.log(this.ppf / min) / Math.log(MAX_PPF / min)) * 1000 : 0;
    if (document.activeElement !== this.zoomSlider) this.zoomSlider.value = String(Math.round(Math.max(0, Math.min(1000, v))));
  }

  // ---------- 그리기 ----------
  draw() {
    const ctx = this.ctx;
    const W = this.width;
    const H = this.height;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, W, H);

    const rows = this.rows();
    for (const r of rows) {
      ctx.fillStyle = r.kind === 'video' ? COLORS.rowVideo : COLORS.rowAudio;
      ctx.fillRect(0, r.y, W, r.h);
      ctx.fillStyle = COLORS.rowLine;
      ctx.fillRect(0, r.y + r.h - 1, W, 1);
    }

    // 시퀀스 끝 이후는 살짝 어둡게
    const endX = this.xOf(this.seqEnd());
    if (endX < W) {
      ctx.fillStyle = 'rgba(0,0,0,0.22)';
      ctx.fillRect(Math.max(0, endX), GEOM.ruler, W, H - GEOM.ruler);
    }

    this.drawRuler(ctx, W);

    const clips = store.project.clips;
    for (const r of rows) {
      const list = r.linked
        ? clips.filter((c) => c.track === 'V1' && this.hasAudio(c))
        : clips.filter((c) => c.track === r.id);
      for (const c of list) this.drawClip(ctx, c, r, W);
    }

    // 관통 편집(잘랐지만 그대로 이어지는 경계) 표시
    const marks = model.throughEdits(clips);
    for (const r of rows) {
      const source = r.linked ? 'V1' : r.id;
      for (const [a, b] of marks) {
        if (a.track !== source) continue;
        if (r.linked && !this.hasAudio(a)) continue;
        this.drawThroughEdit(ctx, a, b, r, W);
      }
    }
  }

  /** 관통 편집 표시: 경계 양쪽에 마주 보는 작은 삼각형. 클립이 너무 좁게 보이면 그리지 않는다. */
  drawThroughEdit(ctx, a, b, row, W) {
    const s = 5;
    if (Math.min(a.dur, b.dur) * this.ppf < s * 2 + 6) return;
    const x = Math.round(this.xOf(b.start));
    if (x < -s - 2 || x > W + s + 2) return;
    const cy = Math.round(row.y + 2 + (row.h - 5) / 2) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x - 1 - s, cy - s);
    ctx.lineTo(x - 1, cy);
    ctx.lineTo(x - 1 - s, cy + s);
    ctx.closePath();
    ctx.moveTo(x + s, cy - s);
    ctx.lineTo(x, cy);
    ctx.lineTo(x + s, cy + s);
    ctx.closePath();
    ctx.fillStyle = COLORS.throughEdit;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(0,0,0,0.6)';
    ctx.stroke();
  }

  hasAudio(clip) {
    const m = store.media(clip.mediaId);
    return !!(m && m.hasAudio);
  }

  drawRuler(ctx, W) {
    ctx.fillStyle = COLORS.ruler;
    ctx.fillRect(0, 0, W, GEOM.ruler);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, GEOM.ruler - 1, W, 1);

    const fps = Math.max(1, Math.round(fpsValue(store.fps)));
    const steps = [1, 2, 5, 10, 15].filter((s) => s < fps).concat(
      [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400].map((s) => s * fps)
    );
    const major = steps.find((s) => s * this.ppf >= 96) || steps[steps.length - 1];
    const minorDiv = major >= fps ? (major / fps) % 5 === 0 || major === fps ? 5 : 4 : major % 5 === 0 ? 5 : major;
    const minor = Math.max(1, major / (minorDiv || 1));

    ctx.font = '10.5px Consolas, Menlo, "DejaVu Sans Mono", monospace';
    ctx.textBaseline = 'top';
    const first = Math.floor(this.frameAt(0) / major) * major;
    const last = this.frameAt(W);
    for (let f = first; f <= last; f += major) {
      const x = Math.round(this.xOf(f)) + 0.5;
      ctx.strokeStyle = '#6a6a6a';
      ctx.beginPath();
      ctx.moveTo(x, GEOM.ruler - 11);
      ctx.lineTo(x, GEOM.ruler - 1);
      ctx.stroke();
      if (f >= 0) {
        ctx.fillStyle = COLORS.rulerText;
        ctx.fillText(timecode(f, store.fps), x + 4, 3);
      }
      if (minor * this.ppf >= 5) {
        ctx.strokeStyle = COLORS.rulerTick;
        ctx.beginPath();
        for (let m = f + minor; m < f + major - 1e-6; m += minor) {
          const mx = Math.round(this.xOf(m)) + 0.5;
          ctx.moveTo(mx, GEOM.ruler - 5);
          ctx.lineTo(mx, GEOM.ruler - 1);
        }
        ctx.stroke();
      }
    }
  }

  drawClip(ctx, clip, row, W) {
    const x0 = this.xOf(clip.start);
    const x1 = this.xOf(model.clipEnd(clip));
    if (x1 < -2 || x0 > W + 2) return;
    const y = row.y + 2;
    const h = row.h - 5;
    const w = Math.max(1, x1 - x0 - 1);
    const media = store.media(clip.mediaId);
    const rt = store.runtime.get(clip.mediaId);
    const selected = store.selection.has(clip.id);
    const isVideo = row.kind === 'video';
    const offline = !!(rt && rt.missing);

    let fill = isVideo ? COLORS.video : COLORS.audio;
    if (selected) fill = isVideo ? COLORS.videoSel : COLORS.audioSel;
    if (offline) fill = COLORS.offline;

    ctx.fillStyle = fill;
    roundRect(ctx, x0, y, w, h, Math.min(3, w / 2));
    ctx.fill();

    if (w >= 5) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(Math.max(x0, -1), y, Math.min(w, W + 2), h);
      ctx.clip();

      const vx0 = Math.max(0, Math.floor(x0));
      const vx1 = Math.min(W, Math.ceil(x0 + w));
      const labelH = 15;

      if (isVideo) {
        if (!offline) {
          ctx.fillStyle = selected ? 'rgba(111,102,201,0.35)' : COLORS.videoBar;
          ctx.fillRect(x0, y, w, labelH);
        }
        const th = h - labelH - 2;
        if (media && !offline && media.width > 0 && w > 30) {
          const tw = Math.round((th * media.width) / media.height);
          const img = this.thumbFor(media, Math.round(clip.in));
          if (img && w > tw * 0.6) ctx.drawImage(img, x0 + 1, y + labelH + 1, tw, th);
        }
      } else if (rt && rt.wave && !offline) {
        this.drawWave(ctx, clip, rt.wave, x0, vx0, vx1, y + labelH, h - labelH - 1, selected);
      }

      // 이름표
      // 속도를 바꾼 클립은 이름 앞에 배속을 붙인다. (예: "200% · 영상.mp4")
      const sp = model.clipSpeed(clip);
      const speedTag = sp !== 1 ? `${Math.round(sp * 100)}% · ` : '';
      const name = (offline ? '오프라인 · ' : '') + speedTag + (media ? media.name : '(없는 미디어)');
      ctx.font = '11px "Segoe UI", "Malgun Gothic", sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = offline ? '#ffe3e3' : isVideo ? COLORS.videoText : COLORS.audioText;
      if (isVideo && !selected && !offline) ctx.fillStyle = '#f3f1ff';
      const tx = Math.max(x0 + 5, 4);
      if (x0 + w - tx > 18) ctx.fillText(name, tx, y + labelH / 2 + 0.5);

      const gain = clip.gain === undefined ? 1 : clip.gain;
      if (!isVideo && Math.abs(gain - 1) > 0.005 && w > 90) {
        const db = model.gainToDb(gain);
        const text = db <= -60 ? '-∞ dB' : `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
        ctx.font = '10px "Segoe UI", sans-serif';
        const tw = ctx.measureText(text).width + 8;
        const bx = Math.min(x0 + w, W) - tw - 3;
        ctx.fillStyle = 'rgba(0,0,0,0.45)';
        roundRect(ctx, bx, y + 2, tw, 12, 3);
        ctx.fill();
        ctx.fillStyle = '#eafff6';
        ctx.fillText(text, bx + 4, y + 8.5);
      }
      ctx.restore();
    }

    ctx.lineWidth = 1;
    ctx.strokeStyle = selected ? '#ffffff' : 'rgba(0,0,0,0.55)';
    roundRect(ctx, x0 + 0.5, y + 0.5, Math.max(1, w - 1), h - 1, Math.min(3, w / 2));
    ctx.stroke();
  }

  drawWave(ctx, clip, wave, x0, vx0, vx1, top, height, selected) {
    const fps = fpsValue(store.fps);
    // 화면 1픽셀이 원본에서 차지하는 시간. 속도를 바꾼 클립은 그만큼 원본을 빠르게/느리게 훑는다.
    const secPerPx = model.clipSpeed(clip) / (this.ppf * fps);
    const inSec = clip.in / fps;
    const peaks = wave.peaks;
    const pps = wave.pps;
    const base = top + height - 1;
    ctx.fillStyle = selected ? 'rgba(10, 70, 50, 0.7)' : COLORS.audioWave;
    ctx.beginPath();
    for (let px = vx0; px < vx1; px++) {
      const t = inSec + (px - x0) * secPerPx;
      if (t < 0) continue;
      const i0 = Math.floor(t * pps);
      if (i0 >= peaks.length) break;
      const i1 = Math.min(peaks.length, Math.max(i0 + 1, Math.floor((t + secPerPx) * pps)));
      const stride = Math.max(1, Math.floor((i1 - i0) / 48));
      let m = 0;
      for (let i = i0; i < i1; i += stride) if (peaks[i] > m) m = peaks[i];
      const hh = Math.max(1, (m / 255) * (height - 2));
      ctx.rect(px, base - hh, 1, hh);
    }
    ctx.fill();
  }

  /** 클립 머리 썸네일. 없으면 요청해 두고 null. */
  thumbFor(media, inFrame) {
    const key = `${media.id}:${inFrame}`;
    const hit = this.thumbs.get(key);
    if (hit) return hit.img && hit.img.complete && hit.img.naturalWidth ? hit.img : null;
    if (this.drag) return this.anyThumb(media.id); // 끄는 동안에는 새로 요청하지 않는다
    const entry = { img: null };
    this.thumbs.set(key, entry);
    const fps = fpsValue(store.fps);
    window.api
      .thumbnail(media.path, inFrame / fps + 0.5 / fps, 96)
      .then((dataUrl) => {
        const img = new Image();
        img.onload = () => {
          this.dirty = true;
        };
        img.src = dataUrl;
        entry.img = img;
      })
      .catch(() => {});
    return this.anyThumb(media.id);
  }

  anyThumb(mediaId) {
    for (const [key, entry] of this.thumbs) {
      if (key.startsWith(`${mediaId}:`) && entry.img && entry.img.complete && entry.img.naturalWidth) return entry.img;
    }
    return null;
  }

  drawOverlay() {
    const ctx = this.octx;
    const W = this.width;
    const H = this.height;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    if (this.dropLine !== null) {
      const x = Math.round(this.xOf(this.dropLine)) + 0.5;
      ctx.strokeStyle = '#ffffff';
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(x, GEOM.ruler);
      ctx.lineTo(x, H);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (this.snapLine !== null) {
      const x = Math.round(this.xOf(this.snapLine)) + 0.5;
      ctx.strokeStyle = '#f2f2f2';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, GEOM.ruler);
      ctx.lineTo(x, H);
      ctx.stroke();
      ctx.fillStyle = '#f2f2f2';
      ctx.beginPath();
      ctx.moveTo(x - 5, GEOM.ruler);
      ctx.lineTo(x + 5, GEOM.ruler);
      ctx.lineTo(x, GEOM.ruler + 6);
      ctx.fill();
    }

    if (store.tool === 'razor' && this.hover && this.hover.clip && !this.drag) {
      const f = this.razorFrame(this.hover);
      const x = Math.round(this.xOf(f)) + 0.5;
      ctx.strokeStyle = '#ff5d5d';
      ctx.beginPath();
      ctx.moveTo(x, this.hover.row.y);
      ctx.lineTo(x, this.hover.row.y + this.hover.row.h);
      ctx.stroke();
    }

    if (this.drag && this.drag.type === 'marquee') {
      const d = this.drag;
      const x = Math.min(d.x0, d.x1);
      const y = Math.min(d.y0, d.y1);
      ctx.fillStyle = 'rgba(45,140,235,0.16)';
      ctx.strokeStyle = COLORS.accent;
      ctx.fillRect(x, y, Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0));
      ctx.strokeRect(x + 0.5, y + 0.5, Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0));
    }

    // 재생헤드
    const px = Math.round(this.xOf(store.playhead)) + 0.5;
    if (px >= -8 && px <= W + 8) {
      ctx.strokeStyle = COLORS.accent;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(px, 10);
      ctx.lineTo(px, H);
      ctx.stroke();
      ctx.fillStyle = COLORS.accent;
      ctx.beginPath();
      ctx.moveTo(px - 6.5, 1);
      ctx.lineTo(px + 6.5, 1);
      ctx.lineTo(px + 6.5, 9);
      ctx.lineTo(px, 17);
      ctx.lineTo(px - 6.5, 9);
      ctx.closePath();
      ctx.fill();
    }
  }

  // ---------- 마우스 ----------
  hitTest(x, y) {
    const frame = this.frameAt(x);
    if (y < GEOM.ruler) return { area: 'ruler', frame };
    const row = this.rows().find((r) => y >= r.y && y < r.y + r.h);
    if (!row) return { area: 'empty', frame };
    const source = row.linked ? 'V1' : row.id;
    for (const c of store.project.clips) {
      if (c.track !== source) continue;
      if (row.linked && !this.hasAudio(c)) continue;
      const x0 = this.xOf(c.start);
      const x1 = this.xOf(model.clipEnd(c));
      if (x >= x0 && x < x1) {
        let edge = null;
        if (x1 - x0 >= EDGE_PX * 2 + 2) {
          if (x - x0 <= EDGE_PX) edge = 'in';
          else if (x1 - x <= EDGE_PX) edge = 'out';
        }
        return { area: 'track', row, clip: c, edge, frame };
      }
    }
    return { area: 'track', row, clip: null, frame };
  }

  local(e) {
    const r = this.host.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  snapThreshold() {
    return SNAP_PX / this.ppf;
  }

  /** 자르기 도구가 실제로 자를 프레임(재생헤드 근처면 재생헤드에 붙는다). */
  razorFrame(hit) {
    let f = Math.round(hit.frame);
    if (store.snap && Math.abs(f - store.playhead) <= this.snapThreshold()) f = store.playhead;
    return Math.max(hit.clip.start + 1, Math.min(model.clipEnd(hit.clip) - 1, f));
  }

  updateCursor() {
    let cursor = 'default';
    if (this.drag && this.drag.type === 'trim') cursor = 'col-resize';
    else if (this.drag && this.drag.type === 'pan') cursor = 'grabbing';
    else if (store.tool === 'razor') cursor = this.hover && this.hover.clip ? 'crosshair' : 'default';
    else if (this.hover && this.hover.edge) cursor = 'col-resize';
    this.host.style.cursor = cursor;
  }

  bind() {
    const host = this.host;

    host.addEventListener('pointerdown', (e) => {
      closeContextMenu();
      if (e.button === 2) return;
      const { x, y } = this.local(e);
      host.setPointerCapture(e.pointerId);
      if (e.button === 1) {
        this.drag = { type: 'pan', startX: x, startScroll: this.scrollX };
        this.updateCursor();
        return;
      }
      const hit = this.hitTest(x, y);
      if (hit.area === 'ruler') {
        this.drag = { type: 'scrub' };
        this.scrubTo(x, e.shiftKey);
        return;
      }
      if (store.tool === 'razor') {
        if (hit.clip) {
          const f = this.razorFrame(hit);
          if (f > hit.clip.start && f < model.clipEnd(hit.clip)) actions.splitClipAt(hit.clip.id, f, e.shiftKey);
        }
        return;
      }
      const additive = e.ctrlKey || e.shiftKey || e.metaKey;
      if (hit.clip) {
        const id = hit.clip.id;
        const was = store.selection.has(id);
        if (hit.edge) {
          if (!was || store.selection.size > 1) store.setSelection([id]);
          const media = store.media(hit.clip.mediaId);
          this.drag = {
            type: 'trim',
            id,
            edge: hit.edge,
            base: store.beginPreview(),
            mediaLen: media ? model.mediaFrames(media, store.fps) : model.sourceEnd(hit.clip),
          };
        } else {
          if (additive) {
            const next = new Set(store.selection);
            if (was) next.delete(id);
            else next.add(id);
            store.setSelection(next);
          } else if (!was) {
            store.setSelection([id]);
          }
          if (store.selection.has(id)) {
            this.drag = { type: 'move-pending', x, y, id, was, additive, grab: hit.frame, row: hit.row };
          }
        }
      } else {
        if (!additive) store.setSelection([]);
        this.drag = { type: 'marquee', x0: x, y0: y, x1: x, y1: y, base: new Set(store.selection) };
      }
      this.updateCursor();
    });

    host.addEventListener('pointermove', (e) => {
      const { x, y } = this.local(e);
      const d = this.drag;
      if (!d) {
        this.hover = this.hitTest(x, y);
        this.updateCursor();
        return;
      }
      if (d.type === 'pan') {
        this.scrollX = d.startScroll - (x - d.startX);
        this.clampScroll();
        this.dirty = true;
        this.updateScrollbar();
      } else if (d.type === 'scrub') {
        this.scrubTo(x, e.shiftKey);
      } else if (d.type === 'move-pending') {
        if (Math.abs(x - d.x) > 3 || Math.abs(y - d.y) > 6) {
          const ids = new Set(store.selection);
          const base = store.beginPreview();
          const moving = base.filter((c) => ids.has(c.id));
          this.drag = {
            type: 'move',
            ids,
            base,
            grab: d.grab,
            minStart: Math.min(...moving.map((c) => c.start)),
            maxEnd: Math.max(...moving.map((c) => model.clipEnd(c))),
            tracks: new Set(moving.map((c) => c.track)),
          };
          this.moveTo(x, y);
        }
      } else if (d.type === 'move') {
        this.moveTo(x, y);
      } else if (d.type === 'trim') {
        this.trimTo(x);
      } else if (d.type === 'marquee') {
        d.x1 = x;
        d.y1 = y;
        this.applyMarquee();
      }
    });

    const finish = (e) => {
      const d = this.drag;
      if (!d) return;
      this.drag = null;
      this.snapLine = null;
      try {
        host.releasePointerCapture(e.pointerId);
      } catch {
        /* 이미 풀림 */
      }
      if (d.type === 'move') {
        store.endPreview('클립 이동');
        this.dirty = true;
      } else if (d.type === 'trim') {
        store.endPreview('트리밍');
        this.dirty = true;
      } else if (d.type === 'move-pending') {
        if (!d.additive && d.was && store.selection.size > 1) store.setSelection([d.id]);
      }
      this.updateCursor();
    };
    host.addEventListener('pointerup', finish);
    host.addEventListener('pointercancel', finish);
    host.addEventListener('pointerleave', () => {
      if (!this.drag) {
        this.hover = null;
        this.updateCursor();
      }
    });

    host.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const { x } = this.local(e);
        if (e.ctrlKey || e.altKey || e.metaKey) {
          this.setZoom(this.ppf * Math.exp(-e.deltaY * 0.0018), x);
        } else {
          const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
          this.scrollX += delta;
          this.clampScroll();
          this.dirty = true;
          this.updateScrollbar();
        }
      },
      { passive: false }
    );

    host.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const { x, y } = this.local(e);
      this.openMenu(this.hitTest(x, y), e.clientX, e.clientY);
    });

    // 스크롤 막대
    this.scrollThumb.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.scrollThumb.setPointerCapture(e.pointerId);
      this.scrollThumb.classList.add('dragging');
      const startX = e.clientX;
      const startScroll = this.scrollX;
      const move = (ev) => {
        const trackW = this.scrollTrack.clientWidth;
        const thumbW = this.scrollThumb.offsetWidth;
        const max = Math.max(1, this.contentWidth() - this.width);
        this.scrollX = startScroll + ((ev.clientX - startX) / Math.max(1, trackW - thumbW)) * max;
        this.clampScroll();
        this.dirty = true;
        this.updateScrollbar();
      };
      const up = () => {
        this.scrollThumb.classList.remove('dragging');
        this.scrollThumb.removeEventListener('pointermove', move);
        this.scrollThumb.removeEventListener('pointerup', up);
      };
      this.scrollThumb.addEventListener('pointermove', move);
      this.scrollThumb.addEventListener('pointerup', up);
    });

    this.zoomSlider.addEventListener('input', () => {
      const min = this.minPpf();
      const v = Number(this.zoomSlider.value) / 1000;
      const px = this.xOf(store.playhead);
      this.setZoom(min * Math.pow(MAX_PPF / min, v), px >= 0 && px <= this.width ? px : this.width / 2);
    });
    this.zoomSlider.addEventListener('change', () => this.zoomSlider.blur());
    document.getElementById('zoom-in').addEventListener('click', () => this.zoomBy(1.4));
    document.getElementById('zoom-out').addEventListener('click', () => this.zoomBy(1 / 1.4));

    // 프로젝트 패널이나 탐색기에서 끌어다 놓기
    host.addEventListener('dragover', (e) => {
      const internal = !!this.incoming;
      const files = [...e.dataTransfer.types].includes('Files');
      if (!internal && !files) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'copy';
      const { x, y } = this.local(e);
      const hit = this.hitTest(x, Math.max(y, GEOM.ruler + 1));
      const rowId = hit.row ? hit.row.id : null;
      let frame = Math.max(0, Math.round(this.frameAt(x)));
      if (store.snap) {
        const base = store.previewBase ? store.previewBase.clips : store.project.clips;
        const snap = model.nearestSnap(frame, model.snapPoints(base, null, store.playhead), this.snapThreshold());
        if (snap !== null) frame = snap;
      }
      this.dropTarget = { frame, rowId };
      if (internal) {
        const medias = this.incoming.map((id) => store.media(id)).filter(Boolean);
        const base = store.beginPreview();
        store.preview(actions.placeMedia(store.project, base, medias, frame, rowId).clips);
      } else {
        this.dropLine = frame;
      }
    });
    host.addEventListener('dragleave', (e) => {
      if (e.relatedTarget && host.contains(e.relatedTarget)) return;
      this.dropLine = null;
      this.dropTarget = null;
      store.cancelPreview();
    });
    host.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const target = this.dropTarget;
      this.dropLine = null;
      this.dropTarget = null;
      store.cancelPreview();
      if (!target) return;
      if (this.incoming) {
        const ids = this.incoming;
        this.incoming = null;
        actions.addToTimeline(ids, target);
        this.autoFit();
      } else if (this.onFilesDropped) {
        this.onFilesDropped([...e.dataTransfer.files], target);
      }
    });
  }

  scrubTo(x, snapToEdits) {
    let frame = Math.max(0, Math.round(this.frameAt(x)));
    if (snapToEdits) {
      const snap = model.nearestSnap(frame, model.editPoints(store.project.clips), this.snapThreshold());
      if (snap !== null) frame = snap;
    }
    this.player.seek(frame);
    // 가장자리로 끌면 조금씩 따라간다
    if (x > this.width - 16) this.scrollX += 14;
    else if (x < 16) this.scrollX -= 14;
    this.clampScroll();
    this.dirty = true;
    this.updateScrollbar();
  }

  moveTo(x, y) {
    const d = this.drag;
    let delta = Math.round(this.frameAt(x) - d.grab);
    delta = Math.max(delta, -d.minStart);
    this.snapLine = null;
    if (store.snap) {
      const points = model.snapPoints(d.base, d.ids, store.playhead);
      const th = this.snapThreshold();
      const s = model.nearestSnap(d.minStart + delta, points, th);
      const e = model.nearestSnap(d.maxEnd + delta, points, th);
      const ds = s === null ? Infinity : Math.abs(s - (d.minStart + delta));
      const de = e === null ? Infinity : Math.abs(e - (d.maxEnd + delta));
      if (s !== null && ds <= de) {
        delta = s - d.minStart;
        this.snapLine = s;
      } else if (e !== null) {
        delta = e - d.maxEnd;
        this.snapLine = e;
      }
      delta = Math.max(delta, -d.minStart);
    }
    // 오디오 클립은 A2 ↔ A3 사이로 옮길 수 있다(한 트랙의 클립만 잡았을 때).
    let trackOf = null;
    if (d.tracks.size === 1) {
      const from = [...d.tracks][0];
      const free = store.project.tracks.filter((t) => t.kind === 'audio' && !t.linked).map((t) => t.id);
      const row = this.rows().find((r) => y >= r.y && y < r.y + r.h);
      if (row && free.includes(from) && free.includes(row.id) && row.id !== from) {
        trackOf = new Map([...d.ids].map((id) => [id, row.id]));
      }
    }
    store.preview(model.moveClips(d.base, d.ids, delta, trackOf));
  }

  trimTo(x) {
    const d = this.drag;
    let frame = Math.round(this.frameAt(x));
    this.snapLine = null;
    if (store.snap) {
      const points = model.snapPoints(d.base, new Set([d.id]), store.playhead);
      const snap = model.nearestSnap(frame, points, this.snapThreshold());
      if (snap !== null) {
        frame = snap;
        if (model.trimLimit(d.base, d.id, d.edge, frame, d.mediaLen) === snap) this.snapLine = snap;
      }
    }
    store.preview(model.trimClip(d.base, d.id, d.edge, frame, d.mediaLen));
  }

  applyMarquee() {
    const d = this.drag;
    const xa = Math.min(d.x0, d.x1);
    const xb = Math.max(d.x0, d.x1);
    const ya = Math.min(d.y0, d.y1);
    const yb = Math.max(d.y0, d.y1);
    const fa = this.frameAt(xa);
    const fb = this.frameAt(xb);
    const ids = new Set(d.base);
    for (const r of this.rows()) {
      if (r.y + r.h < ya || r.y > yb) continue;
      const source = r.linked ? 'V1' : r.id;
      for (const c of store.project.clips) {
        if (c.track !== source) continue;
        if (r.linked && !this.hasAudio(c)) continue;
        if (model.clipEnd(c) > fa && c.start < fb) ids.add(c.id);
      }
    }
    store.setSelection(ids);
  }

  openMenu(hit, cx, cy) {
    if (hit.clip) {
      if (!store.selection.has(hit.clip.id)) store.setSelection([hit.clip.id]);
      const f = store.playhead;
      const canSplit = [...store.selection].some((id) => {
        const c = store.project.clips.find((k) => k.id === id);
        return c && c.start < f && f < model.clipEnd(c);
      });
      contextMenu(cx, cy, [
        { label: '재생헤드에서 자르기', shortcut: 'Ctrl+K', disabled: !canSplit, action: () => actions.splitAtPlayhead() },
        {
          label: '관통 편집 연결',
          shortcut: 'Ctrl+J',
          disabled: !actions.canJoinThroughEdits(),
          action: () => actions.joinThroughEdits(),
        },
        { label: '속도 조절…', shortcut: 'Ctrl+R', action: () => openSpeedDialog() },
        'sep',
        { label: '삭제 (빈 자리 남김)', shortcut: 'Delete', action: () => actions.deleteSelection(false) },
        { label: '잔물결 삭제 (빈 자리 당김)', shortcut: 'Shift+Delete', action: () => actions.deleteSelection(true) },
        'sep',
        {
          label: '볼륨 조절…',
          disabled: !this.hasAudio(hit.clip),
          action: () => this.onShowInspector && this.onShowInspector(),
        },
      ]);
    } else if (hit.area === 'track' && hit.row) {
      const source = hit.row.linked ? 'V1' : hit.row.id;
      const gap = model.gapAt(store.project.clips, source, Math.floor(hit.frame));
      contextMenu(cx, cy, [
        {
          label: '빈 자리 닫기 (잔물결 삭제)',
          disabled: !gap,
          action: () => actions.closeGap(source, Math.floor(hit.frame)),
        },
        { label: '전체 보기', shortcut: '\\', action: () => this.fit() },
      ]);
    }
  }

  /** 끌던 동작을 취소한다(Esc). */
  cancelDrag() {
    if (!this.drag) return false;
    const type = this.drag.type;
    this.drag = null;
    this.snapLine = null;
    if (type === 'move' || type === 'trim') store.cancelPreview();
    this.dirty = true;
    this.updateCursor();
    return true;
  }

  clearThumbs() {
    this.thumbs.clear();
  }
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h);
  ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}
