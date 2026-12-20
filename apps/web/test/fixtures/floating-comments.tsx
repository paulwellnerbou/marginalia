import { Theme } from '@radix-ui/themes';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { BlockActions } from '../../src/components/BlockActions.js';
import { FloatingCommentsLayer } from '../../src/components/inline-comments/FloatingCommentsLayer.js';
import { FloatingCommentsToolbar } from '../../src/components/inline-comments/FloatingCommentsToolbar.js';
import { PendingCommentPopover } from '../../src/components/inline-comments/PendingCommentPopover.js';
import { SelectionToolbar } from '../../src/components/SelectionToolbar.js';
import { type CommentAnchor, isResolved } from '../../src/lib/api.js';
import { anchor, thread } from './thread.js';

const BLOCKS = ['b0', 'b1', 'b2', 'b3'];
const blockRanges = new Map(BLOCKS.map((id, i) => [id, { start: i * 100, end: i * 100 + 50 }]));
const htmlOf = (blocks: string[]) =>
  blocks
    .map(
      (id) =>
        `<p data-block="${id}" style="height:120px;margin:0">Paragraph ${id} with some words</p>`,
    )
    .join('');
const initialThreads = [
  thread('a', 'b0'),
  thread('b', 'b2'),
  { ...thread('settled', 'b1'), state: 'resolved' as const },
];

const noop = async () => {};
const action = async () => ({ ok: true as const });

/** Writes its markup in an effect, as RenderedDoc does. */
function Doc({ html, elRef }: { html: string; elRef: RefObject<HTMLDivElement | null> }) {
  useEffect(() => {
    if (elRef.current) elRef.current.innerHTML = html;
  }, [html, elRef]);
  return <div ref={elRef} style={{ flex: 1 }} />;
}

function Page() {
  const [docHtml, setDocHtml] = useState(() => htmlOf(BLOCKS));
  const [allThreads, setAllThreads] = useState(initialThreads);
  const [released, setReleased] = useState<number | null>(null);
  const docRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState<{
    threadId: string;
    nonce: number;
    scroll: boolean;
  } | null>(null);
  const [pending, setPending] = useState<CommentAnchor | null>(null);
  const threads = allThreads.filter(
    (t) => !isResolved(t) || (t.id === focused?.threadId && focused.nonce !== released),
  );
  Object.assign(window, {
    page: {
      open: (id: string) =>
        flushSync(() =>
          setFocused((prev) => ({ threadId: id, nonce: (prev?.nonce ?? 0) + 1, scroll: false })),
        ),
      draft: (block: string) => flushSync(() => setPending(anchor(block))),
      moveThread: (id: string, block: string) =>
        flushSync(() =>
          setAllThreads((prev) =>
            prev.map((t) => (t.id === id ? { ...t, anchor: anchor(block) } : t)),
          ),
        ),
      setBlocks: (blocks: string) => flushSync(() => setDocHtml(htmlOf(blocks.split(' ')))),
    },
  });
  return (
    <>
      <div style={{ position: 'absolute', top: 800 }}>
        <FloatingCommentsToolbar
          threads={threads}
          hideResolved
          onToggleHideResolved={() => {}}
          onSwitchToColumn={() => {}}
          columnModeAvailable={false}
          docHtml={docHtml}
          docElementRef={docRef}
          scrollContainerRef={scrollRef}
          currentThreadId={focused?.threadId ?? null}
          onOpenThread={() => {}}
        />
      </div>
      <div
        ref={scrollRef}
        id="scroller"
        style={{ height: 700, width: 900, overflowY: 'auto', containerType: 'inline-size' }}
      >
        <div className="doc-row" style={{ display: 'flex' }}>
          <Doc html={docHtml} elRef={docRef} />
          <SelectionToolbar
            rootRef={docRef}
            docFormat="markdown"
            blockRanges={blockRanges}
            onAdd={setPending}
            onPropose={() => {}}
          />
          <BlockActions rootRef={docRef} onComment={setPending} onPropose={() => {}} />
          <FloatingCommentsLayer
            uid="test"
            threads={threads}
            docHtml={docHtml}
            docElementRef={docRef}
            scrollContainerRef={scrollRef}
            canComment
            pendingAnchor={pending}
            focusedThread={focused}
            onFocusReleased={setReleased}
            displayName="Reviewer"
            mentionCandidates={[]}
            onReply={noop}
            onEdit={noop}
            onSetHidden={noop}
            onDeleteNode={noop}
            onDeleteThread={noop}
            onResolveThread={action}
            onRepairThread={action}
            onResolveConflict={action}
            onReact={noop}
            onScrollToAnchor={() => {}}
          />
          <PendingCommentPopover
            anchor={pending}
            docHtml={docHtml}
            docElementRef={docRef}
            scrollContainerRef={scrollRef}
            displayName="Reviewer"
            mentionCandidates={[]}
            onCancel={() => setPending(null)}
            onCreate={noop}
          />
        </div>
      </div>
    </>
  );
}

const app = document.getElementById('app');
if (!app) throw new Error('Missing fixture root');
createRoot(app).render(
  <Theme>
    <Page />
  </Theme>,
);
