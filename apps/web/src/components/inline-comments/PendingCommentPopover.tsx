import { Cross2Icon } from '@radix-ui/react-icons';
import { type RefObject, useCallback, useMemo, useRef, useState } from 'react';
import { formatAnchorQuote } from '../../lib/anchor-quote.js';
import { resolveAnchorElement } from '../../lib/anchor-target.js';
import type { CommentAnchor } from '../../lib/api.js';
import { FloatingCardGrip } from './FloatingCardGrip.js';
import { type ComposerDraft, InlineComposer } from './InlineComposer.js';
import { useDraftWindow } from './useDraftWindow.js';
import { useFloatingCardDrag } from './useFloatingCardDrag.js';
import { useFloatingCardPlacement } from './useFloatingCardPlacement.js';
import { useRowPresence } from './useRowPresence.js';

interface Props {
  /** Null while no draft belongs here; the last one may still be fading out. */
  anchor: CommentAnchor | null;
  /** Re-position trigger: the rendered document was swapped. */
  docHtml: string;
  docElementRef: RefObject<HTMLElement | null>;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  displayName: string | null;
  mentionCandidates: string[];
  onCancel: () => void;
  /** Resolves `false` when the post failed; the composer keeps its draft. */
  onCreate: (payload: {
    anchor: CommentAnchor;
    body: string;
    display_name?: string;
  }) => Promise<boolean | void>;
}

/**
 * The new-comment composer as a popover pinned to the text it quotes.
 *
 * A draft is always composed over the document, never in a side pane,
 * and the margin column can only host it while it is actually on
 * screen. This is the surface for every other case: floating display
 * mode, a column the container query has hidden, a column the reader
 * collapsed. Both display modes mount it, which is why it owns its
 * placement rather than borrowing the floating layer's single popover
 * slot — column mode has no such slot.
 */
export function PendingCommentPopover({ anchor, ...shared }: Props) {
  const { id, draftRef } = useDraftWindow(anchor);
  const drafts = useMemo(() => (anchor ? [{ id, anchor }] : []), [id, anchor]);
  const rows = useRowPresence(drafts, { resetToken: null });
  return rows.map((row) => (
    <DraftWindow
      key={row.key}
      {...shared}
      anchor={row.item.anchor}
      draftRef={draftRef}
      leaving={row.phase === 'exit'}
    />
  ));
}

function DraftWindow({
  anchor,
  draftRef,
  leaving,
  docHtml,
  docElementRef,
  scrollContainerRef,
  displayName,
  mentionCandidates,
  onCancel,
  onCreate,
}: Omit<Props, 'anchor'> & {
  anchor: CommentAnchor;
  draftRef: RefObject<ComposerDraft>;
  leaving: boolean;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [cardEl, setCardEl] = useState<HTMLDivElement | null>(null);

  /**
   * Prefer the painted highlight — its rect follows the quoted line
   * rather than the whole block. The draft's is the only comment mark
   * belonging to no thread, which is what the plural id list says: the
   * singular one is only on marks the reader can click, so resolved
   * marks lack it too. A quote the highlight pass could not place falls
   * back to the anchored block.
   */
  const resolveAnchorEl = useCallback((): HTMLElement | null => {
    const doc = docElementRef.current;
    if (!doc) return null;
    const mark = doc.querySelector<HTMLElement>(
      'mark[data-comment-highlight]:not([data-comment-thread-ids])',
    );
    if (mark) return mark;
    if (anchor.block_id) return resolveAnchorElement(doc, anchor.block_id, anchor.quote, anchor);
    return null;
  }, [docElementRef, anchor]);

  const pos = useFloatingCardPlacement({
    // Stops following the text once leaving: the draft's highlight is gone
    // by then, and the window would jump to a fallback anchor.
    cardEl: leaving ? null : cardEl,
    hostRef,
    scrollContainerRef,
    docElementRef,
    resolveAnchorEl,
    resetKey: anchor,
    repositionKeys: [docHtml],
  });

  // A hidden element refuses focus, so the composer asks for it only once the
  // window is placed. Just the first time: in paged mode the window hides and
  // comes back as pages turn, which must not raise the keyboard again.
  const [shown, setShown] = useState(false);
  if (pos && !shown) setShown(true);

  const drag = useFloatingCardDrag({
    cardEl,
    hostRef,
    scrollContainerRef,
    pos,
    resetKey: anchor,
  });

  async function submitNew(body: string, name?: string) {
    const payload: Parameters<typeof onCreate>[0] = { anchor, body };
    if (name !== undefined) payload.display_name = name;
    return onCreate(payload);
  }

  return (
    <div
      ref={hostRef}
      className="ic-float-host"
      data-presence={leaving ? 'exit' : undefined}
      inert={leaving}
    >
      <div
        ref={setCardEl}
        className={`ic-float-card${drag.dragging ? ' ic-float-card-dragging' : ''}`}
        role="dialog"
        aria-label="New comment"
        data-placed={pos ? '' : undefined}
        style={
          pos
            ? {
                top: `${pos.top + drag.offset.dy}px`,
                left: `${pos.left + drag.offset.dx}px`,
                transformOrigin: pos.origin,
              }
            : { top: 0, left: 0, visibility: 'hidden' }
        }
      >
        <FloatingCardGrip drag={drag} label="Move this comment draft" />
        <button
          type="button"
          className="ic-float-close"
          onClick={onCancel}
          aria-label="Discard comment draft"
          title="Discard draft"
        >
          <Cross2Icon aria-hidden="true" />
        </button>
        <div className="ic-card ic-card-pending">
          <div className="ic-pending-quote">"{formatAnchorQuote(anchor.quote, 160)}"</div>
          <InlineComposer
            placeholder="Your comment…"
            needsName={!displayName}
            mentionCandidates={mentionCandidates}
            rows={3}
            submitLabel="Post"
            showCancel
            autoFocus={shown}
            draftRef={draftRef}
            onCancel={onCancel}
            onSubmit={submitNew}
          />
        </div>
      </div>
    </div>
  );
}
