#!/usr/bin/env node
'use strict';
// dist 의 설치 파일로 자동 업데이트 정보 파일(dist/update.json)을 만든다. CI 가 설치 파일과 함께 릴리스에 올린다.
// 설치된 앱은 이 파일의 버전으로 새 버전인지 판단하고, sha512 로 내려받은 설치 파일을 검증한다.
// 사용법: node scripts/make-update-info.js   (npm run dist 다음에)
const fs = require('fs');
const path = require('path');
const core = require('../src/main/updateCore');

/**
 * @param {{pkg:object, distDir:string}} opts pkg 는 package.json 내용
 * @returns {Promise<{info:{version:string, file:string, size:number, sha512:string}, out:string}>}
 */
async function makeUpdateInfo({ pkg, distDir }) {
  const pattern = pkg.build && pkg.build.nsis && pkg.build.nsis.artifactName;
  if (!pattern) throw new Error('package.json 에 build.nsis.artifactName 이 없습니다.');
  const file = pattern.replace(/\$\{version\}/g, pkg.version).replace(/\$\{ext\}/g, 'exe');
  const full = path.join(distDir, file);
  if (!fs.existsSync(full)) throw new Error(`설치 파일이 없습니다: ${full}`);
  // 앱이 받아들이는 형식인지 같은 검사를 거친다. (파일 이름에 공백 등이 있으면 여기서 멈춘다)
  const info = core.parseUpdateInfo({
    version: pkg.version,
    file,
    size: fs.statSync(full).size,
    sha512: await core.sha512File(full),
  });
  const out = path.join(distDir, core.INFO_NAME);
  fs.writeFileSync(out, `${JSON.stringify(info, null, 2)}\n`, 'utf8');
  return { info, out };
}

if (require.main === module) {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  makeUpdateInfo({ pkg, distDir: path.join(root, 'dist') })
    .then(({ info, out }) => {
      console.log(`[make-update-info] ${out}`);
      console.log(JSON.stringify(info, null, 2));
    })
    .catch((err) => {
      console.error(`[make-update-info] 실패: ${err.message}`);
      process.exit(1);
    });
}

module.exports = { makeUpdateInfo };
