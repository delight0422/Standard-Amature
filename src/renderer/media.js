// 미디어 가져오기와 미리보기 준비(썸네일 · 파형 · 프록시).
import { store } from './store.js';
import { newId } from './model.js';
import { toast, setStatus } from './ui.js';

const api = window.api;

// 크로미움이 변환 없이 바로 재생할 수 있는 형식
const NATIVE_EXT = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac']);
const NATIVE_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1', 'hevc']);
const NATIVE_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);

function extOf(path) {
  const m = /\.([^.\\/]+)$/.exec(path || '');
  return m ? m[1].toLowerCase() : '';
}

/** 파일 정보만 보고 프록시가 꼭 필요한지 판단한다. */
export function needsProxy(media) {
  const ext = extOf(media.path);
  if (!NATIVE_EXT.has(ext)) return true;
  if (media.hasVideo && !NATIVE_VIDEO.has(media.vcodec)) return true;
  if (media.hasAudio && !NATIVE_AUDIO.has(media.acodec)) {
    const pcmInWav = ext === 'wav' && String(media.acodec).startsWith('pcm_');
    if (!pcmInWav) return true;
  }
  return false;
}

function toMedia(info, id) {
  return {
    id: id || newId('m'),
    path: info.path,
    name: info.name,
    size: info.size,
    duration: info.duration,
    hasVideo: !!info.video,
    hasAudio: !!info.audio,
    width: info.video ? info.video.width : 0,
    height: info.video ? info.video.height : 0,
    fps: info.video ? info.video.fps : null,
    vcodec: info.video ? info.video.codec : '',
    acodec: info.audio ? info.audio.codec : '',
  };
}

/** 실제로 <video> 에 올려 보고 재생할 수 있는지 확인한다. */
function canPlayNatively(media, url) {
  return new Promise((resolve) => {
    const node = document.createElement(media.hasVideo ? 'video' : 'audio');
    node.preload = 'metadata';
    node.muted = true;
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      node.removeAttribute('src');
      node.load();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 12000);
    node.addEventListener('error', () => finish(false));
    node.addEventListener('loadeddata', () => {
      if (media.hasVideo && !(node.videoWidth > 0)) finish(false);
      else finish(true);
    });
    node.src = url;
  });
}

export async function ensureProxy(mediaId, { announce = true } = {}) {
  const media = store.media(mediaId);
  if (!media) return;
  const rt = store.rt(mediaId);
  if (rt.proxy === 'pending' || rt.proxy === 'ready') return;
  rt.proxy = 'pending';
  rt.progress = 0;
  store.emit('media');
  if (announce) setStatus(`미리보기용 프록시 만드는 중: ${media.name}`);
  try {
    const url = await api.makeProxy(media.path, { audioOnly: !media.hasVideo, duration: media.duration });
    rt.proxyUrl = url;
    rt.proxy = 'ready';
    rt.progress = 1;
    if (announce) setStatus(`프록시 준비 완료: ${media.name}`);
  } catch (err) {
    rt.proxy = err.cancelled ? 'none' : 'error';
    if (!err.cancelled) toast(`프록시를 만들지 못했습니다: ${media.name}\n${err.message}`, 'error');
  }
  store.emit('media');
}

export async function dropProxy(mediaId) {
  const media = store.media(mediaId);
  if (!media) return;
  const rt = store.rt(mediaId);
  if (rt.proxy === 'pending') await api.cancelProxy(media.path);
  await api.deleteProxy(media.path).catch(() => {});
  rt.proxyUrl = null;
  rt.proxy = 'none';
  store.emit('media');
}

/** 가져온 미디어의 미리보기 재료를 뒤에서 준비한다. */
async function prepare(media, info) {
  const rt = store.rt(media.id);
  rt.url = info.url;
  rt.missing = false;
  store.emit('media');

  if (media.hasVideo) {
    api
      .thumbnail(media.path, Math.min(1, media.duration / 3), 96)
      .then((dataUrl) => {
        rt.thumb = dataUrl;
        store.emit('media');
      })
      .catch(() => {});
  }
  if (media.hasAudio) {
    api
      .waveform(media.path)
      .then((wave) => {
        rt.wave = wave;
        store.emit('media');
      })
      .catch(() => {});
  }

  const existing = await api.existingProxy(media.path, !media.hasVideo).catch(() => null);
  if (existing) {
    rt.proxyUrl = existing;
    rt.proxy = 'ready';
    rt.nativeOk = !needsProxy(media);
    store.emit('media');
    return;
  }
  if (needsProxy(media)) {
    rt.nativeOk = false;
    store.emit('media');
    ensureProxy(media.id);
    return;
  }
  const ok = await canPlayNatively(media, info.url);
  rt.nativeOk = ok;
  store.emit('media');
  if (!ok) ensureProxy(media.id);
}

/** 재생 도중 디코딩에 실패한 미디어는 프록시로 돌린다. */
export function handlePlaybackFailure(mediaId) {
  const rt = store.rt(mediaId);
  if (rt.proxyUrl) return; // 프록시도 실패한 경우는 더 할 수 있는 일이 없다
  rt.nativeOk = false;
  store.emit('media');
  ensureProxy(mediaId);
}

/**
 * 파일 경로들을 프로젝트에 가져온다.
 * @returns {Promise<string[]>} 가져온(또는 이미 있던) 미디어 id
 */
export async function importPaths(paths) {
  const ids = [];
  const failed = [];
  const fresh = [];
  for (const path of paths) {
    const already = store.project.media.find((m) => m.path === path);
    if (already) {
      ids.push(already.id);
      continue;
    }
    setStatus(`가져오는 중: ${path}`);
    try {
      const info = await api.probeMedia(path);
      const media = toMedia(info);
      fresh.push({ media, info });
      ids.push(media.id);
    } catch (err) {
      failed.push(`${path.split(/[\\/]/).pop()} — ${err.message}`);
    }
  }
  if (fresh.length) {
    store.commit('미디어 가져오기', (p) => {
      for (const f of fresh) p.media.push(f.media);
    });
    for (const f of fresh) prepare(f.media, f.info);
    store.emit('media');
    setStatus(`${fresh.length}개 가져옴`);
  } else {
    setStatus('');
  }
  if (failed.length) toast(`가져오지 못한 파일:\n${failed.join('\n')}`, 'error');
  return ids;
}

export async function importWithDialog() {
  const paths = await api.openMediaDialog();
  if (!paths || !paths.length) return [];
  return importPaths(paths);
}

/** 프로젝트를 연 뒤 각 미디어 파일을 다시 연결한다. 없는 파일은 "오프라인"으로 표시한다. */
export async function relinkAll() {
  for (const media of store.project.media) {
    const rt = store.rt(media.id);
    try {
      const info = await api.probeMedia(media.path);
      prepare(media, info);
    } catch {
      rt.missing = true;
      store.emit('media');
    }
  }
}

/** 오프라인 미디어를 새 위치의 파일로 다시 연결한다. */
export async function relocate(mediaId) {
  const media = store.media(mediaId);
  if (!media) return;
  const path = await api.locateMedia(media.path);
  if (!path) return;
  try {
    const info = await api.probeMedia(path);
    const next = toMedia(info, media.id);
    store.commit('파일 다시 연결', (p) => {
      p.media = p.media.map((m) => (m.id === media.id ? next : m));
    });
    store.runtime.delete(media.id);
    prepare(next, info);
  } catch (err) {
    toast(`다시 연결하지 못했습니다: ${err.message}`, 'error');
  }
}
