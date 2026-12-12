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

/** 클립 재생 속도(배수). 없으면 1. (src/renderer/model.js 의 clipSpeed 와 같다) */
function speedOf(c) {
  return c.speed > 0 ? c.speed : 1;
}

/** 앞 조각 바로 뒤에 원본 위치까지 이어지는 같은 속도의 조각인지. (자르기만 한 경계) */
function continues(prev, mediaId, speed, start, inFrame) {
  return (
    prev &&
    prev.type === 'clip' &&
    prev.mediaId === mediaId &&
    prev.speed === speed &&
    prev.b === start &&
    Math.abs(prev.in + (prev.b - prev.a) * speed - inFrame) < 1e-6
  );
}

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
    const speed = speedOf(c);
    const inFrame = c.in + (start - c.start) * speed;
    const prev = vsegs[vsegs.length - 1];
    if (continues(prev, c.mediaId, speed, start, inFrame)) {
      prev.b = cEnd; // 자르기만 하고 그대로 둔 조각은 하나로 합친다
    } else {
      vsegs.push({ type: 'clip', a: start, b: cEnd, in: inFrame, mediaId: c.mediaId, path: media.path, speed });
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
        speed: s.speed,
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
      const speed = speedOf(c);
      const inFrame = c.in + (start - c.start) * speed;
      const gain = c.gain === undefined ? 1 : Number(c.gain);
      const prev = segs[segs.length - 1];
      if (continues(prev, c.mediaId, speed, start, inFrame) && prev.gain === gain) {
        prev.b = cEnd;
      } else {
        segs.push({ type: 'clip', a: start, b: cEnd, in: inFrame, mediaId: c.mediaId, path: media.path, gain, speed });
      }
      pos = cEnd;
    }
    if (pos < end) segs.push({ type: 'silence', a: pos, b: end });

    const segments = [];
    for (const s of segs) {
      const samples = toSamp(s.b) - toSamp(s.a);
      if (samples <= 0) continue;
      if (s.type === 'silence') segments.push({ type: 'silence', samples });
      else segments.push({ type: 'clip', samples, path: s.path, ss: toSec(s.in), gain: s.gain, speed: s.speed });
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
      const speed = s.speed || 1;
      // 속도를 바꾼 조각은 원본을 speed 배만큼 더(또는 덜) 읽고, 시간축을 1/speed 로 줄이거나 늘린다.
      const readFor = s.frames * frameDur * speed + 1;
      const retime = speed !== 1 ? `setpts=(PTS-STARTPTS)/${fmt(speed)},` : '';
      inputs.push('-ss', fmt(s.ss), '-t', fmt(readFor), '-an', '-sn', '-dn', '-i', s.path);
      filters.push(
        `[${inputIndex}:v:0]${retime}scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,` +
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

/**
 * 소리 속도를 바꾸는 필터(음높이는 그대로). atempo 한 번에 0.5~2배만 확실하므로 그 밖은 여러 번 잇는다.
 * 속도가 1 이면 빈 문자열, 아니면 끝에 쉼표가 붙은 필터 목록.
 */
function atempoChain(speed) {
  const parts = [];
  let s = speed;
  while (s > 2 + 1e-9) {
    parts.push('atempo=2');
    s /= 2;
  }
  while (s < 0.5 - 1e-9) {
    parts.push('atempo=0.5');
    s /= 0.5;
  }
  if (Math.abs(s - 1) > 1e-9) parts.push(`atempo=${fmt(s)}`);
  return parts.map((p) => `${p},`).join('');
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
      const speed = s.speed || 1;
      const readFor = (s.samples / SR) * speed + 1;
      inputs.push('-ss', fmt(s.ss), '-t', fmt(readFor), '-vn', '-sn', '-dn', '-i', s.path);
      filters.push(
        `[${inputIndex}:a:0]aresample=${SR}:async=1:first_pts=0,` +
          `aformat=sample_fmts=fltp:channel_layouts=stereo,${atempoChain(speed)}volume=${fmt(s.gain)},` +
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

// 화질 설정별 기준 품질 값(x264 CRF 기준, 낮을수록 좋고 파일이 큼).
//   source: 원본과 비슷한 용량(기본) · small: 작게 · high: 최고 화질(용량 상한 없음)
//   medium · low 는 예전 설정과 인코더 감지용으로 남겨 둔다.
const QUALITY = { high: 18, medium: 21, low: 26, source: 21, small: 24 };

// 용량 상한: 원본 영상 비트레이트에 곱하는 값. 여기에 없는 설정은 상한 없이 화질만 맞춘다.
// 화질만 맞추면 원본이 낮은 비트레이트로 압축된 영상(휴대폰 · 녹화 영상 등)일 때
// 결과가 원본보다 몇 배 커진다. 0.9 이면 GPU · CPU 인코더 모두 원본보다 조금 작게 나온다.
const CAP_RATIO = { source: 0.9, small: 0.55 };
// 원본 자체가 이보다 낮으면 그 정도 화질이었던 것이라, 상한도 아주 낮게까지 따라간다.
const MIN_CAP_KBPS = 100;

// 소리(AAC) 비트레이트 범위(kbps). 원본 소리 비트레이트에 맞추되 이 범위 안으로.
const AUDIO_RANGE = { source: [96, 192], small: [64, 128] };

/**
 * 내보낼 소리 비트레이트. 최고 화질은 256k, 용량을 원본에 맞추는 설정은 원본 소리 중 가장 높은 값 근처.
 * @param {number[]} sourceRates 쓰인 원본들의 소리 비트레이트(bps, 모르면 0)
 * @returns {string} 예: '128k'
 */
function audioBitrate(quality, sourceRates) {
  if (quality === 'high') return '256k';
  const range = AUDIO_RANGE[quality];
  if (!range) return '192k';
  const known = (sourceRates || []).filter((r) => r > 0);
  const want = known.length ? Math.max(...known) / 1000 : range[1];
  return `${Math.round(Math.min(range[1], Math.max(range[0], want)))}k`;
}
const MAX_UPSCALE = 1.5;

/** 이 화질 설정이 원본 기준 용량 상한을 쓰는지. */
function usesBitrateCap(quality) {
  return !!CAP_RATIO[quality];
}

/**
 * ffmpeg.probe 결과에서 용량 상한 계산에 쓸 원본 영상 정보를 고른다. 영상이 없으면 null.
 * @returns {{bitRate:number, width:number, height:number, fps:number}|null} bitRate 는 bps, 모르면 0
 */
function sourceVideoInfo(info) {
  const v = info && info.video;
  if (!v) return null;
  let bitRate = Number(v.bitRate) || 0;
  if (!bitRate) {
    // mkv · webm 처럼 영상 스트림 비트레이트가 없으면 파일 전체 비트레이트에서 오디오 몫을 뺀다.
    const total = Number(info.bitRate) || (info.size > 0 && info.duration > 0 ? (info.size * 8) / info.duration : 0);
    const audio = info.audio ? Number(info.audio.bitRate) || 128000 : 0;
    bitRate = Math.max(0, total - audio);
  }
  const fps = v.fps && v.fps.num ? v.fps.num / v.fps.den : 0;
  return { bitRate, width: Number(v.width) || 0, height: Number(v.height) || 0, fps };
}

/**
 * 비디오 묶음 하나의 비트레이트 상한(kbps). 0 이면 상한 없음.
 * 묶음에 원본이 여럿이면 그중 가장 높은 값을 쓴다. 비트레이트를 모르는 원본은 건너뛴다.
 * @param {Map<string, {bitRate:number, width:number, height:number, fps:number}>} sources 원본 경로 → sourceVideoInfo
 */
function bitrateCap(chunkDef, plan, sources, quality) {
  const ratio = CAP_RATIO[quality];
  if (!ratio || !sources) return 0;
  const outRate = plan.width * plan.height * (plan.fps.num / plan.fps.den);
  let cap = 0;
  for (const s of chunkDef.segments) {
    if (s.type !== 'clip') continue;
    const src = sources.get(s.path);
    if (!src || !(src.bitRate > 0)) continue;
    const srcRate = src.width > 0 && src.height > 0 && src.fps > 0 ? src.width * src.height * src.fps : outRate;
    // 해상도 · fps 가 바뀌면 필요한 비트레이트도 바뀐다(그대로 비례하지는 않아서 조금 완만하게).
    const scale = Math.min(MAX_UPSCALE, Math.pow(outRate / srcRate, 0.75));
    cap = Math.max(cap, src.bitRate * ratio * scale);
  }
  return cap > 0 ? Math.max(MIN_CAP_KBPS, Math.round(cap / 1000)) : 0;
}

/**
 * 인코더별 화질 인자. 감지할 때와 실제 내보낼 때 같은 인자를 쓴다.
 * @param {number} [capKbps] 비트레이트 상한(kbps). 0 이면 상한 없이 화질만 맞춘다.
 */
function encoderArgs(encoder, quality, capKbps = 0) {
  const q = QUALITY[quality] || QUALITY.medium;
  const cap = capKbps > 0 ? Math.round(capKbps) : 0;
  // 버퍼를 상한과 같게(1초 분량) 두어야 짧은 영상에서도 앞부분이 상한을 크게 넘지 않는다.
  const limit = cap ? ['-maxrate', `${cap}k`, '-bufsize', `${cap}k`] : [];
  const avg = `${Math.round(cap * 0.8)}k`;
  switch (encoder) {
    case 'h264_nvenc':
      // 목표 화질(-cq)을 맞추되 순간 비트레이트가 상한을 넘지 않게 한다.
      return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', String(q + 1), '-b:v', '0', ...limit, '-profile:v', 'high', '-pix_fmt', 'yuv420p'];
    case 'h264_qsv':
      return cap
        ? ['-c:v', 'h264_qsv', '-preset', 'medium', '-b:v', avg, ...limit, '-profile:v', 'high', '-pix_fmt', 'nv12']
        : ['-c:v', 'h264_qsv', '-preset', 'medium', '-global_quality', String(q + 2), '-profile:v', 'high', '-pix_fmt', 'nv12'];
    case 'h264_amf':
      return cap
        ? ['-c:v', 'h264_amf', '-quality', 'quality', '-rc', 'vbr_peak', '-b:v', avg, ...limit, '-profile:v', 'high', '-pix_fmt', 'yuv420p']
        : ['-c:v', 'h264_amf', '-quality', 'quality', '-rc', 'cqp', '-qp_i', String(q), '-qp_p', String(q + 2), '-qp_b', String(q + 4), '-profile:v', 'high', '-pix_fmt', 'yuv420p'];
    default: {
      const preset = quality === 'high' ? 'medium' : quality === 'low' ? 'veryfast' : 'fast';
      return ['-c:v', 'libx264', '-preset', preset, '-crf', String(q), ...limit, '-profile:v', 'high', '-pix_fmt', 'yuv420p'];
    }
  }
}

module.exports = {
  SAMPLE_RATE,
  buildPlan,
  videoChunkCommand,
  audioBatchCommand,
  encoderArgs,
  sourceVideoInfo,
  bitrateCap,
  usesBitrateCap,
  audioBitrate,
  atempoChain,
  even,
  fmt,
};
