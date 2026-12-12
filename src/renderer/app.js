// 앱 시작점: 각 패널을 만들고 메뉴·단축키·끌어다 놓기를 연결한다.
import { store } from './store.js';
import * as model from './model.js';
import * as actions from './actions.js';
import * as mediaLib from './media.js';
import * as projectIO from './projectIO.js';
import { Player } from './player.js';
import { Timeline } from './timeline.js';
import { Bin } from './bin.js';
import { Monitor, Meters } from './monitor.js';
import { Inspector } from './inspector.js';
import { openExportDialog, isExporting } from './exportDialog.js';
import { setupUpdateNotice, showUpdateNotice, checkForUpdate } from './updateNotice.js';
import { openSpeedDialog } from './speedDialog.js';
import { el, icon, modal, modalOpen, toast, setStatus, isTextTarget, closeContextMenu } from './ui.js';

const api = window.api;

const player = new Player([document.getElementById('vid0'), document.getElementById('vid1')]);
const timeline = new Timeline({ player });
const bin = new Bin({ timeline });
const monitor = new Monitor({ player });
const meters = new Meters({ player });
const inspector = new Inspector();

player.onMediaError = (mediaId) => mediaLib.handlePlaybackFailure(mediaId);
timeline.onShowInspector = () => inspector.show('inspector');
timeline.onFilesDropped = async (files, target) => {
  const paths = files.map((f) => api.pathForFile(f)).filter(Boolean);
  const ids = await mediaLib.importPaths(paths);
  if (ids.length) {
    actions.addToTimeline(ids, target);
    timeline.autoFit();
  }
};

const loadHooks = {
  beforeLoad: () => {
    player.reset();
    timeline.clearThumbs();
  },
  afterLoad: () => {
    timeline.userZoomed = false;
    timeline.fit();
  },
};

// ---------- 명령 ----------
const commands = {
  new: () => projectIO.newProject(loadHooks),
  open: () => projectIO.open(null, loadHooks),
  save: () => projectIO.save(false),
  'save-as': () => projectIO.save(true),
  'save-and-close': async () => {
    if (await projectIO.save(false)) api.closeNow();
    // 저장을 못 했거나 취소했으면 창은 그대로 둔다. "다시 시작해서 업데이트"로 닫으려던 것이면 그것도 취소한다.
    else api.cancelUpdateRestart();
  },
  import: () => mediaLib.importWithDialog(),
  export: () => openExportDialog(player),
  undo: () => {
    const label = store.undo();
    setStatus(label ? `실행 취소: ${label}` : '되돌릴 작업이 없습니다');
  },
  redo: () => {
    const label = store.redo();
    setStatus(label ? `다시 실행: ${label}` : '다시 실행할 작업이 없습니다');
  },
  split: () => actions.splitAtPlayhead(),
  'join-through': () => actions.joinThroughEdits(),
  speed: () => openSpeedDialog(),
  delete: () => actions.deleteSelection(false),
  'ripple-delete': () => actions.deleteSelection(true),
  'ripple-trim-prev': () => {
    const frame = actions.rippleTrimAtPlayhead('prev');
    if (frame !== undefined) player.seek(frame);
  },
  'ripple-trim-next': () => {
    actions.rippleTrimAtPlayhead('next');
  },
  'select-all': () => actions.selectAll(),
  'zoom-in': () => timeline.zoomBy(1.4),
  'zoom-out': () => timeline.zoomBy(1 / 1.4),
  'zoom-fit': () => timeline.fit(),
  'toggle-snap': () => {
    store.setSnap(!store.snap);
    setStatus(store.snap ? '스냅 켬' : '스냅 끔');
  },
  shortcuts: () => showShortcuts(),
  'check-update': () => checkForUpdate(),
  'play-pause': () => player.toggle(),
  play: () => player.play(),
  pause: () => player.pause(),
  'tool-select': () => store.setTool('select'),
  'tool-razor': () => store.setTool('razor'),
  'go-start': () => player.seek(0),
  'go-end': () => player.seek(model.sequenceEnd(store.project.clips)),
  'prev-edit': () => monitor.jumpEdit(-1),
  'next-edit': () => monitor.jumpEdit(1),
};

