/** Room a tab keeps from a clipped edge, so the edge fade never covers it.
 *  Matches the fade width of `.right-tab-list` in app.css. */
export const TAB_STRIP_FADE_PX = 24;

/** Which ends of a horizontally scrolling strip have content past them. */
export function hiddenEdges(strip: {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
}): { start: boolean; end: boolean } {
  // Scroll offsets are fractional while the widths are rounded, so a strip
  // scrolled all the way can still report a sliver left to go.
  return {
    start: strip.scrollLeft > 1,
    end: strip.scrollWidth - strip.clientWidth - strip.scrollLeft > 1,
  };
}

/** The least scrolling that brings a tab clear of both faded edges. `left`
 *  is relative to the strip's visible left edge. */
export function scrollLeftToReveal(
  strip: { scrollLeft: number; clientWidth: number },
  tab: { left: number; width: number },
): number {
  const before = tab.left - TAB_STRIP_FADE_PX;
  const after = tab.left + tab.width + TAB_STRIP_FADE_PX - strip.clientWidth;
  // The start of the title wins where the strip is too narrow for both.
  if (before < 0 || after > before) return strip.scrollLeft + before;
  return after > 0 ? strip.scrollLeft + after : strip.scrollLeft;
}
