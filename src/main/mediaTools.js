'use strict';
// 썸네일 · 파형 · 프록시(미리보기용 가벼운 사본) 만들기. 결과는 캐시 폴더에 저장한다.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const ff = require('./ffmpeg');
const { renameRetry, removeTree } = require('./fsutil');

const WAVE_RATE = 8000; // 파형 계산용 샘플레이트
const WAVE_PPS = 50; // 초당 파형 값 개수

class Queue {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.waiting = [];
  }
  add(fn) {
    return new Promise((resolve, reject) => {
      this.waiting.push({ fn, resolve, reject });
      this.next();
    });
  }
  next() {
    while (this.active < this.limit && this.waiting.length) {
      const job = this.waiting.shift();
      this.active++;
      Promise.resolve()
        .then(job.fn)
        .then(job.resolve, job.reject)
        .finally(() => {
          this.active--;
          this.next();
        });
    }
  }
}

class MediaTools {
  /** @param {string} cacheDir */
  constructor(cacheDir) {
    this.cacheDir = cacheDir;
    this.thumbQueue = new Queue(2);
    this.waveQueue = new Queue(1);
    this.proxyQueue = new Queue(1);
    this.proxyJobs = new Map(); // path → { controller, promise }
    this.waveJobs = new Map();
    for (const sub of ['thumbs', 'waves', 'proxies']) {
      fs.mkdirSync(path.join(cacheDir, sub), { recursive: true });
    }
  }

  /** 경로 + 크기 + 수정시각으로 캐시 키를 만든다. 파일이 바뀌면 키도 바뀐다. */
  async key(filePath) {
    const st = await fsp.stat(filePath);
    return crypto
      .createHash('sha1')
      .update(`${filePath}|${st.size}|${Math.round(st.mtimeMs)}`)
      .digest('hex');
  }

  /** 지정한 시각의 프레임을 작은 JPEG 로 뽑아 data URL 로 돌려준다. */
  async thumbnail(filePath, timeSec = 0, height = 90) {
    const key = await this.key(filePath);
    const file = path.join(this.cacheDir, 'thumbs', `${key}_${Math.round(timeSec * 1000)}_${height}.jpg`);
    if (!fs.existsSync(file)) {
      await this.thumbQueue.add(async () => {
        if (fs.existsSync(file)) return;
        const tmp = `${file}.${process.pid}.part.jpg`;
        const res = await ff.run(ff.resolveBinary('ffmpeg'), [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-ss', Math.max(0, timeSec).toFixed(3),
          '-i', filePath,
          '-map', '0:v:0',
          '-frames:v', '1',
          '-vf', `scale=-2:${height}`,
          '-q:v', '5',
          tmp,
        ]);
        if (res.code !== 0 || !fs.existsSync(tmp)) {
          await removeTree(tmp).catch(() => {});
          throw new Error('썸네일을 만들 수 없습니다.');
        }
        await renameRetry(tmp, file);
      });
    }
    const buf = await fsp.readFile(file);
    return `data:image/jpeg;base64,${buf.toString('base64')}`;
  }

  /** 오디오 파형(구간별 최대 진폭, 0~255)을 계산한다. */
  async waveform(filePath) {
    const key = await this.key(filePath);
    const file = path.join(this.cacheDir, 'waves', `${key}.bin`);
    if (fs.existsSync(file)) {
      return { pps: WAVE_PPS, peaks: await fsp.readFile(file) };
    }
    if (this.waveJobs.has(file)) return this.waveJobs.get(file);
    const job = this.waveQueue
      .add(async () => {
        const bucket = WAVE_RATE / WAVE_PPS;
        const peaks = [];
        let max = 0;
        let count = 0;
        let leftover = null;
        const res = await ff.run(
          ff.resolveBinary('ffmpeg'),
          [
            '-hide_banner', '-loglevel', 'error', '-nostdin',
            '-i', filePath,
            '-vn', '-sn', '-dn',
            '-map', '0:a:0',
            '-ac', '1', '-ar', String(WAVE_RATE),
            '-f', 's16le', '-',
          ],
          {
            onData: (chunk) => {
              let buf = chunk;
              if (leftover) {
                buf = Buffer.concat([leftover, chunk]);
                leftover = null;
              }
              const n = buf.length >> 1;
              for (let i = 0; i < n; i++) {
                const v = Math.abs(buf.readInt16LE(i * 2));
                if (v > max) max = v;
                if (++count === bucket) {
                  peaks.push(Math.min(255, Math.round(Math.sqrt(max / 32768) * 255)));
                  max = 0;
                  count = 0;
                }
              }
              if (buf.length & 1) leftover = buf.subarray(buf.length - 1);
            },
          }
        );
        if (res.code !== 0) throw new Error('파형을 만들 수 없습니다.');
        if (count > 0) peaks.push(Math.min(255, Math.round(Math.sqrt(max / 32768) * 255)));
        const out = Buffer.from(peaks);
        await fsp.writeFile(file, out);
        return { pps: WAVE_PPS, peaks: out };
      })
      .finally(() => this.waveJobs.delete(file));
    this.waveJobs.set(file, job);
    return job;
  }