function run(name) {
  const fn = commands[name];
  if (!fn) return;
  if (isExporting() && !['play-pause', 'pause', 'shortcuts'].includes(name)) return;
  try {
    const res = fn();
    if (res && typeof res.catch === 'function') res.catch((err) => toast(err.message || String(err), 'error'));
  } catch (err) {
    toast(err.message || String(err), 'error');
  }
}

api.onMenu((action) => {
  if (modalOpen() && action !== 'save-and-close') return;
  run(action);
});
api.onOpenProjectFile((file) => projectIO.open(file, loadHooks));
api.onProxyProgress(({ path, ratio }) => {
  const m = store.project.media.find((x) => x.path === path);
  if (!m) return;
  const rt = store.rt(m.id);
  if (Math.abs(ratio - rt.progress) < 0.01 && ratio < 1) return;
  rt.progress = ratio;
  store.emit('media');
});

// ---------- 단축키 ----------
// 한글 입력 상태에서도 동작하도록 글자 키는 e.code(자판 위치)로 판단한다.
window.addEventListener('keydown', (e) => {
  if (modalOpen()) return;
  if (isTextTarget(e.target)) return;
  const ctrl = e.ctrlKey || e.metaKey;
  const shift = e.shiftKey;
  let cmd = null;

  if (ctrl && !e.altKey) {
    switch (e.code) {
      case 'KeyZ': cmd = shift ? 'redo' : 'undo'; break;
      case 'KeyY': cmd = 'redo'; break;
      case 'KeyS': cmd = shift ? 'save-as' : 'save'; break;
      case 'KeyO': cmd = 'open'; break;
      case 'KeyN': cmd = 'new'; break;
      case 'KeyI': cmd = 'import'; break;
      case 'KeyM': cmd = 'export'; break;
      case 'KeyK': cmd = 'split'; break;
      case 'KeyJ': cmd = 'join-through'; break;
      case 'KeyR': cmd = 'speed'; break;
      case 'KeyA': cmd = 'select-all'; break;
      case 'Equal': cmd = 'zoom-in'; break;
      case 'Minus': cmd = 'zoom-out'; break;
      default: break;
    }
  } else if (!e.altKey) {
    switch (e.code) {
      case 'Space': cmd = 'play-pause'; break;
      case 'KeyK': cmd = 'pause'; break;
      case 'KeyL': cmd = 'play'; break;
      case 'KeyV': cmd = 'tool-select'; break;
      case 'KeyC': cmd = 'tool-razor'; break;
      case 'KeyS': cmd = 'toggle-snap'; break;
      case 'KeyQ': cmd = 'ripple-trim-prev'; break;
      case 'KeyW': cmd = 'ripple-trim-next'; break;
      case 'Delete':
      case 'Backspace': cmd = shift ? 'ripple-delete' : 'delete'; break;
      case 'ArrowLeft': player.step(shift ? -5 : -1); e.preventDefault(); return;
      case 'ArrowRight': player.step(shift ? 5 : 1); e.preventDefault(); return;
      case 'ArrowUp': cmd = 'prev-edit'; break;
      case 'ArrowDown': cmd = 'next-edit'; break;
      case 'Home': cmd = 'go-start'; break;
      case 'End': cmd = 'go-end'; break;
      case 'Equal':
      case 'NumpadAdd': cmd = 'zoom-in'; break;
      case 'Minus':
      case 'NumpadSubtract': cmd = 'zoom-out'; break;
      case 'Backslash': cmd = 'zoom-fit'; break;
      case 'F1': cmd = 'shortcuts'; break;
      case 'Escape':
        closeContextMenu();
        if (!timeline.cancelDrag()) {
          if (store.tool !== 'select') store.setTool('select');
          else if (store.selection.size) store.setSelection([]);
        }
        e.preventDefault();
        return;
      default: break;
    }
  }
  if (cmd) {
    e.preventDefault();
    run(cmd);
  }
});

