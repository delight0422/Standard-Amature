// 프로젝트 새로 만들기 / 열기 / 저장.
import { store } from './store.js';
import { createProject, defaultTracks, normalizeSpeed } from './model.js';
import { relinkAll } from './media.js';
import { serializableProject } from './exportDialog.js';
import { toast, setStatus } from './ui.js';

const api = window.api;
const FORMAT = 'standard-amature-project';

/** 저장하지 않은 변경이 있으면 물어본다. 계속해도 되면 true. */
async function confirmDiscard() {
  if (!store.dirty) return true;
  const choice = await api.confirm({
    message: '변경한 내용을 저장할까요?',
    detail: '저장하지 않으면 마지막 저장 이후의 편집 내용이 사라집니다.',
    buttons: ['저장', '저장 안 함', '취소'],
  });
  if (choice === 0) return save(false);
  return choice === 1;
}

export async function save(saveAs) {
  const json = JSON.stringify({ format: FORMAT, ...serializableProject() }, null, 1);
  try {
    const filePath = await api.saveProject(store.filePath, json, !!saveAs);
    if (!filePath) return false;
    store.markSaved(filePath);
    setStatus(`저장함: ${filePath}`);
    return true;
  } catch (err) {
    toast(`저장하지 못했습니다: ${err.message}`, 'error');
    return false;
  }
}

function validate(data) {
  if (!data || data.format !== FORMAT) throw new Error('Standard Amature 프로젝트 파일이 아닙니다.');
  const base = createProject();
  const tracks = defaultTracks().map((t) => {
    const saved = (data.tracks || []).find((x) => x.id === t.id);
    return saved ? { ...t, muted: !!saved.muted, solo: !!saved.solo, volume: saved.volume === undefined ? 1 : Number(saved.volume) } : t;
  });
  const media = (data.media || []).filter((m) => m && m.id && m.path);
  const ids = new Set(media.map((m) => m.id));
  const trackIds = new Set(tracks.map((t) => t.id));
  const clips = (data.clips || [])
    .filter((c) => c && ids.has(c.mediaId) && trackIds.has(c.track) && c.dur > 0 && c.start >= 0 && c.in >= 0)
    .map((c) => {
      // 속도는 허용 범위로 맞추고, 1 이면 예전 파일처럼 speed 키를 두지 않는다.
      const { speed, ...rest } = c;
      const sp = normalizeSpeed(speed === undefined ? 1 : speed);
      return sp === 1 ? rest : { ...rest, speed: sp };
    });
  return {
    version: 1,
    settings: { ...base.settings, ...(data.settings || {}) },
    media,
    tracks,
    clips,
  };
}

export async function open(filePath, hooks = {}) {
  if (!(await confirmDiscard())) return false;
  let res;
  try {
    res = await api.openProject(filePath || null);
  } catch (err) {
    toast(`열지 못했습니다: ${err.message}`, 'error');
    return false;
  }
  if (!res) return false;
  try {
    const project = validate(JSON.parse(res.json));
    if (hooks.beforeLoad) hooks.beforeLoad();
    store.load(project, res.filePath);
    if (hooks.afterLoad) hooks.afterLoad();
    await relinkAll();
    const missing = project.media.filter((m) => store.rt(m.id).missing);
    if (missing.length) {
      toast(
        `원본 파일을 찾을 수 없는 미디어가 ${missing.length}개 있습니다.\n프로젝트 패널에서 우클릭 → "파일 다시 연결"로 위치를 알려주세요.`,
        'warn',
        7000
      );
    }
    setStatus(`열림: ${res.filePath}`);
    return true;
  } catch (err) {
    toast(`열지 못했습니다: ${err.message}`, 'error');
    return false;
  }
}

export async function newProject(hooks = {}) {
  if (!(await confirmDiscard())) return false;
  if (hooks.beforeLoad) hooks.beforeLoad();
  store.load(createProject(), null);
  if (hooks.afterLoad) hooks.afterLoad();
  setStatus('새 프로젝트');
  return true;
}
