// Autofill of login fields with passwords saved in Google Chrome. The page's
// preload reports a login field the user put the focus in (page-preload.ts);
// a list of the logins for the page opens below it (autofill.html, one of
// Habitab's own views); a pick fills username and password into the page.
//
// Only the user can fill, never the agent or another program that speaks CDP
// (the agent's proxy, or Habitab's own DevTools port, see native-input.ts):
//   - the list opens only right after the user's own click or key press in
//     the tab, not after CDP input or a script's focus();
//   - a pick is a click in the list with the real pointer there (the row
//     comes from the click's place, not from the list view, which has no
//     channel to pick), or ↵ (CDP keys never reach the app's key handler);
//   - a click in the first moment after the list opened does not count;
//   - a password goes only to the page's top frame, of the origin the list
//     was made for, into the field the user was in.
// After the fill, the values are in the page like typed ones: an agent that
// reads the field sees them, as with Chrome's own autofill.
import type { WebContentsView } from 'electron';
import { log } from '../shared/paths';
import { ChromePasswords, Offer } from './chrome-passwords';
import type { SessionManager, Tab } from './sessions';

/** The field must report within this time after the user's input (it comes a moment after the click). */
const USER_INPUT_MS = 1500;
/** Clicks in the list in this first moment after it opened do not count (a click meant for the page). */
const PICK_DELAY_MS = 500;
/** A field that loses the focus closes the list after this time, unless the user picked (the click in the list takes the focus). */
const BLUR_MS = 250;
/** The list's geometry, as autofill.html draws it: a 1 px border, padding, rows, the heading of other sites, the footer. No scrolling: the row of a click is known. */
const BORDER = 1, PAD = 5, ROW = 34, HEADER = 24, FOOTER = 26, MIN_WIDTH = 280, MAX_ROWS = 8;

/** A login field as the page reports it: CSS pixels of the viewport; `value`: the text of a username field (filters the list). */
export interface FieldReport { token: number; kind: 'username' | 'password'; rect: { x: number; y: number; width: number; height: number }; value?: string; moved?: boolean; manual?: boolean }

export class Autofill {
  readonly passwords = new ChromePasswords();
  private field?: { tab: Tab; report: FieldReport; origin: string };
  /** The open list: all offers for the page, and those it shows (filtered by the username typed so far). */
  private open?: { tab: Tab; token: number; origin: string; all: Offer[]; offers: Offer[]; selected: number; shownAt: number; busy?: boolean };
  private blurTimer?: NodeJS.Timeout;
  /** Reports up to then do not open the list (the focus coming back to the field after a fill). */
  private quietUntil = 0;

  constructor(private readonly deps: {
    manager: SessionManager;
    view: () => WebContentsView;
    /** The tab the user sees (selected session, front tab). */
    front: () => Tab | undefined;
    layout: () => void;
    notice: (text: string) => void;
    viewScale: (tab: Tab) => number;
  }) {}

  get isOpen(): boolean { return !!this.open; }

  /** The page reports the login field with the focus (null: none). */
  fieldReport(wc: Electron.WebContents, frame: Electron.WebFrameMain | null, report: FieldReport | null): void {
    const page = this.deps.manager.pageOf(wc.id);
    // Only the top frame: Habitab's preload does not run in iframes, and their origin would differ.
    if (!page || !frame || frame !== wc.mainFrame) return;
    const { tab } = page;
    if (!report || typeof report.token !== 'number' || !report.rect) {
      if (this.open?.tab !== tab) { if (this.field?.tab === tab) this.field = undefined; return; }
      // A click in the list takes the focus from the page; Touch ID too. The list stays for them.
      clearTimeout(this.blurTimer);
      this.blurTimer = setTimeout(() => {
        if (this.open?.tab !== tab || this.open.busy || this.deps.view().webContents.isFocused()) return;
        this.close();
        if (this.field?.tab === tab) this.field = undefined;
      }, BLUR_MS);
      return;
    }
    const kind = report.kind === 'password' ? 'password' : 'username';
    const value = kind === 'username' && typeof report.value === 'string' ? report.value.slice(0, 200) : undefined;
    this.field = { tab, report: { token: report.token, kind, rect: report.rect, value }, origin: frame.origin };
    const o = this.open;
    if (o?.tab === tab) clearTimeout(this.blurTimer);
    if (report.moved) {
      if (o?.tab === tab && o.token === report.token) { this.filter(o); this.render(); this.deps.layout(); }
      return;
    }
    // Only a field the user clicked or tabbed into (the page says so; the app checks the input was the user's).
    if (report.manual !== true || Date.now() < this.quietUntil) return;
    if (Date.now() - this.deps.manager.userInputAt(tab) > USER_INPUT_MS) return;
    this.show();
  }

