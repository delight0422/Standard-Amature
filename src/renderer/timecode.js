// 프레임 ↔ 시간 변환과 타임코드 표시.

export function fpsValue(fps) {
  return fps.num / fps.den;
}

export function framesToSeconds(frames, fps) {
  return (frames * fps.den) / fps.num;
}

export function secondsToFrames(seconds, fps) {
  return Math.round((seconds * fps.num) / fps.den);
}

/** 프레임 수를 HH:MM:SS:FF 로. (29.97 같은 소수 fps 는 30 기준으로 센다) */
export function timecode(frames, fps) {
  const base = Math.max(1, Math.round(fpsValue(fps)));
  let f = Math.max(0, Math.round(frames));
  const ff = f % base;
  f = Math.floor(f / base);
  const ss = f % 60;
  f = Math.floor(f / 60);
  const mm = f % 60;
  const hh = Math.floor(f / 60);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(hh)}:${p(mm)}:${p(ss)}:${p(ff)}`;
}

/** 초를 "1:23" / "1:02:03" 형태로. */
export function clock(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(sec)}` : `${m}:${p(sec)}`;
}

export function fpsLabel(fps) {
  const v = fpsValue(fps);
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
}
