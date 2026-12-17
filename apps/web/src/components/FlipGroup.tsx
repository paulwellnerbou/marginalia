import { Component, createRef, type ReactNode } from 'react';
import { type FlipBox, planFlip } from '../lib/flip-plan.js';
import { ROW_PRESENCE_MS } from './inline-comments/useRowPresence.js';

const EASING = 'cubic-bezier(0.4, 0, 0.2, 1)';
const ENTER_MS = 220;
/** Arrivals wait this long, so what makes room for them is mostly out of the way. */
const ENTER_DELAY_MS = 70;
const EXIT_MS = 160;
/** More leaving at once than this is a list remade; the rest just go. */
const MAX_GHOSTS = 40;
const ANIMATION_ID = 'flip';

interface Snapshot {
  boxes: Map<string, FlipBox>;
  elements: Map<string, HTMLElement>;
  /** Opacity of what was still fading in, so a render meanwhile resumes it. */
  fading: Map<string, number>;
}

const elementIds = new WeakMap<Element, number>();
let nextElementId = 1;

function elementId(el: Element): number {
  let id = elementIds.get(el);
  if (id === undefined) {
    id = nextElementId++;
    elementIds.set(el, id);
  }
  return id;
}

/**
 * Animates what moves inside it when it renders: every descendant with a
 * `data-flip-key` slides from where it was to where it is, arrivals fade
 * in, and departures fade out where they were. Keys are global within the
 * group; one rendered as a different element (a tile become a list row)
 * slides from the old one's place while that fades.
 *
 * What leaves fades out underneath the rest, so whatever slides into its
 * place covers it; `data-flip-exit="over"` fades it above instead, for
 * something small leaving from inside something opaque, like a tag on a card.
 *
 * A class because positions have to be read after React has worked out the
 * render but before it touches the DOM, and only `getSnapshotBeforeUpdate`
 * runs there. Only renders of this component animate: what a child changes
 * on its own state moves at once.
 */
export class FlipGroup extends Component<{ children: ReactNode; className?: string }> {
  private root = createRef<HTMLDivElement>();
  private under = createRef<HTMLDivElement>();
  private over = createRef<HTMLDivElement>();

  override getSnapshotBeforeUpdate(): Snapshot | null {
    const root = this.root.current;
    if (!root || !motionAllowed()) return null;
    return measure(root);
  }

  override componentDidUpdate(_props: unknown, _state: unknown, before: Snapshot | null): void {
    const root = this.root.current;
    const under = this.under.current;
    const over = this.over.current;
    if (!before || !root || !under || !over) return;
    for (const el of before.elements.values()) cancelFlip(el);
    for (const el of root.querySelectorAll('[data-flip-key]')) cancelFlip(el);
    const after = measure(root);
    const plan = planFlip(before.boxes, after.boxes, window.innerHeight);

    const moved = new Set<string>();
    for (const { key, dx, dy, remounted } of plan.moves) {
      moved.add(key);
      const from = remounted ? 0 : before.fading.get(key);
      after.elements.get(key)?.animate(
        [
          {
            transform: `translate(${dx}px, ${dy}px)`,
            ...(from === undefined ? {} : { opacity: from }),
          },
          { transform: 'none', ...(from === undefined ? {} : { opacity: 1 }) },
        ],
        { duration: ROW_PRESENCE_MS, easing: EASING, id: ANIMATION_ID },
      );
    }
    // Still in place, but cut off halfway through fading in.
    for (const [key, from] of before.fading) {
      const el = after.elements.get(key);
      if (moved.has(key) || !el || el !== before.elements.get(key)) continue;
      el.animate([{ opacity: from }, { opacity: 1 }], {
        duration: ENTER_MS * (1 - from),
        easing: 'ease-out',
        id: ANIMATION_ID,
      });
    }
    for (const key of plan.enters) {
      after.elements.get(key)?.animate(
        [
          { opacity: 0, transform: 'scale(0.96)' },
          { opacity: 1, transform: 'none' },
        ],
        {
          duration: ENTER_MS,
          delay: ENTER_DELAY_MS,
          easing: 'ease-out',
          fill: 'backwards',
          id: ANIMATION_ID,
        },
      );
    }
    const origin = root.getBoundingClientRect();
    for (const key of plan.exits.slice(0, MAX_GHOSTS)) {
      const el = before.elements.get(key);
      const box = before.boxes.get(key);
      const layer = el?.dataset.flipExit === 'over' ? over : under;
      if (el && box) fadeOutGhost(layer, el, box, origin, before.fading.get(key) ?? 1);
    }
  }

  override render() {
    return (
      <div
        ref={this.root}
        className={`flip-group${this.props.className ? ` ${this.props.className}` : ''}`}
      >
        {/* Filled by hand, never by React: leaving elements fade out here. */}
        <div ref={this.under} className="flip-ghosts flip-ghosts--under" aria-hidden="true" />
        {this.props.children}
        <div ref={this.over} className="flip-ghosts flip-ghosts--over" aria-hidden="true" />
      </div>
    );
  }
}

function motionAllowed(): boolean {
  return (
    typeof Element.prototype.animate === 'function' &&
    !(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)
  );
}

function measure(root: HTMLElement): Snapshot {
  const boxes = new Map<string, FlipBox>();
  const elements = new Map<string, HTMLElement>();
  const fading = new Map<string, number>();
  for (const el of root.querySelectorAll<HTMLElement>('[data-flip-key]')) {
    const key = el.dataset.flipKey;
    if (!key || boxes.has(key)) continue;
    const parentEl = el.parentElement?.closest<HTMLElement>('[data-flip-key]');
    const rect = el.getBoundingClientRect();
    boxes.set(key, {
      elementId: elementId(el),
      parent: parentEl && root.contains(parentEl) ? (parentEl.dataset.flipKey ?? null) : null,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    });
    elements.set(key, el);
    if (el.getAnimations().some((a) => a.id === ANIMATION_ID && a.playState === 'running')) {
      const opacity = Number(getComputedStyle(el).opacity);
      if (opacity < 0.99) fading.set(key, opacity);
    }
  }
  return { boxes, elements, fading };
}

function cancelFlip(el: Element): void {
  for (const animation of el.getAnimations()) {
    if (animation.id === ANIMATION_ID) animation.cancel();
  }
}

/** A copy of what left, in its old place, fading out. React never sees it. */
function fadeOutGhost(
  layer: HTMLElement,
  el: HTMLElement,
  box: FlipBox,
  origin: DOMRect,
  opacity: number,
): void {
  const ghost = el.cloneNode(true) as HTMLElement;
  for (const node of [ghost, ...ghost.querySelectorAll<HTMLElement>('[data-flip-key], [id]')]) {
    node.removeAttribute('data-flip-key');
    node.removeAttribute('id');
  }
  Object.assign(ghost.style, {
    position: 'absolute',
    left: `${box.left - origin.left}px`,
    top: `${box.top - origin.top}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
    margin: '0',
    boxSizing: 'border-box',
  });
  layer.appendChild(ghost);
  const fade = ghost.animate(
    [
      { opacity, transform: 'none' },
      { opacity: 0, transform: 'scale(0.96)' },
    ],
    // Mostly gone early, before what slides into its place arrives on it.
    { duration: EXIT_MS * opacity, easing: 'ease-out', fill: 'forwards' },
  );
  // Removed on cancel too, and by a timer in case a hidden tab never finishes it.
  const remove = () => ghost.remove();
  fade.onfinish = remove;
  fade.oncancel = remove;
  window.setTimeout(remove, EXIT_MS + 500);
}
