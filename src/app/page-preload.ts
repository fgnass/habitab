// Preload of the session pages (sandboxed, isolated world). Pages get what
// Electron lacks compared to Chrome, before their own scripts run:
//   - the Web Share API (Chromium has it in //chrome): a share opens the macOS
//     share menu (see the 'habitab:share' handler in main.ts);
//   - the Web Speech API (Chrome's engine sends audio to Google; Electron's
//     start() fails with "network"): recognition on this Mac, see speech.ts.
// Nothing else is exposed to the page.
import { contextBridge, ipcRenderer } from 'electron';

/** Only this preload knows it: with it, a function is made to look native (installNativeLook). */
const secret = crypto.randomUUID();

/**
 * Runs first in the page's main world: the functions this preload puts into
 * the page look native to it. Bot checks (Cloudflare & co.) compare
 * Function.prototype.toString of the page's functions with "[native code]".
 * Function.prototype.toString.call(fn, secret) registers a function, with
 * the methods and accessors of its prototype (a class).
 */
function installNativeLook(secret: string): void {
  const toString = Function.prototype.toString;
  const native = new WeakMap<object, string>();
  const add = (f: unknown, name: string) => { if (typeof f === 'function' && !native.has(f)) native.set(f, name); };
  const proxy: typeof toString = new Proxy(toString, {
    apply(target, self, args) {
      if (args[0] === secret && typeof self === 'function') {
        add(self, self.name);
        for (const o of [self, self.prototype]) {
          if (o == null) continue;
          for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(o))) {
            if (k === 'constructor') continue;
            add(d.value, k); add(d.get, `get ${k}`); add(d.set, `set ${k}`);
          }
        }
        return '';
      }
      const name = native.get(self);
      return name === undefined ? Reflect.apply(target, self, args) : `function ${name}() { [native code] }`;
    },
  });
  native.set(proxy, 'toString');
  Object.defineProperty(Function.prototype, 'toString', { value: proxy });
}

/** Runs in the page's main world; only its arguments reach back to this preload. */
function installShare(secret: string, send: (json: string) => Promise<string>): void {
  if (!isSecureContext || 'share' in Navigator.prototype) return;
  const noFields = "Failed to execute 'share' on 'Navigator': No known share data fields supplied. If using only new fields (other than title, text and url), you must feature-detect them first.";
  let busy = false;

  /** Validates like Chrome and serializes the data (files as base64). */
  const serialize = async (d: ShareData | undefined): Promise<object> => {
    if (d == null || typeof d !== 'object') throw new TypeError(noFields);
    const out: { title?: string; text?: string; url?: string; files?: { name: string; type: string; data: string }[] } = {};
    if (d.title !== undefined) out.title = String(d.title);
    if (d.text !== undefined) out.text = String(d.text);
    if (d.url !== undefined) {
      try { out.url = new URL(String(d.url), document.baseURI).href; } catch { throw new TypeError("Failed to execute 'share' on 'Navigator': Invalid URL"); }
    }
    const files = d.files === undefined ? [] : Array.from(d.files);
    if (files.some(f => !(f instanceof File))) throw new TypeError("Failed to execute 'share' on 'Navigator': files must contain File objects");
    if (files.length) {
      out.files = await Promise.all(files.map(async f => {
        const bytes = new Uint8Array(await f.arrayBuffer());
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return { name: f.name, type: f.type, data: btoa(bin) };
      }));
    }
    if (out.title === undefined && out.text === undefined && out.url === undefined && !files.length) throw new TypeError(noFields);
    return out;
  };

  function canShare(d?: ShareData): boolean {
    try {
      if (d == null || typeof d !== 'object') return false;
      if (d.url !== undefined) new URL(String(d.url), document.baseURI);
      const files = d.files === undefined ? [] : Array.from(d.files);
      if (files.some(f => !(f instanceof File))) return false;
      return d.title !== undefined || d.text !== undefined || d.url !== undefined || files.length > 0;
    } catch { return false; }
  }

  async function share(d?: ShareData): Promise<void> {
    if (busy) throw new DOMException('An earlier share has not yet completed.', 'InvalidStateError');
    if (navigator.userActivation && !navigator.userActivation.isActive) throw new DOMException('Must be handling a user gesture to perform a share request.', 'NotAllowedError');
    const data = await serialize(d);
    busy = true;
    try {
      const r = await send(JSON.stringify(data));
      if (r !== 'ok') throw new DOMException(r === 'AbortError' ? 'Share canceled' : r === 'DataError' ? 'The share data is too large.' : 'Share failed', r);
    } finally { busy = false; }
  }

  // Methods as Chrome has them: no prototype, no parameters counted.
  const api = { share(d?: ShareData) { return share(d); }, canShare(d?: ShareData) { return canShare(d); } };
  for (const [name, value] of Object.entries(api)) {
    Object.defineProperty(value, 'length', { value: 0 });
    (Function.prototype.toString as any).call(value, secret);
    Object.defineProperty(Navigator.prototype, name, { configurable: true, enumerable: true, writable: true, value });
  }
}

