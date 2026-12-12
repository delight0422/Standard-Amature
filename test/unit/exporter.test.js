'use strict';
// 실제 ffmpeg 로 내보내서 프레임 단위로 결과를 확인하는 통합 테스트.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ff = require('../../src/main/ffmpeg');
const { runExport } = require('../../src/main/exporter');
const h = require('./helpers');

const W = 160;
const H = 120;

test('컷편집 결과가 프레임 단위로 정확하다', async () => {
  const dir = h.tmpDir('export-basic');
  const a = path.join(dir, '원본 영상 a.mp4');
  const music = path.join(dir, "음악 it's.mp3");
  await h.makeCodedVideo(a, { fps: '30', frames: 300, tone: 440 });
  await h.makeTone(music, { seconds: 10, tone: 220 });

  const media = [
    { id: 'm1', path: a, hasVideo: true, hasAudio: true },
    { id: 'm2', path: music, hasVideo: false, hasAudio: true },
  ];
  const project = h.baseProject({ num: 30, den: 1 }, media, [
    { id: 'c1', mediaId: 'm1', track: 'V1', start: 0, in: 30, dur: 20, gain: 1 },
    { id: 'c2', mediaId: 'm1', track: 'V1', start: 30, in: 100, dur: 15, gain: 1 },
    { id: 'c3', mediaId: 'm1', track: 'V1', start: 45, in: 7, dur: 30, gain: 1 },
  ]);
  const out = path.join(dir, '결과 out.mp4');
  const progress = [];
  const res = await runExport({
    project,
    options: { outPath: out, quality: 'high', encoder: 'libx264' },
    onProgress: (p) => progress.push(p),
  });
  assert.equal(res.frames, 75);
  assert.ok(progress.length > 0);
  assert.equal(progress[progress.length - 1].percent, 100);

  const luma = await h.readLuma(out, W, H);
  assert.equal(luma.length, 75);
  const got = luma.map(h.decodeLuma);
  const want = [];
  for (let i = 0; i < 20; i++) want.push((30 + i) % 50);
  for (let i = 0; i < 10; i++) want.push(-1);
  for (let i = 0; i < 15; i++) want.push((100 + i) % 50);
  for (let i = 0; i < 30; i++) want.push((7 + i) % 50);
  assert.deepEqual(got, want);

  // 오디오: 20~30프레임(0.667~1.0초) 구간은 무음, 나머지는 소리가 있다.
  const rms = await h.readRms(out, 0.05);
  assert.ok(rms[5] > 0.05, '첫 클립에 소리가 있어야 함');
  assert.ok(rms[16] < 0.01, `간격은 무음이어야 함 (${rms[16]})`);
  assert.ok(rms[17] < 0.01, `간격은 무음이어야 함 (${rms[17]})`);
  assert.ok(rms[25] > 0.05, '둘째 클립에 소리가 있어야 함');

  const info = await ff.probe(out);
  assert.equal(info.video.width, W);
  assert.ok(Math.abs(info.duration - 2.5) < 0.06, `길이 ${info.duration}`);
});

test('원본 음소거 + 다른 오디오 입히기', async () => {
  const dir = h.tmpDir('export-audio');
  const a = path.join(dir, 'a.mp4');
  const music = path.join(dir, 'music.mp3');
  await h.makeCodedVideo(a, { fps: '30', frames: 120, tone: 1000 });
  await h.makeTone(music, { seconds: 6, tone: 220 });
  const media = [
    { id: 'm1', path: a, hasVideo: true, hasAudio: true },
    { id: 'm2', path: music, hasVideo: false, hasAudio: true },
  ];
  const project = h.baseProject({ num: 30, den: 1 }, media, [
    { id: 'c1', mediaId: 'm1', track: 'V1', start: 0, in: 0, dur: 90, gain: 1 },
    { id: 'c2', mediaId: 'm2', track: 'A2', start: 30, in: 0, dur: 30, gain: 1 },
  ]);
  project.tracks[1].muted = true; // A1(원본 소리) 음소거
  const out = path.join(dir, 'out.mp4');
  await runExport({ project, options: { outPath: out, quality: 'low', encoder: 'libx264' } });
  const rms = await h.readRms(out, 0.1);
  // 0~1초: 무음(원본 음소거), 1~2초: 음악, 2~3초: 무음
  assert.ok(rms[4] < 0.01, `원본 소리가 꺼져 있어야 함 (${rms[4]})`);
  assert.ok(rms[14] > 0.05, '음악이 들려야 함');
  assert.ok(rms[24] < 0.01, `음악이 끝난 뒤는 무음 (${rms[24]})`);
  const info = await ff.probe(out);
  assert.equal(info.audio.codec, 'aac');
  assert.ok(Math.abs(info.duration - 3.0) < 0.06);
});

