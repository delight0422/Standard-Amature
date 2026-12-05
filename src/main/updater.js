'use strict';
// 자동 업데이트: 켤 때 새 버전 확인 → 뒤에서 내려받기 → 끌 때(또는 "다시 시작해서 업데이트") 설치.
// 판단과 검증은 updateCore.js 에 있고, 여기는 그것을 Electron 에 이어 붙인다.
const { app, net } = require('electron');
const path = require('path');
const { spawn } = require('child_process');
const core = require('./updateCore');

const FIRST_CHECK_MS = 15 * 1000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
// 화면 없는 설치를 이만큼 시도했는데도 버전이 그대로면, 다음부터는 설치 화면을 보여 준다.
const MAX_SILENT_TRIES = 2;

class Updater {
  /**
   * @param {{onReady:(info:{version:string, silent:boolean})=>void, onError:(message:string)=>void}} hooks
   *   onReady: 설치 파일이 준비됨. onError: 직접 "업데이트 확인"을 누른 뒤 내려받기가 실패함.
   */
  constructor(hooks) {
    this.hooks = hooks;
    this.dir = path.join(app.getPath('userData'), 'updates');
    this.fetch = (url, init) => net.fetch(url, init);
    /** @type {{version:string, file:string, sha512:string, silent:boolean}|null} 검증을 마친 설치 파일 */
    this.ready = null;
    this.checking = null;
    this.downloading = null;
    this.reportErrors = false;
    this.restartRequested = false;
    this.skipped = false;
    this.launched = false;
  }

  get enabled() {
    return app.isPackaged && process.platform === 'win32' && process.env.SA_DISABLE_UPDATE !== '1';
  }

  /** 시작 15초 뒤 한 번, 그 뒤 6시간마다 확인한다. 자동 확인 중 생긴 오류는 조용히 넘긴다. */
  start() {
    if (!this.enabled) return;
    const quiet = () => this.check(false).catch(() => {});
    setTimeout(quiet, FIRST_CHECK_MS);
    setInterval(quiet, CHECK_EVERY_MS);
  }

  /**
   * 새 버전이 있는지 확인하고, 있으면 뒤에서 내려받기 시작한다.
   * @param {boolean} manual 사용자가 메뉴에서 직접 눌렀는지
   * @returns {Promise<{status:'disabled'|'latest'|'downloading'|'ready', version?:string, silent?:boolean}>}
   */
  async check(manual) {
    if (!this.enabled) return { status: 'disabled' };
    if (this.ready) return { status: 'ready', version: this.ready.version, silent: this.ready.silent };
    if (manual) this.reportErrors = true;
    if (this.downloading) return { status: 'downloading', version: this.downloading };
    if (!this.checking) {
      this.checking = this.lookup().finally(() => {
        this.checking = null;
      });
    }
    return this.checking;
  }

  async lookup() {
    let info;
    try {
      info = await core.fetchUpdateInfo(this.fetch);
    } catch (err) {
      this.reportErrors = false;
      throw err;
    }
    const current = app.getVersion();
    if (!core.isNewer(info.version, current)) {
      this.reportErrors = false;
      // 이미 설치를 마친 예전 설치 파일은 필요 없으니 지운다.
      core.cleanUpdatesDir(this.dir).catch(() => {});
      return { status: 'latest', version: current };
    }
    this.downloading = info.version;
    this.download(info);
    return { status: 'downloading', version: info.version };
  }

  async download(info) {
    try {
      const file = await core.ensureInstaller(this.fetch, info, this.dir);
      const state = core.readInstallState(this.dir);
      const silent = !(state && state.version === info.version && state.attempts >= MAX_SILENT_TRIES);
      this.ready = { version: info.version, file, sha512: info.sha512, silent };
      this.hooks.onReady({ version: info.version, silent });
    } catch (err) {
      if (this.reportErrors) this.hooks.onError(err && err.message ? err.message : String(err));
    } finally {
      this.downloading = null;
      this.reportErrors = false;
    }
  }

  /** "다시 시작해서 업데이트": 창이 닫히고 앱이 끝나면 설치한 뒤 다시 켜지도록 표시해 둔다. */
  requestRestart() {
    if (!this.ready) throw new Error('아직 업데이트가 준비되지 않았습니다.');
    this.restartRequested = true;
  }

  /** 저장 확인에서 취소했을 때. 다음에 그냥 끄면 다시 켜지 않고 설치만 한다. */
  cancelRestart() {
    this.restartRequested = false;
  }

  /** Windows 를 끄는 중처럼 설치가 중간에 끊길 수 있을 때는 이번에는 설치하지 않는다. */
  skipInstall() {
    this.skipped = true;
  }

  /**
   * 앱이 끝나는 시점에 부른다. 받아 둔 설치 파일이 있으면 띄운다.
   * @returns {boolean} 설치 파일을 띄웠는지
   */
  installOnQuit() {
    const ready = this.ready;
    if (!ready || this.skipped || this.launched) return false;
    const restart = this.restartRequested;
    // 화면 없는 설치가 거듭 실패했으면, 버튼을 눌렀을 때만 설치 화면을 띄운다.
    if (!ready.silent && !restart) return false;
    try {
      // 받아 둔 뒤에 파일이 바뀌었을 수 있으니 실행 직전에 한 번 더 확인한다.
      if (!core.sameHash(core.sha512FileSync(ready.file), ready.sha512)) return false;
      try {
        core.noteInstallAttempt(this.dir, ready.version);
      } catch {
        // 횟수를 못 적어도 설치는 진행한다.
      }
      const child = spawn(ready.file, core.installerArgs({ restart, silent: ready.silent }), {
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', () => {});
      child.unref();
      this.launched = true;
      return true;
    } catch {
      return false;
    }
  }
}

module.exports = { Updater };
