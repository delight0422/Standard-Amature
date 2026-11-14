// 프로그램 모니터(미리보기 화면 + 재생 버튼)와 오디오 레벨 미터.
import { store } from './store.js';
import { sequenceEnd, editPoints } from './model.js';
import { timecode, fpsLabel } from './timecode.js';
import { el, icon } from './ui.js';

export class Monitor {
  /** @param {{player: import('./player.js').Player}} deps */
  constructor(deps) {
    this.player = deps.player;
    this.stage = document.getElementById('monitor-stage');
    this.frame = document.getElementById('monitor-frame');
    this.msg = document.getElementById('monitor-msg');
    this.tcCurrent = document.getElementById('tc-current');
    this.tcDuration = document.getElementById('tc-duration');
    this.seqInfo = document.getElementById('seq-info');
    this.scrub = document.getElementById('monitor-scrub');
    this.scrubFill = document.getElementById('monitor-scrub-fill');
    this.scrubHead = document.getElementById('monitor-scrub-head');

    this.buildTransport();
    new ResizeObserver(() => this.layout()).observe(this.stage);

    store.on((kind) => {
      if (kind === 'project') {
        this.layout();
        this.updateInfo();
        this.updateTime();
      }
      if (kind === 'playhead') this.updateTime();
    });
    this.player.on(() => this.updatePlayState());

    const seekFromEvent = (e) => {
      const r = this.scrub.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
      this.player.seek(Math.round(ratio * sequenceEnd(store.project.clips)));
    };
    this.scrub.addEventListener('pointerdown', (e) => {
      this.scrub.setPointerCapture(e.pointerId);
      this.scrubbing = true;
      seekFromEvent(e);
    });
    this.scrub.addEventListener('pointermove', (e) => {
      if (this.scrubbing) seekFromEvent(e);
    });
    this.scrub.addEventListener('pointerup', () => {
      this.scrubbing = false;
    });
    this.frame.addEventListener('click', () => this.player.toggle());

    this.layout();
    this.updateInfo();
    this.updateTime();
    this.updatePlayState();
  }

  buildTransport() {
    const root = document.getElementById('transport');
    const btn = (name, title, fn, cls = '') => {
      const b = el('button', { class: `icon-btn ${cls}`, title, html: icon(name) });
      b.addEventListener('click', () => {
        fn();
        b.blur();
      });
      root.append(b);
      return b;
    };
    btn('toStart', '처음으로 (Home)', () => this.player.seek(0));
    btn('prevEdit', '이전 편집점 (↑)', () => this.jumpEdit(-1));
    btn('stepBack', '한 프레임 뒤로 (←)', () => this.player.step(-1));
    this.playBtn = btn('play', '재생/정지 (Space)', () => this.player.toggle(), 'play');
    btn('stepFwd', '한 프레임 앞으로 (→)', () => this.player.step(1));
    btn('nextEdit', '다음 편집점 (↓)', () => this.jumpEdit(1));
    btn('toEnd', '끝으로 (End)', () => this.player.seek(sequenceEnd(store.project.clips)));
  }

  jumpEdit(dir) {
    const points = editPoints(store.project.clips);
    const f = store.playhead;
    let target = null;
    if (dir > 0) target = points.find((p) => p > f);
    else target = [...points].reverse().find((p) => p < f);
    if (target === undefined || target === null) return;
    this.player.pause();
    this.player.seek(target);
  }

  /** 미리보기 화면을 시퀀스 비율에 맞춰 가운데에 배치한다. */
  layout() {
    const { width, height } = store.project.settings;
    const r = this.stage.getBoundingClientRect();
    const pad = 10;
    const availW = Math.max(40, r.width - pad * 2);
    const availH = Math.max(40, r.height - pad * 2);
    const scale = Math.min(availW / width, availH / height);
    this.frame.style.width = `${Math.floor(width * scale)}px`;
    this.frame.style.height = `${Math.floor(height * scale)}px`;
  }

  updateInfo() {
    const s = store.project.settings;
    this.seqInfo.textContent = `${s.width}×${s.height} · ${fpsLabel(s.fps)}fps`;
  }

  updateTime() {
    const end = sequenceEnd(store.project.clips);
    this.tcCurrent.textContent = timecode(store.playhead, store.fps);
    this.tcDuration.textContent = timecode(end, store.fps);
    const ratio = end > 0 ? Math.min(1, store.playhead / end) : 0;
    this.scrubFill.style.width = `${ratio * 100}%`;
    this.scrubHead.style.left = `${ratio * 100}%`;
  }

