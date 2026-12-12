'use strict';
// 내보내기 실행기: 오디오 트랙 렌더 → 비디오 묶음 인코딩 → 이어 붙이고 합치기.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const ff = require('./ffmpeg');
const { renameRetry, removeTree } = require('./fsutil');
const {
  buildPlan,
  videoChunkCommand,
  audioBatchCommand,
  encoderArgs,
  sourceVideoInfo,
  bitrateCap,
  usesBitrateCap,
  audioBitrate,
} = require('./exportPlan');

const HW_ENCODERS = [
  { id: 'h264_nvenc', label: 'GPU (NVIDIA NVENC)' },
  { id: 'h264_qsv', label: 'GPU (Intel Quick Sync)' },
  { id: 'h264_amf', label: 'GPU (AMD AMF)' },
];
const SOFTWARE = { id: 'libx264', label: 'CPU (x264)' };

let encoderCache = null;

/** 이 컴퓨터에서 실제로 동작하는 인코더 목록. 짧은 시험 인코딩으로 확인한다. */
async function detectEncoders(ffmpegPath = ff.resolveBinary('ffmpeg')) {
  if (encoderCache) return encoderCache;
  const found = [];
  for (const enc of HW_ENCODERS) {
    try {
      const res = await ff.run(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=30',
        '-frames:v', '8',
        ...encoderArgs(enc.id, 'medium'),
        '-f', 'null', '-',
      ]);
      if (res.code === 0) found.push(enc);
    } catch {
      /* 사용할 수 없는 인코더 */
    }
  }
  found.push(SOFTWARE);
  encoderCache = found;
  return found;
}

function concatList(entries) {
  const lines = ['ffconcat version 1.0'];
  for (const e of entries) {
    lines.push(`file '${e.file}'`);
    if (e.duration !== undefined) lines.push(`duration ${e.duration.toFixed(6)}`);
  }
  return lines.join('\n') + '\n';
}

/**
 * @param {{project:object, options:{outPath:string,width?:number,height?:number,fps?:{num:number,den:number},quality?:string,encoder?:string},
 *          ffmpegPath?:string, onProgress?:(p:object)=>void, signal?:AbortSignal}} params
 */
