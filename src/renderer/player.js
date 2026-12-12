// 미리보기 재생 엔진.
//
// 타임라인을 실시간으로 "렌더"하지 않고, 지금 재생헤드 아래에 있는 클립의 원본을
// <video>/<audio> 로 직접 틀어 준다. 큰 파일도 필요한 부분만 읽으므로 가볍다.
//  - 영상: <video> 두 개를 번갈아 쓴다. 하나는 현재 클립, 하나는 다음 클립을 미리 준비해서
//    컷이 넘어갈 때 끊김을 줄인다. 영상 클립의 소리(A1)는 같은 <video> 에서 나오므로 입 모양이 맞는다.
//  - 오디오 트랙(A2, A3): 트랙마다 <audio> 두 개.
//  - 재생 중 시계는 현재 영상 클립의 재생 위치를 따른다(영상이 버벅이면 같이 기다린다).
//    영상이 없는 구간은 실제 시간으로 흘러간다.
import { store } from './store.js';
import { clipAt, clipEnd, sequenceEnd, trackGains, clipSpeed, isThroughEdit } from './model.js';
import { fpsValue } from './timecode.js';

const SWITCH_TOL = 0.2; // 이 안이면 "이미 그 위치에 있다"고 본다(초)
const DRIFT_HARD = 0.14; // 오디오가 이보다 벗어나면 다시 찾아간다
const DRIFT_SOFT = 0.035; // 이보다 벗어나면 재생 속도를 살짝 조절해 맞춘다

class Slot {
  constructor(element, ctx, destination) {
    this.el = element;
    this.url = null;
    this.mediaId = null;
    this.failed = false;
    this.gain = ctx.createGain();
    ctx.createMediaElementSource(element).connect(this.gain);
    this.gain.connect(destination);
    element.addEventListener('error', () => {
      if (this.url) this.failed = true;
    });
  }

  load(url, mediaId, time) {
    this.url = url;
    this.mediaId = mediaId;
    this.failed = false;
    this.el.playbackRate = 1;
    this.el.src = url;
    this.el.load();
    try {
      this.el.currentTime = Math.max(0, time);
    } catch {
      /* 메타데이터를 읽은 뒤 다시 맞춘다 */
    }
  }

  clear() {
    if (!this.url) return;
    this.el.pause();
    this.el.removeAttribute('src');
    this.el.load();
    this.url = null;
    this.mediaId = null;
    this.failed = false;
  }

  pause() {
    if (!this.el.paused) this.el.pause();
  }

  setGain(value) {
    if (this.gain.gain.value !== value) this.gain.gain.value = value;
  }
}

export class Player {
  /** @param {HTMLVideoElement[]} videoEls */
  constructor(videoEls) {
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    this.master = this.ctx.createGain();
    this.master.channelCount = 2;
    this.master.channelCountMode = 'explicit';
    this.master.connect(this.ctx.destination);
    const splitter = this.ctx.createChannelSplitter(2);
    this.master.connect(splitter);
    this.analysers = [0, 1].map((ch) => {
      const a = this.ctx.createAnalyser();
      a.fftSize = 1024;
      splitter.connect(a, ch);
      return a;
    });
    this.meterBuf = new Float32Array(1024);

    this.trackGain = {};
    this.video = videoEls.map((v) => new Slot(v, this.ctx, this.trackNode('A1')));
    this.vActive = 0;
    this.audio = {}; // 트랙 id → { slots:[Slot,Slot], active:0 }

    this.playing = false;
    this.time = 0; // 재생 중 현재 위치(초)
    this.holding = false;
    this.lastNow = performance.now();
    this.listeners = new Set();
    this.status = { message: '' };
    this.reportedFailures = new Set();
    /** @type {(mediaId:string)=>void} */
    this.onMediaError = () => {};

    this.tick = this.tick.bind(this);
    requestAnimationFrame(this.tick);
  }