  updatePlayState() {
    this.playBtn.innerHTML = icon(this.player.playing ? 'pause' : 'play');
    const message = this.player.status.message;
    this.msg.textContent = message;
    this.msg.classList.toggle('hidden', !message);
  }
}

const DB_MIN = -60;
const DB_MARKS = [0, -6, -12, -18, -24, -36, -48];

export class Meters {
  /** @param {{player: import('./player.js').Player}} deps */
  constructor(deps) {
    this.player = deps.player;
    this.canvas = document.getElementById('meter-canvas');
    this.ctx = this.canvas.getContext('2d');
    this.level = [-100, -100];
    this.hold = [-100, -100];
    this.holdAt = [0, 0];
    this.clip = [0, 0];
    new ResizeObserver(() => this.resize()).observe(this.canvas);
    this.resize();
    const loop = (now) => {
      requestAnimationFrame(loop);
      this.update(now);
    };
    requestAnimationFrame(loop);
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    this.w = Math.max(10, Math.floor(r.width));
    this.h = Math.max(10, Math.floor(r.height));
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.lastDrawn = null;
  }

  update(now) {
    const levels = this.player.levels();
    for (let i = 0; i < 2; i++) {
      const v = levels[i];
      this.level[i] = v > this.level[i] ? v : Math.max(v, this.level[i] - 1.4);
      if (v >= this.hold[i] || now - this.holdAt[i] > 1500) {
        this.hold[i] = v;
        this.holdAt[i] = now;
      }
      if (v >= -0.1) this.clip[i] = now;
    }
    const key = `${this.level[0].toFixed(1)}|${this.level[1].toFixed(1)}|${this.hold[0].toFixed(1)}|${this.hold[1].toFixed(1)}|${now - this.clip[0] < 1500}|${now - this.clip[1] < 1500}`;
    if (key === this.lastDrawn) return;
    this.lastDrawn = key;
    this.draw(now);
  }

  draw(now) {
    const ctx = this.ctx;
    const W = this.w;
    const H = this.h;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#1e1e1e';
    ctx.fillRect(0, 0, W, H);

    const top = 14;
    const bottom = H - 18;
    const barH = Math.max(10, bottom - top);
    const barW = 11;
    const x0 = 8;
    const yOf = (db) => top + (1 - (Math.max(DB_MIN, Math.min(0, db)) - DB_MIN) / -DB_MIN) * barH;

    ctx.font = '9.5px "Segoe UI", sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#7d7d7d';
    for (const db of DB_MARKS) {
      const y = yOf(db);
      ctx.fillRect(x0 + barW * 2 + 5, Math.round(y), 4, 1);
      ctx.fillText(String(db), x0 + barW * 2 + 11, y + 0.5);
    }

    const grad = ctx.createLinearGradient(0, bottom, 0, top);
    grad.addColorStop(0, '#1f9d55');
    grad.addColorStop(0.7, '#35c46a');
    grad.addColorStop(0.82, '#e3c53a');
    grad.addColorStop(0.95, '#e8703a');
    grad.addColorStop(1, '#e5484d');

    for (let i = 0; i < 2; i++) {
      const x = x0 + i * (barW + 2);
      ctx.fillStyle = now - this.clip[i] < 1500 ? '#e5484d' : '#3a1c1c';
      ctx.fillRect(x, top - 8, barW, 5);
      ctx.fillStyle = '#0c0c0c';
      ctx.fillRect(x, top, barW, barH);
      if (this.level[i] > DB_MIN) {
        const y = yOf(this.level[i]);
        ctx.fillStyle = grad;
        ctx.fillRect(x, y, barW, bottom - y);
      }
      if (this.hold[i] > DB_MIN) {
        ctx.fillStyle = '#e8e8e8';
        ctx.fillRect(x, Math.round(yOf(this.hold[i])), barW, 1);
      }
    }
    ctx.fillStyle = '#7d7d7d';
    ctx.textAlign = 'center';
    ctx.fillText('L', x0 + barW / 2, H - 8);
    ctx.fillText('R', x0 + barW + 2 + barW / 2, H - 8);
    ctx.textAlign = 'left';
  }
}
