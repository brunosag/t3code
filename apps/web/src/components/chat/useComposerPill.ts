import { useRef, useState } from "react";
import { observeResize } from "../../lib/observeResize";

// Text must clear the pill's room by this much to fold the card back, so a prompt at the edge
// doesn't flip between the two shapes as the caret moves.
const PILL_RETURN_MARGIN_PX = 16;

interface PillRoom {
  /** The editor's text width while the composer was a pill. */
  readonly editor: number;
  /** The surface's width at that moment, so a resize can shift the room by the same amount. */
  readonly surface: number;
  /** The prompt wrapped in the pill, so the card must not hand the same prompt back to it. */
  readonly wrapped: boolean;
}

/** The widest line of the prompt and whether any paragraph wraps. */
function measurePrompt(editor: HTMLElement) {
  const lineHeight = Number.parseFloat(getComputedStyle(editor).lineHeight);
  const range = document.createRange();
  let width = 0;
  let wraps = false;
  // Paragraph contents alone: a range over the editor would include each block's full-width box.
  for (const block of editor.children) {
    range.selectNodeContents(block);
    const bounds = range.getBoundingClientRect();
    width = Math.max(width, bounds.width);
    if (bounds.height > lineHeight + 1) wraps = true;
  }
  return { width, wraps };
}

function measureFits(surface: HTMLElement, room: { current: PillRoom | null }): boolean | null {
  const editor = surface.querySelector<HTMLElement>('[data-testid="composer-editor"]');
  if (!editor || surface.clientWidth === 0) return null;
  const { width, wraps } = measurePrompt(editor);
  const singleLine = !wraps && editor.children.length <= 1;
  if (surface.dataset.composerPill === "true") {
    const style = getComputedStyle(editor);
    // Recorded even when the prompt doesn't fit: a draft that opens too wide for the pill would
    // otherwise leave the card with no room to compare against, and it would retry the pill forever.
    room.current = {
      editor:
        editor.clientWidth -
        Number.parseFloat(style.paddingLeft) -
        Number.parseFloat(style.paddingRight),
      surface: surface.clientWidth,
      wrapped: wraps,
    };
    return singleLine;
  }
  if (!singleLine) return false;
  // Never a pill yet: try it, and the wrap check above folds it back if needed.
  if (room.current === null) return true;
  const resized = surface.clientWidth - room.current.surface;
  if (room.current.wrapped) {
    // Chips can take a different width in each shape; this one is known not to fit.
    room.current = {
      ...room.current,
      editor: Math.min(room.current.editor, width - resized),
      wrapped: false,
    };
  }
  const available = room.current.editor + resized;
  return width <= available - PILL_RETURN_MARGIN_PX;
}

/**
 * Tutor's composer: one rounded row (attach, prompt, controls) while the prompt fits on a line,
 * a card with the controls below once it doesn't. Returns whether the prompt fits and the ref
 * callback that measures it on the composer surface, which marks its shape with
 * `data-composer-pill`.
 */
export function useComposerPill(): readonly [
  boolean,
  (surface: HTMLElement | null) => (() => void) | undefined,
] {
  const [fits, setFits] = useState(true);
  // Outlives the observer: a re-attached ref must not forget that the prompt was refused.
  const room = useRef<PillRoom | null>(null);
  const observeSurface = (surface: HTMLElement | null) => {
    if (!surface) return;
    // One measurement per frame, after the frame's DOM writes, as useComposerMultilinePrompt does.
    let frame: number | null = null;
    const measure = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        const next = measureFits(surface, room);
        if (next !== null) setFits(next);
      });
    };
    measure();
    const editor = surface.querySelector<HTMLElement>('[data-testid="composer-editor"]');
    const stopObserving = observeResize(editor ? [surface, editor] : surface, measure);
    const mutationObserver = new MutationObserver(measure);
    mutationObserver.observe(surface, {
      childList: true,
      characterData: true,
      subtree: true,
      attributeFilter: ["data-composer-pill"],
    });
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      stopObserving();
      mutationObserver.disconnect();
    };
  };
  return [fits, observeSurface] as const;
}