test('조각이 많은 29.97fps 타임라인도 프레임이 밀리지 않는다', async () => {
  const dir = h.tmpDir('export-many');
  const a = path.join(dir, 'a.mp4');
  const b = path.join(dir, 'b.mp4');
  await h.makeCodedVideo(a, { fps: '30000/1001', frames: 900, tone: 440 });
  await h.makeCodedVideo(b, { fps: '30000/1001', frames: 600, tone: 880, size: '320x180' });
  const media = [
    { id: 'm1', path: a, hasVideo: true, hasAudio: true },
    { id: 'm2', path: b, hasVideo: true, hasAudio: true },
  ];
  const clips = [];
  const want = [];
  let pos = 0;
  for (let i = 0; i < 20; i++) {
    const useB = i % 4 === 3;
    const inF = (i * 37) % (useB ? 500 : 800);
    const dur = 5 + (i % 6);
    if (i % 5 === 2) {
      for (let k = 0; k < 3; k++) want.push(-1);
      pos += 3;
    }
    clips.push({ id: `c${i}`, mediaId: useB ? 'm2' : 'm1', track: 'V1', start: pos, in: inF, dur, gain: 1 });
    for (let k = 0; k < dur; k++) want.push((inF + k) % 50);
    pos += dur;
  }
  const project = h.baseProject({ num: 30000, den: 1001 }, media, clips);
  const out = path.join(dir, 'out.mp4');
  const res = await runExport({ project, options: { outPath: out, quality: 'high', encoder: 'libx264' } });
  assert.equal(res.frames, want.length);
  const luma = await h.readLuma(out, W, H);
  assert.equal(luma.length, want.length);
  assert.deepEqual(luma.map(h.decodeLuma), want);
});

test('취소하면 임시 폴더를 지우고 AbortError 를 던진다', async () => {
  const dir = h.tmpDir('export-cancel');
  const a = path.join(dir, 'a.mp4');
  await h.makeCodedVideo(a, { fps: '30', frames: 300, size: '640x480' });
  const media = [{ id: 'm1', path: a, hasVideo: true, hasAudio: true }];
  const project = h.baseProject({ num: 30, den: 1 }, media, [
    { id: 'c1', mediaId: 'm1', track: 'V1', start: 0, in: 0, dur: 300, gain: 1 },
  ]);
  project.settings.width = 1920;
  project.settings.height = 1080;
  const ac = new AbortController();
  const out = path.join(dir, 'out.mp4');
  const p = runExport({
    project,
    options: { outPath: out, quality: 'high', encoder: 'libx264' },
    signal: ac.signal,
    onProgress: (pr) => {
      if (pr.phase === 'video') ac.abort();
    },
  });
  await assert.rejects(p, (err) => ff.isAbort(err));
  const left = require('fs').readdirSync(dir).filter((f) => f.startsWith('.sa-export'));
  assert.deepEqual(left, []);
  assert.equal(require('fs').existsSync(out), false);
});