  trackNode(id) {
    if (!this.trackGain[id]) {
      const g = this.ctx.createGain();
      g.connect(this.master);
      this.trackGain[id] = g;
    }
    return this.trackGain[id];
  }

  audioTrack(id) {
    if (!this.audio[id]) {
      const make = () => {
        const a = new Audio();
        a.crossOrigin = 'anonymous';
        a.preload = 'auto';
        return new Slot(a, this.ctx, this.trackNode(id));
      };
      this.audio[id] = { slots: [make(), make()], active: 0 };
    }
    return this.audio[id];
  }

  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    for (const fn of this.listeners) fn();
  }

  /** 이 미디어를 지금 틀 수 있는 주소. 프록시가 있으면 프록시가 우선. */
  urlFor(mediaId) {
    const rt = store.runtime.get(mediaId);
    if (!rt || rt.missing) return null;
    if (rt.proxyUrl) return rt.proxyUrl;
    if (rt.nativeOk === false) return null;
    return rt.url;
  }

  play() {
    if (this.playing) return;
    const end = sequenceEnd(store.project.clips);
    if (end <= 0) return;
    if (store.playhead >= end) store.setPlayhead(0);
    if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    this.time = store.playhead / fpsValue(store.fps);
    this.lastNow = performance.now();
    this.playing = true;
    this.emit();
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    this.holding = false;
    this.emit();
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  seek(frame) {
    const end = sequenceEnd(store.project.clips);
    const f = Math.max(0, Math.min(Math.round(frame), Math.max(end, 0)));
    store.setPlayhead(f);
    this.time = f / fpsValue(store.fps);
  }

  step(frames) {
    this.pause();
    this.seek(store.playhead + frames);
  }

  /** 프로젝트를 새로 열 때 잡고 있던 파일을 놓는다. */
  reset() {
    this.pause();
    for (const s of this.video) s.clear();
    for (const t of Object.values(this.audio)) for (const s of t.slots) s.clear();
    this.reportedFailures.clear();
    this.time = 0;
  }

  /** [왼쪽, 오른쪽] 피크 레벨(dB). */
  levels() {
    return this.analysers.map((a) => {
      a.getFloatTimeDomainData(this.meterBuf);
      let peak = 0;
      for (let i = 0; i < this.meterBuf.length; i++) {
        const v = Math.abs(this.meterBuf[i]);
        if (v > peak) peak = v;
      }
      return peak > 0.00001 ? 20 * Math.log10(peak) : -100;
    });
  }

  reportFailure(slot) {
    if (!slot.mediaId || this.reportedFailures.has(slot.url)) return;
    this.reportedFailures.add(slot.url);
    this.onMediaError(slot.mediaId);
  }

  tick(now) {
    requestAnimationFrame(this.tick);
    const dt = Math.min(0.1, Math.max(0, (now - this.lastNow) / 1000));
    this.lastNow = now;

    const project = store.project;
    const clips = project.clips;
    const fps = fpsValue(store.fps);
    const frameDur = 1 / fps;
    const endFrame = sequenceEnd(clips);

    if (!this.playing) this.time = store.playhead * frameDur;
    // 오디오 장치가 바뀌거나 절전에서 돌아오면 오디오 엔진이 멈춰 있을 수 있다.
    // 멈춘 채로 두면 소리와 연결된 <video> 도 같이 멈추므로 재생 중에는 계속 깨운다.
    if (this.playing && this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    const frame = this.playing ? Math.floor(this.time * fps + 1e-6) : store.playhead;
    // 멈춰 있을 때는 원본 프레임 한가운데를 가리켜서 경계에서 앞 프레임이 보이는 일을 막는다.
    const half = this.playing ? 0 : frameDur * 0.5;

    const gains = trackGains(project.tracks);
    for (const [id, g] of Object.entries(gains)) {
      const node = this.trackNode(id);
      if (node.gain.value !== g) node.gain.value = g;
    }

    // ---------- 영상 ----------
    let message = '';
    let hold = false;
    let videoClock = null;
    const cur = clipAt(clips, 'V1', frame);
    const curUrl = cur ? this.urlFor(cur.mediaId) : null;
    let a = this.video[this.vActive];
    let b = this.video[1 - this.vActive];

    if (cur && curUrl) {
      const sp = clipSpeed(cur);
      // 허용 오차는 원본 초 단위라서, 빠르게 틀수록 한 화면 사이에 더 많이 움직이는 만큼 넓힌다.
      const k = Math.max(1, sp);
      // 반 프레임은 타임라인 기준이라, 느린 클립에서는 원본으로 sp 배만큼만 옮긴다(넘치면 다음 원본 프레임이 보인다).
      const expected = cur.in * frameDur + (this.time - cur.start * frameDur) * sp + half * Math.min(1, sp);
      const near = (s) => s.url === curUrl && !s.failed && Math.abs(s.el.currentTime - expected) < SWITCH_TOL * k;
      if (!near(a) && near(b) && !b.el.seeking) {
        this.vActive = 1 - this.vActive;
        [a, b] = [b, a];
      }
      if (a.url !== curUrl) {
        a.load(curUrl, cur.mediaId, expected);
      } else if (!a.el.seeking && !a.failed) {
        const tol = this.playing ? SWITCH_TOL * sp : frameDur * 0.45; // 재생 중에는 타임라인 0.2초 기준
        if (Math.abs(a.el.currentTime - expected) > tol) a.el.currentTime = expected;
      }
      const media = store.media(cur.mediaId);
      a.setGain(media && media.hasAudio ? (cur.gain === undefined ? 1 : cur.gain) : 0);

      if (a.failed) {
        this.reportFailure(a);
        message = '이 영상은 바로 재생할 수 없어 미리보기용 프록시를 준비하고 있습니다.';
        a.el.classList.remove('live');
      } else {
        a.el.classList.add('live');
        // 속도를 바꾼 클립은 원본을 그 배속으로 튼다. (영상의 소리도 같이, 음높이는 그대로)
        if (Math.abs(a.el.playbackRate - sp) > 1e-6) a.el.playbackRate = sp;
        if (this.playing) {
          if (a.el.ended) {
            // 원본이 클립보다 조금 짧게 끝난 경우: 마지막 화면을 둔 채 시간만 흐른다
          } else {
            if (a.el.paused && !a.el.seeking) a.el.play().catch(() => {});
            const ready = !a.el.paused && !a.el.seeking && a.el.readyState >= 3;
            if (ready && Math.abs(a.el.currentTime - expected) < SWITCH_TOL * 2 * k) {
              videoClock = cur.start * frameDur + (a.el.currentTime - cur.in * frameDur) / sp;
            } else {
              hold = true;
            }
          }
        } else {
          a.pause();
        }
      }
      b.el.classList.remove('live');
    } else {
      a.el.classList.remove('live');
      b.el.classList.remove('live');
      a.pause();
      if (cur && !curUrl) {
        const rt = store.runtime.get(cur.mediaId);
        if (rt && rt.missing) message = '원본 파일을 찾을 수 없습니다 (미디어 오프라인)';
        else if (rt && rt.proxy === 'error') message = '이 파일은 미리보기를 만들 수 없습니다.';
        else message = `미리보기용 프록시를 만드는 중… ${rt ? Math.round((rt.progress || 0) * 100) : 0}%`;
      }
    }

    // 다음 영상 클립을 다른 쪽 <video> 에 미리 올려 둔다.
    const next = this.nextClip(clips, 'V1', cur, frame);
    if (next) {
      const nextUrl = this.urlFor(next.mediaId);
      const contiguous = cur && isThroughEdit(cur, next);
      if (nextUrl && !contiguous) {
        const at = next.in * frameDur + frameDur * 0.5 * Math.min(1, clipSpeed(next)); // 멈춤 화면과 같은 위치
        if (b.url !== nextUrl) b.load(nextUrl, next.mediaId, at);
        else if (!b.el.seeking && !b.failed && Math.abs(b.el.currentTime - at) > frameDur) b.el.currentTime = at;
      }
    }
    b.pause();

    // ---------- 오디오 트랙 ----------
    for (const track of project.tracks) {
      if (track.kind !== 'audio' || track.linked) continue;
      const t = this.audioTrack(track.id);
      let s = t.slots[t.active];
      let o = t.slots[1 - t.active];
      const clip = clipAt(clips, track.id, frame);
      const url = clip ? this.urlFor(clip.mediaId) : null;
      if (clip && url) {
        const sp = clipSpeed(clip);
        const expected = clip.in * frameDur + (this.time - clip.start * frameDur) * sp;
        const near = (x) => x.url === url && !x.failed && Math.abs(x.el.currentTime - expected) < SWITCH_TOL * Math.max(1, sp);
        if (!near(s) && near(o) && !o.el.seeking) {
          t.active = 1 - t.active;
          [s, o] = [o, s];
        }
        if (s.url !== url) s.load(url, clip.mediaId, expected);
        s.setGain(clip.gain === undefined ? 1 : clip.gain);
        if (s.failed) {
          this.reportFailure(s);
        } else if (this.playing && !hold) {
          // 어긋난 정도는 타임라인 초로 잰다(원본 초 ÷ 속도). 그래야 배속이 커져도 보정 기준이 같다.
          const drift = (s.el.currentTime - expected) / sp;
          // 기준 재생 속도는 클립 속도(sp). 어긋나면 그 기준에서 살짝 빠르게/느리게 해서 맞춘다.
          if (s.el.paused) {
            if (!s.el.seeking && Math.abs(drift) > DRIFT_SOFT) s.el.currentTime = expected;
            s.el.playbackRate = sp;
            s.el.play().catch(() => {});
          } else if (!s.el.seeking && !s.el.ended) {
            if (Math.abs(drift) > DRIFT_HARD) {
              s.el.currentTime = expected;
              s.el.playbackRate = sp;
            } else if (Math.abs(drift) > DRIFT_SOFT) {
              s.el.playbackRate = sp * (drift > 0 ? 0.96 : 1.04);
            } else if (Math.abs(s.el.playbackRate - sp) > 1e-6 && Math.abs(drift) < 0.012) {
              s.el.playbackRate = sp;
            }
          }
        } else {
          s.pause();
          if (!this.playing && !s.el.seeking && Math.abs(s.el.currentTime - expected) > 0.05) {
            s.el.currentTime = expected;
          }
        }
      } else {
        s.pause();
      }
      const nextA = this.nextClip(clips, track.id, clip, frame);
      if (nextA) {
        const nextUrl = this.urlFor(nextA.mediaId);
        const contiguous = clip && isThroughEdit(clip, nextA);
        if (nextUrl && !contiguous) {
          const at = nextA.in * frameDur;
          if (o.url !== nextUrl) o.load(nextUrl, nextA.mediaId, at);
          else if (!o.el.seeking && !o.failed && Math.abs(o.el.currentTime - at) > 0.02) o.el.currentTime = at;
        }
      }
      o.pause();
    }

    // ---------- 시계 ----------
    if (this.playing) {
      if (videoClock !== null) this.time = videoClock;
      else if (!hold) this.time += dt;
      this.holding = hold;
      const endSec = endFrame * frameDur;
      if (this.time >= endSec - 1e-6) {
        this.time = endSec;
        store.setPlayhead(endFrame);
        this.pause();
      } else {
        store.setPlayhead(Math.floor(this.time * fps + 1e-6));
      }
    }

    if (message !== this.status.message) {
      this.status = { message };
      this.emit();
    }
  }

  nextClip(clips, track, cur, frame) {
    const from = cur ? clipEnd(cur) : frame + 1;
    let best = null;
    for (const c of clips) {
      if (c.track !== track || c.start < from) continue;
      if (!best || c.start < best.start) best = c;
    }
    return best;
  }
}
