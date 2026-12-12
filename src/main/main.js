'use strict';
const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const ff = require('./ffmpeg');
const { renameRetry } = require('./fsutil');
const { MediaServer } = require('./mediaServer');
const { MediaTools } = require('./mediaTools');
const { runExport, detectEncoders } = require('./exporter');
const { Updater } = require('./updater');

const APP_NAME = 'Standard Amature';
const PROJECT_EXT = 'saproj';
const VIDEO_EXTS = ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'wmv', 'flv', 'ts', 'mts', 'm2ts', 'mpg', 'mpeg', 'mxf', '3gp'];
const AUDIO_EXTS = ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wma', 'aiff', 'aif'];

// 재생 버튼 없이도 소리가 나도록(스페이스바 재생) 자동재생 제한을 끈다.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (process.env.SA_USER_DATA) app.setPath('userData', process.env.SA_USER_DATA);

/** @type {BrowserWindow|null} */
let win = null;
let server = null;
let tools = null;
let dirty = false;
let closing = false;
let exportController = null;
/** @type {Updater|null} */
let updater = null;

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function menuAction(action) {
  return () => send('menu', action);
}

function buildMenu() {
  // 단축키는 렌더러의 키 입력 처리 한 곳에서만 실행한다.
  // 메뉴에는 표시만 하고 등록하지 않아서, 글자를 입력하는 칸에서 키를 가로채지 않는다.
  const item = (label, action, accelerator) => ({
    label,
    accelerator,
    registerAccelerator: false,
    click: menuAction(action),
  });
  const template = [
    {
      label: '파일(&F)',
      submenu: [
        item('새 프로젝트', 'new', 'Ctrl+N'),
        item('프로젝트 열기…', 'open', 'Ctrl+O'),
        { type: 'separator' },
        item('저장', 'save', 'Ctrl+S'),
        item('다른 이름으로 저장…', 'save-as', 'Ctrl+Shift+S'),
        { type: 'separator' },
        item('미디어 가져오기…', 'import', 'Ctrl+I'),
        item('내보내기…', 'export', 'Ctrl+M'),
        { type: 'separator' },
        { label: '끝내기', role: 'quit' },
      ],
    },
    {
      label: '편집(&E)',
      submenu: [
        item('실행 취소', 'undo', 'Ctrl+Z'),
        item('다시 실행', 'redo', 'Ctrl+Shift+Z'),
        { type: 'separator' },
        item('재생헤드에서 자르기', 'split', 'Ctrl+K'),
        item('관통 편집 연결', 'join-through', 'Ctrl+J'),
        item('속도 조절…', 'speed', 'Ctrl+R'),
        item('삭제 (빈 자리 남김)', 'delete', 'Delete'),
        item('잔물결 삭제 (빈 자리 당김)', 'ripple-delete', 'Shift+Delete'),
        { type: 'separator' },
        item('앞부분 잘라내고 당기기', 'ripple-trim-prev', 'Q'),
        item('뒷부분 잘라내고 당기기', 'ripple-trim-next', 'W'),
        { type: 'separator' },
        item('모두 선택', 'select-all', 'Ctrl+A'),
      ],
    },
    {
      label: '보기(&V)',
      submenu: [
        item('타임라인 확대', 'zoom-in', '='),
        item('타임라인 축소', 'zoom-out', '-'),
        item('전체 보기', 'zoom-fit', '\\'),
        { type: 'separator' },
        item('스냅 켜기/끄기', 'toggle-snap', 'S'),
        { type: 'separator' },
        { label: '전체 화면', role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : [{ label: '개발자 도구', role: 'toggleDevTools' }]),
      ],
    },
    {
      label: '도움말(&H)',
      submenu: [
        item('단축키 보기', 'shortcuts', 'F1'),
        {
          label: '캐시 폴더 열기',
          click: () => shell.openPath(path.join(app.getPath('userData'), 'cache')),
        },
        { type: 'separator' },
        item('업데이트 확인', 'check-update'),
        { label: `버전 ${app.getVersion()}`, enabled: false },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: '#111111',
    show: false,
    title: APP_NAME,
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // 창 안에서 다른 페이지로 이동하거나 새 창을 여는 일을 막는다.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  win.on('close', (e) => {
    if (closing || !dirty || process.env.SA_SKIP_CLOSE_CONFIRM === '1') return;
    e.preventDefault();
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      buttons: ['저장', '저장 안 함', '취소'],
      defaultId: 0,
      cancelId: 2,
      title: APP_NAME,
      message: '변경한 내용을 저장할까요?',
      detail: '저장하지 않으면 마지막 저장 이후의 편집 내용이 사라집니다.',
      noLink: true,
    });
    if (choice === 0) send('menu', 'save-and-close');
    else if (choice === 1) {
      closing = true;
      win.close();
    } else if (updater) {
      // 취소: "다시 시작해서 업데이트"로 닫으려던 것이면 그것도 없던 일로 한다.
      updater.cancelRestart();
    }
  });
  // Windows 를 끄거나 로그오프하는 중에는 설치를 시작하지 않는다. (중간에 끊기면 설치가 망가진다)
  const skipUpdateInstall = () => {
    if (updater) updater.skipInstall();
  };
  win.on('query-session-end', skipUpdateInstall);
  win.on('session-end', skipUpdateInstall);
  win.on('closed', () => {
    win = null;
  });
}