// 버튼을 누른 뒤 스페이스바가 그 버튼을 다시 누르지 않게 한다.
document.addEventListener('click', (e) => {
  const b = e.target.closest && e.target.closest('button');
  if (b && !b.closest('.modal')) b.blur();
});

// ---------- 도구 패널 ----------
function buildTools() {
  const root = document.getElementById('panel-tools');
  const mk = (name, title, onClick) => {
    const b = el('button', { class: 'icon-btn', title, html: icon(name) });
    b.addEventListener('click', onClick);
    root.append(b);
    return b;
  };
  const selectBtn = mk('select', '선택 도구 (V)', () => store.setTool('select'));
  const razorBtn = mk('razor', '자르기 도구 (C) — 클립을 클릭한 위치에서 자릅니다', () => store.setTool('razor'));
  root.append(el('div', { class: 'tool-sep' }));
  const snapBtn = mk('magnet', '스냅 (S) — 클립 끝과 재생헤드에 달라붙기', () => run('toggle-snap'));

  const corner = document.getElementById('tl-corner-tools');
  const splitBtn = el('button', { class: 'icon-btn small', title: '재생헤드에서 자르기 (Ctrl+K)', html: icon('split') });
  splitBtn.addEventListener('click', () => run('split'));
  const fitBtn = el('button', { class: 'icon-btn small', title: '전체 보기 (\\)', html: icon('fit') });
  fitBtn.addEventListener('click', () => run('zoom-fit'));
  corner.append(splitBtn, fitBtn);

  document.getElementById('zoom-in').innerHTML = icon('plus');
  document.getElementById('zoom-out').innerHTML = icon('minus');
  document.getElementById('btn-import-2').innerHTML = icon('importIcon');
  document.querySelector('.bin-empty-icon').innerHTML = icon('film');

  const sync = () => {
    selectBtn.classList.toggle('active', store.tool === 'select');
    razorBtn.classList.toggle('active', store.tool === 'razor');
    snapBtn.classList.toggle('active', store.snap);
  };
  store.on((kind) => {
    if (kind === 'tool') sync();
  });
  sync();
}

for (const id of ['btn-import', 'btn-import-2', 'btn-import-3']) {
  document.getElementById(id).addEventListener('click', () => run('import'));
}
document.getElementById('btn-export').addEventListener('click', () => run('export'));

// ---------- 패널 크기 조절 ----------
function setupSplitters() {
  const bottom = document.getElementById('bottom-row');
  const project = document.getElementById('panel-project');
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem('sa-layout') || '{}');
    } catch {
      return {};
    }
  })();
  if (saved.bottom) bottom.style.height = `${saved.bottom}px`;
  if (saved.project) project.style.width = `${saved.project}px`;
  const persist = () => {
    localStorage.setItem('sa-layout', JSON.stringify({ bottom: bottom.offsetHeight, project: project.offsetWidth }));
  };
  const drag = (handle, onMove) => {
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      handle.classList.add('dragging');
      const move = (ev) => onMove(ev);
      const up = () => {
        handle.classList.remove('dragging');
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        persist();
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
    });
  };
  drag(document.getElementById('split-main'), (e) => {
    const ws = document.getElementById('workspace').getBoundingClientRect();
    const h = Math.max(250, Math.min(ws.bottom - e.clientY, ws.height - 190));
    bottom.style.height = `${h}px`;
  });
  drag(document.getElementById('split-top'), (e) => {
    const ws = document.getElementById('workspace').getBoundingClientRect();
    const w = Math.max(220, Math.min(e.clientX - ws.left, ws.width - 360));
    project.style.width = `${w}px`;
  });
}

