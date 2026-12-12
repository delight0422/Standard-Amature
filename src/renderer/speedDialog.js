// 속도 조절 창: 선택한 클립을 빠르게(예: 200%) 또는 느리게(예: 50%) 재생한다.
import { store } from './store.js';
import * as model from './model.js';
import * as actions from './actions.js';
import { el, modal, toast } from './ui.js';

const PRESETS = [25, 50, 75, 100, 125, 150, 200, 300, 400];
const MIN_PCT = Math.round(model.SPEED_MIN * 100);
const MAX_PCT = Math.round(model.SPEED_MAX * 100);
let lastRipple = true;

export function openSpeedDialog() {
  const clips = store.project.clips.filter((c) => store.selection.has(c.id));
  if (!clips.length) {
    toast('속도를 바꿀 클립을 먼저 선택하세요.', 'warn', 2400);
    return;
  }
  const current = Math.round(model.clipSpeed(clips[0]) * 100);
  const input = el('input', {
    type: 'number',
    min: String(MIN_PCT),
    max: String(MAX_PCT),
    step: '1',
    value: String(current),
    class: 'speed-input',
  });
  const presetRow = el(
    'div',
    { class: 'speed-presets' },
    PRESETS.map((pct) => {
      const b = el('button', { class: 'btn', text: `${pct}%`, type: 'button' });
      b.addEventListener('click', () => {
        input.value = String(pct);
        input.focus();
      });
      return b;
    })
  );
  const ripple = el('input', { type: 'checkbox' });
  ripple.checked = lastRipple;
  const hint = el('div', {
    class: 'hint',
    text: '100%가 원래 속도입니다. 200%는 두 배 빠르게(길이 절반), 50%는 절반 속도(길이 두 배)입니다. 소리도 같이 빨라지거나 느려지고, 목소리 높이는 그대로입니다.',
  });
  const body = el('div', { class: 'speed-dialog' }, [
    el('div', { class: 'form-row' }, [
      el('label', { text: '속도' }),
      el('div', { class: 'field' }, [input, el('span', { class: 'muted', text: '%' })]),
    ]),
    presetRow,
    el('label', { class: 'check-row' }, [ripple, el('span', { text: '뒤에 있는 클립을 바뀐 길이만큼 당기거나 밀기' })]),
    hint,
    clips.length > 1 ? el('div', { class: 'muted', text: `선택한 클립 ${clips.length}개에 모두 적용합니다.` }) : null,
  ]);

  const apply = () => {
    const pct = Number(input.value);
    if (!Number.isFinite(pct) || pct < MIN_PCT || pct > MAX_PCT) {
      toast(`속도는 ${MIN_PCT}%에서 ${MAX_PCT}% 사이로 입력하세요.`, 'warn', 3000);
      input.focus();
      return true; // 창을 닫지 않는다
    }
    lastRipple = ripple.checked;
    actions.setClipSpeed(
      clips.map((c) => c.id),
      pct / 100,
      ripple.checked
    );
    if (pct > 400 || pct < 50) toast('미리보기에서는 이 속도의 소리가 들리지 않을 수 있습니다. 내보낸 파일에는 들어갑니다.', 'info', 4000);
    return false;
  };
  const dlg = modal({
    title: '속도 조절',
    body,
    buttons: [
      { label: '적용', primary: true, action: apply },
      { label: '취소' },
    ],
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (apply() !== true) dlg.close();
    }
  });
  input.select();
  input.focus();
}
