// 프로젝트 패널: 가져온 미디어 목록.
import { store } from './store.js';
import * as actions from './actions.js';
import * as mediaLib from './media.js';
import { clock, fpsLabel } from './timecode.js';
import { contextMenu, el, icon } from './ui.js';

const api = window.api;

function sizeLabel(bytes) {
  if (!bytes) return '';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export class Bin {
  /** @param {{timeline: import('./timeline.js').Timeline}} deps */
  constructor(deps) {
    this.timeline = deps.timeline;
    this.root = document.getElementById('bin');
    this.empty = document.getElementById('bin-empty');
    this.count = document.getElementById('bin-count');
    /** @type {Set<string>} */
    this.selected = new Set();
    this.lastClicked = null;

    store.on((kind) => {
      if (kind === 'project' || kind === 'media') this.schedule();
    });
    this.root.addEventListener('mousedown', (e) => {
      if (e.target === this.root) {
        this.selected.clear();
        this.render();
      }
    });
    this.render();
  }

  schedule() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      this.render();
    });
  }

  render() {
    const media = store.project.media;
    const known = new Set(media.map((m) => m.id));
    for (const id of [...this.selected]) if (!known.has(id)) this.selected.delete(id);
    this.count.textContent = `항목 ${media.length}개`;
    this.empty.classList.toggle('hidden', media.length > 0);

    const scroll = this.root.scrollTop;
    this.root.innerHTML = '';
    for (const m of media) this.root.append(this.item(m));
    this.root.scrollTop = scroll;
  }

  item(m) {
    const rt = store.rt(m.id);
    const thumb = el('div', { class: `bin-thumb${m.hasVideo ? '' : ' audio'}` });
    if (m.hasVideo && rt.thumb) thumb.append(el('img', { src: rt.thumb, draggable: 'false' }));
    else thumb.innerHTML = icon(m.hasVideo ? 'film' : 'music');
    thumb.append(el('div', { class: `bin-badge${m.hasVideo ? '' : ' audio'}` }));

    const parts = [clock(m.duration)];
    if (m.hasVideo) parts.push(`${m.width}×${m.height}`, `${fpsLabel(m.fps)}fps`);
    if (m.size) parts.push(sizeLabel(m.size));
    const sub = el('div', { class: 'bin-sub' });
    if (rt.missing) sub.append(el('span', { class: 'err', text: '파일을 찾을 수 없음 (오프라인)' }));
    else if (rt.proxy === 'pending') sub.append(el('span', { class: 'warn', text: `프록시 만드는 중 ${Math.round(rt.progress * 100)}%` }));
    else if (rt.proxy === 'error') sub.append(el('span', { class: 'err', text: '미리보기를 만들 수 없음' }));
    else sub.textContent = parts.join(' · ') + (rt.proxy === 'ready' ? ' · 프록시' : '');

    const meta = el('div', { class: 'bin-meta' }, [el('div', { class: 'bin-name', text: m.name, title: m.path }), sub]);
    if (rt.proxy === 'pending') {
      meta.append(el('div', { class: 'bin-progress' }, [el('div', { style: `width:${Math.round(rt.progress * 100)}%` })]));
    }

    const row = el('div', { class: `bin-item${this.selected.has(m.id) ? ' selected' : ''}`, draggable: 'true' }, [thumb, meta]);

    row.addEventListener('mousedown', (e) => {
      if (e.button !== 0 && this.selected.has(m.id)) return;
      if (e.ctrlKey || e.metaKey) {
        if (this.selected.has(m.id)) this.selected.delete(m.id);
        else this.selected.add(m.id);
      } else if (e.shiftKey && this.lastClicked) {
        const ids = store.project.media.map((x) => x.id);
        const a = ids.indexOf(this.lastClicked);
        const b = ids.indexOf(m.id);
        if (a >= 0 && b >= 0) for (let i = Math.min(a, b); i <= Math.max(a, b); i++) this.selected.add(ids[i]);
      } else if (!this.selected.has(m.id)) {
        this.selected = new Set([m.id]);
      }
      this.lastClicked = m.id;
      for (const node of this.root.children) node.classList.remove('selected');
      [...this.root.children].forEach((node, i) => {
        if (this.selected.has(store.project.media[i].id)) node.classList.add('selected');
      });
    });
    row.addEventListener('click', (e) => {
      if (!e.ctrlKey && !e.metaKey && !e.shiftKey && this.selected.size > 1) {
        this.selected = new Set([m.id]);
        this.render();
      }
    });
    row.addEventListener('dblclick', () => this.addToTimeline([m.id]));
    row.addEventListener('dragstart', (e) => {
      const ids = this.selected.has(m.id) ? this.orderedSelection() : [m.id];
      this.timeline.incoming = ids;
      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData('application/x-sa-media', ids.join(','));
    });
    row.addEventListener('dragend', () => {
      this.timeline.incoming = null;
      store.cancelPreview();
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (!this.selected.has(m.id)) {
        this.selected = new Set([m.id]);
        this.render();
      }
      this.menu(m, e.clientX, e.clientY);
    });
    return row;
  }

  orderedSelection() {
    return store.project.media.filter((m) => this.selected.has(m.id)).map((m) => m.id);
  }

  addToTimeline(ids) {
    const usable = ids.filter((id) => !store.rt(id).missing);
    if (!usable.length) return;
    actions.addToTimeline(usable);
    this.timeline.autoFit();
  }

  async remove(ids) {
    const used = ids.filter((id) => actions.mediaInUse(id));
    if (used.length) {
      const choice = await api.confirm({
        message: '타임라인에서 쓰고 있는 미디어입니다. 제거할까요?',
        detail: '타임라인에 놓인 클립도 함께 지워집니다. (Ctrl+Z 로 되돌릴 수 있습니다)',
        buttons: ['제거', '취소'],
      });
      if (choice !== 0) return;
    }
    actions.removeMedia(ids);
    this.selected.clear();
  }

  menu(m, x, y) {
    const ids = this.orderedSelection();
    const rt = store.rt(m.id);
    const single = ids.length === 1;
    const items = [
      { label: '타임라인에 추가', shortcut: '더블클릭', disabled: rt.missing, action: () => this.addToTimeline(ids) },
      'sep',
    ];
    if (single && rt.missing) {
      items.push({ label: '파일 다시 연결…', action: () => mediaLib.relocate(m.id) });
    }
    if (single && !rt.missing) {
      if (rt.proxy === 'ready' || rt.proxy === 'pending') {
        items.push({
          label: rt.proxy === 'pending' ? '프록시 만들기 취소' : '프록시 삭제',
          disabled: rt.proxy === 'ready' && rt.nativeOk === false,
          action: () => mediaLib.dropProxy(m.id),
        });
      } else {
        items.push({ label: '프록시 만들기 (미리보기를 가볍게)', action: () => mediaLib.ensureProxy(m.id) });
      }
      items.push({ label: '탐색기에서 보기', action: () => api.showInFolder(m.path) });
    }
    items.push('sep', { label: ids.length > 1 ? `${ids.length}개 제거` : '제거', action: () => this.remove(ids) });
    contextMenu(x, y, items);
  }
}
