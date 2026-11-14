'use strict';
// 프로젝트(타임라인)를 ffmpeg 작업 계획으로 바꾼다. 순수 함수라 단위 테스트가 쉽다.
//
// 큰 파일을 수십~수백 조각으로 자른 타임라인도 버티도록 한 번에 다 넣지 않고
// 여러 묶음(chunk)으로 나눠 인코딩한 뒤 재인코딩 없이 이어 붙인다.
// 모든 경계는 출력 프레임/샘플 단위의 정수로 계산해서 묶음이 많아져도 싱크가 밀리지 않는다.

const SAMPLE_RATE = 48000;
const MAX_VIDEO_INPUTS = 6;
const MAX_AUDIO_INPUTS = 12;
const SEEK_EPS = 0.001;

function even(n) {
  const v = Math.max(2, Math.round(Number(n) || 0));
  return v % 2 === 0 ? v : v + 1;
}

function buildPlan(project, options = {}) {
  const settings = project.settings || {};
  const seqFps = settings.fps || { num: 30, den: 1 };
  const outFps = options.fps && options.fps.num ? options.fps : seqFps;
  const width = even(options.width || settings.width || 1920);
  const height = even(options.height || settings.height || 1080);
  const mediaById = new Map((project.media || []).map((m) => [m.id, m]));
  const tracks = project.tracks || [];
  const clips = (project.clips || []).filter((c) => mediaById.has(c.mediaId) && c.dur > 0);

  const toSec = (f) => (f * seqFps.den) / seqFps.num;
  const toOut = (f) => Math.round((toSec(f) * outFps.num) / outFps.den);
  const toSamp = (f) => Math.round(toSec(f) * SAMPLE_RATE);

  let end = 0;
  for (const c of clips) end = Math.max(end, c.start + c.dur);
  if (end <= 0) throw new Error('타임라인이 비어 있습니다.');

  // ---- 비디오 ----
  const vclips = clips
    .filter((c) => c.track === 'V1' && mediaById.get(c.mediaId).hasVideo)
    .sort((a, b) => a.start - b.start);
  const vsegs = [];
  let cursor = 0;
  for (const c of vclips) {
    const start = Math.max(c.start, cursor);
    const cEnd = c.start + c.dur;
    if (cEnd <= start) continue;
    if (start > cursor) vsegs.push({ type: 'gap', a: cursor, b: start });
    const media = mediaById.get(c.mediaId);
    const inFrame = c.in + (start - c.start);
    const prev = vsegs[vsegs.length - 1];
    if (
      prev &&
      prev.type === 'clip' &&
      prev.mediaId === c.mediaId &&
      prev.b === start &&
      prev.in + (prev.b - prev.a) === inFrame
    ) {
      prev.b = cEnd; // 자르기만 하고 그대로 둔 조각은 하나로 합친다
    } else {
      vsegs.push({ type: 'clip', a: start, b: cEnd, in: inFrame, mediaId: c.mediaId, path: media.path });
    }
    cursor = cEnd;
  }
  if (cursor < end) vsegs.push({ type: 'gap', a: cursor, b: end });

  const videoSegments = [];
  for (const s of vsegs) {
    const frames = toOut(s.b) - toOut(s.a);
    if (frames <= 0) continue;
    if (s.type === 'gap') videoSegments.push({ type: 'gap', frames });
    else {
      videoSegments.push({
        type: 'clip',
        frames,
        path: s.path,
        ss: Math.max(0, toSec(s.in) - SEEK_EPS),
      });
    }
  }
  const videoChunks = chunk(videoSegments, MAX_VIDEO_INPUTS).map((segments) => ({
    segments,
    frames: segments.reduce((n, s) => n + s.frames, 0),
  }));

  // ---- 오디오 ----
  const audioTrackDefs = tracks.filter((t) => t.kind === 'audio');
  const anySolo = audioTrackDefs.some((t) => t.solo);
  const audioTracks = [];
  for (const t of audioTrackDefs) {
    const audible = !t.muted && (!anySolo || t.solo);
    const volume = t.volume === undefined ? 1 : Number(t.volume);
    if (!audible || !(volume > 0)) continue;
    const source = (t.linked ? clips.filter((c) => c.track === 'V1') : clips.filter((c) => c.track === t.id))
      .filter((c) => mediaById.get(c.mediaId).hasAudio)
      .sort((a, b) => a.start - b.start);
    if (!source.length) continue;

    const segs = [];
    let pos = 0;
    for (const c of source) {
      const start = Math.max(c.start, pos);
      const cEnd = c.start + c.dur;
      if (cEnd <= start) continue;
      if (start > pos) segs.push({ type: 'silence', a: pos, b: start });
      const media = mediaById.get(c.mediaId);
      const inFrame = c.in + (start - c.start);
      const gain = c.gain === undefined ? 1 : Number(c.gain);
      const prev = segs[segs.length - 1];
      if (
        prev &&
        prev.type === 'clip' &&
        prev.mediaId === c.mediaId &&
        prev.gain === gain &&
        prev.b === start &&
        prev.in + (prev.b - prev.a) === inFrame
      ) {
        prev.b = cEnd;
      } else {
        segs.push({ type: 'clip', a: start, b: cEnd, in: inFrame, mediaId: c.mediaId, path: media.path, gain });
      }
      pos = cEnd;
    }
    if (pos < end) segs.push({ type: 'silence', a: pos, b: end });

    const segments = [];
    for (const s of segs) {
      const samples = toSamp(s.b) - toSamp(s.a);
      if (samples <= 0) continue;
      if (s.type === 'silence') segments.push({ type: 'silence', samples });
      else segments.push({ type: 'clip', samples, path: s.path, ss: toSec(s.in), gain: s.gain });
    }
    if (!segments.some((s) => s.type === 'clip')) continue;
    audioTracks.push({
      id: t.id,
      volume,
      batches: chunk(segments, MAX_AUDIO_INPUTS).map((b) => ({
        segments: b,
        samples: b.reduce((n, s) => n + s.samples, 0),
      })),
    });
  }

  return {
    width,
    height,
    fps: outFps,
    sampleRate: SAMPLE_RATE,
    totalFrames: toOut(end),
    totalSamples: toSamp(end),
    durationSec: toOut(end) * (outFps.den / outFps.num),
    videoChunks,
    audioTracks,
  };
}

