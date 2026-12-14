const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function setup(storage = new Map()) {
  class Element {
    constructor() { this.children = []; this.listeners = {}; this.clientHeight = 212; this.offsetHeight = 20; this.scrollTop = 0; }
    append(...children) { children.forEach(child => { child.parent = this; }); this.children.push(...children); }
    replaceChildren() { this.children = []; }
    setAttribute() {}
    addEventListener(name, callback) { this.listeners[name] = callback; }
    focus() { this.focused = true; context.document.activeElement = this; }
    setSelectionRange() {}
    closest(selector) {
      return this.className?.split(' ').includes(selector.slice(1)) ? this : this.parent?.closest(selector);
    }
    querySelector(selector) {
      for (const child of this.children) {
        if (child.className?.split(' ').includes(selector.slice(1))) return child;
        const match = child.querySelector(selector);
        if (match) return match;
      }
      return null;
    }
    scrollIntoView() {}
  }
  const elements = new Map();
  const opened = [];
  const context = vm.createContext({
    document: {
      querySelector(selector) {
        if (!elements.has(selector)) elements.set(selector, new Element());
        return elements.get(selector);
      },
      createElement: () => new Element(), addEventListener() {},
    },
    chrome: {
      tabs: {
        getCurrent: async () => ({ windowId: 7, index: 3 }),
        create: options => { opened.push(options); return Promise.resolve({}); },
      },
      runtime: { getURL: path => `chrome-extension://test/${path}` },
    },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
    getComputedStyle: () => ({ paddingTop: '6px', paddingBottom: '6px' }),
    URL, console,
  });
  vm.runInContext(fs.readFileSync('app.js', 'utf8'), context);
  const run = code => vm.runInContext(code, context);
  run(`installTree({ id: 'root', title: 'Bookmarks', children: [
    { id: 'folder', title: 'Work', children: [
      { id: 'link', title: 'Example', url: 'https://example.com/' },
      { id: 'bad', title: 'Unsafe', url: 'javascript:alert(1)' }
    ] }
  ] });`);
  function pressKey(key) {
    let prevented = false;
    context.handleKeydown({ target: context.document.activeElement, key, preventDefault() { prevented = true; } });
    return prevented;
  }
  return { run, opened, elements, pressKey };
}

test('panes navigate independently and going up restores folder selection', () => {
  const { run } = setup();
  run('openSelected()');
  assert.equal(run('panes[0].folder'), 'folder');
  assert.equal(run('panes[1].folder'), 'root');
  run('goUp()');
  assert.equal(run('panes[0].folder'), 'root');
  assert.equal(run('entries(panes[0])[panes[0].selected].id'), 'folder');
});

test('opens a selected bookmark in a new tab and blocks bookmarklets', () => {
  const { run, opened, elements } = setup();
  run('openSelected(); panes[0].selected = 1; openSelected()');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].url, 'https://example.com/');
  assert.equal(opened[0].active, true);
  run('panes[0].selected = 2; openSelected()');
  assert.equal(opened.length, 1);
  assert.match(elements.get('#message').textContent, /unsupported URL/);
});

test('b opens a background tab next to the extension without changing selection and ignores repeats, folders and search typing', async () => {
  const { run, opened } = setup();
  const press = (extra = '') => run(`handleKeydown({ key: 'b', target: document.activeElement,
    preventDefault() {}, ${extra} })`);
  run('render(true)');
  press();
  assert.equal(run('panes[0].folder'), 'root');
  assert.equal(opened.length, 0);
  run('openSelected(); panes[0].selected = 1');
  press();
  await run('Promise.resolve()');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].url, 'https://example.com/');
  assert.equal(opened[0].active, false);
  assert.equal(opened[0].windowId, 7);
  assert.equal(opened[0].index, 4);
  assert.equal(run('panes[0].selected'), 1);
  press('repeat: true');
  press('ctrlKey: true');
  run('startSearch()');
  press();
  assert.equal(opened.length, 1);
  run('panesElement.children[active].focus()');
  press();
  await run('Promise.resolve()');
  assert.equal(opened.length, 2);
  assert.equal(opened[1].active, false);
});

