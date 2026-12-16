import { DOC_META_ATTR, type DocMetaKind, isDocMetaKind } from '@marginalia/renderer/doc-meta';
import {
  BookmarkFilledIcon,
  BookmarkIcon,
  ChatBubbleIcon,
  Cross2Icon,
  TrashIcon,
} from '@radix-ui/react-icons';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { anchorElements } from '../lib/anchor-target.js';
import type { CommentAnchor } from '../lib/api.js';
import { blockTextOf } from '../lib/block-text.js';
import { blockAnchorSection, captureBlockAnchor, isBookmarkableBlock } from '../lib/selection.js';
import { PresenceOverlay, useRowPresence } from './inline-comments/useRowPresence.js';
import type { ProposalTarget } from './SelectionToolbar.js';

interface Props {
  rootRef: React.RefObject<HTMLElement | null>;
  /** Starts a comment draft on the whole block. */
  onComment?: (anchor: CommentAnchor) => void;
  onPropose: (target: ProposalTarget) => void;
  /** `headingCopy`: which of the headings carrying that id, counting from 0. */
  onEditChapter?: (headingBlockId: string, headingCopy: number) => void;
  /** Opens the editor on just the summary or about region the block sits in. */
  onEditDocMeta?: (kind: DocMetaKind) => void;
  /** The reader's bookmark on this block element, if it carries one. */
  bookmarkOf?: (el: HTMLElement) => { label: string; shared: boolean } | null;
  /** Adds the reader's bookmark to the block, or removes it. */
  onToggleBookmark?: (el: HTMLElement) => void;
}

interface HoveredBlock {
  /** New for every block the pointer enters, so each gets a bar of its own. */
  id: string;
  blockId: string;
  el: HTMLElement;
  rect: DOMRect;
  isHeading: boolean;
}

/**
 * Hover-trigger on every block that can carry a proposal — top-level
 * blocks (`[data-block]`) and sub-blocks like list items / table cells
 * (`[data-subblock]`). Renders "Comment" / "Propose edit" buttons floating
 * at the block's top-right while the pointer is over it. Complements the
 * SelectionToolbar, which only appears on an active text selection.
 *
 * State tracking uses a single `mousemove` listener on `window`:
 *
 *   • cursor on the button   → state unchanged (button stays)
 *   • cursor inside root     → nearest sub/block id becomes the target
 *   • cursor elsewhere       → state cleared (button hides)
 *
 * No mouseover/mouseleave timer dance — the older `mouseleave`+timeout
 * approach had a narrow window where the hide timer fired before the
 * button's `mouseenter`, making the button vanish mid-trajectory. The
 * mousemove approach can't race because every frame's pointer position
 * fully determines the visible state.
 *
 * The button uses `position: fixed` because the document scrolls inside
 * a nested pane, not the viewport — `getBoundingClientRect()` already
 * yields viewport coordinates.
 */
export function BlockActions(props: Props) {
  const { rootRef } = props;
  const [hoveredTarget, setHoveredTarget] = useState<HoveredBlock | null>(null);
  const targetCount = useRef(0);
  const bars = useRowPresence(
    useMemo(() => (hoveredTarget ? [hoveredTarget] : []), [hoveredTarget]),
    { resetToken: null },
  );
  /** The newest bar; the ones before it are fading out. */
  const actionsRef = useRef<HTMLDivElement | null>(null);
  const barRef = useCallback((el: HTMLDivElement) => {
    actionsRef.current = el;
    return () => {
      if (actionsRef.current === el) actionsRef.current = null;
    };
  }, []);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    function update(e: MouseEvent) {
      const t = e.target instanceof HTMLElement ? e.target : null;

      // 1. Hovering the action container or either button keeps the
      //    current target visible.
      if (t && actionsRef.current?.contains(t)) {
        return;
      }

      // 2. Outside the document pane entirely → clear.
      if (!t || !rootRef.current?.contains(t)) {
        setHoveredTarget((prev) => (prev === null ? prev : null));
        return;
      }

      // 3. Inside root — find nearest proposal-targetable block.
      const block = closestBlock(t);
      if (!block) {
        const btnRect = actionsRef.current?.getBoundingClientRect() ?? null;
        const activeRect = hoveredTarget?.rect ?? null;
        if (
          btnRect &&
          activeRect &&
          isWithinHoverBridge(e.clientX, e.clientY, activeRect, btnRect)
        ) {
          return;
        }
        setHoveredTarget((prev) => (prev === null ? prev : null));
        return;
      }
      const blockId = block.dataset.subblock ?? block.dataset.block;
      if (!blockId) return;
      const id = String(++targetCount.current);
      setHoveredTarget((prev) => {
        // By element, not id: a block the document repeats shares its id.
        if (prev && prev.el === block) return prev;
        return {
          id,
          blockId,
          el: block,
          rect: block.getBoundingClientRect(),
          isHeading: /^H[1-6]$/.test(block.tagName),
        };
      });
    }

    function onScroll() {
      // Hide while scrolling — stale rect would put the button in the wrong place.
      setHoveredTarget(null);
    }

    window.addEventListener('mousemove', update);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('mousemove', update);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [hoveredTarget, rootRef]);

  const dismiss = useCallback(() => setHoveredTarget(null), []);

  return bars.map((row) => (
    <PresenceOverlay key={row.key} phase={row.phase}>
      <BlockActionsBar {...props} target={row.item} barRef={barRef} onDismiss={dismiss} />
    </PresenceOverlay>
  ));
}

