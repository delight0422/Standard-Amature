// "효과 컨트롤" 탭: 선택한 클립의 정보와 볼륨.
import { store } from './store.js';
import * as model from './model.js';
import * as actions from './actions.js';
import { timecode } from './timecode.js';
import { el } from './ui.js';
import { openSpeedDialog } from './speedDialog.js';

const DB_MIN = -40;
const DB_MAX = 12;

function dbText(db) {
  if (db <= DB_MIN) return '-∞ dB';
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

export class Inspector {
  constructor() {
    this.root = document.getElementById('tab-inspector');
    this.tabs = [...document.querySelectorAll('#panel-project .tab')];
    this.bodies = {
      project: document.getElementById('tab-project'),
      inspector: this.root,
    };
    for (const tab of this.tabs) {
      tab.addEventListener('click', () => this.show(tab.dataset.tab));
    }
    this.renderedFor = null;
    store.on((kind) => {
      if (kind === 'selection' || kind === 'project') this.render();
    });
    this.render();
  }

  show(name) {
    for (const tab of this.tabs) tab.classList.toggle('active', tab.dataset.tab === name);
    for (const [key, body] of Object.entries(this.bodies)) body.classList.toggle('hidden', key !== name);
  }

  selectedClips() {
    return store.project.clips.filter((c) => store.selection.has(c.id));
  }

  render() {
    const clips = this.selectedClips();
    const key = clips.map((c) => c.id).join(',');
    // 슬라이더를 끄는 동안에는 통째로 다시 그리지 않고 값만 갱신한다.
    if (this.dragging && key === this.renderedFor) {
      this.updateValues(clips);
      return;
    }
    this.renderedFor = key;
    this.root.innerHTML = '';
    this.refs = null;
    if (!clips.length) {
      this.root.append(
        el('div', { class: 'insp-empty', html: '타임라인에서 클립을 선택하면<br />여기에서 볼륨과 속도를 조절할 수 있습니다.' })
      );
      return;
    }
    const first = clips[0];
    const media = store.media(first.mediaId);
    const title = clips.length === 1 ? (media ? media.name : '클립') : `클립 ${clips.length}개 선택됨`;
    this.root.append(el('div', { class: 'insp-title', text: title }));

    if (clips.length === 1) {
      const startV = el('span', { class: 'v' });
      const durV = el('span', { class: 'v' });
      const inV = el('span', { class: 'v' });
      this.root.append(
        el('div', { class: 'insp-grid' }, [
          el('span', { class: 'k', text: '시작' }),
          startV,
          el('span', { class: 'k', text: '길이' }),
          durV,
          el('span', { class: 'k', text: '원본 위치' }),
          inV,
        ])
      );
      this.refs = { startV, durV, inV };
    }

    // 속도: 지금 값과 바꾸기 버튼(창은 Ctrl+R 과 같다)
    const speedVal = el('span', { class: 'val' });
    const speedBtn = el('button', { class: 'btn', text: '속도 조절…', title: '빠르게 · 느리게 (Ctrl+R)' });
    speedBtn.addEventListener('click', () => openSpeedDialog());
    this.root.append(
      el('div', { class: 'insp-section' }, [el('h4', { text: '속도' }), el('div', { class: 'insp-row' }, [speedVal, speedBtn])])
    );
    this.refs = { ...(this.refs || {}), speedVal };

    const audible = clips.filter((c) => {
      const m = store.media(c.mediaId);
      return m && m.hasAudio;
    });
    const section = el('div', { class: 'insp-section' }, [el('h4', { text: '볼륨' })]);
    if (!audible.length) {
      section.append(el('div', { class: 'muted', text: '소리가 없는 클립입니다.' }));
    } else {
      const slider = el('input', { type: 'range', min: String(DB_MIN), max: String(DB_MAX), step: '0.5' });
      const val = el('span', { class: 'val' });
      const reset = el('button', { class: 'btn', text: '초기화', title: '0 dB 로 되돌리기' });
      const ids = audible.map((c) => c.id);
      const apply = (final) => {
        const db = Number(slider.value);
        val.textContent = dbText(db);
        actions.setClipGain(ids, db <= DB_MIN ? 0 : model.dbToGain(db), final);
      };
      slider.addEventListener('pointerdown', () => {
        this.dragging = true;
      });
      slider.addEventListener('input', () => apply(false));
      slider.addEventListener('change', () => {
        this.dragging = false;
        apply(true);
        slider.blur();
      });
      reset.addEventListener('click', () => {
        slider.value = '0';
        apply(true);
      });
      section.append(el('div', { class: 'insp-row' }, [slider, val, reset]));
      section.append(
        el('div', {
          class: 'muted',
          style: 'margin-top:8px;line-height:1.6',
          text: '트랙 전체의 소리는 타임라인 왼쪽의 M(음소거) · S(솔로) 버튼과 음량 슬라이더로 조절합니다.',
        })
      );
      this.refs = { ...(this.refs || {}), slider, val };
    }
    this.root.append(section);
    this.updateValues(clips);
  }

  updateValues(clips) {
    if (!this.refs || !clips.length) return;
    const first = clips[0];
    const fps = store.fps;
    if (this.refs.startV) {
      this.refs.startV.textContent = timecode(first.start, fps);
      this.refs.durV.textContent = timecode(first.dur, fps);
      this.refs.inV.textContent = timecode(first.in, fps);
    }
    if (this.refs.speedVal) {
      const speeds = new Set(clips.map((c) => model.clipSpeed(c)));
      this.refs.speedVal.textContent =
        speeds.size === 1 ? `${Math.round(model.clipSpeed(first) * 100)}%` : '여러 값';
    }
    if (this.refs.slider) {
      const withAudio = clips.find((c) => {
        const m = store.media(c.mediaId);
        return m && m.hasAudio;
      });
      const gain = withAudio && withAudio.gain !== undefined ? withAudio.gain : 1;
      const db = Math.max(DB_MIN, Math.min(DB_MAX, model.gainToDb(gain)));
      if (!this.dragging) this.refs.slider.value = String(Math.round(db * 2) / 2);
      this.refs.val.textContent = dbText(gain <= 0 ? DB_MIN : db);
    }
  }
}
