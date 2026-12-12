// 내보내기 대화상자.
import { store } from './store.js';
import { sequenceEnd } from './model.js';
import { fpsLabel, framesToSeconds, clock } from './timecode.js';
import { el, modal, toast } from './ui.js';

const api = window.api;
let lastDir = null;
let lastOptions = { quality: 'source', resolution: 'same', encoder: null };
let exporting = false;

export function isExporting() {
  return exporting;
}

/** 저장 형식 그대로의 프로젝트(실행 중 정보 제외). */
export function serializableProject() {
  const p = store.project;
  return {
    version: 1,
    settings: p.settings,
    media: p.media,
    tracks: p.tracks,
    clips: p.clips,
  };
}

function resolutionChoices(settings) {
  const { width, height } = settings;
  const out = [{ id: 'same', label: `시퀀스와 동일 (${width}×${height})`, width, height }];
  const short = Math.min(width, height);
  for (const target of [2160, 1440, 1080, 720, 480]) {
    if (target >= short) continue;
    const scale = target / short;
    const w = Math.round((width * scale) / 2) * 2;
    const h = Math.round((height * scale) / 2) * 2;
    out.push({ id: String(target), label: `${target}p (${w}×${h})`, width: w, height: h });
  }
  return out;
}

function dirOf(path) {
  const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return i >= 0 ? path.slice(0, i) : '';
}

function joinPath(dir, name) {
  if (!dir) return name;
  const sep = dir.includes('\\') ? '\\' : '/';
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}

