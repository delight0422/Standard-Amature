'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPlan, videoChunkCommand, audioBatchCommand } = require('../../src/main/exportPlan');
const { baseProject } = require('./helpers');

const media = [
  { id: 'm1', path: '/x/a.mp4', hasVideo: true, hasAudio: true },
  { id: 'm2', path: '/x/b.mp3', hasVideo: false, hasAudio: true },
];
const fps30 = { num: 30, den: 1 };

test('빈 타임라인은 오류', () => {
  assert.throws(() => buildPlan(baseProject(fps30, media, [])), /비어/);
});

test('간격은 검은 화면/무음으로 채우고 전체 길이를 맞춘다', () => {
  const p = baseProject(fps30, media, [
    { id: 'c1', mediaId: 'm1', track: 'V1', start: 0, in: 30, dur: 20, gain: 1 },
    { id: 'c2', mediaId: 'm1', track: 'V1', start: 30, in: 100, dur: 15, gain: 1 },
    { id: 'c3', mediaId: 'm2', track: 'A2', start: 10, in: 0, dur: 60, gain: 0.5 },
  ]);
  const plan = buildPlan(p);
  assert.equal(plan.totalFrames, 70);
  const segs = plan.videoChunks.flatMap((c) => c.segments);
  assert.deepEqual(segs.map((s) => [s.type, s.frames]), [['clip', 20], ['gap', 10], ['clip', 15], ['gap', 25]]);
  assert.equal(segs.reduce((n, s) => n + s.frames, 0), plan.totalFrames);
  assert.equal(plan.audioTracks.length, 2);
  for (const t of plan.audioTracks) {
    const total = t.batches.reduce((n, b) => n + b.samples, 0);
    assert.equal(total, plan.totalSamples);
  }
  const a2 = plan.audioTracks.find((t) => t.id === 'A2');
  assert.equal(a2.batches[0].segments[1].gain, 0.5);
});

test('자르기만 한 연속 조각은 하나로 합친다', () => {
  const p = baseProject(fps30, media, [
    { id: 'c1', mediaId: 'm1', track: 'V1', start: 0, in: 0, dur: 20, gain: 1 },
    { id: 'c2', mediaId: 'm1', track: 'V1', start: 20, in: 20, dur: 30, gain: 1 },
  ]);
  const plan = buildPlan(p);
  assert.equal(plan.videoChunks.length, 1);
  assert.equal(plan.videoChunks[0].segments.length, 1);
  assert.equal(plan.videoChunks[0].segments[0].frames, 50);
});

test('음소거/솔로 트랙은 내보내기에서 빠진다', () => {
  const clips = [
    { id: 'c1', mediaId: 'm1', track: 'V1', start: 0, in: 0, dur: 30, gain: 1 },
    { id: 'c2', mediaId: 'm2', track: 'A2', start: 0, in: 0, dur: 30, gain: 1 },
  ];
  const muted = baseProject(fps30, media, clips);
  muted.tracks[1].muted = true;
  assert.deepEqual(buildPlan(muted).audioTracks.map((t) => t.id), ['A2']);

  const solo = baseProject(fps30, media, clips);
  solo.tracks[1].solo = true;
  assert.deepEqual(buildPlan(solo).audioTracks.map((t) => t.id), ['A1']);
});

test('조각이 많으면 여러 묶음으로 나누고 29.97fps 에서도 합이 맞는다', () => {
  const fps = { num: 30000, den: 1001 };
  const clips = [];
  let pos = 0;
  for (let i = 0; i < 40; i++) {
    const dur = 7 + (i % 5);
    clips.push({ id: `c${i}`, mediaId: 'm1', track: 'V1', start: pos, in: i * 50, dur, gain: 1 });
    pos += dur + (i % 3 === 0 ? 4 : 0);
  }
  const plan = buildPlan(baseProject(fps, media, clips));
  assert.ok(plan.videoChunks.length > 1);
  for (const c of plan.videoChunks) {
    assert.ok(c.segments.filter((s) => s.type === 'clip').length <= 6);
  }
  assert.equal(plan.videoChunks.reduce((n, c) => n + c.frames, 0), plan.totalFrames);
  const a1 = plan.audioTracks[0];
  assert.equal(a1.batches.reduce((n, b) => n + b.samples, 0), plan.totalSamples);
});

test('명령 생성: 입력 수와 필터 라벨이 맞는다', () => {
  const p = baseProject(fps30, media, [
    { id: 'c1', mediaId: 'm1', track: 'V1', start: 5, in: 30, dur: 20, gain: 1 },
  ]);
  const plan = buildPlan(p);
  const v = videoChunkCommand(plan.videoChunks[0], plan);
  assert.equal(v.inputs.filter((x) => x === '-i').length, 1);
  assert.match(v.filter, /color=c=black/);
  assert.match(v.filter, /concat=n=2:v=1:a=0\[vout\]/);
  assert.equal(v.map, '[vout]');
  const a = audioBatchCommand(plan.audioTracks[0].batches[0], plan);
  assert.match(a.filter, /anullsrc/);
  assert.match(a.filter, /apad=whole_len=32000/);
});

test('출력 fps 를 바꾸면 프레임 수가 그에 맞게 변한다', () => {
  const p = baseProject(fps30, media, [
    { id: 'c1', mediaId: 'm1', track: 'V1', start: 0, in: 0, dur: 30, gain: 1 },
  ]);
  const plan = buildPlan(p, { fps: { num: 60, den: 1 }, width: 1280, height: 720 });
  assert.equal(plan.totalFrames, 60);
  assert.equal(plan.width, 1280);
});
