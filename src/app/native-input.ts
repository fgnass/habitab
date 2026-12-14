// The user's own input, as opposed to input through CDP: the agent's proxy,
// and any local process that connects to Habitab's own DevTools port. CDP
// key events do not reach 'before-input-event', but CDP mouse events reach
// 'before-mouse-event' like the user's. A CDP click does not move the real
// pointer, though: a click is the user's when the pointer is where it hit.
import { BaseWindow, screen, WebContentsView } from 'electron';

let testInputUntil = 0;
/** Test control: the input events it sends now count as the user's (the hidden test window has no pointer). */
export function testInput(): void { testInputUntil = Date.now() + 500; }

/** A mouse event of `view` at (x, y) (view coordinates) came with the real pointer at that place. */
export function pointerIsAt(win: BaseWindow, view: WebContentsView, x: number, y: number): boolean {
  if (Date.now() < testInputUntil) return true;
  if (win.isDestroyed()) return false;
  const p = screen.getCursorScreenPoint(), c = win.getContentBounds(), b = view.getBounds();
  return Math.abs(c.x + b.x + x - p.x) <= 4 && Math.abs(c.y + b.y + y - p.y) <= 4;
}
