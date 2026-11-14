'use strict';
// 윈도우에서는 방금 만든 파일을 백신이나 탐색기가 잠깐 잡고 있어서
// 이름 바꾸기/삭제가 EPERM · EBUSY 로 실패하는 일이 흔하다. 잠깐씩 기다리며 다시 시도한다.
const fsp = require('fs').promises;

const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function renameRetry(from, to, tries = 12) {
  for (let i = 0; ; i++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (err) {
      if (i >= tries || !RETRYABLE.has(err.code)) throw err;
      await sleep(120 + i * 60);
    }
  }
}

function removeTree(target) {
  return fsp.rm(target, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
}

module.exports = { renameRetry, removeTree };
