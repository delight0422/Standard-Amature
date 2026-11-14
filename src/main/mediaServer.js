'use strict';
// 미리보기용 로컬 미디어 서버.
// 큰 영상 파일을 <video> 가 필요한 구간만 읽도록 Range 요청을 처리한다.
// 127.0.0.1 에만 열고, 주소에 무작위 토큰을 넣어 다른 프로그램이 추측할 수 없게 한다.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TYPES = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
};

class MediaServer {
  constructor() {
    this.token = crypto.randomBytes(16).toString('hex');
    this.byId = new Map();
    this.byPath = new Map();
    this.nextId = 1;
    this.port = 0;
    this.server = null;
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this.handle(req, res));
      this.server.on('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.port = this.server.address().port;
        resolve(this.port);
      });
    });
  }

  stop() {
    if (this.server) this.server.close();
    this.server = null;
  }

  /** 파일을 등록하고 미리보기 주소를 돌려준다. */
  register(filePath) {
    let id = this.byPath.get(filePath);
    if (!id) {
      id = String(this.nextId++);
      this.byPath.set(filePath, id);
      this.byId.set(id, filePath);
    }
    const ext = path.extname(filePath).toLowerCase() || '.bin';
    return `http://127.0.0.1:${this.port}/${this.token}/${id}/media${ext}`;
  }

  handle(req, res) {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Range',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, cors);
      res.end();
      return;
    }
    const parts = (req.url || '').split('?')[0].split('/').filter(Boolean);
    const filePath = parts[0] === this.token ? this.byId.get(parts[1]) : undefined;
    if (!filePath) {
      res.writeHead(404, cors);
      res.end();
      return;
    }
    fs.stat(filePath, (err, st) => {
      if (err || !st.isFile()) {
        res.writeHead(404, cors);
        res.end();
        return;
      }
      const size = st.size;
      const type = TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
      const headers = {
        ...cors,
        'Content-Type': type,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      };
      let start = 0;
      let end = size - 1;
      let status = 200;
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
        if (!m || (m[1] === '' && m[2] === '')) {
          res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` });
          res.end();
          return;
        }
        if (m[1] === '') {
          const suffix = Number(m[2]);
          start = Math.max(0, size - suffix);
        } else {
          start = Number(m[1]);
          if (m[2] !== '') end = Math.min(Number(m[2]), size - 1);
        }
        if (start > end || start >= size) {
          res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` });
          res.end();
          return;
        }
        status = 206;
        headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      }
      headers['Content-Length'] = size === 0 ? 0 : end - start + 1;
      res.writeHead(status, headers);
      if (req.method === 'HEAD' || size === 0) {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath, { start, end, highWaterMark: 1 << 20 });
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    });
  }
}

module.exports = { MediaServer };
