'use strict';
// 자동 업데이트의 핵심 로직: 버전 비교, update.json 검증, 설치 파일 내려받기와 sha512 확인.
// Electron 을 쓰지 않아서 단위 테스트(test/unit/updater.test.js)와 CI 스크립트에서도 그대로 쓴다.
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { renameRetry, removeTree } = require('./fsutil');

// 업데이트 파일을 받아 오는 곳. 주소는 이 상수 하나로만 정한다.
const UPDATE_BASE_URL = 'https://github.com/delight0422/Standard-Amature/releases/latest/download';
const INFO_NAME = 'update.json';
// 설치를 몇 번 시도했는지 적어 두는 파일 (updates 폴더 안).
const STATE_NAME = 'install-state.json';
const MAX_INFO_BYTES = 64 * 1024;
const MAX_INSTALLER_BYTES = 2 * 1024 * 1024 * 1024;

// ---------- 버전 ----------
/** "0.2.15" → [0, 2, 15]. 숫자 세 개가 아니면 null. */
function parseVersion(text) {
  const m = typeof text === 'string' ? /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/.exec(text) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** a 가 더 높으면 1, 같으면 0, 낮으면 -1. */
function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) throw new Error(`버전 형식이 올바르지 않습니다: ${x ? b : a}`);
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  }
  return 0;
}

function isNewer(remote, current) {
  return compareVersions(remote, current) > 0;
}

// ---------- update.json ----------
/** 설치 파일 이름은 폴더 없이 이름만 허용한다. 경로 구분자 · ".." · 공백 · 특수문자는 모두 거부. */
function isSafeFileName(name) {
  if (typeof name !== 'string' || name.length > 120) return false;
  if (name.includes('..')) return false;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._-]*\.exe$/.test(name);
}

/** base64 로 적힌 sha512 를 64바이트 버퍼로. 형식이 다르면 null. */
function decodeHash(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(text)) return null;
  const buf = Buffer.from(text, 'base64');
  return buf.length === 64 ? buf : null;
}

function sameHash(a, b) {
  const x = decodeHash(a);
  const y = decodeHash(b);
  return !!x && !!y && x.equals(y);
}

/**
 * update.json 내용을 검사해서 필요한 값만 돌려준다. 하나라도 이상하면 오류.
 * @param {string|object} input JSON 글자 또는 이미 읽은 객체
 * @returns {{version:string, file:string, size:number, sha512:string}}
 */
function parseUpdateInfo(input) {
  let data = input;
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input);
    } catch {
      throw new Error('업데이트 정보를 읽을 수 없습니다.');
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('업데이트 정보를 읽을 수 없습니다.');
  const { version, file, size, sha512 } = data;
  if (!parseVersion(version)) throw new Error('업데이트 정보의 버전이 올바르지 않습니다.');
  if (!isSafeFileName(file)) throw new Error('업데이트 정보의 파일 이름이 올바르지 않습니다.');
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_INSTALLER_BYTES) {
    throw new Error('업데이트 정보의 파일 크기가 올바르지 않습니다.');
  }
  if (!decodeHash(sha512)) throw new Error('업데이트 정보의 검증 값(sha512)이 올바르지 않습니다.');
  return { version, file, size, sha512 };
}

// ---------- sha512 ----------
/** 파일의 sha512 (base64). */
function sha512File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha512');
    fs.createReadStream(file)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('base64')));
  });
}

/** 앱이 끝나는 순간처럼 기다릴 수 없는 곳에서 쓰는 동기 버전. */
function sha512FileSync(file) {
  const hash = crypto.createHash('sha512');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('base64');
}

/** 받아 둔 파일이 크기와 sha512 까지 맞는지. */
async function isVerified(file, info) {
  try {
    const st = await fsp.stat(file);
    if (!st.isFile() || st.size !== info.size) return false;
    return sameHash(await sha512File(file), info.sha512);
  } catch {
    return false;
  }
}

// ---------- 내려받기 ----------
/** 응답이 ms 동안 멈추면 연결을 끊는 신호. touch() 를 부를 때마다 시간을 다시 잰다. */
function idleAbort(ms) {
  const controller = new AbortController();
  let timer = null;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), ms);
  };
  touch();
  return { signal: controller.signal, touch, done: () => clearTimeout(timer) };
}

/** @param {(url:string, init:object)=>Promise<Response>} fetchFn Electron 의 net.fetch (테스트에서는 가짜) */
async function request(fetchFn, url, signal) {
  let res;
  try {
    res = await fetchFn(url, { redirect: 'follow', cache: 'no-store', signal });
  } catch (err) {
    throw new Error(`서버에 연결하지 못했습니다. (${err && err.message ? err.message : err})`);
  }
  // 리다이렉트를 따라간 뒤의 주소도 https 여야 한다.
  const safe = !res.url || /^https:/i.test(res.url);
  if (!res.ok || !res.body || !safe) {
    if (res.body) res.body.cancel().catch(() => {});
    throw new Error(safe ? `서버에서 파일을 받지 못했습니다. (HTTP ${res.status})` : '안전하지 않은 주소로 연결되었습니다.');
  }
  return res;
}