export async function openExportDialog(player) {
  if (exporting) return;
  const end = sequenceEnd(store.project.clips);
  if (end <= 0) {
    toast('타임라인이 비어 있어서 내보낼 것이 없습니다.', 'warn');
    return;
  }
  player.pause();

  const offline = store.project.media.filter(
    (m) => store.rt(m.id).missing && store.project.clips.some((c) => c.mediaId === m.id)
  );
  if (offline.length) {
    toast(`원본 파일을 찾을 수 없는 미디어가 있습니다:\n${offline.map((m) => m.name).join('\n')}`, 'error');
    return;
  }

  const settings = store.project.settings;
  const resolutions = resolutionChoices(settings);
  if (!lastDir) {
    lastDir = store.filePath ? dirOf(store.filePath) : await api.exportDefaultDir().catch(() => '');
  }
  const baseName = store.filePath
    ? store.filePath.split(/[\\/]/).pop().replace(/\.[^.]+$/, '')
    : '내보내기';
  let outPath = joinPath(lastDir, `${baseName}.mp4`);

  const pathInput = el('input', { type: 'text', readonly: true, value: outPath, title: outPath });
  const browse = el('button', { class: 'btn', text: '찾아보기…' });
  const resSelect = el('select', {}, resolutions.map((r) => el('option', { value: r.id, text: r.label })));
  const qualitySelect = el('select', {}, [
    el('option', { value: 'source', text: '원본과 비슷한 용량 (추천)' }),
    el('option', { value: 'small', text: '작게 (원본의 절반쯤)' }),
    el('option', { value: 'high', text: '최고 화질 (파일이 원본보다 클 수 있음)' }),
  ]);
  const encSelect = el('select', {}, [el('option', { value: '', text: '확인하는 중…' })]);
  encSelect.disabled = true;
  if (resolutions.some((r) => r.id === lastOptions.resolution)) resSelect.value = lastOptions.resolution;
  qualitySelect.value = lastOptions.quality;

  const mutedTracks = store.project.tracks.filter((t) => t.kind === 'audio' && t.muted).map((t) => t.id);
  const summary = el('div', {
    class: 'export-summary',
    text:
      `길이 ${clock(framesToSeconds(end, settings.fps))} · ${fpsLabel(settings.fps)}fps · MP4 (H.264 / AAC)` +
      (mutedTracks.length ? ` · 음소거된 트랙(${mutedTracks.join(', ')})은 소리가 빠집니다` : ''),
  });

  const row = (label, field, hint) =>
    el('div', { class: 'form-row' }, [
      el('label', { text: label }),
      el('div', { class: 'field' }, [].concat(field)),
      hint ? el('div', { class: 'hint', text: hint }) : null,
    ]);

  const form = el('div', {}, [
    summary,
    row('저장 위치', [pathInput, browse]),
    row('해상도', resSelect),
    row('화질 · 용량', qualitySelect),
    row('인코더', encSelect, 'GPU 인코더는 훨씬 빠릅니다. 용량은 위 설정을 따릅니다.'),
  ]);

  // 진행 화면
  const bar = el('div');
  const phaseText = el('span', { text: '준비 중…' });
  const etaText = el('span', { text: '' });
  const progressView = el('div', { class: 'hidden' }, [
    el('div', { class: 'progress' }, [bar]),
    el('div', { class: 'export-status' }, [phaseText, etaText]),
  ]);
  const resultView = el('div', { class: 'hidden' });

  const body = el('div', {}, [form, progressView, resultView]);
  const dlg = modal({ title: '내보내기', body, buttons: [] });

  browse.addEventListener('click', async () => {
    const chosen = await api.chooseExportPath(outPath);
    if (chosen) {
      outPath = chosen;
      pathInput.value = chosen;
      pathInput.title = chosen;
      lastDir = dirOf(chosen);
    }
  });

  api
    .encoders()
    .then((list) => {
      encSelect.innerHTML = '';
      for (const enc of list) encSelect.append(el('option', { value: enc.id, text: enc.label }));
      if (lastOptions.encoder && list.some((e) => e.id === lastOptions.encoder)) encSelect.value = lastOptions.encoder;
      encSelect.disabled = false;
    })
    .catch(() => {
      encSelect.innerHTML = '';
      encSelect.append(el('option', { value: 'libx264', text: 'CPU (x264)' }));
      encSelect.disabled = false;
    });

  const phaseNames = { audio: '오디오 처리 중', video: '영상 인코딩 중', mux: '파일 합치는 중', done: '완료' };
  let unsubscribe = null;

  const start = async () => {
    const res = resolutions.find((r) => r.id === resSelect.value) || resolutions[0];
    const options = {
      outPath,
      width: res.width,
      height: res.height,
      quality: qualitySelect.value,
      encoder: encSelect.value || 'libx264',
    };
    lastOptions = { quality: options.quality, resolution: res.id, encoder: options.encoder };

    if (await api.mediaExists(outPath)) {
      const choice = await api.confirm({
        message: '같은 이름의 파일이 이미 있습니다. 덮어쓸까요?',
        detail: outPath,
        buttons: ['덮어쓰기', '취소'],
      });
      if (choice !== 0) return;
    }

    exporting = true;
    dlg.dismissable = false;
    form.classList.add('hidden');
    progressView.classList.remove('hidden');
    resultView.classList.add('hidden');
    bar.style.width = '0%';
    phaseText.textContent = '준비 중…';
    etaText.textContent = '';
    dlg.setButtons([
      {
        label: '취소',
        action: () => {
          api.cancelExport();
          phaseText.textContent = '취소하는 중…';
          return true;
        },
      },
    ]);
    unsubscribe = api.onExportProgress((p) => {
      bar.style.width = `${p.percent.toFixed(1)}%`;
      phaseText.textContent = `${phaseNames[p.phase] || ''} · ${Math.floor(p.percent)}%`;
      etaText.textContent = p.etaSec !== undefined && p.etaSec !== null && p.etaSec > 1 ? `남은 시간 약 ${clock(p.etaSec)}` : '';
    });

    try {
      const result = await api.startExport(serializableProject(), options);
      bar.style.width = '100%';
      progressView.classList.add('hidden');
      resultView.classList.remove('hidden');
      resultView.innerHTML = '';
      resultView.append(
        el('div', { text: '내보내기를 마쳤습니다.', style: 'color:#f0f0f0;font-size:13px;margin:6px 0' }),
        el('div', { class: 'muted', text: result.outPath }),
        el('div', {
          class: 'muted',
          text: `걸린 시간 ${clock(result.elapsedMs / 1000)}` + (result.fallbackUsed ? ' · GPU 인코더가 실패해 CPU 인코더로 다시 내보냈습니다' : ''),
        })
      );
      dlg.setButtons([
        { label: '폴더 열기', action: () => api.showInFolder(result.outPath) && true },
        { label: '닫기', primary: true },
      ]);
    } catch (err) {
      progressView.classList.add('hidden');
      if (err.cancelled) {
        form.classList.remove('hidden');
        showStartButtons();
        toast('내보내기를 취소했습니다.', 'warn');
      } else {
        resultView.classList.remove('hidden');
        resultView.innerHTML = '';
        resultView.append(el('div', { text: `내보내지 못했습니다: ${err.message}`, style: 'color:#ff9a9d;margin:6px 0' }));
        const detail = err.detail || err.log;
        if (detail) resultView.append(el('pre', { class: 'log', text: detail }));
        dlg.setButtons([
          {
            label: '다시 설정',
            action: () => {
              resultView.classList.add('hidden');
              form.classList.remove('hidden');
              showStartButtons();
              return true;
            },
          },
          { label: '닫기', primary: true },
        ]);
      }
    } finally {
      exporting = false;
      dlg.dismissable = true;
      if (unsubscribe) unsubscribe();
      unsubscribe = null;
    }
  };

  const showStartButtons = () => {
    dlg.setButtons([
      { label: '취소' },
      {
        label: '내보내기',
        primary: true,
        id: 'export-start',
        action: () => {
          start();
          return true;
        },
      },
    ]);
  };
  showStartButtons();
}