test('live refresh recovers when the current folder has been removed', () => {
  const { run } = setup();
  run(`openSelected(); installTree({id: 'root', title: 'Bookmarks', children: []}, false)`);
  assert.equal(run('panes[0].folder'), 'root');
  assert.equal(run('panes[0].selected'), 0);
});

test('restores both panes and selection by bookmark ID across page sessions', () => {
  const storage = new Map();
  const first = setup(storage);
  first.run('rememberLocation = true; openSelected(); panes[0].selected = 1; active = 1; render()');
  const second = setup(storage);
  second.run('restoreLocation(); render()');
  assert.equal(second.run('panes[0].folder'), 'folder');
  assert.equal(second.run('entries(panes[0])[panes[0].selected].id'), 'link');
  assert.equal(second.run('panes[1].folder'), 'root');
  assert.equal(second.run('active'), 1);
});

test('deleted saved folders and corrupt storage fall back safely', () => {
  const storage = new Map([['bookmarkCommander.location.v1', JSON.stringify({
    active: 1, panes: [{ folder: 'deleted', selectedId: 'missing' }, { folder: 'folder', selectedId: 'missing' }],
  })]]);
  const { run } = setup(storage);
  run('restoreLocation(); render()');
  assert.equal(run('panes[0].folder'), 'root');
  assert.equal(run('panes[1].folder'), 'folder');
  assert.equal(run('panes[1].selected'), 0);
  storage.set('bookmarkCommander.location.v1', '{invalid');
  assert.doesNotThrow(() => run('restoreLocation()'));
});

test('reopening restores searches in both panes and Escape restores pre-search selection', () => {
  const storage = new Map();
  const first = setup(storage);
  first.run(`rememberLocation = true; openSelected(); panes[0].selected = 2;
    startSearch(); panes[0].search.query = 'example';
    active = 1; startSearch(); panes[1].search.query = 'javascript'; render();`);
  const second = setup(storage);
  second.run('restoreLocation(); render()');
  assert.equal(second.run('active'), 1);
  assert.equal(second.run('panes[0].search.query'), 'example');
  assert.equal(second.run('panes[1].search.query'), 'javascript');
  assert.equal(second.run('entries(panes[1])[panes[1].selected].id'), 'bad');
  second.run('active = 0; stopSearch()');
  assert.equal(second.run('panes[0].folder'), 'folder');
  assert.equal(second.run('entries(panes[0])[panes[0].selected].id'), 'bad');
});

test('restored search with no remaining matches stays open safely', () => {
  const storage = new Map();
  const first = setup(storage);
  first.run(`rememberLocation = true; active = 1; startSearch(); panes[1].search.query = 'missing'; render()`);
  const second = setup(storage);
  second.run('restoreLocation(); render()');
  assert.equal(second.run('panes[1].search.query'), 'missing');
  assert.equal(second.run('entries(panes[1]).length'), 0);
  assert.equal(second.run('panes[1].selected'), 0);
});

test('paging search results uses visible rows, scrolls and stops at both ends', () => {
  const { run, elements, pressKey } = setup();
  run(`installTree({id: 'root', title: 'Bookmarks', children:
    Array.from({length: 25}, (_, i) => ({id: String(i), title: 'Match ' + i, url: 'https://example.com/' + i}))
  }); startSearch(); panes[0].search.query = 'match'; render(true);`);
  const pane = () => elements.get('#panes').children[0];
  assert.equal(pane().querySelector('.search-count').textContent, '25 matches');

  function press(key, selected, height = 217) {
    pane().querySelector('.list').clientHeight = height;
    pane().querySelector('.search-input').focus();
    assert.equal(pressKey(key), true, key);
    assert.equal(run('panes[0].selected'), selected, key);
    assert.equal(run('document.activeElement'), pane(), key);
    if (key.startsWith('Page')) assert.equal(pane().querySelector('.list').scrollTop, selected * 20);
  }

  press('PageDown', 10);
  press('PageDown', 20);
  press('PageDown', 24);
  press('PageUp', 14);
  press('PageUp', 9, 112);
  press('PageUp', 0);
  press('End', 24);
  press('Home', 0);
});