test('속도 조절: 2배 · 0.5배 조각이 원본의 맞는 프레임을 보여 준다', async () => {
  const dir = h.tmpDir('export-speed');
  const a = path.join(dir, 'a.mp4');
  await h.makeCodedVideo(a, { fps: '30', frames: 300, tone: 440 });
  const media = [{ id: 'm1', path: a, hasVideo: true, hasAudio: true }];
  const project = h.baseProject({ num: 30, den: 1 }, media, [
    // 2배: 타임라인 20프레임 = 원본 40프레임(30~69)
    { id: 'c1', mediaId: 'm1', track: 'V1', start: 0, in: 30, dur: 20, gain: 1, speed: 2 },
    // 0.5배: 타임라인 20프레임 = 원본 10프레임(100~109)
    { id: 'c2', mediaId: 'm1', track: 'V1', start: 20, in: 100, dur: 20, gain: 1, speed: 0.5 },
  ]);
  const out = path.join(dir, 'out.mp4');
  const res = await runExport({ project, options: { outPath: out, quality: 'high', encoder: 'libx264' } });
  assert.equal(res.frames, 40);

  const got = (await h.readLuma(out, W, H)).map(h.decodeLuma);
  assert.equal(got.length, 40);
  for (let i = 0; i < 20; i++) assert.equal(got[i], (30 + 2 * i) % 50, `2배 조각 ${i}번째 프레임`);
  for (let i = 0; i < 20; i++) {
    const lo = (100 + Math.floor(i / 2)) % 50;
    const hi = (100 + Math.ceil(i / 2)) % 50;
    assert.ok(got[20 + i] === lo || got[20 + i] === hi, `0.5배 조각 ${i}번째 프레임: ${got[20 + i]} (기대 ${lo}~${hi})`);
  }

  // 소리도 속도에 맞춰 들어가고 전체 길이가 맞는다.
  const rms = await h.readRms(out, 0.05);
  assert.ok(rms[3] > 0.05, '2배 조각에 소리가 있어야 함');
  assert.ok(rms[20] > 0.05, '0.5배 조각에 소리가 있어야 함');
  const info = await ff.probe(out);
  assert.ok(Math.abs(info.duration - 40 / 30) < 0.06, `길이 ${info.duration}`);
});

test('원본과 비슷한 용량: 낮은 비트레이트 원본을 키우지 않는다', async () => {
  const dir = h.tmpDir('export-size');
  const src = path.join(dir, 'noisy.mp4');
  // 움직임이 많은(노이즈) 영상을 낮은 비트레이트(영상 600k · 소리 96k)로 만든다. 화질만 맞추면 결과가 몇 배 커지는 원본이다.
  await h.ffmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=30,noise=alls=20:allf=t',
    '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000', '-t', '10',
    '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '600k', '-maxrate', '600k', '-bufsize', '1200k',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', src,
  ]);
  const srcInfo = await ff.probe(src);
  const srcRate = srcInfo.video.bitRate;
  assert.ok(srcRate > 0, '원본 비트레이트를 읽을 수 있어야 함');
  const srcSize = require('fs').statSync(src).size;

  const media = [{ id: 'm1', path: src, hasVideo: true, hasAudio: true }];
  const project = h.baseProject({ num: 30, den: 1 }, media, [
    { id: 'c1', mediaId: 'm1', track: 'V1', start: 0, in: 0, dur: 300, gain: 1 },
  ]);
  project.settings.width = 320;
  project.settings.height = 240;
  const rateOf = async (quality) => {
    const out = path.join(dir, `out-${quality}.mp4`);
    await runExport({ project, options: { outPath: out, quality, encoder: 'libx264' } });
    return { rate: (await ff.probe(out)).video.bitRate, size: require('fs').statSync(out).size };
  };
  const sourceLike = await rateOf('source');
  const best = await rateOf('high');
  assert.ok(sourceLike.size <= srcSize * 1.03, `원본과 비슷한 용량: 파일 ${sourceLike.size} > 원본 ${srcSize}`);
  assert.ok(sourceLike.rate <= srcRate * 1.02, `영상 비트레이트 ${sourceLike.rate} > 원본 ${srcRate}`);
  assert.ok(best.size > srcSize * 1.5, `최고 화질은 상한이 없어야 함 (${best.size} vs ${srcSize})`);
});