function projectArg(argv) {
  return argv.find((a) => a.toLowerCase().endsWith(`.${PROJECT_EXT}`) && fs.existsSync(a)) || null;
}

async function describeMedia(filePath) {
  const info = await ff.probe(filePath);
  if (!info.video && !info.audio) throw new Error('영상이나 오디오가 들어 있지 않은 파일입니다.');
  if (!(info.duration > 0)) throw new Error('길이를 알 수 없는 파일입니다. (사진은 지원하지 않습니다)');
  const st = await fsp.stat(filePath);
  return {
    path: filePath,
    name: path.basename(filePath),
    size: st.size,
    url: server.register(filePath),
    duration: info.duration,
    formatName: info.formatName,
    video: info.video,
    audio: info.audio,
  };
}

function registerIpc() {
  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (_e, ...args) => {
      try {
        return { ok: true, value: await fn(...args) };
      } catch (err) {
        return {
          ok: false,
          error: err && err.message ? err.message : String(err),
          detail: err && err.detail,
          log: err && err.log,
          cancelled: ff.isAbort(err),
        };
      }
    });
  };

  handle('dialog:open-media', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: '미디어 가져오기',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '영상 · 오디오', extensions: [...VIDEO_EXTS, ...AUDIO_EXTS] },
        { name: '영상', extensions: VIDEO_EXTS },
        { name: '오디오', extensions: AUDIO_EXTS },
        { name: '모든 파일', extensions: ['*'] },
      ],
    });
    return res.canceled ? [] : res.filePaths;
  });

  handle('media:probe', (filePath) => describeMedia(filePath));
  handle('media:exists', (filePath) => fs.existsSync(filePath));
  handle('media:thumb', (filePath, timeSec, height) => tools.thumbnail(filePath, timeSec, height));
  handle('media:wave', async (filePath) => {
    const res = await tools.waveform(filePath);
    return { pps: res.pps, peaks: new Uint8Array(res.peaks) };
  });
  handle('media:proxy-existing', async (filePath, audioOnly) => {
    const file = await tools.existingProxy(filePath, !!audioOnly);
    return file ? server.register(file) : null;
  });
  handle('media:proxy', async (filePath, opts) => {
    const file = await tools.makeProxy(filePath, {
      audioOnly: !!(opts && opts.audioOnly),
      duration: opts && opts.duration,
      onProgress: (ratio) => send('media:proxy-progress', { path: filePath, ratio }),
    });
    return server.register(file);
  });
  handle('media:proxy-cancel', (filePath) => tools.cancelProxy(filePath));
  handle('media:proxy-delete', (filePath) => tools.deleteProxy(filePath));
  handle('media:locate', async (oldPath) => {
    const res = await dialog.showOpenDialog(win, {
      title: `파일 다시 연결: ${path.basename(oldPath)}`,
      defaultPath: path.basename(oldPath),
      properties: ['openFile'],
    });
    return res.canceled ? null : res.filePaths[0];
  });

  handle('project:save', async (filePath, json, saveAs) => {
    let target = filePath;
    if (!target || saveAs) {
      const res = await dialog.showSaveDialog(win, {
        title: '프로젝트 저장',
        defaultPath: target || `새 프로젝트.${PROJECT_EXT}`,
        filters: [{ name: 'Standard Amature 프로젝트', extensions: [PROJECT_EXT] }],
      });
      if (res.canceled || !res.filePath) return null;
      target = res.filePath;
    }
    const tmp = `${target}.tmp`;
    await fsp.writeFile(tmp, json, 'utf8');
    await renameRetry(tmp, target);
    return target;
  });
  handle('project:open', async (filePath) => {
    let target = filePath;
    if (!target) {
      const res = await dialog.showOpenDialog(win, {
        title: '프로젝트 열기',
        properties: ['openFile'],
        filters: [{ name: 'Standard Amature 프로젝트', extensions: [PROJECT_EXT] }],
      });
      if (res.canceled || !res.filePaths.length) return null;
      target = res.filePaths[0];
    }
    const json = await fsp.readFile(target, 'utf8');
    return { filePath: target, json };
  });
  handle('project:startup-file', () => projectArg(process.argv.slice(1)));

  handle('export:choose', async (defaultPath) => {
    const res = await dialog.showSaveDialog(win, {
      title: '내보낼 파일 위치',
      defaultPath: defaultPath || path.join(app.getPath('videos'), '내보내기.mp4'),
      filters: [{ name: 'MP4 영상', extensions: ['mp4'] }],
    });
    if (res.canceled || !res.filePath) return null;
    return res.filePath.toLowerCase().endsWith('.mp4') ? res.filePath : `${res.filePath}.mp4`;
  });
  handle('export:default-dir', () => app.getPath('videos'));
  handle('export:encoders', () => detectEncoders());
  handle('export:start', async (project, options) => {
    if (exportController) throw new Error('이미 내보내는 중입니다.');
    exportController = new AbortController();
    try {
      return await runExport({
        project,
        options,
        signal: exportController.signal,
        onProgress: (p) => send('export:progress', p),
      });
    } finally {
      exportController = null;
    }
  });
  handle('export:cancel', () => {
    if (exportController) exportController.abort();
  });

  handle('shell:show', (filePath) => shell.showItemInFolder(filePath));
  handle('shell:open', (filePath) => shell.openPath(filePath));
  handle('app:state', (state) => {
    dirty = !!state.dirty;
    if (win) win.setTitle(`${state.dirty ? '● ' : ''}${state.name || '새 프로젝트'} - ${APP_NAME}`);
  });
  handle('app:close-now', () => {
    closing = true;
    if (win) win.close();
  });
  handle('app:confirm', async (opts) => {
    const res = await dialog.showMessageBox(win, {
      type: opts.type || 'question',
      buttons: opts.buttons || ['확인', '취소'],
      defaultId: 0,
      cancelId: (opts.buttons || ['확인', '취소']).length - 1,
      title: APP_NAME,
      message: opts.message || '',
      detail: opts.detail || '',
      noLink: true,
    });
    return res.response;
  });

  handle('update:check', () => updater.check(true));
  handle('update:restart', () => {
    if (exportController) throw new Error('내보내기가 끝난 뒤 다시 시작하세요.');
    updater.requestRestart();
    // 평소 창을 닫을 때와 같은 흐름(위의 win.on('close') 저장 확인)을 그대로 거친다.
    // 실제 설치는 앱이 끝나는 시점(아래 app.on('quit'))에 한다.
    if (win) win.close();
  });
  handle('update:cancel-restart', () => updater.cancelRestart());
}

