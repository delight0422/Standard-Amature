// 타임라인 데이터와 편집 연산. 화면(DOM)과 무관한 순수 함수라 node 에서 그대로 테스트한다.
//
// 시간 단위는 모두 "시퀀스 프레임"(정수)이다.
//   clip = { id, mediaId, track, start, in, dur, gain }
//     start: 타임라인에서 시작하는 프레임
//     in:    원본 미디어에서 시작하는 프레임
//     dur:   길이(프레임)
// V1 에 놓인 영상 클립의 소리는 A1 에 "연결된 오디오"로 표시된다(별도 클립 없음).

let idSeq = 0;
export function newId(prefix = 'c') {
  idSeq += 1;
  return `${prefix}${Date.now().toString(36)}${idSeq.toString(36)}`;
}

export function defaultTracks() {
  return [
    { id: 'V1', kind: 'video', name: 'V1' },
    { id: 'A1', kind: 'audio', name: 'A1', linked: true, muted: false, solo: false, volume: 1 },
    { id: 'A2', kind: 'audio', name: 'A2', muted: false, solo: false, volume: 1 },
    { id: 'A3', kind: 'audio', name: 'A3', muted: false, solo: false, volume: 1 },
  ];
}

export function createProject() {
  return {
    version: 1,
    settings: { width: 1920, height: 1080, fps: { num: 30, den: 1 }, auto: true },
    media: [],
    tracks: defaultTracks(),
    clips: [],
  };
}

export const clipEnd = (c) => c.start + c.dur;

export function trackClips(clips, track) {
  return clips.filter((c) => c.track === track).sort((a, b) => a.start - b.start);
}

export function clipAt(clips, track, frame) {
  return clips.find((c) => c.track === track && c.start <= frame && frame < clipEnd(c)) || null;
}

export function sequenceEnd(clips) {
  let end = 0;
  for (const c of clips) end = Math.max(end, clipEnd(c));
  return end;
}

/** 편집점(모든 클립의 시작/끝) 목록, 오름차순. */
export function editPoints(clips) {
  const set = new Set([0]);
  for (const c of clips) {
    set.add(c.start);
    set.add(clipEnd(c));
  }
  return [...set].sort((a, b) => a - b);
}

/** 원본 미디어 길이를 시퀀스 프레임으로. */
export function mediaFrames(media, fps) {
  return Math.max(1, Math.floor((media.duration * fps.num) / fps.den + 1e-6));
}

/** [s, e) 구간을 비운다. 걸친 클립은 잘라내고, 구간을 가로지르는 클립은 둘로 나눈다. */
export function overwriteRange(clips, track, s, e, exclude = new Set()) {
  if (e <= s) return clips;
  const out = [];
  for (const c of clips) {
    if (c.track !== track || exclude.has(c.id)) {
      out.push(c);
      continue;
    }
    const cs = c.start;
    const ce = clipEnd(c);
    if (ce <= s || cs >= e) {
      out.push(c);
    } else if (cs >= s && ce <= e) {
      // 완전히 덮임 → 제거
    } else if (cs < s && ce > e) {
      out.push({ ...c, dur: s - cs });
      out.push({ ...c, id: newId(), start: e, in: c.in + (e - cs), dur: ce - e });
    } else if (cs < s) {
      out.push({ ...c, dur: s - cs });
    } else {
      out.push({ ...c, start: e, in: c.in + (e - cs), dur: ce - e });
    }
  }
  return out;
}

/** 클립을 놓는다. 겹치는 부분은 덮어쓴다. */
export function insertClip(clips, clip) {
  return [...overwriteRange(clips, clip.track, clip.start, clipEnd(clip)), clip];
}

/** frame 위치에서 클립들을 자른다. ids 가 없으면 그 위치에 걸친 모든 클립. */
export function splitAt(clips, frame, ids = null) {
  const out = [];
  const created = [];
  for (const c of clips) {
    const hit = c.start < frame && frame < clipEnd(c) && (!ids || ids.has(c.id));
    if (!hit) {
      out.push(c);
      continue;
    }
    const left = { ...c, dur: frame - c.start };
    const right = { ...c, id: newId(), start: frame, in: c.in + (frame - c.start), dur: clipEnd(c) - frame };
    out.push(left, right);
    created.push(right.id);
  }
  return { clips: out, created };
}

/**
 * 관통 편집인가: 같은 트랙 · 같은 원본에서 딱 붙어 있고, 원본 위치도 끊김 없이 이어지는 두 클립.
 * 자르기만 하고 아무것도 바꾸지 않은 경계가 여기에 해당한다.
 */
export function isThroughEdit(a, b) {
  return a.track === b.track && a.mediaId === b.mediaId && clipEnd(a) === b.start && b.in === a.in + a.dur;
}

/**
 * 관통 편집 목록(앞 클립, 뒤 클립 쌍). ids 를 주면 둘 중 하나라도 그 안에 있는 경계만.
 * @returns {Array<[object, object]>}
 */
