import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from '../../src/renderer/model.js';
import { timecode, clock } from '../../src/renderer/timecode.js';

const clip = (id, track, start, dur, inF = 0, mediaId = 'm1') => ({ id, mediaId, track, start, in: inF, dur, gain: 1 });
const brief = (clips) =>
  clips
    .slice()
    .sort((a, b) => a.track.localeCompare(b.track) || a.start - b.start)
    .map((c) => `${c.track}:${c.start}-${c.start + c.dur}@${c.in}`);

test('타임코드', () => {
  assert.equal(timecode(0, { num: 30, den: 1 }), '00:00:00:00');
  assert.equal(timecode(30 * 61 + 5, { num: 30, den: 1 }), '00:01:01:05');
  assert.equal(timecode(3600 * 30, { num: 30000, den: 1001 }), '01:00:00:00');
  assert.equal(clock(3723), '1:02:03');
});

test('자르기: 원본 위치가 이어진다', () => {
  const { clips, created } = m.splitAt([clip('a', 'V1', 10, 40, 100)], 25);
  assert.deepEqual(brief(clips), ['V1:10-25@100', 'V1:25-50@115']);
  assert.equal(created.length, 1);
  // 경계에서는 잘리지 않는다
  assert.equal(m.splitAt([clip('a', 'V1', 10, 40)], 10).clips.length, 1);
  assert.equal(m.splitAt([clip('a', 'V1', 10, 40)], 50).clips.length, 1);
});

test('자르기: ids 를 주면 그 클립만', () => {
  const clips = [clip('a', 'V1', 0, 50), clip('b', 'A2', 0, 50)];
  const res = m.splitAt(clips, 20, new Set(['b']));
  assert.deepEqual(brief(res.clips), ['A2:0-20@0', 'A2:20-50@20', 'V1:0-50@0']);
});

test('덮어쓰기: 걸친 클립을 잘라내거나 둘로 나눈다', () => {
  const clips = [clip('a', 'V1', 0, 30), clip('b', 'V1', 30, 30), clip('c', 'V1', 60, 30)];
  assert.deepEqual(brief(m.overwriteRange(clips, 'V1', 20, 70)), ['V1:0-20@0', 'V1:70-90@10']);
  assert.deepEqual(brief(m.overwriteRange([clip('a', 'V1', 0, 100)], 'V1', 40, 60)), ['V1:0-40@0', 'V1:60-100@60']);
  assert.deepEqual(brief(m.overwriteRange(clips, 'A2', 0, 100)), brief(clips));
});

test('잔물결 삭제: 같은 트랙을 당기고, 다른 트랙도 겹치지 않으면 따라온다', () => {
  const clips = [
    clip('a', 'V1', 0, 30),
    clip('b', 'V1', 30, 20),
    clip('c', 'V1', 50, 30),
    clip('bgm', 'A2', 0, 40, 0, 'm2'), // 삭제 구간(30~50)에 걸쳐 있음
    clip('sfx', 'A2', 60, 10, 0, 'm3'),
    clip('late', 'A3', 70, 10, 0, 'm3'),
  ];
  const out = m.rippleDelete(clips, new Set(['b']));
  assert.deepEqual(brief(out), [
    'A2:0-40@0',
    'A2:40-50@0', // sfx 는 20 당겨져도 bgm 과 겹치지 않으므로 따라온다
    'A3:50-60@0',
    'V1:0-30@0',
    'V1:30-60@0',
  ]);
});

test('잔물결 삭제: 따라오면 겹치는 트랙은 그대로 둔다', () => {
  const clips = [
    clip('a', 'V1', 0, 30),
    clip('b', 'V1', 30, 20),
    clip('c', 'V1', 50, 30),
    clip('bgm', 'A2', 0, 45, 0, 'm2'),
    clip('sfx', 'A2', 55, 10, 0, 'm3'), // 20 당기면 35 → bgm(끝 45)과 겹침
  ];
  const out = m.rippleDelete(clips, new Set(['b']));
  assert.deepEqual(brief(out), ['A2:0-45@0', 'A2:55-65@0', 'V1:0-30@0', 'V1:30-60@0']);
});

test('잔물결 삭제: 여러 개를 한 번에', () => {
  const clips = [clip('a', 'V1', 0, 10), clip('b', 'V1', 10, 10), clip('c', 'V1', 20, 10), clip('d', 'V1', 30, 10)];
  const out = m.rippleDelete(clips, new Set(['a', 'c']));
  assert.deepEqual(brief(out), ['V1:0-10@0', 'V1:10-20@0']);
});

test('빈 구간 찾기', () => {
  const clips = [clip('a', 'V1', 10, 10), clip('b', 'V1', 40, 10)];
  assert.deepEqual(m.gapAt(clips, 'V1', 5), { start: 0, end: 10 });
  assert.deepEqual(m.gapAt(clips, 'V1', 25), { start: 20, end: 40 });
  assert.equal(m.gapAt(clips, 'V1', 15), null);
  assert.equal(m.gapAt(clips, 'V1', 80), null);
});