const gotLock = process.env.SA_NO_SINGLE_INSTANCE === '1' || app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    const file = projectArg(argv.slice(1));
    if (file) send('open-project-file', file);
  });

  app.whenReady().then(async () => {
    server = new MediaServer();
    await server.start();
    tools = new MediaTools(path.join(app.getPath('userData'), 'cache'));
    updater = new Updater({
      onReady: (info) => send('update:ready', info),
      onError: (message) => send('update:error', message),
    });
    registerIpc();
    buildMenu();
    createWindow();
    updater.start();
  });

  app.on('window-all-closed', () => {
    if (exportController) exportController.abort();
    if (tools) tools.cancelAll();
    if (server) server.stop();
    app.quit();
  });

  // 앱이 실제로 끝나는 시점. 받아 둔 업데이트가 있으면 여기서 설치 파일을 띄운다.
  // ("끝내기" 메뉴로 끝날 때는 window-all-closed 가 오지 않아서 quit 에서 처리한다)
  app.on('quit', (_e, exitCode) => {
    if (!updater || exitCode !== 0) return;
    // 설치 파일이 프로그램 폴더의 ffmpeg 를 바꿀 수 있게, 돌고 있던 작업부터 멈춘다.
    if (exportController) exportController.abort();
    if (tools) tools.cancelAll();
    updater.installOnQuit();
  });
}
