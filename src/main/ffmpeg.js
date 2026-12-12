'use strict';
// ffmpeg / ffprobe 실행 파일 찾기, 실행, 미디어 정보 읽기.
// Electron 에 의존하지 않아서 node 테스트에서도 그대로 쓴다.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const EXE = process.platform === 'win32' ? '.exe' : '';
const cache = {};

function resolveBinary(name) {
  if (cache[name]) return cache[name];
  const file = name + EXE;
  const candidates = [];
  if (process.env.SA_FFMPEG_DIR) candidates.push(path.join(process.env.SA_FFMPEG_DIR, file));
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'bin', file));
  candidates.push(path.join(__dirname, '..', '..', 'vendor', 'bin', file));
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return (cache[name] = c);
    } catch {
      /* 다음 후보 */
    }
  }
  return (cache[name] = name); // PATH 에서 찾는다
}

/**
 * 프로세스를 실행하고 끝날 때까지 기다린다.
 * @param {string} bin
 * @param {string[]} args
 * @param {{onStdout?:(s:string)=>void, onStderr?:(s:string)=>void, signal?:AbortSignal, collect?:boolean, binary?:boolean, onData?:(b:Buffer)=>void}} [opts]
 * @returns {Promise<{code:number, stdout:string, stderr:string}>}
 */
function run(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    if (opts.signal && opts.signal.aborted) {
      reject(abortError());
      return;
    }
    let child;
    try {
      child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = '';
    let stderr = '';
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      try {
        child.kill();
      } catch {
        /* 이미 종료됨 */
      }
    };
    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (d) => {
      if (opts.onData) {
        opts.onData(d);
        return;
      }
      const s = d.toString('utf8');
      if (opts.collect !== false) stdout += s;
      if (opts.onStdout) opts.onStdout(s);
    });
    child.stderr.on('data', (d) => {
      const s = d.toString('utf8');
      stderr += s;
      if (stderr.length > 64 * 1024) stderr = stderr.slice(-48 * 1024);
      if (opts.onStderr) opts.onStderr(s);
    });
    child.on('error', (err) => {
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      if (err.code === 'ENOENT') {
        reject(new Error(`${path.basename(bin)} 실행 파일을 찾을 수 없습니다.`));
      } else {
        reject(err);
      }
    });
    child.on('close', (code) => {
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      if (aborted) reject(abortError());
      else resolve({ code: code == null ? -1 : code, stdout, stderr });
    });
  });
}

function abortError() {
  const e = new Error('취소되었습니다.');
  e.name = 'AbortError';
  return e;
}

function isAbort(err) {
  return !!err && err.name === 'AbortError';
}

/** stderr 끝부분에서 사람이 읽을 만한 줄만 뽑는다. */
function tailLines(text, n = 12) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .slice(-n)
    .join('\n');
}

const STANDARD_RATES = [
  [24000, 1001],
  [24, 1],
  [25, 1],
  [30000, 1001],
  [30, 1],
  [48, 1],
  [50, 1],
  [60000, 1001],
  [60, 1],
  [100, 1],
  [120000, 1001],
  [120, 1],
];

function parseRatio(text) {
  if (!text) return 0;
  const [a, b] = String(text).split('/').map(Number);
  if (!a || Number.isNaN(a)) return 0;
  if (b === undefined) return a;
  if (!b) return 0;
  return a / b;
}

/** 실수 fps 를 흔히 쓰는 유리수 프레임레이트로 맞춘다. */
function normalizeFps(value) {
  if (!value || !Number.isFinite(value) || value <= 0) return { num: 30, den: 1 };
  // 가장 가까운 표준 프레임레이트를 고른다(30 과 29.97 처럼 가까운 값을 헷갈리지 않게).
  let best = null;
  let bestDiff = Infinity;
  for (const [num, den] of STANDARD_RATES) {
    const diff = Math.abs(value - num / den) / (num / den);
    if (diff < bestDiff) {
      best = { num, den };
      bestDiff = diff;
    }
  }
  if (best && bestDiff < 0.006) return best;
  const clamped = Math.min(240, Math.max(1, value));
  return { num: Math.round(clamped * 1000), den: 1000 };
}

function streamRotation(stream) {
  let rot = 0;
  if (stream.tags && stream.tags.rotate !== undefined) rot = Number(stream.tags.rotate) || 0;
  for (const sd of stream.side_data_list || []) {
    if (sd.rotation !== undefined) rot = Number(sd.rotation) || 0;
  }
  rot = ((Math.round(rot) % 360) + 360) % 360;
  return rot;
}

/**
 * ffprobe 로 미디어 정보를 읽는다.
 * @param {string} filePath
 */
async function probe(filePath) {
  const res = await run(resolveBinary('ffprobe'), [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);
  if (res.code !== 0) {
    throw new Error(tailLines(res.stderr, 3) || '파일을 읽을 수 없습니다.');
  }
  let data;
  try {
    data = JSON.parse(res.stdout);
  } catch {
    throw new Error('미디어 정보를 해석할 수 없습니다.');
  }
  const streams = data.streams || [];
  const format = data.format || {};
  const v = streams.find(
    (s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic)
  );
  const a = streams.find((s) => s.codec_type === 'audio');

  let duration = Number(format.duration) || 0;
  for (const s of [v, a]) {
    if (!duration && s && Number(s.duration)) duration = Number(s.duration);
  }

  const info = {
    formatName: format.format_name || '',
    duration,
    size: Number(format.size) || 0,
    bitRate: Number(format.bit_rate) || 0,
    video: null,
    audio: null,
  };
  if (v) {
    const rotation = streamRotation(v);
    const swap = rotation === 90 || rotation === 270;
    const fpsValue = parseRatio(v.avg_frame_rate) || parseRatio(v.r_frame_rate);
    info.video = {
      codec: v.codec_name || '',
      profile: v.profile || '',
      width: swap ? v.height : v.width,
      height: swap ? v.width : v.height,
      rotation,
      pixFmt: v.pix_fmt || '',
      fps: normalizeFps(fpsValue),
      colorTransfer: v.color_transfer || '',
      frames: Number(v.nb_frames) || 0,
      bitRate: Number(v.bit_rate) || 0,
    };
  }
  if (a) {
    info.audio = {
      codec: a.codec_name || '',
      channels: Number(a.channels) || 0,
      sampleRate: Number(a.sample_rate) || 0,
      bitRate: Number(a.bit_rate) || 0,
    };
  }
  return info;
}

/** `-progress pipe:1` 출력을 key=value 로 읽어 콜백을 부른다. */
function progressParser(onProgress) {
  let buf = '';
  let cur = {};
  return (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice(0, eq);
      const val = line.slice(eq + 1);
      cur[key] = val;
      if (key === 'progress') {
        const us = Number(cur.out_time_us || cur.out_time_ms || 0);
        onProgress({
          frame: Number(cur.frame) || 0,
          fps: Number(cur.fps) || 0,
          seconds: Number.isFinite(us) ? us / 1e6 : 0,
          done: val === 'end',
        });
        cur = {};
      }
    }
  };
}

module.exports = {
  resolveBinary,
  run,
  probe,
  normalizeFps,
  parseRatio,
  progressParser,
  tailLines,
  isAbort,
  abortError,
};
