#!/usr/bin/env node
'use strict';
// build/icon.svg 를 build/icon.png (512×512) 로 바꾼다. 아이콘을 고쳤을 때만 다시 돌리면 된다.
// 사용법: node scripts/make-icon.js   (playwright 와 크로미움이 설치된 환경 필요)
const path = require('path');
const fs = require('fs');

(async () => {
  const { chromium } = require('playwright');
  const svg = fs.readFileSync(path.join(__dirname, '..', 'build', 'icon.svg'), 'utf8');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 512, height: 512 } });
  await page.setContent(
    `<html><body style="margin:0;background:transparent">${svg}</body></html>`
  );
  await page.screenshot({ path: path.join(__dirname, '..', 'build', 'icon.png'), omitBackground: true });
  await browser.close();
  console.log('build/icon.png 생성');
})();
