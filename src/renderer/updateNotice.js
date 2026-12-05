// 자동 업데이트 알림: 새 버전이 준비되면 사라지지 않는 알림을 띄운다.
import { el, toast } from './ui.js';
import { isExporting } from './exportDialog.js';

const api = window.api;
let note = null;

export function hideUpdateNotice() {
  if (note) note.remove();
  note = null;
}

/**
 * @param {{version:string, silent?:boolean}} info
 *   silent 가 false 면 화면 없는 설치가 거듭 실패한 경우라서, 버튼을 누르면 설치 화면이 열린다.
 */
export function showUpdateNotice(info) {
  hideUpdateNotice();
  const restartBtn = el('button', { class: 'btn primary', text: '다시 시작해서 업데이트' });
  const laterBtn = el('button', { class: 'btn ghost', text: '나중에' });
  restartBtn.addEventListener('click', async () => {
    if (isExporting()) {
      toast('내보내기가 끝난 뒤 다시 시작하세요.', 'warn');
      return;
    }
    // 저장하지 않은 변경이 있으면 여기서 저장 확인 창이 뜬다. 취소하면 알림은 그대로 남는다.
    restartBtn.disabled = true;
    try {
      await api.restartToUpdate();
    } catch (err) {
      toast(err.message || String(err), 'warn');
    } finally {
      restartBtn.disabled = false;
    }
  });
  laterBtn.addEventListener('click', hideUpdateNotice);
  note = el('div', { class: 'update-note', role: 'status' }, [
    el('div', { class: 'update-note-title', text: `새 버전 ${info.version} 준비됨` }),
    el('div', {
      class: 'update-note-sub',
      text:
        info.silent === false
          ? '자동 설치가 되지 않았습니다. 버튼을 누르면 설치 화면이 열립니다.'
          : '나중에 해도 프로그램을 끌 때 자동으로 설치됩니다.',
    }),
    el('div', { class: 'update-note-actions' }, [restartBtn, laterBtn]),
  ]);
  // 잠깐 떴다 사라지는 알림들 위에 자리 잡도록 맨 앞에 넣는다.
  document.getElementById('toasts').prepend(note);
}

/** 도움말 → 업데이트 확인. 결과를 알림으로 보여 준다. */
export async function checkForUpdate() {
  let res;
  try {
    res = await api.checkForUpdate();
  } catch (err) {
    toast(`업데이트를 확인하지 못했습니다: ${err.message || err}`, 'error');
    return;
  }
  if (res.status === 'latest') toast(`최신 버전입니다. (${res.version})`);
  else if (res.status === 'downloading') toast(`새 버전(${res.version})을 받는 중입니다. 준비되면 알려 드립니다.`);
  else if (res.status === 'ready') showUpdateNotice(res);
  else toast('설치해서 쓰는 프로그램에서만 업데이트를 확인합니다.');
}

export function setupUpdateNotice() {
  api.onUpdateReady(showUpdateNotice);
  api.onUpdateError((message) => toast(`업데이트를 받지 못했습니다: ${message}`, 'error'));
}