export function throughEdits(clips, ids = null) {
  const out = [];
  for (const t of new Set(clips.map((c) => c.track))) {
    const list = trackClips(clips, t);
    for (let i = 1; i < list.length; i += 1) {
      const a = list[i - 1];
      const b = list[i];
      if (!isThroughEdit(a, b)) continue;
      if (ids && !ids.has(a.id) && !ids.has(b.id)) continue;
      out.push([a, b]);
    }
  }
  return out;
}

/**
 * 관통 편집을 연결해서 자른 조각을 다시 한 클립으로 만든다. ids 는 throughEdits 와 같다.
 * 합친 클립은 앞 클립의 id 와 볼륨을 이어받는다.
 * ids 없이(타임라인 전체) 부를 때는 볼륨이 다른 경계를 건너뛴다. 구간마다 볼륨을 주려고 일부러 자른 곳이라서다.
 * @returns {{clips:Array, joined:number, gainChanged:number, skipped:number, mergedInto:Map<string,string>}}
 *   skipped: 볼륨이 달라 건너뛴 경계 수
 *   mergedInto: 없어진 클립 id → 그 조각을 품은 클립 id
 */
export function joinThroughEdits(clips, ids = null) {
  const gainOf = (c) => c.gain ?? 1;
  const found = throughEdits(clips, ids);
  const pairs = ids ? found : found.filter(([a, b]) => gainOf(a) === gainOf(b));
  const skipped = found.length - pairs.length;
  if (!pairs.length) return { clips, joined: 0, gainChanged: 0, skipped, mergedInto: new Map() };
  // 뒤 클립 id → 앞 클립 id. 사슬(A|B|C)은 맨 앞 클립으로 모인다.
  const into = new Map(pairs.map(([a, b]) => [b.id, a.id]));
  const root = (id) => {
    while (into.has(id)) id = into.get(id);
    return id;
  };
  const byId = new Map(clips.map((c) => [c.id, c]));
  const merged = new Map();
  let gainChanged = 0;
  for (const c of clips) {
    if (!into.has(c.id)) continue;
    const head = byId.get(root(c.id));
    const cur = merged.get(head.id) || head;
    if (gainOf(c) !== gainOf(head)) gainChanged += 1;
    merged.set(head.id, { ...cur, dur: Math.max(clipEnd(cur), clipEnd(c)) - cur.start });
  }
  const out = [];
  for (const c of clips) {
    if (into.has(c.id)) continue;
    out.push(merged.get(c.id) || c);
  }
  const mergedInto = new Map([...into.keys()].map((id) => [id, root(id)]));
  return { clips: out, joined: pairs.length, gainChanged, skipped, mergedInto };
}

export function removeClips(clips, ids) {
  return clips.filter((c) => !ids.has(c.id));
}

/**
 * 빈 구간 [s, e) 를 당겨서 닫는다.
 * 각 트랙에서 e 이후에 시작하는 클립을 구간 길이만큼 앞으로 옮기되,
 * 옮기면 앞 클립과 겹치는 트랙(예: 구간을 가로지르는 배경음악)은 그대로 둔다.
 * onlyTrack 을 주면 그 트랙만 당긴다.
 */
export function rippleClose(clips, s, e, onlyTrack = null) {
  const len = e - s;
  if (len <= 0) return clips;
  const tracks = new Set(clips.map((c) => c.track));
  const shift = new Set();
  for (const t of tracks) {
    if (onlyTrack && t !== onlyTrack) continue;
    let boundary = 0;
    let firstLater = Infinity;
    for (const c of clips) {
      if (c.track !== t) continue;
      if (c.start >= e) firstLater = Math.min(firstLater, c.start);
      else boundary = Math.max(boundary, clipEnd(c));
    }
    if (firstLater !== Infinity && firstLater - len >= boundary) shift.add(t);
  }
  if (!shift.size) return clips;
  return clips.map((c) => (shift.has(c.track) && c.start >= e ? { ...c, start: c.start - len } : c));
}

/** 선택한 클립을 지우고 빈 자리를 당긴다. */
export function rippleDelete(clips, ids) {
  const targets = clips.filter((c) => ids.has(c.id)).sort((a, b) => b.start - a.start);
  if (!targets.length) return clips;
  let out = removeClips(clips, ids);
  const multiTrack = new Set(targets.map((c) => c.track)).size > 1;
  for (const t of targets) {
    out = rippleClose(out, t.start, clipEnd(t), multiTrack ? t.track : null);
  }
  return out;
}

/** frame 이 놓인 빈 구간. 뒤에 클립이 없으면 null. */
export function gapAt(clips, track, frame) {
  let prevEnd = 0;
  let nextStart = Infinity;
  for (const c of clips) {
    if (c.track !== track) continue;
    if (c.start <= frame && frame < clipEnd(c)) return null;
    if (clipEnd(c) <= frame) prevEnd = Math.max(prevEnd, clipEnd(c));
    if (c.start > frame) nextStart = Math.min(nextStart, c.start);
  }
  if (nextStart === Infinity || nextStart <= prevEnd) return null;
  return { start: prevEnd, end: nextStart };
}

/**
 * 클립의 앞/뒤 끝을 frame 으로 옮긴다. 원본 길이와 이웃 클립을 넘지 못한다.
 * @param {'in'|'out'} edge
 */