// ---------- 탐색기에서 끌어다 놓기 (프로젝트 패널로 가져오기) ----------
function setupFileDrop() {
  const veil = document.getElementById('drop-veil');
  const timelineHost = document.getElementById('tl-right');
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  const hide = () => veil.classList.add('hidden');
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e) || modalOpen()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    // 타임라인 위에서는 타임라인이 놓일 위치를 직접 보여 주므로 가림막을 숨긴다.
    veil.classList.toggle('hidden', timelineHost.contains(e.target));
  });
  window.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) hide(); // 창 밖으로 나감
  });
  // 타임라인이 drop 을 가로채도 가림막은 반드시 걷히도록 캡처 단계에서 처리한다.
  window.addEventListener('drop', hide, true);
  window.addEventListener('dragend', hide, true);
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (modalOpen()) return;
    const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
    if (paths.length) mediaLib.importPaths(paths);
  });
}

// ---------- 단축키 안내 ----------
function showShortcuts() {
  const groups = [
    ['재생', [
      ['재생 / 정지', 'Space'],
      ['한 프레임 이동', '← →'],
      ['5프레임 이동', 'Shift + ← →'],
      ['이전 / 다음 편집점', '↑ ↓'],
      ['처음 / 끝', 'Home / End'],
    ]],
    ['편집', [
      ['선택 도구', 'V'],
      ['자르기 도구', 'C'],
      ['재생헤드에서 자르기', 'Ctrl + K'],
      ['관통 편집 연결 (자른 조각 다시 붙이기)', 'Ctrl + J'],
      ['속도 조절 (빠르게 · 느리게)', 'Ctrl + R'],
      ['삭제 (빈 자리 남김)', 'Delete'],
      ['잔물결 삭제 (당김)', 'Shift + Delete'],
      ['앞부분 잘라내고 당기기', 'Q'],
      ['뒷부분 잘라내고 당기기', 'W'],
      ['실행 취소 / 다시 실행', 'Ctrl + Z / Ctrl + Shift + Z'],
      ['모두 선택', 'Ctrl + A'],
      ['스냅 켜기/끄기', 'S'],
    ]],
    ['타임라인 보기', [
      ['확대 / 축소', '= / -'],
      ['전체 보기', '\\'],
      ['좌우 이동', '마우스 휠'],
      ['확대/축소', 'Ctrl + 마우스 휠'],
    ]],
    ['파일', [
      ['미디어 가져오기', 'Ctrl + I'],
      ['내보내기', 'Ctrl + M'],
      ['저장', 'Ctrl + S'],
      ['프로젝트 열기', 'Ctrl + O'],
    ]],
  ];
  const body = el('div', { class: 'shortcuts' });
  for (const [title, rows] of groups) {
    body.append(el('h4', { text: title }));
    for (const [label, key] of rows) {
      body.append(el('div', { class: 'row' }, [el('span', { text: label }), el('kbd', { text: key })]));
    }
  }
  modal({ title: '단축키', body, wide: true });
}

// ---------- 제목 / 상태 ----------
function syncMeta() {
  const name = store.filePath ? store.filePath.split(/[\\/]/).pop().replace(/\.saproj$/i, '') : '새 프로젝트';
  document.getElementById('project-name').textContent = `${name}${store.dirty ? ' *' : ''}`;
  api.setAppState({ dirty: store.dirty, name });
}
store.on((kind) => {
  if (kind === 'meta') syncMeta();
  if (kind === 'tool') {
    document.getElementById('tl-hint').textContent =
      store.tool === 'razor' ? '자르기 도구: 클립을 클릭하면 그 위치에서 잘립니다 (Shift: 모든 트랙)' : '';
  }
});

buildTools();
setupSplitters();
setupFileDrop();
setupUpdateNotice();
syncMeta();
setStatus('영상 파일을 가져와 타임라인으로 끌어다 놓으세요. 단축키 안내: F1');

api.startupFile().then((file) => {
  if (file) projectIO.open(file, loadHooks);
});

// 자동화 테스트와 문제 해결용 손잡이
window.__sa = { store, player, timeline, bin, monitor, meters, actions, model, mediaLib, projectIO, run, showUpdateNotice };