  async proxyFile(filePath, audioOnly) {
    const key = await this.key(filePath);
    return path.join(this.cacheDir, 'proxies', `${key}${audioOnly ? '.m4a' : '.mp4'}`);
  }

  /** 이미 만들어 둔 프록시가 있으면 그 경로. */
  async existingProxy(filePath, audioOnly) {
    try {
      const file = await this.proxyFile(filePath, audioOnly);
      return fs.existsSync(file) ? file : null;
    } catch {
      return null;
    }
  }

  /**
   * 미리보기용 프록시를 만든다. 원본은 건드리지 않고, 내보낼 때는 항상 원본을 쓴다.
   * @param {string} filePath
   * @param {{audioOnly?:boolean, duration?:number, onProgress?:(ratio:number)=>void}} opts
   */
  async makeProxy(filePath, opts = {}) {
    const audioOnly = !!opts.audioOnly;
    const file = await this.proxyFile(filePath, audioOnly);
    if (fs.existsSync(file)) return file;
    const existing = this.proxyJobs.get(filePath);
    if (existing) return existing.promise;

    const controller = new AbortController();
    const promise = this.proxyQueue
      .add(async () => {
        if (fs.existsSync(file)) return file;
        const tmp = `${file}.part${audioOnly ? '.m4a' : '.mp4'}`;
        const args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', filePath];
        if (audioOnly) {
          args.push('-vn', '-sn', '-dn', '-map', '0:a:0');
        } else {
          args.push(
            '-sn', '-dn',
            '-map', '0:v:0', '-map', '0:a:0?',
            '-vf', "scale=-2:'min(540,ih)'",
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '27', '-g', '12', '-pix_fmt', 'yuv420p'
          );
        }
        args.push(
          '-af', 'aresample=async=1:first_pts=0',
          '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-ar', '48000',
          '-movflags', '+faststart',
          '-progress', 'pipe:1', '-nostats',
          tmp
        );
        try {
          const res = await ff.run(ff.resolveBinary('ffmpeg'), args, {
            signal: controller.signal,
            collect: false,
            onStdout: ff.progressParser((p) => {
              if (opts.onProgress && opts.duration > 0) {
                opts.onProgress(Math.max(0, Math.min(1, p.seconds / opts.duration)));
              }
            }),
          });
          if (res.code !== 0) {
            throw new Error(ff.tailLines(res.stderr, 4) || '프록시를 만들 수 없습니다.');
          }
          await renameRetry(tmp, file);
          return file;
        } catch (err) {
          await removeTree(tmp).catch(() => {});
          throw err;
        }
      })
      .finally(() => this.proxyJobs.delete(filePath));
    this.proxyJobs.set(filePath, { controller, promise });
    return promise;
  }

  cancelProxy(filePath) {
    const job = this.proxyJobs.get(filePath);
    if (job) job.controller.abort();
  }

  cancelAll() {
    for (const job of this.proxyJobs.values()) job.controller.abort();
  }

  async deleteProxy(filePath) {
    for (const audioOnly of [false, true]) {
      const file = await this.existingProxy(filePath, audioOnly);
      if (file) await removeTree(file);
    }
  }
}

module.exports = { MediaTools, WAVE_PPS };