/** 입력 파일(클립) 개수가 limit 를 넘지 않게 조각 목록을 묶는다. */
function chunk(segments, limit) {
  const out = [];
  let cur = [];
  let inputs = 0;
  for (const s of segments) {
    const isInput = s.type === 'clip';
    if (isInput && inputs >= limit) {
      out.push(cur);
      cur = [];
      inputs = 0;
    }
    cur.push(s);
    if (isInput) inputs++;
  }
  if (cur.length) out.push(cur);
  return out;
}

function fmt(n) {
  return Number(n).toFixed(6).replace(/\.?0+$/, '') || '0';
}

/** 비디오 묶음 하나에 대한 ffmpeg 입력 인자와 필터 그래프. */
function videoChunkCommand(chunkDef, plan) {
  const { width: W, height: H, fps } = plan;
  const rate = `${fps.num}/${fps.den}`;
  const frameDur = fps.den / fps.num;
  const inputs = [];
  const filters = [];
  const labels = [];
  let inputIndex = 0;
  chunkDef.segments.forEach((s, i) => {
    const label = `v${i}`;
    if (s.type === 'gap') {
      filters.push(
        `color=c=black:s=${W}x${H}:r=${rate},trim=end_frame=${s.frames},format=yuv420p,setsar=1[${label}]`
      );
    } else {
      const readFor = s.frames * frameDur + 1;
      inputs.push('-ss', fmt(s.ss), '-t', fmt(readFor), '-an', '-sn', '-dn', '-i', s.path);
      filters.push(
        `[${inputIndex}:v:0]scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,` +
          `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p,` +
          `fps=${rate}:start_time=0,tpad=stop=-1:stop_mode=clone,trim=end_frame=${s.frames},` +
          `setpts=PTS-STARTPTS[${label}]`
      );
      inputIndex++;
    }
    labels.push(`[${label}]`);
  });
  let outLabel = labels[0];
  if (labels.length > 1) {
    filters.push(`${labels.join('')}concat=n=${labels.length}:v=1:a=0[vout]`);
    outLabel = '[vout]';
  }
  return { inputs, filter: filters.join(';'), map: outLabel };
}

/** 오디오 묶음 하나에 대한 ffmpeg 입력 인자와 필터 그래프. */
function audioBatchCommand(batch, plan) {
  const SR = plan.sampleRate;
  const inputs = [];
  const filters = [];
  const labels = [];
  let inputIndex = 0;
  batch.segments.forEach((s, i) => {
    const label = `a${i}`;
    if (s.type === 'silence') {
      filters.push(
        `anullsrc=r=${SR}:cl=stereo,atrim=end_sample=${s.samples},` +
          `aformat=sample_fmts=fltp:channel_layouts=stereo[${label}]`
      );
    } else {
      const readFor = s.samples / SR + 1;
      inputs.push('-ss', fmt(s.ss), '-t', fmt(readFor), '-vn', '-sn', '-dn', '-i', s.path);
      filters.push(
        `[${inputIndex}:a:0]aresample=${SR}:async=1:first_pts=0,` +
          `aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${fmt(s.gain)},` +
          `apad=whole_len=${s.samples},atrim=end_sample=${s.samples},asetpts=N/SR/TB[${label}]`
      );
      inputIndex++;
    }
    labels.push(`[${label}]`);
  });
  let outLabel = labels[0];
  if (labels.length > 1) {
    filters.push(`${labels.join('')}concat=n=${labels.length}:v=0:a=1[aout]`);
    outLabel = '[aout]';
  }
  return { inputs, filter: filters.join(';'), map: outLabel };
}

const QUALITY = { high: 18, medium: 21, low: 26 };

/** 인코더별 화질 인자. 감지할 때와 실제 내보낼 때 같은 인자를 쓴다. */
function encoderArgs(encoder, quality) {
  const q = QUALITY[quality] || QUALITY.medium;
  switch (encoder) {
    case 'h264_nvenc':
      return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', String(q + 1), '-b:v', '0', '-profile:v', 'high', '-pix_fmt', 'yuv420p'];
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-preset', 'medium', '-global_quality', String(q + 2), '-profile:v', 'high', '-pix_fmt', 'nv12'];
    case 'h264_amf':
      return ['-c:v', 'h264_amf', '-quality', 'quality', '-rc', 'cqp', '-qp_i', String(q), '-qp_p', String(q + 2), '-qp_b', String(q + 4), '-profile:v', 'high', '-pix_fmt', 'yuv420p'];
    default: {
      const preset = quality === 'high' ? 'medium' : quality === 'low' ? 'veryfast' : 'fast';
      return ['-c:v', 'libx264', '-preset', preset, '-crf', String(q), '-profile:v', 'high', '-pix_fmt', 'yuv420p'];
    }
  }
}

module.exports = {
  SAMPLE_RATE,
  buildPlan,
  videoChunkCommand,
  audioBatchCommand,
  encoderArgs,
  even,
  fmt,
};