  /** Keys of the tab before the page gets them (the user's only): ↓ opens the list, ↑/↓ choose, ↵ fills, Esc closes. */
  key(tab: Tab, e: Electron.Event, input: Electron.Input): void {
    if (input.type !== 'keyDown' || input.alt || input.meta || input.control) return;
    // Keys from sendInputEvent while the agent works (the test control): never the user's.
    if (this.deps.manager.agentInputBusy(tab)) return;
    const o = this.open;
    if (!o || o.tab !== tab) {
      if (input.key === 'ArrowDown' && this.field?.tab === tab && this.deps.front() === tab) { e.preventDefault(); this.show(); }
      return;
    }
    if (input.key === 'Escape') { e.preventDefault(); this.close(); }
    else if (input.key === 'ArrowDown' || input.key === 'ArrowUp') {
      e.preventDefault();
      const n = o.offers.length;
      o.selected = o.selected < 0 ? (input.key === 'ArrowDown' ? 0 : n - 1) : (o.selected + (input.key === 'ArrowDown' ? 1 : n - 1)) % n;
      this.render();
    } else if (input.key === 'Enter' && o.selected >= 0) { e.preventDefault(); void this.fill(o.selected); }
    else if (input.key === 'Tab') this.close();
  }

  /** The user clicked in the list at `y` (view coordinates; main.ts made sure it was the real pointer): the row there. */
  clickAt(y: number): void {
    const o = this.open;
    if (!o || Date.now() - o.shownAt < PICK_DELAY_MS) return;
    let top = BORDER + PAD;
    for (let i = 0; i < o.offers.length; i++) {
      if (this.headingBefore(o.offers, i)) top += HEADER;
      if (y >= top && y < top + ROW) { clearTimeout(this.blurTimer); void this.fill(i); return; }
      top += ROW;
    }
  }

  /** The window lost the focus: the list closes, unless it waits for Touch ID (its dialog takes the focus). */
  blur(): void { if (!this.open?.busy) this.close(); }

  /** For the tests: what the list shows, and where a row's center is (view coordinates). */
  testState(): object {
    const o = this.open;
    const rows: number[] = [];
    if (o) {
      let top = BORDER + PAD;
      o.offers.forEach((_x, i) => { if (this.headingBefore(o.offers, i)) top += HEADER; rows.push(top + ROW / 2); top += ROW; });
    }
    return { open: !!o, offers: o?.offers.map(x => ({ username: x.username, site: x.site, profile: x.profile })) ?? [], selected: o?.selected ?? -1, unlocks: this.passwords.unlocks, bounds: this.bounds(), rows };
  }

  close(): void {
    clearTimeout(this.blurTimer);
    if (!this.open) return;
    this.open = undefined;
    this.render();
    this.deps.layout();
  }

  /** The tab's page went away (navigation, closed tab): its field and list too. */
  forget(tab: Tab): void {
    if (this.field?.tab === tab) this.field = undefined;
    if (this.open?.tab === tab) this.close();
  }

