// 편집 동작 모음. 메뉴·단축키·마우스 조작이 모두 여기를 거친다.
import { store } from './store.js';
import * as model from './model.js';
import { fpsValue } from './timecode.js';
import { toast } from './ui.js';

/** 영상 클립이 처음 들어올 때 시퀀스 설정(해상도·fps)을 그 영상에 맞춘다. */
function adoptSettings(project, medias) {
  const s = project.settings;
  if (!s.auto) return 1;
  const first = medias.find((m) => m.hasVideo && m.width > 0 && m.height > 0);
  if (!first) return 1;
  const oldFps = s.fps;
  const newFps = first.fps && first.fps.num ? first.fps : oldFps;
  const ratio = fpsValue(newFps) / fpsValue(oldFps);
  project.clips = model.rescaleClips(project.clips, oldFps, newFps);
  project.settings = {
    width: first.width + (first.width % 2),
    height: first.height + (first.height % 2),
    fps: { num: newFps.num, den: newFps.den },
    auto: false,
  };
  return ratio;
}

function freeAudioTracks(project) {
  return project.tracks.filter((t) => t.kind === 'audio' && !t.linked).map((t) => t.id);
}

/** 미디어가 놓일 트랙을 정한다. rowId 는 마우스가 올라가 있던 트랙. */
export function trackFor(project, media, rowId) {
  const free = freeAudioTracks(project);
  if (media.hasVideo) {
    if (media.hasAudio && free.includes(rowId)) return rowId; // 영상의 소리만 쓰기
    return 'V1';
  }
  if (free.includes(rowId)) return rowId;
  return free[0];
}

/**
 * 미디어들을 frame 위치부터 차례로 놓은 결과를 계산한다(덮어쓰기).
 * @returns {{clips:Array, created:string[]}}
 */
export function placeMedia(project, clips, medias, frame, rowId) {
  let out = clips;
  let pos = Math.max(0, Math.round(frame));
  const created = [];
  for (const media of medias) {
    const track = trackFor(project, media, rowId);
    if (!track) continue;
    const clip = {
      id: model.newId(),
      mediaId: media.id,
      track,
      start: pos,
      in: 0,
      dur: model.mediaFrames(media, project.settings.fps),
      gain: 1,
    };
    out = model.insertClip(out, clip);
    created.push(clip.id);
    pos += clip.dur;
  }
  return { clips: out, created };
}

/** 타임라인에 추가(실행 취소 가능). frame 을 생략하면 해당 트랙 맨 끝에 붙인다. */
export function addToTimeline(mediaIds, opts = {}) {
  const medias = mediaIds.map((id) => store.media(id)).filter(Boolean);
  if (!medias.length) return [];
  let created = [];
  store.commit('타임라인에 추가', (p) => {
    const ratio = adoptSettings(p, medias);
    let frame = opts.frame;
    if (frame === undefined || frame === null) {
      const track = trackFor(p, medias[0], opts.rowId);
      frame = model.sequenceEnd(p.clips.filter((c) => c.track === track));
    } else {
      frame = Math.round(frame * ratio);
    }
    const res = placeMedia(p, p.clips, medias, frame, opts.rowId);
    p.clips = res.clips;
    created = res.created;
  });
  if (created.length) store.setSelection(created);
  return created;
}

/** 재생헤드에서 자르기. 선택한 클립이 재생헤드에 걸려 있으면 그것만, 아니면 걸린 것 전부. */
export function splitAtPlayhead() {
  const f = store.playhead;
  const under = store.project.clips.filter((c) => c.start < f && f < model.clipEnd(c));
  if (!under.length) {
    toast('재생헤드 아래에 자를 클립이 없습니다.', 'warn', 2200);
    return;
  }
  const chosen = under.filter((c) => store.selection.has(c.id));
  const ids = chosen.length ? new Set(chosen.map((c) => c.id)) : null;
  store.commit('자르기', (p) => {
    p.clips = model.splitAt(p.clips, f, ids).clips;
  });
}

export function splitClipAt(clipId, frame, allTracks) {
  store.commit('자르기', (p) => {
    p.clips = model.splitAt(p.clips, frame, allTracks ? null : new Set([clipId])).clips;
  });
}

/** 연결할 관통 편집이 있는지. 선택이 있으면 선택한 클립에 닿은 것만 본다. */
export function canJoinThroughEdits() {
  const ids = store.selection.size ? new Set(store.selection) : null;
  return model.throughEdits(store.project.clips, ids).length > 0;
}