test('트리밍: 원본 길이와 이웃 클립을 넘지 못한다', () => {
  const clips = [clip('a', 'V1', 0, 20), clip('b', 'V1', 30, 20, 5), clip('c', 'V1', 60, 20)];
  // 앞쪽: 원본 0 프레임까지만 (start - in = 25)
  assert.deepEqual(brief(m.trimClip(clips, 'b', 'in', 0, 100)), ['V1:0-20@0', 'V1:25-50@0', 'V1:60-80@0']);
  // 앞쪽: 안으로 줄이기
  assert.deepEqual(brief(m.trimClip(clips, 'b', 'in', 40, 100))[1], 'V1:40-50@15');
  // 최소 1프레임은 남는다
  assert.deepEqual(brief(m.trimClip(clips, 'b', 'in', 999, 100))[1], 'V1:49-50@24');
  // 뒤쪽: 다음 클립까지만
  assert.deepEqual(brief(m.trimClip(clips, 'b', 'out', 999, 100))[1], 'V1:30-60@5');
  // 뒤쪽: 원본 끝까지만 (원본 28프레임, in=5 → 최대 23프레임)
  assert.deepEqual(brief(m.trimClip(clips, 'b', 'out', 999, 28))[1], 'V1:30-53@5');
  assert.equal(m.trimLimit(clips, 'b', 'out', 999, 28), 53);
});

test('이동: 놓인 자리를 덮어쓰고 0 앞으로는 못 간다', () => {
  const clips = [clip('a', 'V1', 0, 30), clip('b', 'V1', 30, 30), clip('c', 'V1', 100, 20)];
  assert.deepEqual(brief(m.moveClips(clips, new Set(['c']), -80)), ['V1:0-20@0', 'V1:20-40@0', 'V1:40-60@10']);
  assert.deepEqual(brief(m.moveClips(clips, new Set(['a']), -50)), brief(clips));
  const audio = [clip('x', 'A2', 0, 10), clip('y', 'A3', 0, 10)];
  const moved = m.moveClips(audio, new Set(['x']), 5, new Map([['x', 'A3']]));
  assert.deepEqual(brief(moved), ['A3:0-5@0', 'A3:5-15@0']);
});

test('Q/W: 재생헤드까지 잘라내고 당긴다', () => {
  const clips = [clip('a', 'V1', 0, 30), clip('b', 'V1', 30, 30, 10), clip('c', 'V1', 60, 30)];
  assert.deepEqual(brief(m.rippleTrim(clips, 'b', 40, 'prev')), ['V1:0-30@0', 'V1:30-50@20', 'V1:50-80@0']);
  assert.deepEqual(brief(m.rippleTrim(clips, 'b', 40, 'next')), ['V1:0-30@0', 'V1:30-40@10', 'V1:40-70@0']);
  assert.deepEqual(brief(m.rippleTrim(clips, 'b', 30, 'prev')), brief(clips));
});

test('스냅', () => {
  const pts = m.snapPoints([clip('a', 'V1', 10, 20), clip('b', 'V1', 50, 10)], new Set(['b']), 100);
  assert.deepEqual(pts, [0, 10, 30, 100]);
  assert.equal(m.nearestSnap(28, pts, 3), 30);
  assert.equal(m.nearestSnap(20, pts, 3), null);
});

test('fps 변경 시 위치 환산, 트랙 음량, dB', () => {
  const out = m.rescaleClips([clip('a', 'A2', 30, 60, 15)], { num: 30, den: 1 }, { num: 60, den: 1 });
  assert.deepEqual(brief(out), ['A2:60-180@30']);
  const tracks = m.defaultTracks();
  tracks[2].muted = true;
  assert.deepEqual(m.trackGains(tracks), { A1: 1, A2: 0, A3: 1 });
  tracks[3].solo = true;
  assert.deepEqual(m.trackGains(tracks), { A1: 0, A2: 0, A3: 1 });
  assert.ok(Math.abs(m.dbToGain(6) - 1.995) < 0.01);
  assert.ok(Math.abs(m.gainToDb(0.5) + 6.02) < 0.01);
  assert.equal(m.dbToGain(-60), 0);
});

test('시퀀스 끝, 편집점, 미디어 길이', () => {
  const clips = [clip('a', 'V1', 0, 30), clip('b', 'A2', 20, 50)];
  assert.equal(m.sequenceEnd(clips), 70);
  assert.deepEqual(m.editPoints(clips), [0, 20, 30, 70]);
  assert.equal(m.mediaFrames({ duration: 10.02 }, { num: 30, den: 1 }), 300);
  assert.equal(m.clipAt(clips, 'V1', 29).id, 'a');
  assert.equal(m.clipAt(clips, 'V1', 30), null);
});
