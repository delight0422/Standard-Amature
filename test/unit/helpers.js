'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const ff = require('../../src/main/ffmpeg');

const FFMPEG = ff.resolveBinary('ffmpeg');
const TMP = path.join(__dirname, '..', '.tmp');

function tmpDir(name) {
  const dir = path.join(TMP, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function ffmpeg(args) {
  const res = await ff.run(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', ...args]);
  if (res.code !== 0) throw new Error(`ffmpeg 실패: ${res.stderr}`);
  return res;
}

// 프레임 번호 N 을 밝기로 새긴 영상: 밝기 = 36 + (N mod 50) * 4
// 내보낸 결과의 각 프레임 밝기를 읽으면 원본의 몇 번째 프레임인지 알 수 있다.
const CODE_BASE = 36;
const CODE_STEP = 4;
const CODE_MOD = 50;

async function makeCodedVideo(file, { fps = '30', frames = 300, size = '160x120', tone = 440, audio = true } = {}) {
  const dur = frames / eval(fps.replace('/', '/'));
  const args = [
    '-f', 'lavfi',
    '-i', `color=c=black:s=${size}:r=${fps},format=yuv420p,geq=lum='${CODE_BASE}+mod(N,${CODE_MOD})*${CODE_STEP}':cb=128:cr=128`,
  ];
  if (audio) args.push('-f', 'lavfi', '-i', `sine=frequency=${tone}:sample_rate=48000`);
  args.push('-frames:v', String(frames), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '12', '-g', '30', '-pix_fmt', 'yuv420p');
  if (audio) args.push('-c:a', 'aac', '-b:a', '128k', '-t', dur.toFixed(6));
  args.push(file);
  await ffmpeg(args);
}

async function makeTone(file, { seconds = 10, tone = 220 } = {}) {
  await ffmpeg(['-f', 'lavfi', '-i', `sine=frequency=${tone}:sample_rate=44100`, '-t', String(seconds), '-c:a', 'libmp3lame', '-b:a', '128k', file]);
}

/** 내보낸 영상의 프레임별 평균 밝기를 읽는다. */
async function readLuma(file, width, height) {
  const chunks = [];
  const res = await ff.run(
    FFMPEG,
    ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file, '-map', '0:v:0', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'],
    { onData: (d) => chunks.push(d) }
  );
  if (res.code !== 0) throw new Error(res.stderr);
  const buf = Buffer.concat(chunks);
  const frameSize = (width * height * 3) / 2;
  const count = Math.floor(buf.length / frameSize);
  const out = [];
  for (let i = 0; i < count; i++) {
    const off = i * frameSize;
    // 가운데 영역만 평균 (가장자리 패딩 영향 제외)
    let sum = 0;
    let n = 0;
    for (let y = Math.floor(height * 0.4); y < Math.floor(height * 0.6); y++) {
      for (let x = Math.floor(width * 0.4); x < Math.floor(width * 0.6); x++) {
        sum += buf[off + y * width + x];
        n++;
      }
    }
    out.push(sum / n);
  }
  return out;
}

/** 밝기 → 원본 프레임 번호(mod 50). 검은 화면이면 -1. */
function decodeLuma(luma) {
  if (luma < CODE_BASE - 10) return -1;
  return Math.round((luma - CODE_BASE) / CODE_STEP) % CODE_MOD;
}

/** 출력 오디오를 모노 PCM 으로 읽어 창(window)별 RMS 를 돌려준다. */
async function readRms(file, windowSec = 0.05) {
  const chunks = [];
  const res = await ff.run(
    FFMPEG,
    ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'],
    { onData: (d) => chunks.push(d) }
  );
  if (res.code !== 0) throw new Error(res.stderr);
  const buf = Buffer.concat(chunks);
  const samples = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
  const win = Math.round(8000 * windowSec);
  const out = [];
  for (let i = 0; i + win <= samples.length; i += win) {
    let s = 0;
    for (let j = 0; j < win; j++) s += (samples[i + j] / 32768) ** 2;
    out.push(Math.sqrt(s / win));
  }
  return out;
}

function baseProject(fps, media, clips, tracks) {
  return {
    version: 1,
    settings: { width: 160, height: 120, fps },
    media,
    tracks: tracks || [
      { id: 'V1', kind: 'video' },
      { id: 'A1', kind: 'audio', linked: true, muted: false, solo: false, volume: 1 },
      { id: 'A2', kind: 'audio', muted: false, solo: false, volume: 1 },
      { id: 'A3', kind: 'audio', muted: false, solo: false, volume: 1 },
    ],
    clips,
  };
}

module.exports = { FFMPEG, tmpDir, ffmpeg, makeCodedVideo, makeTone, readLuma, decodeLuma, readRms, baseProject, os };