test('Delete removes a bookmark from both panes and keeps nearby selections', async () => {
  const { run } = setup();
  run(`chrome.bookmarks = { remove: async id => { globalThis.removedId = id; } };
    openSelected(); panes[0].selected = 1;
    panes[1].folder = 'folder'; panes[1].selected = 2;`);
  await run('deleteSelected()');
  assert.equal(run('removedId'), 'link');
  assert.equal(run('nodes.has("link")'), false);
  assert.equal(run('entries(panes[0])[panes[0].selected].id'), 'bad');
  assert.equal(run('entries(panes[1])[panes[1].selected].id'), 'bad');
  await run('deleteSelected()');
  assert.equal(run('panes[0].selected'), 0);
});

test('Delete ignores folders and parent entries and reports API failures', async () => {
  const { run, elements } = setup();
  run(`chrome.bookmarks = { remove: async () => { throw new Error('Managed bookmark'); } }`);
  await run('deleteSelected()');
  assert.equal(run('nodes.has("folder")'), true);
  run('openSelected()');
  await run('deleteSelected()');
  assert.equal(run('nodes.has("folder")'), true);
  run('panes[0].selected = 1');
  await run('deleteSelected()');
  assert.equal(run('nodes.has("link")'), true);
  assert.match(elements.get('#message').textContent, /Managed bookmark/);
  assert.equal(run('deletingBookmark'), false);
});

test('fuzzy search finds recursive title and URL matches and rejects scattered letters', () => {
  const { run } = setup();
  run(`startSearch(); panes[0].search.query = 'EXMPL';`);
  assert.equal(run('entries(panes[0]).length'), 1);
  assert.equal(run('entries(panes[0])[0].id'), 'link');
  run(`panes[0].search.query = 'https://ex';`);
  assert.equal(run('entries(panes[0])[0].id'), 'link');
  assert.equal(run('entries(panes[1])[0].id'), 'folder');
  run(`panes[0].search.query = 'zzzz';`);
  assert.equal(run('entries(panes[0]).length'), 0);

  assert.equal(run(`fuzzyScore('youtube', 'So you want to build an embedded LInux System?')`), Infinity);
  assert.equal(run(`fuzzyScore('youtube', 'https://jaycarlson.net/embedded-linux/')`), Infinity);
  assert.equal(run(`fuzzyScore('youtube', 'https://www.youtube.com/watch?v=123')`), 0);
  assert.equal(run(`fuzzyScore('ytube', 'YouTube')`), 2);
  assert.equal(run(`fuzzyScore('youtube', 'You-Tube')`), 1);
});

test('closing search restores the original selection and scroll position', () => {
  const { run, elements } = setup();
  run('openSelected(); panes[0].selected = 2');
  const list = () => elements.get('#panes').children[0].querySelector('.list');
  list().scrollTop = 180;
  run('startSearch(); panes[0].search.query = "example"; panes[0].selected = 0');
  list().scrollTop = 0;
  run('stopSearch()');
  assert.equal(run('panes[0].folder'), 'folder');
  assert.equal(run('panes[0].selected'), 2);
  assert.equal(run('panes[0].search'), undefined);
  assert.equal(list().scrollTop, 180);
});

test('bookmark refresh preserves keyboard focus in the active pane', () => {
  const { run, elements } = setup();
  run(`active = 1;
    document.activeElement = { closest: selector => selector === '.pane' ? {} : null };
    installTree(root, false);`);
  assert.equal(elements.get('#panes').children[1].focused, true);
  assert.equal(elements.get('#panes').children[0].focused, undefined);
});

