#!/usr/bin/env node
'use strict';
// 현재 플랫폼용 ffmpeg / ffprobe 정적 빌드를 vendor/bin 에 내려받는다.
// 패키징할 때 이 폴더가 앱의 resources/bin 으로 들어간다.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');
const { execFileSync } = require('child_process');

const RELEASE = 'b6.1.1';
const BASE =
  process.env.SA_FFMPEG_BASE_URL ||
  `https://github.com/eugeneware/ffmpeg-static/releases/download/${RELEASE}`;
const platform = process.env.npm_config_platform || process.platform;
const arch = process.env.npm_config_arch || process.arch;
const required = process.env.SA_FFMPEG_REQUIRED === '1';
const outDir = path.join(__dirname, '..', 'vendor', 'bin');
const exe = platform === 'win32' ? '.exe' : '';

async function download(name) {
  const dest = path.join(outDir, name + exe);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1024 * 1024) {
    console.log(`[fetch-ffmpeg] ${name}: 이미 있음`);
    return;
  }
  const url = `${BASE}/${name}-${platform}-${arch}.gz`;
  console.log(`[fetch-ffmpeg] ${name}: ${url}`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} (${url})`);
  const tmp = dest + '.part';
  await pipeline(Readable.fromWeb(res.body), zlib.createGunzip(), fs.createWriteStream(tmp));
  fs.renameSync(tmp, dest);
  if (platform !== 'win32') fs.chmodSync(dest, 0o755);
  if (platform === process.platform && arch === process.arch) {
    const out = execFileSync(dest, ['-version'], { encoding: 'utf8' });
    console.log(`[fetch-ffmpeg] ${out.split('\n')[0]}`);
  }
}

(async () => {
  if (process.env.SA_SKIP_FFMPEG_DOWNLOAD === '1') {
    console.log('[fetch-ffmpeg] 건너뜀 (SA_SKIP_FFMPEG_DOWNLOAD=1)');
    return;
  }
  fs.mkdirSync(outDir, { recursive: true });
  try {
    await download('ffmpeg');
    await download('ffprobe');
  } catch (err) {
    console.warn(`[fetch-ffmpeg] 내려받기 실패: ${err.message}`);
    console.warn('[fetch-ffmpeg] PATH 에 있는 ffmpeg/ffprobe 를 대신 사용합니다.');
    if (required) process.exit(1);
  }
})();
