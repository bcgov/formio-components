/**
 * A browser for specs that render Form.io: jsdom's window and DOM, imported before @formio/js.
 * Node's own fetch, Blob, File, FormData, URL and navigator (which has Web Locks) are kept; jsdom
 * has no IndexedDB, so BCGovFile stores files in localStorage.
 */
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', {
  url: 'https://forms.example/',
  pretendToBeVisual: true,
});
const win: any = dom.window;
const g: any = globalThis;

// DOM events must be jsdom's, or jsdom refuses to dispatch them
const fromJsdom = ['Event', 'CustomEvent', 'EventTarget', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'InputEvent'];

for (const key of Object.getOwnPropertyNames(win)) {
  if (key in g && !fromJsdom.includes(key)) {
    continue;
  }
  try {
    g[key] = win[key];
  } catch {
    // read-only on Node's global
  }
}
g.window = win;
g.document = win.document;
g.self = win;

export default dom;