export function trimClip(clips, id, edge, frame, mediaLen) {
  const c = clips.find((x) => x.id === id);
  if (!c) return clips;
  let prevEnd = 0;
  let nextStart = Infinity;
  for (const o of clips) {
    if (o.track !== c.track || o.id === c.id) continue;
    if (clipEnd(o) <= c.start) prevEnd = Math.max(prevEnd, clipEnd(o));
    if (o.start >= clipEnd(c)) nextStart = Math.min(nextStart, o.start);
  }
  let next;
  if (edge === 'in') {
    const min = Math.max(prevEnd, c.start - c.in, 0);
    const max = clipEnd(c) - 1;
    const start = Math.min(max, Math.max(min, frame));
    const delta = start - c.start;
    next = { ...c, start, in: c.in + delta, dur: c.dur - delta };
  } else {
    const min = c.start + 1;
    const max = Math.min(nextStart, c.start + (mediaLen - c.in));
    const end = Math.max(min, Math.min(max, frame));
    next = { ...c, dur: end - c.start };
  }
  return clips.map((x) => (x.id === id ? next : x));
}

/** trimClip 이 실제로 허용하는 끝 위치. */
export function trimLimit(clips, id, edge, frame, mediaLen) {
  const after = trimClip(clips, id, edge, frame, mediaLen).find((x) => x.id === id);
  return edge === 'in' ? after.start : clipEnd(after);
}

/**
 * 클립들을 delta 프레임만큼 옮긴다. 놓인 자리에 있던 것은 덮어쓴다.
 * @param {Map<string,string>} [trackOf] 클립 id → 옮겨 갈 트랙
 */
export function moveClips(clips, ids, delta, trackOf = null) {
  const moving = clips.filter((c) => ids.has(c.id));
  if (!moving.length) return clips;
  const minStart = Math.min(...moving.map((c) => c.start));
  const d = Math.max(delta, -minStart);
  let rest = clips.filter((c) => !ids.has(c.id));
  const moved = moving.map((c) => ({
    ...c,
    start: c.start + d,
    track: (trackOf && trackOf.get(c.id)) || c.track,
  }));
  for (const m of moved) rest = overwriteRange(rest, m.track, m.start, clipEnd(m));
  return [...rest, ...moved];
}

/**
 * 재생헤드까지 잘라내고 당기기.
 * side 'prev': 클립 시작~재생헤드를 버린다(Q). 'next': 재생헤드~클립 끝을 버린다(W).
 */
export function rippleTrim(clips, id, frame, side) {
  const c = clips.find((x) => x.id === id);
  if (!c || frame <= c.start || frame >= clipEnd(c)) return clips;
  if (side === 'prev') {
    const cut = frame - c.start;
    const out = clips.map((x) => (x.id === id ? { ...c, start: frame, in: c.in + cut, dur: c.dur - cut } : x));
    return rippleClose(out, c.start, frame);
  }
  const end = clipEnd(c);
  const out = clips.map((x) => (x.id === id ? { ...c, dur: frame - c.start } : x));
  return rippleClose(out, frame, end);
}

/** 스냅 후보 지점들(재생헤드, 0, 다른 클립의 시작/끝). */
export function snapPoints(clips, exclude, playhead) {
  const set = new Set([0, playhead]);
  for (const c of clips) {
    if (exclude && exclude.has(c.id)) continue;
    set.add(c.start);
    set.add(clipEnd(c));
  }
  return [...set].sort((a, b) => a - b);
}

/** frame 에서 threshold 이내의 가장 가까운 스냅 지점. 없으면 null. */
export function nearestSnap(frame, points, threshold) {
  let best = null;
  let bestDist = threshold + 1e-9;
  for (const p of points) {
    const d = Math.abs(p - frame);
    if (d <= bestDist) {
      best = p;
      bestDist = d;
    }
  }
  return best;
}

/** 시퀀스 fps 가 바뀔 때 클립 위치를 새 프레임 격자로 옮긴다. */
export function rescaleClips(clips, from, to) {
  const ratio = (to.num / to.den) / (from.num / from.den);
  if (Math.abs(ratio - 1) < 1e-9) return clips;
  return clips.map((c) => {
    const start = Math.round(c.start * ratio);
    const end = Math.round(clipEnd(c) * ratio);
    return { ...c, start, in: Math.round(c.in * ratio), dur: Math.max(1, end - start) };
  });
}

/** 솔로/음소거를 반영한 트랙별 실제 음량. */
export function trackGains(tracks) {
  const audio = tracks.filter((t) => t.kind === 'audio');
  const anySolo = audio.some((t) => t.solo);
  const out = {};
  for (const t of audio) {
    const audible = !t.muted && (!anySolo || t.solo);
    out[t.id] = audible ? (t.volume === undefined ? 1 : t.volume) : 0;
  }
  return out;
}

export function dbToGain(db) {
  return db <= -60 ? 0 : Math.pow(10, db / 20);
}

export function gainToDb(gain) {
  return gain <= 0.001 ? -60 : 20 * Math.log10(gain);
}
