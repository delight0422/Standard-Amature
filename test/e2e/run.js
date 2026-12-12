'use strict';
// 실제 앱을 띄워서 가져오기 → 편집(마우스/키보드) → 재생 → 저장/열기 → 내보내기까지 확인한다.
// 사용법: npm run test:e2e   (패키징된 앱을 시험하려면 SA_E2E_EXE=<실행 파일 경로>)
const path = require('path');
const fs = require('fs');
const assert = require('node:assert/strict');
const { _electron: electron } = require('playwright-core');
const ff = require('../../src/main/ffmpeg');
const h = require('../unit/helpers');

const ROOT = path.join(__dirname, '..', '..');
const TMP = path.join(ROOT, 'test', '.tmp', 'e2e');
const W = 320;
const H = 240;

const steps = [];
async function step(name, fn) {
  const t0 = Date.now();
  process.stdout.write(`• ${name} … `);
  await fn();
  steps.push(name);
  process.stdout.write(`ok (${Date.now() - t0}ms)\n`);
}

async function waitFor(win, fn, arg, what, timeout = 20000) {
  try {
    await win.waitForFunction(fn, arg, { timeout });
  } catch (err) {
    throw new Error(`기다리다 시간 초과: ${what}`);
  }
}

(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  const videoA = path.join(TMP, '영상 A.mp4');
  const videoB = path.join(TMP, "clip b's.mp4");
  const music = path.join(TMP, '배경 음악.mp3');
  await h.makeCodedVideo(videoA, { fps: '30', frames: 300, size: `${W}x${H}`, tone: 440 });
  await h.makeCodedVideo(videoB, { fps: '30', frames: 150, size: '160x120', tone: 880 });
  await h.makeTone(music, { seconds: 12, tone: 220 });

  const exe = process.env.SA_E2E_EXE || require('electron');
  const args = process.env.SA_E2E_EXE ? [] : [ROOT];
  if (process.platform === 'linux') args.unshift('--no-sandbox', '--disable-gpu');
  const app = await electron.launch({
    executablePath: exe,
    args,
    env: {
      ...process.env,
      SA_USER_DATA: path.join(TMP, 'userdata'),
      SA_NO_SINGLE_INSTANCE: '1',
      SA_SKIP_CLOSE_CONFIRM: '1',
      // 테스트 중에 실제 업데이트를 받거나 설치하면 안 된다.
      SA_DISABLE_UPDATE: '1',
    },
  });
  const problems = [];
  const win = await app.firstWindow();
  win.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  win.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console.error: ${m.text()}`);
  });

  const state = () =>
    win.evaluate(() => {
      const sa = window.__sa;
      return {
        playhead: sa.store.playhead,
        selection: [...sa.store.selection],
        tool: sa.store.tool,
        settings: sa.store.project.settings,
        tracks: sa.store.project.tracks,
        clips: sa.store.project.clips
          .slice()
          .sort((a, b) => a.track.localeCompare(b.track) || a.start - b.start)
          .map((c) => ({ id: c.id, track: c.track, start: c.start, in: c.in, dur: c.dur, mediaId: c.mediaId })),
      };
    });
  const v1 = (s) => s.clips.filter((c) => c.track === 'V1');
  /** 타임라인 캔버스 위의 화면 좌표. */
  // 프로젝트 패널은 바뀐 다음 화면 갱신 때 목록을 통째로 다시 그린다. 그 사이에 재면 null 이 나오므로 다시 잰다.
  const boxOf = async (locator) => {
    for (let i = 0; i < 20; i++) {
      const box = await locator.boundingBox();
      if (box) return box;
      await win.waitForTimeout(50);
    }
    throw new Error('요소 위치를 잴 수 없음');
  };

  const tlPoint = (frame, rowId) =>
    win.evaluate(
      ([f, id]) => {
        const tl = window.__sa.timeline;
        const r = tl.host.getBoundingClientRect();
        const row = tl.rows().find((x) => x.id === id);
        return { x: r.left + tl.xOf(f), y: r.top + (row ? row.y + row.h / 2 : 10) };
      },
      [frame, rowId]
    );

  try {
    await step('창이 뜬다', async () => {
      await waitFor(win, () => !!window.__sa, null, '앱 초기화');
      assert.match(await win.title(), /Standard Amature/);
    });

    await step('자동 업데이트는 꺼져 있고, 준비 알림은 뜨고 닫힌다', async () => {
      const res = await win.evaluate(() => window.api.checkForUpdate());
      assert.equal(res.status, 'disabled');
      await win.evaluate(() => window.__sa.showUpdateNotice({ version: '9.9.9', silent: true }));
      await win.getByText('새 버전 9.9.9 준비됨').waitFor({ timeout: 5000 });
      await win.screenshot({ path: path.join(TMP, 'update-notice.png') });
      await win.getByRole('button', { name: '나중에' }).click();
      assert.equal(await win.locator('.update-note').count(), 0);
    });

    let ids;
    await step('미디어 3개 가져오기 (썸네일 · 파형 · 재생 가능 여부)', async () => {
      ids = await win.evaluate((paths) => window.__sa.mediaLib.importPaths(paths), [videoA, videoB, music]);
      assert.equal(ids.length, 3);
      await waitFor(
        win,
        (list) => list.every((id) => window.__sa.store.rt(id).nativeOk !== null && window.__sa.store.rt(id).wave),
        ids,
        '미디어 준비'
      );
      const rt = await win.evaluate((list) => list.map((id) => ({ ...window.__sa.store.rt(id), wave: !!window.__sa.store.rt(id).wave, thumb: !!window.__sa.store.rt(id).thumb })), ids);
      assert.ok(rt.every((r) => r.nativeOk === true), `바로 재생 가능해야 함: ${JSON.stringify(rt.map((r) => r.nativeOk))}`);
      assert.equal(await win.locator('.bin-item').count(), 3);
    });

    await step('더블클릭으로 타임라인에 추가 → 시퀀스 설정이 영상에 맞춰진다', async () => {
      await win.locator('.bin-item').nth(0).dblclick();
      const s = await state();
      assert.equal(v1(s).length, 1);
      assert.equal(v1(s)[0].dur, 300);
      assert.deepEqual([s.settings.width, s.settings.height], [W, H]);
      assert.deepEqual([s.settings.fps.num, s.settings.fps.den], [30, 1]);
    });

    await step('프로젝트 패널에서 타임라인으로 끌어다 놓기 (음악 → A2)', async () => {
      const from = await boxOf(win.locator('.bin-item').nth(2));
      const to = await tlPoint(0, 'A2');
      await win.mouse.move(from.x + 40, from.y + 20);
      await win.mouse.down();
      await win.mouse.move(from.x + 60, from.y + 40, { steps: 3 });
      await win.mouse.move(to.x + 30, to.y, { steps: 8 });
      await win.mouse.move(to.x + 2, to.y, { steps: 4 });
      await win.mouse.up();
      await win.waitForTimeout(200);
      const s = await state();
      const a2 = s.clips.filter((c) => c.track === 'A2');
      assert.equal(a2.length, 1, '음악 클립이 A2 에 있어야 함');
      assert.equal(a2[0].start, 0, '0 프레임에 스냅되어야 함');
      assert.ok(a2[0].dur >= 360 && a2[0].dur <= 362, `12초짜리 음악 (${a2[0].dur}프레임)`);
    });

    await step('눈금자 클릭으로 재생헤드 이동', async () => {
      const p = await tlPoint(90, null);
      await win.mouse.click(p.x, p.y);
      assert.equal((await state()).playhead, 90);
    });

    await step('Ctrl+K 로 자르기', async () => {
      await win.keyboard.press('Escape');
      await win.keyboard.press('Control+KeyK');
      const s = await state();
      assert.deepEqual(v1(s).map((c) => [c.start, c.in, c.dur]), [[0, 0, 90], [90, 90, 210]]);
      assert.equal(s.clips.filter((c) => c.track === 'A2').length, 2, '선택이 없으면 모든 트랙을 자른다');
    });

    await step('실행 취소 후 V1 만 선택해서 자르기', async () => {
      await win.keyboard.press('Control+KeyZ');
      assert.equal((await state()).clips.length, 2);
      const p = await tlPoint(40, 'V1');
      await win.mouse.click(p.x, p.y);
      assert.equal((await state()).selection.length, 1);
      await win.keyboard.press('Control+KeyK');
      const s = await state();
      assert.equal(v1(s).length, 2);
      assert.equal(s.clips.filter((c) => c.track === 'A2').length, 1);
    });

    await step('자르기 도구(C)로 클릭해서 자르기', async () => {
      await win.keyboard.press('KeyC');
      assert.equal((await state()).tool, 'razor');
      const p = await tlPoint(200, 'V1');
      await win.mouse.click(p.x, p.y);
      await win.keyboard.press('KeyV');
      const s = await state();
      assert.equal(s.tool, 'select');
      assert.equal(v1(s).length, 3);
      const cut = v1(s)[2].start;
      assert.ok(Math.abs(cut - 200) <= 2, `200 프레임 근처에서 잘려야 함 (${cut})`);
    });

    await step('관통 편집 연결 (Ctrl+J) → 자른 조각이 다시 한 클립이 된다', async () => {
      const before = v1(await state()).map((c) => [c.start, c.in, c.dur]);
      const p = await tlPoint(150, 'V1');
      await win.mouse.click(p.x, p.y);
      await win.keyboard.press('Control+KeyJ');
      const s = await state();
      assert.deepEqual(v1(s).map((c) => [c.start, c.in, c.dur]), [[0, 0, 300]]);
      assert.deepEqual(s.selection, [v1(s)[0].id], '합친 클립이 선택된 채로 남는다');
      await win.keyboard.press('Control+KeyZ');
      assert.deepEqual(v1(await state()).map((c) => [c.start, c.in, c.dur]), before);
    });

    await step('가운데 조각 잔물결 삭제 (Shift+Delete) → 뒤가 당겨진다', async () => {
      const before = v1(await state());
      const p = await tlPoint(150, 'V1');
      await win.mouse.click(p.x, p.y);
      await win.keyboard.press('Shift+Delete');
      const s = await state();
      const after = v1(s);
      assert.equal(after.length, 2);
      assert.equal(after[1].start, 90);
      assert.equal(after[1].in, before[2].in);
      assert.equal(s.clips.filter((c) => c.track === 'A2')[0].start, 0, '걸쳐 있는 음악은 그대로');
    });

    await step('클립 끝을 끌어서 트리밍', async () => {
      const s0 = await state();
      const last = v1(s0)[1];
      const end = last.start + last.dur;
      const from = await tlPoint(end, 'V1');
      const to = await tlPoint(end - 40, 'V1');
      await win.mouse.move(from.x - 3, from.y);
      await win.mouse.down();
      await win.mouse.move(to.x - 3, to.y, { steps: 6 });
      await win.mouse.up();
      const after = v1(await state())[1];
      assert.ok(Math.abs(after.dur - (last.dur - 40)) <= 2, `길이가 40프레임쯤 줄어야 함 (${last.dur} → ${after.dur})`);
      assert.equal(after.in, last.in);
    });

    await step('클립을 끌어서 이동 (스냅)', async () => {
      const s0 = await state();
      const last = v1(s0)[1];
      const from = await tlPoint(last.start + 20, 'V1');
      const to = await tlPoint(last.start + 20 + 60, 'V1');
      await win.mouse.move(from.x, from.y);
      await win.mouse.down();
      await win.mouse.move(from.x + 8, from.y, { steps: 2 });
      await win.mouse.move(to.x, to.y, { steps: 6 });
      await win.mouse.up();
      const moved = v1(await state())[1];
      assert.ok(Math.abs(moved.start - (last.start + 60)) <= 2, `60프레임쯤 옮겨져야 함 (${last.start} → ${moved.start})`);
      await win.keyboard.press('Control+KeyZ');
      assert.equal(v1(await state())[1].start, last.start);
    });

    await step('두 번째 영상을 끝에 추가 (해상도가 다른 영상)', async () => {
      await win.locator('.bin-item').nth(1).dblclick();
      const s = await state();
      assert.equal(v1(s).length, 3);
      assert.deepEqual([s.settings.width, s.settings.height], [W, H], '시퀀스 설정은 처음 영상 그대로');
    });

    await step('원본 오디오(A1) 음소거 버튼', async () => {
      await win.locator('.track-header.audio').nth(0).locator('.tbtn.mute').click();
      const s = await state();
      assert.equal(s.tracks.find((t) => t.id === 'A1').muted, true);
      assert.equal(s.tracks.find((t) => t.id === 'A2').muted, false);
    });

    await step('Space 로 재생 → 재생헤드가 실시간으로 움직이고 소리가 난다', async () => {
      await win.keyboard.press('Home');
      assert.equal((await state()).playhead, 0);
      await win.keyboard.press('Space');
      await win.waitForTimeout(2000);
      const mid = await win.evaluate(() => ({
        playing: window.__sa.player.playing,
        playhead: window.__sa.store.playhead,
        levels: window.__sa.player.levels(),
      }));
      await win.keyboard.press('Space');
      assert.equal(mid.playing, true);
      assert.ok(mid.playhead >= 30 && mid.playhead <= 70, `2초 뒤 재생헤드는 60프레임 근처여야 함 (${mid.playhead})`);
      assert.ok(Math.max(...mid.levels) > -40, `레벨 미터가 움직여야 함 (${mid.levels})`);
      const after = await win.evaluate(() => window.__sa.player.playing);
      assert.equal(after, false);
    });

    const projectFile = path.join(TMP, '테스트 프로젝트.saproj');
    let expected;
    await step('프로젝트 저장 → 새 프로젝트 → 다시 열기', async () => {
      const before = await state();
      expected = before;
      await win.evaluate(async (file) => {
        const sa = window.__sa;
        const { serializableProject } = await import('./exportDialog.js');
        const json = JSON.stringify({ format: 'standard-amature-project', ...serializableProject() });
        const saved = await window.api.saveProject(file, json, false);
        sa.store.markSaved(saved);
      }, projectFile);
      assert.ok(fs.existsSync(projectFile));
      await win.evaluate(() => window.__sa.projectIO.newProject());
      assert.equal((await state()).clips.length, 0);
      await win.evaluate((file) => window.__sa.projectIO.open(file), projectFile);
      await waitFor(win, () => window.__sa.store.project.media.every((m) => window.__sa.store.rt(m.id).url), null, '미디어 다시 연결');
      const after = await state();
      assert.deepEqual(after.clips, before.clips);
      assert.equal(after.tracks.find((t) => t.id === 'A1').muted, true);
      assert.deepEqual(after.settings, before.settings);
    });

    const outFile = path.join(TMP, '테스트 프로젝트.mp4');
    await step('내보내기 창에서 내보내기', async () => {
      await win.keyboard.press('Control+KeyM');
      await win.locator('.modal').waitFor({ timeout: 5000 });
      await waitFor(win, () => {
        const sel = document.querySelectorAll('.modal select')[2];
        return sel && !sel.disabled;
      }, null, '인코더 확인');
      const shown = await win.locator('.modal input[type=text]').inputValue();
      assert.equal(path.normalize(shown), path.normalize(outFile));
      // 테스트는 어느 컴퓨터에서나 같은 결과가 나오도록 CPU 인코더로 고정한다.
      await win.locator('.modal select').nth(2).selectOption('libx264');
      await win.locator('.modal select').nth(1).selectOption('high');
      await win.locator('#export-start').click();
      await win.getByText('내보내기를 마쳤습니다.').waitFor({ timeout: 120000 });
      await win.screenshot({ path: path.join(TMP, 'export-done.png') });
      await win.getByRole('button', { name: '닫기' }).click();
      assert.ok(fs.existsSync(outFile), '결과 파일이 있어야 함');
    });

    await step('내보낸 파일이 타임라인과 프레임 단위로 일치한다', async () => {
      const clips = v1(expected);
      const mediaIndex = new Map(ids.map((id, i) => [id, i]));
      const end = Math.max(...expected.clips.map((c) => c.start + c.dur));
      const want = new Array(end).fill(-1);
      for (const c of clips) {
        for (let k = 0; k < c.dur; k++) want[c.start + k] = (c.in + k) % 50;
      }
      const luma = await h.readLuma(outFile, W, H);
      assert.equal(luma.length, end, '전체 프레임 수');
      assert.deepEqual(luma.map(h.decodeLuma), want);
      assert.ok(mediaIndex.size === 3);

      const info = await ff.probe(outFile);
      assert.equal(info.video.codec, 'h264');
      assert.deepEqual([info.video.width, info.video.height], [W, H]);
      assert.equal(info.audio.codec, 'aac');
      // A1 은 음소거했으므로 음악(220Hz)만 들어 있어야 한다: 음악이 끝난 뒤(12초~)는 무음.
      const rms = await h.readRms(outFile, 0.1);
      assert.ok(rms[20] > 0.03, '음악이 들려야 함');
      const tail = rms.slice(125);
      assert.ok(tail.length === 0 || Math.max(...tail) < 0.01, `음악이 끝난 뒤는 무음이어야 함 (${Math.max(...tail)})`);
    });

    await step('바로 재생할 수 없는 형식(AVI)은 프록시를 만들어 미리보기한다', async () => {
      const avi = path.join(TMP, '옛날 캠코더.avi');
      await h.ffmpeg([
        '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30',
        '-f', 'lavfi', '-i', 'sine=frequency=600:sample_rate=48000',
        '-t', '4', '-c:v', 'mpeg4', '-q:v', '6', '-c:a', 'libmp3lame', avi,
      ]);
      const [id] = await win.evaluate((p) => window.__sa.mediaLib.importPaths([p]), avi);
      await waitFor(win, (m) => window.__sa.store.rt(m).proxy === 'ready', id, '프록시 생성', 90000);
      const rt = await win.evaluate((m) => ({ nativeOk: window.__sa.store.rt(m).nativeOk, url: window.__sa.player.urlFor(m) }), id);
      assert.equal(rt.nativeOk, false);
      assert.ok(rt.url, '프록시 주소가 있어야 함');
      const start = await win.evaluate((m) => {
        const sa = window.__sa;
        const [clipId] = sa.actions.addToTimeline([m]);
        const clip = sa.store.project.clips.find((c) => c.id === clipId);
        sa.player.seek(clip.start);
        return clip.start;
      }, id);
      await win.waitForTimeout(500);
      await win.keyboard.press('Space');
      await win.waitForTimeout(1500);
      const now = await win.evaluate(() => ({ playhead: window.__sa.store.playhead, message: window.__sa.player.status.message }));
      await win.keyboard.press('Space');
      assert.equal(now.message, '');
      assert.ok(now.playhead - start >= 20, `프록시로 재생되어야 함 (${start} → ${now.playhead})`);
    });

    await win.screenshot({ path: path.join(TMP, 'final.png') });
    assert.deepEqual(problems, [], '콘솔 오류가 없어야 함');
    console.log(`\n모두 통과 (${steps.length}단계)`);
  } catch (err) {
    await win.screenshot({ path: path.join(TMP, 'failure.png') }).catch(() => {});
    console.error('\n실패:', err.message);
    if (problems.length) console.error(problems.join('\n'));
    process.exitCode = 1;
  } finally {
    await app.close().catch(() => {});
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