/** 최신 릴리스의 update.json 을 읽어 검사한 값을 돌려준다. */
async function fetchUpdateInfo(fetchFn, { timeoutMs = 20000 } = {}) {
  const idle = idleAbort(timeoutMs);
  try {
    const res = await request(fetchFn, `${UPDATE_BASE_URL}/${INFO_NAME}`, idle.signal);
    const chunks = [];
    let total = 0;
    for await (const chunk of Readable.fromWeb(res.body)) {
      total += chunk.length;
      if (total > MAX_INFO_BYTES) throw new Error('업데이트 정보가 너무 큽니다.');
      chunks.push(chunk);
    }
    return parseUpdateInfo(Buffer.concat(chunks).toString('utf8'));
  } catch (err) {
    throw idle.signal.aborted ? new Error('서버 응답이 없습니다.') : err;
  } finally {
    idle.done();
  }
}

/** dir 안에서 keep 에 없는 것을 모두 지운다. (예전에 받아 둔 설치 파일, 받다 만 임시 파일) */
async function cleanUpdatesDir(dir, keep = []) {
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (keep.includes(name)) continue;
    // 아직 쓰이고 있어서 못 지운 파일은 다음 확인 때 다시 지운다.
    await fsp.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 설치 파일을 dir 에 준비한다. 이미 받아 둔 같은 파일이 온전하면 그대로 쓰고, 아니면 새로 받는다.
 * sha512 가 맞는 파일만 남기고, 받다가 실패하면 임시 파일을 지운다.
 * @returns {Promise<string>} 검증을 마친 설치 파일 경로
 */
async function ensureInstaller(fetchFn, info, dir, { idleMs = 60000 } = {}) {
  await fsp.mkdir(dir, { recursive: true });
  await cleanUpdatesDir(dir, [info.file, STATE_NAME]);
  const dest = path.join(dir, info.file);
  if (await isVerified(dest, info)) return dest;
  await removeTree(dest);

  const part = `${dest}.part`;
  const sizeError = () => new Error('내려받은 파일의 크기가 업데이트 정보와 다릅니다.');
  const idle = idleAbort(idleMs);
  try {
    const res = await request(fetchFn, `${UPDATE_BASE_URL}/${info.file}`, idle.signal);
    const hash = crypto.createHash('sha512');
    let received = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        received += chunk.length;
        if (received > info.size) {
          cb(sizeError());
          return;
        }
        idle.touch();
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(part));
    if (received !== info.size) throw sizeError();
    if (!sameHash(hash.digest('base64'), info.sha512)) throw new Error('내려받은 파일이 원본과 다릅니다. (검증 실패)');
    await renameRetry(part, dest);
    return dest;
  } catch (err) {
    await removeTree(part).catch(() => {});
    throw idle.signal.aborted ? new Error('서버 응답이 없어 내려받기를 멈췄습니다.') : err;
  } finally {
    idle.done();
  }
}

// ---------- 설치 ----------
/**
 * electron-builder 가 만든 NSIS 설치 파일에 넘기는 인자.
 * --updated: 업데이트 설치(바로가기 등 유지), /S: 화면 없이 설치, --force-run: 설치 뒤 앱을 다시 켬.
 */
function installerArgs({ restart = false, silent = true } = {}) {
  return ['--updated', ...(silent ? ['/S'] : []), ...(restart ? ['--force-run'] : [])];
}

/** @returns {{version:string, attempts:number}|null} */
function readInstallState(dir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, STATE_NAME), 'utf8'));
    if (data && parseVersion(data.version) && Number.isSafeInteger(data.attempts) && data.attempts > 0) {
      return { version: data.version, attempts: data.attempts };
    }
  } catch {
    // 파일이 없거나 깨졌으면 시도한 적이 없는 것으로 본다.
  }
  return null;
}

/** 이 버전의 설치를 한 번 더 시도했다고 적는다. 지금까지 시도한 횟수를 돌려준다. */
function noteInstallAttempt(dir, version) {
  const prev = readInstallState(dir);
  const attempts = prev && prev.version === version ? prev.attempts + 1 : 1;
  fs.writeFileSync(path.join(dir, STATE_NAME), JSON.stringify({ version, attempts }), 'utf8');
  return attempts;
}

module.exports = {
  UPDATE_BASE_URL,
  INFO_NAME,
  STATE_NAME,
  parseVersion,
  compareVersions,
  isNewer,
  isSafeFileName,
  sameHash,
  parseUpdateInfo,
  sha512File,
  sha512FileSync,
  isVerified,
  fetchUpdateInfo,
  cleanUpdatesDir,
  ensureInstaller,
  installerArgs,
  readInstallState,
  noteInstallAttempt,
};