/**
 * 관통 편집 연결: 잘랐던 조각을 다시 한 클립으로 붙인다.
 * 선택한 클립이 있으면 그 클립의 앞뒤 경계만, 없으면 타임라인 전체.
 */
export function joinThroughEdits() {
  const ids = store.selection.size ? new Set(store.selection) : null;
  let res = null;
  store.commit('관통 편집 연결', (p) => {
    res = model.joinThroughEdits(p.clips, ids);
    p.clips = res.clips;
  });
  const skippedNote = res.skipped
    ? `볼륨이 서로 다른 ${res.skipped}곳은 그대로 뒀습니다. 그곳은 클립을 선택하고 연결하세요.`
    : '';
  if (!res.joined) {
    let msg = '타임라인에 연결할 관통 편집이 없습니다.';
    if (ids) msg = '선택한 클립에 연결할 관통 편집이 없습니다. 같은 파일에서 잘린 뒤 그대로 붙어 있는 조각만 다시 연결할 수 있습니다.';
    else if (skippedNote) msg = skippedNote;
    toast(msg, 'warn', 4000);
    return;
  }
  if (ids) store.setSelection(new Set([...ids].map((id) => res.mergedInto.get(id) || id)));
  if (res.gainChanged) toast('볼륨이 다른 조각은 앞 조각의 볼륨으로 맞췄습니다.', 'info', 3200);
  if (skippedNote) toast(skippedNote, 'info', 4000);
}

/**
 * 선택한 클립의 재생 속도를 바꾼다(1 = 원래 속도). 원본에서 쓰는 구간은 그대로이고 길이가 바뀐다.
 * ripple 이면 같은 트랙의 뒤 클립을 바뀐 길이만큼 당기거나 민다.
 */
export function setClipSpeed(ids, speed, ripple = true) {
  const set = new Set(ids);
  if (!set.size) return;
  store.commit('속도 조절', (p) => {
    p.clips = model.setSpeed(p.clips, set, speed, {
      ripple,
      mediaLenOf: (c) => {
        const m = p.media.find((x) => x.id === c.mediaId);
        return m ? model.mediaFrames(m, p.settings.fps) : 0;
      },
    });
  });
}

export function deleteSelection(ripple) {
  if (!store.selection.size) return;
  const ids = new Set(store.selection);
  store.commit(ripple ? '잔물결 삭제' : '삭제', (p) => {
    p.clips = ripple ? model.rippleDelete(p.clips, ids) : model.removeClips(p.clips, ids);
  });
  store.setSelection([]);
}

export function closeGap(track, frame) {
  const gap = model.gapAt(store.project.clips, track, frame);
  if (!gap) return;
  store.commit('빈 자리 닫기', (p) => {
    p.clips = model.rippleClose(p.clips, gap.start, gap.end);
  });
}

/** Q / W: 재생헤드까지 잘라내고 당기기. */
export function rippleTrimAtPlayhead(side) {
  const f = store.playhead;
  const under = store.project.clips.filter((c) => c.start < f && f < model.clipEnd(c));
  if (!under.length) return;
  const order = store.project.tracks.map((t) => t.id);
  const target =
    under.find((c) => store.selection.has(c.id)) ||
    under.sort((a, b) => order.indexOf(a.track) - order.indexOf(b.track))[0];
  store.commit(side === 'prev' ? '앞부분 잘라내기' : '뒷부분 잘라내기', (p) => {
    p.clips = model.rippleTrim(p.clips, target.id, f, side);
  });
  return side === 'prev' ? target.start : f;
}

export function selectAll() {
  store.setSelection(store.project.clips.map((c) => c.id));
}

export function setClipGain(ids, gain, final) {
  const set = new Set(ids);
  const apply = (clips) => clips.map((c) => (set.has(c.id) ? { ...c, gain } : c));
  if (final) {
    store.preview(apply(store.beginPreview()));
    store.endPreview('볼륨 변경');
  } else {
    store.preview(apply(store.beginPreview()));
  }
}

/** 프로젝트에서 미디어를 뺀다. 타임라인에 쓰인 클립도 같이 지운다. */
export function removeMedia(ids) {
  const set = new Set(ids);
  store.commit('미디어 제거', (p) => {
    p.media = p.media.filter((m) => !set.has(m.id));
    p.clips = p.clips.filter((c) => !set.has(c.mediaId));
    if (!p.clips.some((c) => c.track === 'V1')) p.settings = { ...p.settings, auto: true };
  });
  store.emit('media');
}

export function mediaInUse(id) {
  return store.project.clips.some((c) => c.mediaId === id);
}
