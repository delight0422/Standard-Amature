// 공용 UI 조각: 아이콘, 알림, 컨텍스트 메뉴, 대화상자, 상태 표시줄.

const ICONS = {
  play: 'M7 4.5v15l12-7.5z',
  pause: 'M6 4.5h4.2v15H6zm7.8 0H18v15h-4.2z',
  stepBack: 'M6 5h2v14H6zm12 0v14l-9-7z',
  stepFwd: 'M16 5h2v14h-2zM6 5l9 7-9 7z',
  toStart: 'M5 5h2.2v14H5zm14 0v14l-10-7z',
  toEnd: 'M16.8 5H19v14h-2.2zM5 5l10 7-10 7z',
  prevEdit: 'M4 5h2v14H4zm3 7l6-5v10zm7 0l6-5v10z',
  nextEdit: 'M18 5h2v14h-2zm-1 7l-6 5V7zm-7 0l-6 5V7z',
  select: 'M6 3l12 9.2-5.2.9 3 6.2-2.3 1.1-3-6.2L6 18z',
  razor:
    'M19.6 3.2l1.2 1.2-8.9 8.9 1.9 1.9c.5-.2 1-.3 1.6-.3a3.6 3.6 0 1 1-3.6 3.6c0-.6.1-1.1.3-1.6l-1.9-1.9-1.6 1.6a3.6 3.6 0 1 1-1.2-1.2zM6.4 17.4a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6zm9 0a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6z',
  magnet:
    'M5 3h4.5v9a2.5 2.5 0 0 0 5 0V3H19v9a7 7 0 0 1-14 0zm0 0h4.5v3H5zm9.5 0H19v3h-4.5z',
  plus: 'M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z',
  minus: 'M5 11h14v2H5z',
  film:
    'M4 4h16v16H4zm2 2v2h2V6zm0 4v2h2v-2zm0 4v2h2v-2zm10-8v2h2V6zm0 4v2h2v-2zm0 4v2h2v-2zM10 6v12h4V6z',
  music: 'M9 4h10v3H11v9.5a3 3 0 1 1-2-2.8z',
  importIcon: 'M11 3h2v9l3.5-3.5 1.4 1.4L12 15.8l-5.9-5.9 1.4-1.4L11 12zM5 18h14v2H5z',
  fit: 'M4 4h6v2H6v4H4zm10 0h6v6h-2V6h-4zM4 14h2v4h4v2H4zm14 0h2v6h-6v-2h4z',
  speaker: 'M4 9.5h3.5L12 5.5v13l-4.5-4H4zm11.5-2.2a6 6 0 0 1 0 9.4l-1.2-1.4a4.2 4.2 0 0 0 0-6.6z',
  split: 'M11 2h2v20h-2zM3 7h6v10H3zm12 0h6v10h-6z',
};

export function icon(name) {
  const d = ICONS[name];
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d || ''}"/></svg>`;
}

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of [].concat(children)) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

// ---- 알림 ----
export function toast(message, type = 'info', ms = 3600) {
  const root = document.getElementById('toasts');
  const node = el('div', { class: `toast ${type === 'info' ? '' : type}`, text: message });
  root.append(node);
  setTimeout(() => node.remove(), type === 'error' ? Math.max(ms, 6000) : ms);
}

export function setStatus(text) {
  document.getElementById('status-text').textContent = text || '';
}

// ---- 컨텍스트 메뉴 ----
let menuCleanup = null;

export function closeContextMenu() {
  if (menuCleanup) menuCleanup();
}

/** @param {Array<{label:string, shortcut?:string, action?:()=>void, disabled?:boolean}|'sep'>} items */
export function contextMenu(x, y, items) {
  closeContextMenu();
  const root = document.getElementById('ctx-menu');
  root.innerHTML = '';
  for (const it of items) {
    if (it === 'sep') {
      root.append(el('div', { class: 'ctx-sep' }));
      continue;
    }
    const node = el('div', { class: `ctx-item${it.disabled ? ' disabled' : ''}` }, [
      el('span', { text: it.label }),
      it.shortcut ? el('span', { class: 'sc', text: it.shortcut }) : null,
    ]);
    node.addEventListener('click', () => {
      closeContextMenu();
      if (it.action) it.action();
    });
    root.append(node);
  }
  root.classList.remove('hidden');
  const r = root.getBoundingClientRect();
  root.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 4))}px`;
  root.style.top = `${Math.max(4, Math.min(y, window.innerHeight - r.height - 4))}px`;

  const onDown = (e) => {
    if (!root.contains(e.target)) closeContextMenu();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') closeContextMenu();
  };
  setTimeout(() => {
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', closeContextMenu);
    window.addEventListener('wheel', closeContextMenu, true);
  }, 0);
  menuCleanup = () => {
    root.classList.add('hidden');
    window.removeEventListener('mousedown', onDown, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', closeContextMenu);
    window.removeEventListener('wheel', closeContextMenu, true);
    menuCleanup = null;
  };
}

// ---- 대화상자 ----
let openModals = 0;

export function modalOpen() {
  return openModals > 0;
}

/**
 * @param {{title:string, body:Node|string, wide?:boolean, dismissable?:boolean,
 *          buttons?:Array<{label:string, primary?:boolean, danger?:boolean, action?:()=>void|boolean, id?:string}>}} opts
 */
export function modal(opts) {
  const root = document.getElementById('modal-root');
  const actions = el('div', { class: 'modal-actions' });
  const body = el('div', { class: 'modal-body' }, [opts.body]);
  const box = el('div', { class: `modal${opts.wide ? ' wide' : ''}`, role: 'dialog' }, [
    el('div', { class: 'modal-title', text: opts.title }),
    body,
    actions,
  ]);
  const backdrop = el('div', { class: 'modal-backdrop' }, [box]);
  let closed = false;
  const api = {
    body,
    box,
    close() {
      if (closed) return;
      closed = true;
      openModals -= 1;
      window.removeEventListener('keydown', onKey, true);
      backdrop.remove();
    },
    setButtons(buttons) {
      actions.innerHTML = '';
      for (const b of buttons || []) {
        const btn = el('button', {
          class: `btn${b.primary ? ' primary' : ''}${b.danger ? ' danger' : ''}`,
          text: b.label,
          id: b.id,
        });
        btn.addEventListener('click', () => {
          const keep = b.action ? b.action() : false;
          if (keep !== true) api.close();
        });
        actions.append(btn);
      }
      api.focusPrimary();
    },
    focusPrimary() {
      const target = actions.querySelector('.btn.primary') || actions.querySelector('.btn');
      if (target && backdrop.isConnected) target.focus();
    },
    dismissable: opts.dismissable !== false,
  };
  const onKey = (e) => {
    if (e.key === 'Escape' && api.dismissable) {
      e.stopPropagation();
      api.close();
    }
  };
  api.setButtons(opts.buttons || [{ label: '닫기', primary: true }]);
  window.addEventListener('keydown', onKey, true);
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop && api.dismissable) api.close();
  });
  openModals += 1;
  root.append(backdrop);
  api.focusPrimary();
  return api;
}

export function isTextTarget(target) {
  if (!target || !target.tagName) return false;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return target.type !== 'range' && target.type !== 'checkbox' && target.type !== 'button';
  return !!target.isContentEditable;
}
