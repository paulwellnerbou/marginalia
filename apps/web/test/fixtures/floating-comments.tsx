import { Theme } from '@radix-ui/themes';
import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { BlockActions } from '../../src/components/BlockActions.js';
import { FloatingCommentsLayer } from '../../src/components/inline-comments/FloatingCommentsLayer.js';
import { PendingCommentPopover } from '../../src/components/inline-comments/PendingCommentPopover.js';
import { SelectionToolbar } from '../../src/components/SelectionToolbar.js';
import type { CommentAnchor } from '../../src/lib/api.js';
import { anchor, thread } from './thread.js';

const BLOCKS = ['b0', 'b1', 'b2', 'b3'];
const blockRanges = new Map(BLOCKS.map((id, i) => [id, { start: i * 100, end: i * 100 + 50 }]));
const docHtml = BLOCKS.map(
  (id) => `<p data-block="${id}" style="height:120px;margin:0">Paragraph ${id} with some words</p>`,
).join('');
const threads = [thread('a', 'b0'), thread('b', 'b2')];

const noop = async () => {};
const action = async () => ({ ok: true as const });

function Page() {
  const docRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState<{
    threadId: string;
    nonce: number;
    scroll: boolean;
  } | null>(null);
  const [pending, setPending] = useState<CommentAnchor | null>(null);
  Object.assign(window, {
    page: {
      open: (id: string) =>
        flushSync(() =>
          setFocused((prev) => ({ threadId: id, nonce: (prev?.nonce ?? 0) + 1, scroll: false })),
        ),
      draft: (block: string) => flushSync(() => setPending(anchor(block))),
    },
  });
  return (
    <div
      ref={scrollRef}
      id="scroller"
      style={{ height: 700, width: 900, overflowY: 'auto', containerType: 'inline-size' }}
    >
      <div className="doc-row" style={{ display: 'flex' }}>
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: fixed markup */}
        <div ref={docRef} style={{ flex: 1 }} dangerouslySetInnerHTML={{ __html: docHtml }} />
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
  );
}

const app = document.getElementById('app');
if (!app) throw new Error('Missing fixture root');
createRoot(app).render(
  <Theme>
    <Page />
  </Theme>,
);
