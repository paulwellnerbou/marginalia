import { Tabs } from '@radix-ui/themes';
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { hiddenEdges, scrollLeftToReveal, TAB_STRIP_FADE_PX } from '../lib/tab-strip.js';

const WHEEL_LINE_PX = 16;

/**
 * A tab list that shows when it has more tabs than room. Radix scrolls an
 * overflowing list but hides its scrollbar, so tabs past the edge look as
 * though they did not exist.
 */
export function ScrollingTabList({ value, children }: { value: string; children: ReactNode }) {
  const listRef = useRef<HTMLDivElement>(null);
  const [hidden, setHidden] = useState({ start: false, end: false });

  const revealActive = useCallback(() => {
    const list = listRef.current;
    const tab = list?.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
    if (!list || !tab) return;
    // Not scrollIntoView: that also scrolls the clipped pane around the list.
    const box = tab.getBoundingClientRect();
    list.scrollLeft = scrollLeftToReveal(list, {
      left: box.left - list.getBoundingClientRect().left,
      width: box.width,
    });
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: value is the trigger; the active tab itself is read from the DOM.
  useEffect(revealActive, [value]);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;

    const measure = () => {
      const next = hiddenEdges(list);
      setHidden((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
    };

    // A vertical wheel is all a plain mouse has, and nothing else in the
    // header scrolls. Needs a native listener: React's are passive.
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.shiftKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      if (list.scrollWidth <= list.clientWidth) return;
      e.preventDefault();
      list.scrollLeft +=
        e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? e.deltaY : e.deltaY * WHEEL_LINE_PX;
    };

    let width = -1;
    const resizes = new ResizeObserver(() => {
      if (list.clientWidth !== width) {
        width = list.clientWidth;
        revealActive();
      }
      measure();
    });
    // The tabs too: a growing count badge widens the content, not the list.
    const observeAll = () => {
      resizes.disconnect();
      resizes.observe(list);
      for (const tab of list.children) resizes.observe(tab);
    };
    const tabsChanged = new MutationObserver((records) => {
      observeAll();
      // Any other tab turning up must not undo the reader's scrolling.
      const active = list.querySelector('[role="tab"][data-state="active"]');
      if (active && records.some((r) => Array.from(r.addedNodes).includes(active))) revealActive();
      measure();
    });

    observeAll();
    tabsChanged.observe(list, { childList: true });
    list.addEventListener('scroll', measure, { passive: true });
    list.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      resizes.disconnect();
      tabsChanged.disconnect();
      list.removeEventListener('scroll', measure);
      list.removeEventListener('wheel', onWheel);
    };
  }, [revealActive]);

  return (
    <Tabs.List
      ref={listRef}
      size="1"
      className="right-tab-list"
      style={{ '--tab-fade': `${TAB_STRIP_FADE_PX}px` } as CSSProperties}
      data-hidden-start={hidden.start || undefined}
      data-hidden-end={hidden.end || undefined}
    >
      {children}
    </Tabs.List>
  );
}