test('search navigation moves focus to the active pane', () => {
  for (const key of ['ArrowDown', 'ArrowUp', 'Tab', 'Enter']) {
    const { run, elements, pressKey } = setup();
    run(`startSearch(); panes[0].search.query = 'example'; render(true);`);
    assert.equal(run('document.activeElement.className'), 'search-input');
    assert.equal(pressKey(key), true, key);
    assert.equal(run('document.activeElement'), elements.get('#panes').children[key === 'Tab' ? 1 : 0], key);
    assert.equal(run('panes[0].search.query'), 'example');
  }
});

test('Delete edits search text until a result is clicked, then removes that bookmark', async () => {
  const { run, elements, pressKey } = setup();
  run(`chrome.bookmarks = { remove: async id => { globalThis.removedId = id; } };
    startSearch(); panes[0].search.query = 'example'; render(true);`);
  assert.equal(pressKey('Delete'), false);
  assert.equal(run('globalThis.removedId'), undefined);
  elements.get('#panes').children[0].querySelector('.row').listeners.click();
  assert.equal(pressKey('Delete'), true);
  await run('Promise.resolve()');
  assert.equal(run('removedId'), 'link');
  assert.equal(run('document.activeElement'), elements.get('#panes').children[0]);
  run('startSearch()');
  assert.equal(run('document.activeElement.className'), 'search-input');
});

test('i edits the actual bookmark caption and refreshes both panes', async () => {
  const { run, elements } = setup();
  run(`chrome.bookmarks = { update: async (id, changes) => { globalThis.updated = { id, ...changes }; } };
    globalThis.prompt = (label, title) => { globalThis.previousTitle = title; return 'New caption'; };
    openSelected(); panes[0].selected = 1; panes[1].folder = 'folder'; render(true);
    handleKeydown({key: 'i', target: document.activeElement, preventDefault() {}});`);
  await run('Promise.resolve()');
  assert.equal(run('previousTitle'), 'Example');
  assert.equal(run('updated.id'), 'link');
  assert.equal(run('updated.title'), 'New caption');
  assert.equal(run('entries(panes[0])[1].title'), 'New caption');
  assert.equal(run('entries(panes[1])[1].title'), 'New caption');
  assert.equal(elements.get('#message').textContent, '');
});

test('caption editing handles cancel, folders, repeats, search typing and API errors', async () => {
  const { run, elements } = setup();
  run(`globalThis.prompt = () => { throw new Error('Unexpected prompt'); }`);
  const previousMessage = elements.get('#message').textContent;
  await run('editSelected()');
  assert.equal(elements.get('#message').textContent, previousMessage);
  run(`openSelected(); panes[0].selected = 1; render(true);
    handleKeydown({key: 'i', repeat: true, target: document.activeElement, preventDefault() {}});
    startSearch();
    handleKeydown({key: 'i', target: document.activeElement, preventDefault() { throw new Error('Should type'); }});
    stopSearch();
    globalThis.prompt = () => null;
    chrome.bookmarks = {update: async () => { throw new Error('Managed bookmark'); }};`);
  await run('editSelected()');
  assert.equal(run('nodes.get("link").title'), 'Example');
  assert.equal(elements.get('#message').textContent, '');
  run(`globalThis.prompt = () => 'Changed'`);
  await run('editSelected()');
  assert.match(elements.get('#message').textContent, /Could not edit bookmark: Managed bookmark/);
  assert.equal(run('nodes.get("link").title'), 'Example');
  assert.equal(run('editingBookmark'), false);
});

test('horizontal arrows leave the current folder and bookmark alone', () => {
  const { run, opened, pressKey } = setup();
  run('render(true); openSelected(); panes[0].selected = 1');
  assert.equal(pressKey('ArrowRight'), false);
  assert.equal(pressKey('ArrowLeft'), false);
  assert.equal(opened.length, 0);
  assert.equal(run('panes[0].folder'), 'folder');
});