  /** Where the list goes (window coordinates), or null. */
  bounds(): Electron.Rectangle | null {
    const o = this.open, f = this.field;
    if (!o || !f || f.tab !== o.tab || f.report.token !== o.token || this.deps.front() !== o.tab) return null;
    const page = o.tab.view.getBounds();
    const k = this.deps.viewScale(o.tab);
    const r = f.report.rect;
    const field = { x: page.x + r.x * k, y: page.y + r.y * k, width: r.width * k, height: r.height * k };
    // The field is out of the view (scrolled away): no list.
    if (field.y + field.height < page.y || field.y > page.y + page.height) return null;
    const headings = o.offers.filter((_x, i) => this.headingBefore(o.offers, i)).length;
    const height = 2 * BORDER + 2 * PAD + o.offers.length * ROW + headings * HEADER + FOOTER;
    const width = Math.min(page.width - 8, Math.max(MIN_WIDTH, field.width));
    const x = Math.round(Math.max(page.x + 4, Math.min(field.x, page.x + page.width - width - 4)));
    const below = field.y + field.height + 2;
    const y = below + height <= page.y + page.height || field.y - height - 2 < page.y ? below : field.y - height - 2;
    return { x, y: Math.round(y), width: Math.round(width), height };
  }

  /** Logins of other sites come last, under a heading (autofill.js draws the same). */
  private headingBefore(offers: Offer[], i: number): boolean { return !!offers[i].site && (i === 0 || !offers[i - 1].site); }

  private show(): void {
    const f = this.field;
    if (!f || this.deps.front() !== f.tab) return;
    if (!this.passwords.supported) return;
    const wc = f.tab.view.webContents;
    if (wc.isDestroyed()) return;
    // The origin of the top frame now: the URL the offers are for.
    const url = wc.mainFrame.url;
    let origin: string;
    try { origin = new URL(url).origin; } catch { return; }
    if (origin !== f.origin) return;
    const all = this.passwords.offers(url);
    const o = { tab: f.tab, token: f.report.token, origin, all, offers: [] as Offer[], selected: -1, shownAt: Date.now() };
    this.filter(o);
    if (!o.offers.length) { this.close(); return; }
    this.open = o;
    this.render();
    this.deps.layout();
  }

  /** The offers whose username starts with what the user typed into the username field (like Chrome), at most MAX_ROWS. */
  private filter(o: NonNullable<Autofill['open']>): void {
    const typed = this.field?.tab === o.tab && this.field.report.token === o.token ? (this.field.report.value ?? '').toLowerCase() : '';
    const before = o.offers[o.selected];
    o.offers = o.all.filter(x => x.username.toLowerCase().startsWith(typed)).slice(0, MAX_ROWS);
    o.selected = before ? o.offers.indexOf(before) : -1;
    if (!o.offers.length && this.open === o) this.close();
  }

  private render(): void {
    const v = this.deps.view();
    if (v.webContents.isDestroyed()) return;
    const o = this.open;
    v.webContents.send('autofill', o ? { offers: o.offers.map(x => ({ username: x.username, profile: x.profile, site: x.site })), selected: o.selected, busy: !!o.busy } : null);
  }

  private async fill(index: number): Promise<void> {
    const o = this.open;
    const offer = o?.offers[index];
    if (!o || !offer || o.busy) return;
    o.busy = true;
    o.selected = index;
    this.render();
    const r = await this.passwords.reveal(offer.id);
    if (this.open !== o) return;
    o.busy = false;
    if ('error' in r) {
      this.render();
      if (r.error === 'cancelled') return;
      this.close();
      this.deps.notice(r.error === 'caller'
        ? 'Passwords from Chrome need the installed, signed Habitab (npm run dist)'
        : `Passwords from Chrome: ${r.message || 'not available'}`);
      return;
    }
    const wc = o.tab.view.webContents;
    // The page must still be the one the list was made for, with the user's field.
    if (wc.isDestroyed() || this.field?.tab !== o.tab || this.field.report.token !== o.token || wc.mainFrame.origin !== o.origin) { this.close(); return; }
    this.close();
    this.quietUntil = Date.now() + 600;
    wc.mainFrame.send('habitab:autofill-fill', { token: o.token, username: r.username, password: r.password });
    wc.focus();
    log(`autofill: filled a login${offer.site ? ' of another site' : ''}`);
  }
}