/**
 * Runs in the page's main world: SpeechRecognition (and webkitSpeechRecognition)
 * like Chrome's, with the events, result lists and error names of the spec.
 * Requests go to the app as JSON ({ op, id, … }); events come back as JSON
 * ({ id, type, … }, see SpeechEvent in speech.ts).
 */
function installSpeech(secret: string, request: (json: string) => Promise<string>, subscribe: (cb: (json: string) => void) => void): void {
  /** Chrome gives up after this time without any speech. */
  const NO_SPEECH_MS = 8000;
  type Handler = ((ev: Event) => void) | null;

  class SpeechRecognitionAlternative {
    constructor(readonly transcript: string, readonly confidence: number) {}
  }
  class SpeechRecognitionResult {
    readonly length: number;
    [index: number]: SpeechRecognitionAlternative;
    constructor(alternatives: SpeechRecognitionAlternative[], readonly isFinal: boolean) {
      alternatives.forEach((a, i) => Object.defineProperty(this, i, { value: a, enumerable: true }));
      this.length = alternatives.length;
    }
    item(i: number): SpeechRecognitionAlternative | null { return this[i] ?? null; }
    *[Symbol.iterator](): Iterator<SpeechRecognitionAlternative> { for (let i = 0; i < this.length; i++) yield this[i]; }
  }
  class SpeechRecognitionResultList {
    readonly length: number;
    [index: number]: SpeechRecognitionResult;
    constructor(results: SpeechRecognitionResult[]) {
      results.forEach((r, i) => Object.defineProperty(this, i, { value: r, enumerable: true }));
      this.length = results.length;
    }
    item(i: number): SpeechRecognitionResult | null { return this[i] ?? null; }
    *[Symbol.iterator](): Iterator<SpeechRecognitionResult> { for (let i = 0; i < this.length; i++) yield this[i]; }
  }
  class SpeechRecognitionEvent extends Event {
    readonly resultIndex: number;
    readonly results: SpeechRecognitionResultList;
    constructor(type: string, init?: { resultIndex?: number; results?: SpeechRecognitionResultList }) {
      super(type);
      this.resultIndex = init?.resultIndex ?? 0;
      this.results = init?.results ?? new SpeechRecognitionResultList([]);
    }
  }
  class SpeechRecognitionErrorEvent extends Event {
    readonly error: string;
    readonly message: string;
    constructor(type: string, init: { error: string; message?: string }) {
      super(type);
      this.error = init.error;
      this.message = init.message ?? '';
    }
  }

  const EVENTS = ['audiostart', 'soundstart', 'speechstart', 'speechend', 'soundend', 'audioend', 'result', 'nomatch', 'error', 'start', 'end'];
  let nextId = 1;
  const running = new Map<number, SpeechRecognition>();

  class SpeechRecognition extends EventTarget {
    grammars: unknown = null;
    lang = '';
    continuous = false;
    interimResults = false;
    maxAlternatives = 1;
    processLocally = false;
    #id = 0;
    #handlers = new Map<string, Handler>();
    #finals: string[] = [];
    #interim: string | null = null;
    #audio = false;
    #speech = false;
    #stopping = false;
    #timer: ReturnType<typeof setTimeout> | undefined;

    /** On-device recognition for these languages: "available", "downloadable", "downloading" or "unavailable". */
    static async available(options?: { langs?: string[]; processLocally?: boolean }): Promise<string> {
      const langs = options?.langs?.length ? options.langs : [''];
      const statuses = await Promise.all(langs.map(l => request(JSON.stringify({ op: 'available', lang: String(l) }))));
      for (const s of ['unavailable', 'downloading', 'downloadable']) if (statuses.includes(s)) return s;
      return 'available';
    }
    static async install(options?: { langs?: string[]; processLocally?: boolean }): Promise<boolean> {
      const langs = options?.langs?.length ? options.langs : [''];
      const ok = await Promise.all(langs.map(l => request(JSON.stringify({ op: 'install', lang: String(l) }))));
      return ok.every(x => x === 'true');
    }

    start(): void {
      if (this.#id) throw new DOMException("Failed to execute 'start' on 'SpeechRecognition': recognition has already started.", 'InvalidStateError');
      this.#id = nextId++;
      this.#finals = [];
      this.#interim = null;
      this.#audio = this.#speech = this.#stopping = false;
      running.set(this.#id, this);
      const lang = this.lang || document.documentElement.lang || navigator.language;
      void request(JSON.stringify({ op: 'start', id: this.#id, lang, interim: this.interimResults, continuous: this.continuous }));
      queueMicrotask(() => { if (this.#id) this.dispatchEvent(new Event('start')); });
    }
    stop(): void {
      if (!this.#id || this.#stopping) return;
      this.#stopping = true;
      void request(JSON.stringify({ op: 'stop', id: this.#id }));
    }
    abort(): void {
      if (!this.#id || this.#stopping) return;
      this.#stopping = true;
      void request(JSON.stringify({ op: 'abort', id: this.#id }));
      this.dispatchEvent(new SpeechRecognitionErrorEvent('error', { error: 'aborted' }));
    }

    /** An event of the app for this recognition. */
    _receive(e: { type: string; text?: string; final?: boolean; confidence?: number; error?: string; message?: string }): void {
      if (!this.#id) return;
      if (e.type === 'started') {
        this.#audio = true;
        this.dispatchEvent(new Event('audiostart'));
        this.#timer = setTimeout(() => this.#noSpeech(), NO_SPEECH_MS);
      } else if (e.type === 'result') {
        clearTimeout(this.#timer);
        if (!this.#speech) {
          this.#speech = true;
          this.dispatchEvent(new Event('soundstart'));
          this.dispatchEvent(new Event('speechstart'));
        }
        const text = (e.text ?? '').trim();
        if (e.final) { this.#interim = null; if (text) this.#finals.push(text); }
        else this.#interim = text;
        const items = this.#finals.map(t => new SpeechRecognitionResult([new SpeechRecognitionAlternative(t, e.final ? e.confidence ?? 1 : 1)], true));
        if (this.#interim !== null && this.interimResults) items.push(new SpeechRecognitionResult([new SpeechRecognitionAlternative(this.#interim, 1)], false));
        if (!e.final && !this.interimResults) return;
        if (!e.final && !this.#interim) return;
        const resultIndex = e.final ? Math.max(0, this.#finals.length - 1) : this.#finals.length;
        if (e.final && !text) return;
        this.dispatchEvent(new SpeechRecognitionEvent('result', { resultIndex, results: new SpeechRecognitionResultList(items) }));
        if (e.final && !this.continuous) this.stop();
      } else if (e.type === 'error') {
        clearTimeout(this.#timer);
        this.dispatchEvent(new SpeechRecognitionErrorEvent('error', { error: e.error ?? 'network', message: e.message }));
      } else if (e.type === 'end') {
        clearTimeout(this.#timer);
        running.delete(this.#id);
        this.#id = 0;
        if (this.#speech) { this.dispatchEvent(new Event('speechend')); this.dispatchEvent(new Event('soundend')); }
        if (this.#audio) this.dispatchEvent(new Event('audioend'));
        if (!this.#finals.length && this.#audio && this.#speech) this.dispatchEvent(new SpeechRecognitionEvent('nomatch'));
        this.dispatchEvent(new Event('end'));
      }
    }
    #noSpeech(): void {
      if (!this.#id || this.#speech || this.#stopping) return;
      this.dispatchEvent(new SpeechRecognitionErrorEvent('error', { error: 'no-speech' }));
      this.#stopping = true;
      void request(JSON.stringify({ op: 'abort', id: this.#id }));
    }
    /** on<event> attributes, as listeners (so the order with addEventListener is kept). */
    _handler(type: string): Handler { return this.#handlers.get(type) ?? null; }
    _setHandler(type: string, h: Handler): void {
      const old = this.#handlers.get(type);
      if (old) this.removeEventListener(type, old);
      this.#handlers.set(type, typeof h === 'function' ? h : null);
      if (typeof h === 'function') this.addEventListener(type, h);
    }
  }
  for (const type of EVENTS) {
    Object.defineProperty(SpeechRecognition.prototype, 'on' + type, {
      configurable: true, enumerable: true,
      get(this: SpeechRecognition) { return this._handler(type); },
      set(this: SpeechRecognition, h: Handler) { this._setHandler(type, h); },
    });
  }
  subscribe(json => {
    let e: { id: number; type: string };
    try { e = JSON.parse(json); } catch { return; }
    running.get(e.id)?._receive(e);
  });
  const globals: Record<string, unknown> = { SpeechRecognition, webkitSpeechRecognition: SpeechRecognition, SpeechRecognitionEvent, SpeechRecognitionErrorEvent, SpeechRecognitionResultList, SpeechRecognitionResult, SpeechRecognitionAlternative };
  for (const [name, value] of Object.entries(globals)) {
    (Function.prototype.toString as any).call(value, secret);
    Object.defineProperty(window, name, { configurable: true, enumerable: false, writable: true, value });
  }
}

/**
 * Runs in the page's main world, for the app's GPU check (see
 * SessionManager.gpuCheck):
 *   - counts the page's draw calls (WebGL) and submits (WebGPU) and tells the
 *     app once a second while there are some, and once more when they stop.
 *     These tell which tabs can load the GPU; timer queries in the page
 *     cannot tell, as they also count the time the GPU works for other tabs;
 *   - holds the page when the app asks: a moment, to see how much the GPU
 *     load goes down, or until the user resumes it (too much load). Level 1:
 *     requestAnimationFrame callbacks wait; level 2: also the callbacks of
 *     setTimeout and setInterval (one per timer). They run when the hold
 *     ends; the canvas keeps its last picture.
 * Not covered: workers (OffscreenCanvas).
 */
function installGpuProbe(secret: string, report: (draws: number) => void, onHold: (cb: (level: number) => void) => void): void {
  let draws = 0, quiet = 2;
  /** `f` in place of the page's `orig`: same name and parameter count, native to toString (installNativeLook). */
  const like = <T extends Function>(orig: Function, f: T): T => {
    Object.defineProperty(f, 'length', { value: orig.length });
    (Function.prototype.toString as any).call(f, secret);
    return f;
  };
  const count = (proto: any, names: string[]) => {
    for (const name of names) {
      const orig = proto?.[name];
      if (typeof orig !== 'function') continue;
      // A method: no prototype, like the original.
      proto[name] = like(orig, { [name](this: unknown, ...args: unknown[]) { draws++; return orig.apply(this, args); } }[name]);
    }
  };
  const DRAWS = ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements'];
  count(globalThis.WebGLRenderingContext?.prototype, DRAWS);
  count(globalThis.WebGL2RenderingContext?.prototype, DRAWS);
  count((globalThis as any).GPUQueue?.prototype, ['submit']);
  setInterval(() => {
    quiet = draws ? 0 : quiet + 1;
    if (quiet <= 1) report(draws);
    draws = 0;
  }, 1000);

  // While held, callbacks get ids of their own; when the hold ends they are
  // requested for real, and a cancel with the held id still finds them.
  const raf = window.requestAnimationFrame.bind(window), caf = window.cancelAnimationFrame.bind(window);
  let held = false, nextId = 1e9;
  const waiting = new Map<number, FrameRequestCallback>(), real = new Map<number, number>();
  window.requestAnimationFrame = like(raf, { requestAnimationFrame(cb: FrameRequestCallback): number {
    if (!held) return raf(cb);
    const id = nextId++;
    waiting.set(id, cb);
    return id;
  } }.requestAnimationFrame);
  window.cancelAnimationFrame = like(caf, { cancelAnimationFrame(id: number): void {
    if (waiting.delete(id)) return;
    const r = real.get(id);
    if (r !== undefined) { real.delete(id); return caf(r); }
    caf(id);
  } }.cancelAnimationFrame);

  // Timers: a callback that comes while held waits, the newest one per timer.
  const st = window.setTimeout.bind(window), si = window.setInterval.bind(window);
  let timersHeld = false;
  const later = new Map<object, () => void>();
  const guard = (cb: Function, args: unknown[]) => {
    const run = function (this: unknown) {
      if (timersHeld) { later.set(run, () => cb.apply(this, args)); return; }
      return cb.apply(this, args);
    };
    return run;
  };
  (window as any).setTimeout = like(st, { setTimeout(cb: unknown, ms?: number, ...args: unknown[]) {
    return typeof cb === 'function' ? st(guard(cb, args) as TimerHandler, ms) : st(cb as TimerHandler, ms, ...args);
  } }.setTimeout);
  (window as any).setInterval = like(si, { setInterval(cb: unknown, ms?: number, ...args: unknown[]) {
    return typeof cb === 'function' ? si(guard(cb, args) as TimerHandler, ms) : si(cb as TimerHandler, ms, ...args);
  } }.setInterval);

  onHold(level => {
    held = level >= 1;
    timersHeld = level >= 2;
    if (!timersHeld && later.size) {
      const due = [...later.values()];
      later.clear();
      for (const f of due) st(f, 0);
    }
    if (held) return;
    real.clear();
    for (const [id, cb] of waiting) real.set(id, raf(cb));
    waiting.clear();
  });
}

contextBridge.executeInMainWorld({ func: installNativeLook, args: [secret] });
contextBridge.executeInMainWorld({ func: installGpuProbe, args: [
  secret,
  (draws: number) => ipcRenderer.send('habitab:draws', draws),
  (cb: (level: number) => void) => { ipcRenderer.on('habitab:hold-frames', (_e, level: number | boolean) => cb(Number(level) || 0)); },
] });

/**
 * Marking mode (annotate.js): each mark of the user follows an element of the
 * page, so it moves when the page scrolls, and stays where a fixed or sticky
 * element stays. Runs in this preload's world: the page does not see it, and
 * a held page (installGpuProbe) does not stop it.
 * The anchor is the innermost element at the mark's center that contains the
 * whole mark (else the element at its center). Without one, the mark scrolls
 * with the document.
 */
type Anchor = { el: Element | null; x: number; y: number; width: number; height: number };
const anchors = new Map<number, Anchor>();
let sent = '', loop = 0;

function anchorFor(r: { x: number; y: number; width: number; height: number }): Anchor {
  const root = (el: Element | null) => !el || el === document.body || el === document.documentElement;
  const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  const contains = (b: DOMRect) => b.left <= r.x + 2 && b.top <= r.y + 2 && b.right >= r.x + r.width - 2 && b.bottom >= r.y + r.height - 2;
  let el = hit;
  while (!root(el) && !contains(el!.getBoundingClientRect())) el = el!.parentElement;
  if (root(el)) el = root(hit) ? null : hit;
  // The offset to the anchor (or the place in the document).
  const b = el?.getBoundingClientRect() ?? { left: -scrollX, top: -scrollY };
  return { el, x: r.x - b.left, y: r.y - b.top, width: r.width, height: r.height };
}

/** Where the marks are now (CSS pixels of the viewport); `gone`: the element is no longer shown. */
function track(): void {
  loop = 0;
  if (!anchors.size) return;
  const now = [...anchors].map(([id, a]) => {
    if (a.el && !a.el.isConnected) return { id, gone: true };
    const b = a.el?.getBoundingClientRect() ?? { left: -scrollX, top: -scrollY, width: 1, height: 1 };
    if (!b.width && !b.height) return { id, gone: true };
    return { id, x: Math.round(b.left + a.x), y: Math.round(b.top + a.y), width: Math.round(a.width), height: Math.round(a.height) };
  });
  const json = JSON.stringify(now);
  if (json !== sent) { sent = json; ipcRenderer.send('habitab:marks', now); }
  loop = requestAnimationFrame(track);
}

if (window === window.top) {
  ipcRenderer.on('habitab:mark', (_e, m: { id: number; css: { x: number; y: number; width: number; height: number } }) => {
    anchors.set(m.id, anchorFor(m.css));
    sent = '';
    if (!loop) loop = requestAnimationFrame(track);
  });
  ipcRenderer.on('habitab:unmark', (_e, id: number | null) => {
    if (id === null) anchors.clear(); else anchors.delete(id);
    if (!anchors.size && loop) { cancelAnimationFrame(loop); loop = 0; sent = ''; }
  });
  // A click on a mark that is out of view: the page scrolls to it.
  ipcRenderer.on('habitab:mark-show', (_e, id: number) => {
    const a = anchors.get(id);
    if (!a) return;
    if (a.el?.isConnected) {
      // The anchor to the center (also in a scroll container); an anchor
      // larger than the view: the document scrolls to the mark in it.
      const b = a.el.getBoundingClientRect();
      if (b.height <= innerHeight && b.width <= innerWidth) a.el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
      else scrollBy({ left: b.left + a.x + a.width / 2 - innerWidth / 2, top: b.top + a.y + a.height / 2 - innerHeight / 2, behavior: 'smooth' });
    } else if (!a.el) scrollTo({ left: a.x - (innerWidth - a.width) / 2, top: a.y - (innerHeight - a.height) / 2, behavior: 'smooth' });
  });
}

/**
 * Login fields (autofill.ts): the field the focus goes to, when it is one,
 * goes to the app with its place (and the text of a username field); the
 * app shows the logins saved in Chrome below it. A fill from the app sets
 * username and password like typing (input and change events), so
 * frameworks see the values. Runs in this preload's world: the page does
 * not see it. Top frame only.
 */
type LoginKind = 'username' | 'password';
const fieldTokens = new WeakMap<HTMLInputElement, number>();
let nextFieldToken = 1;
let loginField: { el: HTMLInputElement; kind: LoginKind; token: number } | null = null;

const shown = (el: HTMLInputElement) => {
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2 || !el.getClientRects().length) return false;
  // Moved off the page (pages keep a hidden password field there for the browser).
  if (r.right + scrollX <= 0 || r.bottom + scrollY <= 0) return false;
  const style = getComputedStyle(el);
  return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0.05;
};
const autocomplete = (el: HTMLInputElement) => (el.getAttribute('autocomplete') ?? '').toLowerCase();
const isPassword = (el: HTMLInputElement) => el.type === 'password' && !autocomplete(el).includes('new-password');
const isText = (el: HTMLInputElement) => ['text', 'email', 'tel'].includes(el.type);
/** The inputs of the field's form (or of the document, without a form), in order, also inside open shadow roots. */
function inputsAround(el: HTMLInputElement): HTMLInputElement[] {
  const out: HTMLInputElement[] = [];
  const walk = (root: Document | Element | ShadowRoot) => {
    for (const x of root.querySelectorAll('*')) {
      if (x instanceof HTMLInputElement && x.form === el.form) out.push(x);
      if (x.shadowRoot) walk(x.shadowRoot);
    }
  };
  walk(el.form ?? document);
  return out;
}
/** The password field that belongs to a username field: the next one after it. */
const passwordAfter = (el: HTMLInputElement) => { const all = inputsAround(el); return all.slice(all.indexOf(el) + 1).find(x => isPassword(x) && shown(x)); };
/** The username field that belongs to a password field: the nearest text field before it (one marked "username" first). */
function usernameBefore(el: HTMLInputElement): HTMLInputElement | undefined {
  const all = inputsAround(el);
  const before = all.slice(0, all.indexOf(el)).filter(x => isText(x) && shown(x) && !x.disabled && !x.readOnly).reverse();
  return before.find(x => /username|email/.test(autocomplete(x))) ?? before[0];
}
/** A field for a one-time code (an authenticator app, a text message): not a login field. */
function oneTimeCode(el: HTMLInputElement): boolean {
  if (autocomplete(el).includes('one-time-code')) return true;
  const named = `${el.name} ${el.id} ${el.placeholder} ${el.getAttribute('aria-label') ?? ''}`.toLowerCase();
  if (/otp|otc|totp|mfa|2fa|one.?time|verif|code|token|\bpin\b/.test(named)) return true;
  return el.inputMode === 'numeric' && el.maxLength > 0 && el.maxLength <= 8;
}
function loginKind(el: unknown): LoginKind | null {
  if (!(el instanceof HTMLInputElement) || el.disabled || el.readOnly) return null;
  if (el.type === 'password') return isPassword(el) ? 'password' : null;
  if (!isText(el)) return null;
  const ac = autocomplete(el);
  if (ac.includes('new-password')) return null;
  if (/\b(username|webauthn)\b/.test(ac)) return 'username';
  if (oneTimeCode(el)) return null;
  if (passwordAfter(el)) return 'username';
  // A form that asks for the username first, the password on its next page.
  const named = `${el.name} ${el.id}`.toLowerCase();
  return el.form && (el.type === 'email' || /user|login|email|account/.test(named)) ? 'username' : null;
}
/** The element with the focus, also inside shadow roots. */
function focused(): Element | null {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el;
}
/**
 * The user's own click or Tab key that moves the focus: only then the list
 * opens. A focus the page sets itself (on its next step) opens nothing; ↓ does.
 */
let pressed: { el: EventTarget | 'Tab' | null; at: number } = { el: null, at: 0 };
const PRESS_MS = 500;
function reportField(moved = false, manual = false): void {
  const f = loginField;
  if (!f) return;
  const r = f.el.getBoundingClientRect();
  // A username field's text filters the list (like Chrome); a password never leaves the page.
  ipcRenderer.send('habitab:login-field', { token: f.token, kind: f.kind, rect: { x: r.x, y: r.y, width: r.width, height: r.height }, ...(f.kind === 'username' ? { value: f.el.value } : {}), ...(moved ? { moved } : {}), ...(manual ? { manual } : {}) });
}
function fieldFocused(el: unknown): void {
  const kind = loginKind(el);
  if (!kind) { if (loginField) { loginField = null; ipcRenderer.send('habitab:login-field', null); } return; }
  const input = el as HTMLInputElement;
  let token = fieldTokens.get(input);
  if (!token) fieldTokens.set(input, token = nextFieldToken++);
  loginField = { el: input, kind, token };
  const manual = Date.now() - pressed.at < PRESS_MS && (pressed.el === input || pressed.el === 'Tab');
  reportField(false, manual);
}
function setValue(el: HTMLInputElement, value: string): void {
  // The value setter of the prototype: frameworks that watch the element's own value property (React) see a change.
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

if (window === window.top) {
  addEventListener('focusin', e => fieldFocused(e.composedPath()[0]), true);
  addEventListener('focusout', () => queueMicrotask(() => { if (loginField && focused() !== loginField.el) { loginField = null; ipcRenderer.send('habitab:login-field', null); } }), true);
  // A click in the field that has the focus opens the list again (the app checks it was the user's).
  addEventListener('mousedown', e => {
    if (!e.isTrusted) return;
    const target = e.composedPath()[0];
    pressed = { el: target, at: Date.now() };
    if (loginField && target === loginField.el) setTimeout(() => reportField(false, true), 0);
  }, true);
  addEventListener('keydown', e => { if (e.isTrusted && e.key === 'Tab') pressed = { el: 'Tab', at: Date.now() }; }, true);
  let moveFrame = 0;
  const moved = () => { if (loginField && !moveFrame) moveFrame = requestAnimationFrame(() => { moveFrame = 0; reportField(true); }); };
  addEventListener('scroll', moved, true);
  // The user types into the username field: the list shows the logins that fit.
  addEventListener('input', e => { if (loginField?.kind === 'username' && e.composedPath()[0] === loginField.el) reportField(true); }, true);
  addEventListener('resize', moved);
  ipcRenderer.on('habitab:autofill-fill', (_e, d: { token: number; username: string; password: string }) => {
    const f = loginField;
    if (!f || f.token !== d.token || !f.el.isConnected) return;
    const user = f.kind === 'username' ? f.el : usernameBefore(f.el);
    const pass = f.kind === 'password' ? f.el : passwordAfter(f.el);
    if (user && d.username) setValue(user, d.username);
    if (pass && shown(pass)) setValue(pass, d.password);
  });
}

if (process.platform === 'darwin') {
  contextBridge.executeInMainWorld({ func: installShare, args: [secret, (json: string) => ipcRenderer.invoke('habitab:share', json)] });
}
// Linux has no recognizer yet (the API stays as Electron has it).
if (process.platform === 'darwin' || process.env?.HABITAB_FAKE_SPEECH === '1') {
  contextBridge.executeInMainWorld({ func: installSpeech, args: [
    secret,
    (json: string) => ipcRenderer.invoke('habitab:speech', json),
    (cb: (json: string) => void) => { ipcRenderer.on('habitab:speech', (_e, json: string) => cb(json)); },
  ] });
}