function BlockActionsBar({
  rootRef,
  onComment,
  onPropose,
  onEditChapter,
  onEditDocMeta,
  bookmarkOf,
  onToggleBookmark,
  target,
  barRef,
  onDismiss,
}: Props & {
  target: HoveredBlock;
  barRef: (el: HTMLDivElement) => () => void;
  onDismiss: () => void;
}) {
  const [barEl, setBarEl] = useState<HTMLDivElement | null>(null);
  const [buttonSize, setButtonSize] = useState({ width: 0, height: 0 });
  // By element: the block under the bar can be re-rendered into a new one.
  const [confirmingRemove, setConfirmingRemove] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (!barEl) return;
    const release = barRef(barEl);
    // Layout size, not the rect: the bar is still scaling in.
    const measure = () => {
      const width = barEl.offsetWidth;
      const height = barEl.offsetHeight;
      setButtonSize((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(barEl);
    return () => {
      observer.disconnect();
      release();
    };
  }, [barEl, barRef]);

  function targetElement(): HTMLElement | null {
    return target.el.isConnected ? target.el : null;
  }

  function comment() {
    const el = targetElement();
    const root = rootRef.current;
    if (!el || !root) return;
    const anchor = captureBlockAnchor(root, el);
    if (anchor) onComment?.(anchor);
    onDismiss();
  }

  function propose() {
    const el = targetElement();
    const root = rootRef.current;
    if (!el || !root) return;
    const blockText = (el.textContent ?? '').replace(/\s+/gu, ' ').trim();
    onPropose({
      block_id: target.blockId,
      block_text: blockText,
      block_count: 1,
      section: blockAnchorSection(root, el),
    });
    onDismiss();
  }

  function toggleBookmark() {
    const el = targetElement();
    if (!el) return;
    // An unlabelled private bookmark costs a click to put back. A label is
    // the reader's writing, and a re-added bookmark starts out private, so
    // the others ask first.
    if (bookmark && (bookmark.label || bookmark.shared)) {
      setConfirmingRemove(el);
      return;
    }
    // Opens nothing, so the row stays: the label flips under the cursor
    // and a second click takes the bookmark back off.
    onToggleBookmark?.(el);
  }

  function confirmRemoveBookmark() {
    const el = targetElement();
    setConfirmingRemove(null);
    if (el) onToggleBookmark?.(el);
  }

  function editDocMeta() {
    if (!docMetaKind) return;
    onEditDocMeta?.(docMetaKind);
    onDismiss();
  }

  function editChapter() {
    const el = targetElement();
    const root = rootRef.current;
    if (!el || !root || !target.isHeading) return;
    const copy = anchorElements(root, target.blockId).indexOf(el);
    onEditChapter?.(target.blockId, Math.max(0, copy));
    onDismiss();
  }

  // position: fixed — viewport-relative.
  // Keep the button just above the block instead of hanging out in the
  // right gutter. That matches the user's cursor path better, especially
  // on paragraphs whose box stretches wider than the visible text.
  const targetEl = onToggleBookmark || onComment ? targetElement() : null;
  // Same test captureBlockAnchor applies, so the button never does nothing.
  const commentable =
    !!onComment && !!targetEl && isBookmarkableBlock(targetEl) && blockTextOf(targetEl) !== '';
  const bookmark = targetEl ? (bookmarkOf?.(targetEl) ?? null) : null;
  const bookmarked = bookmark !== null;
  const confirming = bookmarked && confirmingRemove !== null && confirmingRemove === targetEl;
  const confirmRemoveLabel = bookmark?.shared
    ? 'Confirm remove this bookmark for everyone'
    : 'Confirm remove bookmark';
  // An AsciiDoc region is itself the block, a Markdown one wraps its blocks.
  const regionKind = target.el.closest(`[${DOC_META_ATTR}]`)?.getAttribute(DOC_META_ATTR);
  const docMetaKind = onEditDocMeta && isDocMetaKind(regionKind) ? regionKind : null;
  const buttonWidth =
    buttonSize.width ||
    (target.isHeading ? 230 : 124) +
      (commentable ? 100 : 0) +
      (onToggleBookmark ? 106 : 0) +
      (docMetaKind ? 120 : 0);
  const buttonHeight = buttonSize.height || 28;
  const style: React.CSSProperties = {
    top: Math.max(4, target.rect.top - buttonHeight + 6),
    left: Math.max(4, target.rect.right - buttonWidth - 8),
  };

  return (
    <div ref={setBarEl} className="block-actions" style={style}>
      {commentable && (
        <button
          type="button"
          className="block-actions-btn"
          onClick={comment}
          title="Comment on this block"
          aria-label="Comment on this block"
        >
          <ChatBubbleIcon className="block-actions-icon" aria-hidden />
          Comment
        </button>
      )}
      <button
        type="button"
        className="block-actions-btn"
        onClick={propose}
        title="Propose an edit to this block"
        aria-label="Propose an edit to this block"
      >
        ✎ Propose edit
      </button>
      {onToggleBookmark &&
        targetEl &&
        isBookmarkableBlock(targetEl) &&
        (confirming ? (
          <>
            <button
              type="button"
              className="block-actions-btn"
              onClick={() => setConfirmingRemove(null)}
              title="Cancel"
              aria-label="Cancel"
            >
              <Cross2Icon className="block-actions-icon" aria-hidden />
            </button>
            <button
              type="button"
              className="block-actions-btn block-actions-btn-danger"
              onClick={confirmRemoveBookmark}
              title={confirmRemoveLabel}
              aria-label={confirmRemoveLabel}
            >
              <TrashIcon className="block-actions-icon" aria-hidden />
              {bookmark?.shared ? 'Remove for everyone' : 'Remove bookmark'}
            </button>
          </>
        ) : (
          <button
            type="button"
            className={`block-actions-btn${bookmarked ? ' block-actions-btn-on' : ''}`}
            aria-pressed={bookmarked}
            onClick={toggleBookmark}
            title={
              bookmarked
                ? 'Remove your bookmark from this block'
                : 'Bookmark this block — only you can see it'
            }
            aria-label={bookmarked ? 'Remove bookmark' : 'Add bookmark'}
          >
            {bookmarked ? (
              <BookmarkFilledIcon className="block-actions-icon" aria-hidden />
            ) : (
              <BookmarkIcon className="block-actions-icon" aria-hidden />
            )}
            {bookmarked ? 'Bookmarked' : 'Bookmark'}
          </button>
        ))}
      {docMetaKind && (
        <button
          type="button"
          className="block-actions-btn"
          onClick={editDocMeta}
          title={docMetaKind === 'summary' ? 'Edit the summary' : 'Edit the about text'}
          aria-label={docMetaKind === 'summary' ? 'Edit the summary' : 'Edit the about text'}
        >
          {docMetaKind === 'summary' ? 'Edit summary' : 'Edit about'}
        </button>
      )}
      {target.isHeading && onEditChapter && (
        <button
          type="button"
          className="block-actions-btn"
          onClick={editChapter}
          title="Edit this chapter"
          aria-label="Edit this chapter"
        >
          Edit chapter
        </button>
      )}
    </div>
  );
}

function isWithinHoverBridge(
  x: number,
  y: number,
  targetRect: DOMRect,
  buttonRect: DOMRect,
): boolean {
  const verticalReach = Math.min(34, Math.max(18, targetRect.height * 0.28));
  const top = Math.min(buttonRect.top, targetRect.top) - 10;
  const bottom = Math.max(buttonRect.bottom, targetRect.top + verticalReach) + 10;
  const left =
    Math.min(buttonRect.left, targetRect.right - Math.max(buttonRect.width + 24, 120)) - 10;
  const right = Math.max(buttonRect.right, targetRect.right) + 10;
  return x >= left && x <= right && y >= top && y <= bottom;
}

function closestBlock(node: Node): HTMLElement | null {
  // Returns the nearest proposal-targetable ancestor — either a top-level
  // block (`data-block`) or a fine-grained sub-block (`data-subblock`
  // on list items / table cells). Sub-blocks naturally win when both
  // are present because we walk upward and stop at the first match.
  let n: Node | null = node;
  while (n) {
    if (n instanceof HTMLElement && (n.dataset.subblock || n.dataset.block)) return n;
    n = n.parentNode;
  }
  return null;
}
