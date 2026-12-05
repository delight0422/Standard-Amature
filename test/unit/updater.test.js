'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const core = require('../../src/main/updateCore');
const { makeUpdateInfo } = require('../../scripts/make-update-info');

const TMP = path.join(__dirname, '..', '.tmp');

function tmpDir(name) {
  const dir = path.join(TMP, `updater-${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const sha512 = (buf) => crypto.createHash('sha512').update(buf).digest('base64');

/** 가짜 설치 파일과 그에 맞는 update.json 내용. */
function fakeRelease(version = '0.2.15', bytes = 300000) {
  const body = crypto.randomBytes(bytes);
  const info = { version, file: `StandardAmature-Setup-${version}.exe`, size: body.length, sha512: sha512(body) };
  return { body, info };
}

/** 주소별로 정해 둔 응답을 돌려주는 가짜 fetch. 부른 주소를 calls 에 남긴다. */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const name = url.slice(url.lastIndexOf('/') + 1);
    const route = routes[name];
    if (!route) return new Response('not found', { status: 404 });
    return typeof route === 'function' ? route(init) : new Response(route);
  };
  fn.calls = calls;
  return fn;
}

// ---------- 버전 ----------
test('버전 비교: 숫자로 비교한다 (0.2.10 > 0.2.9)', () => {
  assert.equal(core.compareVersions('0.2.10', '0.2.9'), 1);
  assert.equal(core.compareVersions('0.2.9', '0.2.10'), -1);
  assert.equal(core.compareVersions('0.2.15', '0.2.15'), 0);
  assert.equal(core.compareVersions('1.0.0', '0.99.99'), 1);
  assert.equal(core.compareVersions('0.3.0', '0.2.999'), 1);
});

test('새 버전인지: 더 높을 때만 true', () => {
  assert.equal(core.isNewer('0.2.16', '0.2.15'), true);
  assert.equal(core.isNewer('0.2.15', '0.2.15'), false);
  assert.equal(core.isNewer('0.2.14', '0.2.15'), false);
  assert.equal(core.isNewer('0.2.1', '0.1.0'), true);
});

test('버전 형식이 이상하면 오류', () => {
  for (const bad of ['', '1.2', '1.2.3.4', 'v1.2.3', '1.2.x', '1.2.3-beta', ' 1.2.3', '1.2.3\n', null, undefined, 123]) {
    assert.equal(core.parseVersion(bad), null, String(bad));
    assert.throws(() => core.compareVersions(bad, '0.2.0'), /버전 형식/);
    assert.throws(() => core.isNewer('0.2.0', bad), /버전 형식/);
  }
  assert.deepEqual(core.parseVersion('0.2.15'), [0, 2, 15]);
});

// ---------- 파일 이름 ----------
test('설치 파일 이름: 폴더 없는 이름만 허용', () => {
  for (const ok of ['StandardAmature-Setup-0.2.15.exe', 'a.exe', 'Setup_1.exe']) {
    assert.equal(core.isSafeFileName(ok), true, ok);
  }
  const bad = [
    '../evil.exe',
    '..\\evil.exe',
    'sub/evil.exe',
    'sub\\evil.exe',
    '/evil.exe',
    'C:\\Windows\\evil.exe',
    'C:evil.exe',
    'a..exe',
    '..exe',
    '.hidden.exe',
    'setup.exe:stream',
    'setup.bat',
    'setup.exe.part',
    'setup',
    'has space.exe',
    'nul.exe',
    'COM1.exe',
    'update.json',
    `${'a'.repeat(200)}.exe`,
    '',
    null,
    42,
  ];
  for (const name of bad) assert.equal(core.isSafeFileName(name), false, String(name));
});

// ---------- update.json 검증 ----------
test('update.json: 올바른 내용은 필요한 값만 돌려준다', () => {
  const { info } = fakeRelease();
  assert.deepEqual(core.parseUpdateInfo(JSON.stringify({ ...info, extra: 'x' })), info);
  assert.deepEqual(core.parseUpdateInfo(info), info);
});

test('update.json: 이상한 내용은 거부한다', () => {
  const { info } = fakeRelease();
  const cases = [
    ['{', /읽을 수 없습니다/],
    ['null', /읽을 수 없습니다/],
    ['[]', /읽을 수 없습니다/],
    ['"text"', /읽을 수 없습니다/],
    [{ ...info, version: '0.2' }, /버전/],
    [{ ...info, version: 2 }, /버전/],
    [{ ...info, file: '../x.exe' }, /파일 이름/],
    [{ ...info, file: 'dir/x.exe' }, /파일 이름/],
    [{ ...info, file: 'dir\\x.exe' }, /파일 이름/],
    [{ ...info, file: undefined }, /파일 이름/],
    [{ ...info, size: 0 }, /크기/],
    [{ ...info, size: -5 }, /크기/],
    [{ ...info, size: 1.5 }, /크기/],
    [{ ...info, size: '300000' }, /크기/],
    [{ ...info, size: 3 * 1024 * 1024 * 1024 }, /크기/],
    [{ ...info, sha512: '' }, /sha512/],
    [{ ...info, sha512: 'abcd' }, /sha512/],
    [{ ...info, sha512: crypto.createHash('sha256').update('x').digest('base64') }, /sha512/],
    [{ ...info, sha512: crypto.createHash('sha512').update('x').digest('hex') }, /sha512/],
  ];
  for (const [input, pattern] of cases) {
    assert.throws(() => core.parseUpdateInfo(input), pattern, JSON.stringify(input));
  }
});

// ---------- sha512 ----------
test('sha512: 파일 계산(비동기 · 동기)과 비교', async () => {
  const dir = tmpDir('hash');
  const body = crypto.randomBytes(2.5 * 1024 * 1024);
  const file = path.join(dir, 'data.bin');
  fs.writeFileSync(file, body);
  const want = sha512(body);
  assert.equal(await core.sha512File(file), want);
  assert.equal(core.sha512FileSync(file), want);
  assert.equal(core.sameHash(want, want), true);
  assert.equal(core.sameHash(want, sha512(Buffer.from('다른 내용'))), false);
  assert.equal(core.sameHash(want, ''), false);
  assert.equal(core.sameHash('', ''), false, '형식이 틀린 값끼리는 같다고 보지 않는다');
  await assert.rejects(core.sha512File(path.join(dir, '없는 파일')));
  assert.equal(await core.isVerified(file, { size: body.length, sha512: want }), true);
  assert.equal(await core.isVerified(file, { size: body.length + 1, sha512: want }), false);
  assert.equal(await core.isVerified(path.join(dir, '없는 파일'), { size: 1, sha512: want }), false);
});

// ---------- update.json 받기 ----------
test('update.json 을 정해진 주소에서 받아 검사한다', async () => {
  const { info } = fakeRelease();
  const fetch = fakeFetch({ 'update.json': JSON.stringify(info) });
  assert.deepEqual(await core.fetchUpdateInfo(fetch), info);
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, 'https://github.com/delight0422/Standard-Amature/releases/latest/download/update.json');
  assert.equal(fetch.calls[0].init.cache, 'no-store');
});

test('update.json 받기 실패: 404 · 연결 실패 · 너무 큰 응답 · 응답 없음', async () => {
  await assert.rejects(core.fetchUpdateInfo(fakeFetch({})), /HTTP 404/);
  const offline = async () => {
    throw new Error('net::ERR_INTERNET_DISCONNECTED');
  };
  await assert.rejects(core.fetchUpdateInfo(offline), /연결하지 못했습니다.*ERR_INTERNET_DISCONNECTED/);
  await assert.rejects(core.fetchUpdateInfo(fakeFetch({ 'update.json': 'x'.repeat(100000) })), /너무 큽니다/);
  await assert.rejects(core.fetchUpdateInfo(fakeFetch({ 'update.json': '<html>' })), /읽을 수 없습니다/);
  const hang = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  await assert.rejects(core.fetchUpdateInfo(hang, { timeoutMs: 40 }), /응답이 없습니다/);
});

// ---------- 설치 파일 받기 ----------
test('설치 파일을 받아 sha512 가 맞으면 준비되고, 예전 설치 파일과 임시 파일은 지운다', async () => {
  const dir = tmpDir('download');
  const { body, info } = fakeRelease();
  fs.writeFileSync(path.join(dir, 'StandardAmature-Setup-0.2.3.exe'), 'old');
  fs.writeFileSync(path.join(dir, 'StandardAmature-Setup-0.2.3.exe.part'), 'half');
  fs.writeFileSync(path.join(dir, core.STATE_NAME), JSON.stringify({ version: '0.2.3', attempts: 1 }));
  const fetch = fakeFetch({ [info.file]: body });
  const file = await core.ensureInstaller(fetch, info, dir);
  assert.equal(file, path.join(dir, info.file));
  assert.ok(fs.readFileSync(file).equals(body));
  assert.deepEqual(fs.readdirSync(dir).sort(), [info.file, core.STATE_NAME].sort());
  assert.equal(fetch.calls[0].url, `${core.UPDATE_BASE_URL}/${info.file}`);
});

test('이미 받아 둔 같은 파일이 온전하면 다시 받지 않는다', async () => {
  const dir = tmpDir('reuse');
  const { body, info } = fakeRelease();
  fs.writeFileSync(path.join(dir, info.file), body);
  const fetch = fakeFetch({ [info.file]: body });
  assert.equal(await core.ensureInstaller(fetch, info, dir), path.join(dir, info.file));
  assert.equal(fetch.calls.length, 0);
});

test('받아 둔 파일이 깨져 있으면 새로 받는다', async () => {
  const dir = tmpDir('redo');
  const { body, info } = fakeRelease();
  const broken = Buffer.from(body);
  broken[10] ^= 0xff;
  fs.writeFileSync(path.join(dir, info.file), broken);
  const fetch = fakeFetch({ [info.file]: body });
  const file = await core.ensureInstaller(fetch, info, dir);
  assert.equal(fetch.calls.length, 1);
  assert.ok(fs.readFileSync(file).equals(body));
});

test('sha512 가 다르면 거부하고 아무 파일도 남기지 않는다', async () => {
  const dir = tmpDir('badhash');
  const { body, info } = fakeRelease();
  const tampered = Buffer.from(body);
  tampered[tampered.length - 1] ^= 0x01;
  await assert.rejects(core.ensureInstaller(fakeFetch({ [info.file]: tampered }), info, dir), /검증 실패/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('크기가 다르거나 서버 오류면 거부하고 임시 파일을 남기지 않는다', async () => {
  const dir = tmpDir('badsize');
  const { body, info } = fakeRelease();
  await assert.rejects(core.ensureInstaller(fakeFetch({ [info.file]: body.subarray(0, 1000) }), info, dir), /크기/);
  assert.deepEqual(fs.readdirSync(dir), []);
  const longer = Buffer.concat([body, Buffer.from('extra')]);
  await assert.rejects(core.ensureInstaller(fakeFetch({ [info.file]: longer }), info, dir), /크기/);
  assert.deepEqual(fs.readdirSync(dir), []);
  await assert.rejects(core.ensureInstaller(fakeFetch({}), info, dir), /HTTP 404/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('받다가 연결이 끊기거나 멈추면 임시 파일을 남기지 않는다', async () => {
  const dir = tmpDir('stall');
  const { body, info } = fakeRelease();
  // 앞부분만 보내고 끊기는 응답
  const broken = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(body.subarray(0, 50000));
          setTimeout(() => controller.error(new Error('net::ERR_CONNECTION_RESET')), 20);
        },
      })
    );
  await assert.rejects(core.ensureInstaller(fakeFetch({ [info.file]: broken }), info, dir), /ERR_CONNECTION_RESET/);
  assert.deepEqual(fs.readdirSync(dir), []);
  // 앞부분만 보내고 멈춰 버리는 응답 (실제 fetch 처럼 중단 신호가 오면 오류로 끝난다)
  const stalled = (init) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(body.subarray(0, 50000));
          init.signal.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      })
    );
  await assert.rejects(core.ensureInstaller(fakeFetch({ [info.file]: stalled }), info, dir, { idleMs: 60 }), /응답이 없어/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('정리: 남길 이름만 빼고 지운다. 폴더가 없어도 오류가 아니다', async () => {
  const dir = tmpDir('clean');
  for (const name of ['a.exe', 'b.exe.part', core.STATE_NAME]) fs.writeFileSync(path.join(dir, name), 'x');
  await core.cleanUpdatesDir(dir, ['a.exe']);
  assert.deepEqual(fs.readdirSync(dir), ['a.exe']);
  await core.cleanUpdatesDir(dir);
  assert.deepEqual(fs.readdirSync(dir), []);
  await core.cleanUpdatesDir(path.join(dir, '없는 폴더'));
});

// ---------- 설치 ----------
test('설치 파일 인자: 조용히 설치, 다시 켤 때만 --force-run', () => {
  assert.deepEqual(core.installerArgs({ restart: false }), ['--updated', '/S']);
  assert.deepEqual(core.installerArgs({ restart: true }), ['--updated', '/S', '--force-run']);
  assert.deepEqual(core.installerArgs({ restart: true, silent: false }), ['--updated', '--force-run']);
  assert.deepEqual(core.installerArgs(), ['--updated', '/S']);
});

test('설치 시도 횟수: 같은 버전이면 늘고, 다른 버전이면 1부터', () => {
  const dir = tmpDir('state');
  assert.equal(core.readInstallState(dir), null);
  assert.equal(core.noteInstallAttempt(dir, '0.2.15'), 1);
  assert.equal(core.noteInstallAttempt(dir, '0.2.15'), 2);
  assert.deepEqual(core.readInstallState(dir), { version: '0.2.15', attempts: 2 });
  assert.equal(core.noteInstallAttempt(dir, '0.2.16'), 1);
  fs.writeFileSync(path.join(dir, core.STATE_NAME), '깨진 내용');
  assert.equal(core.readInstallState(dir), null);
  assert.equal(core.noteInstallAttempt(dir, '0.2.16'), 1);
});

// ---------- CI 스크립트 ----------
test('make-update-info: 설치 파일로 update.json 을 만들고, 앱이 그대로 받아들인다', async () => {
  const dist = tmpDir('dist');
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
  pkg.version = '0.2.37';
  const body = crypto.randomBytes(123456);
  fs.writeFileSync(path.join(dist, 'StandardAmature-Setup-0.2.37.exe'), body);
  fs.writeFileSync(path.join(dist, 'StandardAmature-Setup-0.2.36.exe'), 'other');
  const { info, out } = await makeUpdateInfo({ pkg, distDir: dist });
  assert.equal(out, path.join(dist, 'update.json'));
  assert.deepEqual(info, { version: '0.2.37', file: 'StandardAmature-Setup-0.2.37.exe', size: 123456, sha512: sha512(body) });
  const text = fs.readFileSync(out, 'utf8');
  assert.deepEqual(core.parseUpdateInfo(text), info);

  // 만든 update.json 과 설치 파일을 그대로 서버에 올렸다고 치고 앱 쪽 흐름을 끝까지 돌려 본다.
  const fetch = fakeFetch({ 'update.json': text, [info.file]: body });
  const got = await core.fetchUpdateInfo(fetch);
  assert.equal(core.isNewer(got.version, '0.2.0'), true);
  const file = await core.ensureInstaller(fetch, got, tmpDir('dist-app'));
  assert.ok(fs.readFileSync(file).equals(body));
});

test('make-update-info: 설치 파일이 없거나 이름을 알 수 없으면 오류', async () => {
  const dist = tmpDir('dist-empty');
  const pkg = { version: '0.2.37', build: { nsis: { artifactName: 'StandardAmature-Setup-${version}.${ext}' } } };
  await assert.rejects(makeUpdateInfo({ pkg, distDir: dist }), /설치 파일이 없습니다/);
  await assert.rejects(makeUpdateInfo({ pkg: { version: '0.2.37' }, distDir: dist }), /artifactName/);
  fs.writeFileSync(path.join(dist, 'Standard Amature Setup 0.2.37.exe'), 'x');
  const spaced = { version: '0.2.37', build: { nsis: { artifactName: 'Standard Amature Setup ${version}.${ext}' } } };
  await assert.rejects(makeUpdateInfo({ pkg: spaced, distDir: dist }), /파일 이름/);
  assert.equal(fs.existsSync(path.join(dist, 'update.json')), false);
});