async function runExport(params) {
  const { project, options } = params;
  const ffmpegPath = params.ffmpegPath || ff.resolveBinary('ffmpeg');
  const onProgress = params.onProgress || (() => {});
  const signal = params.signal;
  const started = Date.now();
  const log = [];

  if (!options || !options.outPath) throw new Error('저장할 파일 위치가 없습니다.');
  const plan = buildPlan(project, options);

  // 원본 파일이 모두 있는지 먼저 확인한다.
  const paths = new Set();
  for (const c of plan.videoChunks) for (const s of c.segments) if (s.path) paths.add(s.path);
  for (const t of plan.audioTracks) for (const b of t.batches) for (const s of b.segments) if (s.path) paths.add(s.path);
  for (const p of paths) {
    if (!fs.existsSync(p)) throw new Error(`원본 파일을 찾을 수 없습니다:\n${p}`);
  }

  const outPath = options.outPath;
  const outDir = path.dirname(outPath);
  const tmpDir = path.join(outDir, `.sa-export-${crypto.randomBytes(4).toString('hex')}`);
  await fsp.mkdir(tmpDir, { recursive: true });

  const quality = options.quality || 'medium';
  let encoder = options.encoder || 'libx264';
  let fallbackUsed = false;

  // 진행률 배분: 오디오 6% · 비디오 90% · 합치기 4%
  const AUDIO_SHARE = plan.audioTracks.length ? 6 : 0;
  const MUX_SHARE = 4;
  const VIDEO_SHARE = 100 - AUDIO_SHARE - MUX_SHARE;
  let lastEmit = 0;
  const emit = (phase, percent, extra = {}) => {
    const now = Date.now();
    if (now - lastEmit < 120 && percent < 100) return;
    lastEmit = now;
    onProgress({ phase, percent: Math.max(0, Math.min(100, percent)), ...extra });
  };

  const exec = async (label, args, onProg) => {
    log.push(`# ${label}`);
    let stderrTail = '';
    const res = await ff.run(ffmpegPath, args, {
      signal,
      collect: false,
      onStdout: onProg ? ff.progressParser(onProg) : undefined,
      onStderr: (s) => {
        stderrTail = (stderrTail + s).slice(-8000);
      },
    });
    if (res.code !== 0) {
      const tail = ff.tailLines(res.stderr || stderrTail, 14);
      log.push(tail);
      const err = new Error(`${label} 단계에서 실패했습니다.`);
      err.detail = tail;
      throw err;
    }
  };

  try {
    // ---- 0. 용량을 원본에 맞추는 설정이면 원본의 비트레이트를 읽어 둔다 ----
    // 못 읽은 원본은 상한 없이 간다. 영상 상한은 내보내기 전체에서 하나로 정한다
    // (묶음마다 다르면 이어 붙인 파일 안에서 H.264 설정(level)이 묶음끼리 달라진다).
    let cap = 0;
    let audioRate = audioBitrate(quality, []);
    if (usesBitrateCap(quality)) {
      const infos = new Map();
      for (const p of paths) {
        if (signal && signal.aborted) throw ff.abortError();
        try {
          infos.set(p, await ff.probe(p));
        } catch {
          log.push(`! 원본 정보를 읽지 못함(용량 상한 없이 진행): ${p}`);
        }
      }
      const sources = new Map();
      for (const [p, info] of infos) {
        const v = sourceVideoInfo(info);
        if (v) sources.set(p, v);
      }
      cap = Math.max(0, ...plan.videoChunks.map((c) => bitrateCap(c, plan, sources, quality)));
      if (cap) log.push(`# 비디오 용량 상한 ${cap} kbps`);
      const audioPaths = new Set();
      for (const t of plan.audioTracks) for (const b of t.batches) for (const s of b.segments) if (s.path) audioPaths.add(s.path);
      audioRate = audioBitrate(
        quality,
        [...audioPaths].map((p) => (infos.get(p) && infos.get(p).audio ? infos.get(p).audio.bitRate : 0))
      );
    }

    // ---- 1. 오디오 트랙을 각각 하나의 긴 WAV 로 ----
    const totalAudioSamples = plan.audioTracks.reduce((n, t) => n + plan.totalSamples, 0) || 1;
    let audioDone = 0;
    const audioLists = [];
    for (const track of plan.audioTracks) {
      const entries = [];
      for (let i = 0; i < track.batches.length; i++) {
        const batch = track.batches[i];
        const file = `a_${track.id}_${String(i).padStart(4, '0')}.wav`;
        const cmd = audioBatchCommand(batch, plan);
        const base = audioDone;
        await exec(
          `오디오 ${track.id} (${i + 1}/${track.batches.length})`,
          [
            '-y', '-hide_banner', '-nostdin', '-loglevel', 'error',
            ...cmd.inputs,
            '-filter_complex', cmd.filter,
            '-map', cmd.map,
            '-c:a', 'pcm_f32le', '-ar', String(plan.sampleRate), '-ac', '2',
            '-rf64', 'auto',
            '-progress', 'pipe:1', '-nostats',
            path.join(tmpDir, file),
          ],
          (p) => {
            const done = base + Math.min(batch.samples, p.seconds * plan.sampleRate);
            emit('audio', (done / totalAudioSamples) * AUDIO_SHARE);
          }
        );
        audioDone += batch.samples;
        entries.push({ file, duration: batch.samples / plan.sampleRate });
      }
      const listFile = path.join(tmpDir, `a_${track.id}.txt`);
      await fsp.writeFile(listFile, concatList(entries), 'utf8');
      audioLists.push({ listFile, volume: track.volume });
    }

    // ---- 2. 비디오 묶음 인코딩 ----
    const renderVideo = async (enc) => {
      const entries = [];
      let framesDone = 0;
      const videoStart = Date.now();
      const rate = `${plan.fps.num}/${plan.fps.den}`;
      const gop = String(Math.max(12, Math.round((plan.fps.num / plan.fps.den) * 2)));
      for (let i = 0; i < plan.videoChunks.length; i++) {
        const chunkDef = plan.videoChunks[i];
        const file = `v_${String(i).padStart(4, '0')}.mp4`;
        const cmd = videoChunkCommand(chunkDef, plan);
        const base = framesDone;
        await exec(
          `비디오 (${i + 1}/${plan.videoChunks.length})`,
          [
            '-y', '-hide_banner', '-nostdin', '-loglevel', 'error',
            ...cmd.inputs,
            '-filter_complex', cmd.filter,
            '-map', cmd.map,
            ...encoderArgs(enc, quality, cap),
            '-g', gop,
            '-fps_mode', 'cfr', '-r', rate,
            '-an',
            '-progress', 'pipe:1', '-nostats',
            path.join(tmpDir, file),
          ],
          (p) => {
            const done = base + Math.min(chunkDef.frames, p.frame);
            const elapsed = (Date.now() - videoStart) / 1000;
            const speed = elapsed > 1 ? done / elapsed : 0;
            const eta = speed > 0 ? (plan.totalFrames - done) / speed : null;
            emit('video', AUDIO_SHARE + (done / plan.totalFrames) * VIDEO_SHARE, {
              etaSec: eta,
              fps: speed,
            });
          }
        );
        framesDone += chunkDef.frames;
        entries.push({ file, duration: (chunkDef.frames * plan.fps.den) / plan.fps.num });
      }
      return entries;
    };

    let videoEntries;
    try {
      videoEntries = await renderVideo(encoder);
    } catch (err) {
      if (ff.isAbort(err) || encoder === 'libx264') throw err;
      // GPU 인코더가 실패하면 CPU 인코더로 처음부터 다시 한다.
      log.push(`! ${encoder} 실패 → libx264 로 다시 시도`);
      fallbackUsed = true;
      encoder = 'libx264';
      videoEntries = await renderVideo(encoder);
    }
    const videoList = path.join(tmpDir, 'video.txt');
    await fsp.writeFile(videoList, concatList(videoEntries), 'utf8');

    // ---- 3. 이어 붙이고 오디오를 섞어서 최종 파일로 ----
    const muxArgs = ['-y', '-hide_banner', '-nostdin', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', videoList];
    for (const a of audioLists) muxArgs.push('-f', 'concat', '-safe', '0', '-i', a.listFile);
    if (audioLists.length) {
      const parts = audioLists.map((a, i) => `[${i + 1}:a:0]volume=${Number(a.volume).toFixed(4)}[m${i}]`);
      if (audioLists.length === 1) {
        parts[0] = parts[0].replace('[m0]', '[aout]');
      } else {
        parts.push(
          `${audioLists.map((_, i) => `[m${i}]`).join('')}amix=inputs=${audioLists.length}:normalize=0:dropout_transition=0[aout]`
        );
      }
      muxArgs.push('-filter_complex', parts.join(';'), '-map', '0:v:0', '-map', '[aout]');
      muxArgs.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', audioRate, '-ar', String(plan.sampleRate), '-ac', '2');
    } else {
      muxArgs.push('-map', '0:v:0', '-c:v', 'copy', '-an');
    }
    const partial = path.join(tmpDir, 'output.mp4');
    muxArgs.push('-t', plan.durationSec.toFixed(6), '-progress', 'pipe:1', '-nostats', partial);
    await exec('합치기', muxArgs, (p) => {
      const ratio = plan.durationSec > 0 ? Math.min(1, p.seconds / plan.durationSec) : 1;
      emit('mux', AUDIO_SHARE + VIDEO_SHARE + ratio * MUX_SHARE);
    });

    await removeTree(outPath);
    await renameRetry(partial, outPath);
    lastEmit = 0;
    emit('done', 100);
    return {
      outPath,
      frames: plan.totalFrames,
      durationSec: plan.durationSec,
      elapsedMs: Date.now() - started,
      encoder,
      fallbackUsed,
      log: log.join('\n'),
    };
  } catch (err) {
    err.log = log.join('\n');
    throw err;
  } finally {
    await removeTree(tmpDir).catch(() => {});
  }
}

module.exports = { runExport, detectEncoders, HW_ENCODERS, SOFTWARE };
