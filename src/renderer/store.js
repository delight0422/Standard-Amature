// 앱 상태 한 곳 모음 + 실행 취소 기록.
import { createProject } from './model.js';

const HISTORY_LIMIT = 200;

class Store {
  constructor() {
    this.project = createProject();
    /** @type {Set<string>} 선택한 클립 id */
    this.selection = new Set();
    this.playhead = 0;
    this.tool = 'select';
    this.snap = true;
    this.filePath = null;
    this.dirty = false;
    this.undoStack = [];
    this.redoStack = [];
    this.listeners = new Set();
    this.previewBase = null;
    // 저장하지 않는 실행 중 정보: 미디어 id → { url, proxyUrl, proxy, progress, thumb, wave, missing, nativeOk }
    this.runtime = new Map();
  }

  /** @param {(kind:string)=>void} fn kind: project | selection | playhead | tool | media | meta */
  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(kind) {
    for (const fn of this.listeners) fn(kind);
  }

  get fps() {
    return this.project.settings.fps;
  }

  media(id) {
    return this.project.media.find((m) => m.id === id) || null;
  }

  rt(id) {
    let r = this.runtime.get(id);
    if (!r) {
      r = { url: null, proxyUrl: null, proxy: 'none', progress: 0, thumb: null, wave: null, missing: false, nativeOk: null };
      this.runtime.set(id, r);
    }
    return r;
  }

  snapshot() {
    return JSON.stringify({
      clips: this.project.clips,
      media: this.project.media,
      settings: this.project.settings,
    });
  }

  restore(snap) {
    const data = JSON.parse(snap);
    this.project.clips = data.clips;
    this.project.media = data.media;
    this.project.settings = data.settings;
    const ids = new Set(data.clips.map((c) => c.id));
    this.selection = new Set([...this.selection].filter((id) => ids.has(id)));
  }

  pushHistory(label, before) {
    this.undoStack.push({ label, snap: before });
    if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
    this.redoStack = [];
    this.dirty = true;
  }

  /** 실행 취소할 수 있는 변경. fn 안에서 this.project 를 고친다. */
  commit(label, fn) {
    this.cancelPreview();
    const before = this.snapshot();
    fn(this.project);
    if (this.snapshot() === before) return false;
    this.pushHistory(label, before);
    this.emit('project');
    this.emit('meta');
    return true;
  }

  // ---- 드래그 중 미리보기: 끝날 때 한 번만 기록한다 ----
  beginPreview() {
    if (!this.previewBase) this.previewBase = { snap: this.snapshot(), clips: this.project.clips };
    return this.previewBase.clips;
  }

  preview(clips) {
    if (!this.previewBase) this.beginPreview();
    this.project.clips = clips;
    this.emit('project');
  }

  endPreview(label) {
    if (!this.previewBase) return false;
    const before = this.previewBase.snap;
    this.previewBase = null;
    if (this.snapshot() === before) return false;
    this.pushHistory(label, before);
    this.emit('project');
    this.emit('meta');
    return true;
  }

  cancelPreview() {
    if (!this.previewBase) return;
    this.restore(this.previewBase.snap);
    this.previewBase = null;
    this.emit('project');
  }

  undo() {
    this.cancelPreview();
    const entry = this.undoStack.pop();
    if (!entry) return null;
    this.redoStack.push({ label: entry.label, snap: this.snapshot() });
    this.restore(entry.snap);
    this.dirty = true;
    this.emit('project');
    this.emit('selection');
    this.emit('meta');
    return entry.label;
  }

  redo() {
    this.cancelPreview();
    const entry = this.redoStack.pop();
    if (!entry) return null;
    this.undoStack.push({ label: entry.label, snap: this.snapshot() });
    this.restore(entry.snap);
    this.dirty = true;
    this.emit('project');
    this.emit('selection');
    this.emit('meta');
    return entry.label;
  }

  setSelection(ids) {
    this.selection = new Set(ids);
    this.emit('selection');
  }

  setPlayhead(frame) {
    const f = Math.max(0, Math.round(frame));
    if (f === this.playhead) return;
    this.playhead = f;
    this.emit('playhead');
  }

  setTool(tool) {
    if (this.tool === tool) return;
    this.tool = tool;
    this.emit('tool');
  }

  setSnap(on) {
    this.snap = !!on;
    this.emit('tool');
  }

  /** 트랙 음소거/솔로/음량. 실행 취소 대상은 아니지만 저장은 된다. */
  setTrack(id, patch) {
    const t = this.project.tracks.find((x) => x.id === id);
    if (!t) return;
    Object.assign(t, patch);
    this.dirty = true;
    this.emit('project');
    this.emit('meta');
  }

  /** 새 프로젝트/불러온 프로젝트로 통째로 바꾼다. */
  load(project, filePath) {
    this.previewBase = null;
    this.project = project;
    this.selection = new Set();
    this.playhead = 0;
    this.undoStack = [];
    this.redoStack = [];
    this.runtime = new Map();
    this.filePath = filePath || null;
    this.dirty = false;
    this.emit('project');
    this.emit('selection');
    this.emit('playhead');
    this.emit('media');
    this.emit('meta');
  }

  markSaved(filePath) {
    this.filePath = filePath;
    this.dirty = false;
    this.emit('meta');
  }
}

export const store = new Store();
