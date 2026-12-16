import { Theme } from '@radix-ui/themes';
import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { InlineCommentsLayer } from '../../src/components/inline-comments/InlineCommentsLayer.js';
import type { CommentAnchor, Thread } from '../../src/lib/api.js';

const BLOCKS = Array.from({ length: 12 }, (_, i) => `b${i}`);
const blockRanges = new Map(BLOCKS.map((id, i) => [id, { start: i * 100, end: i * 100 + 50 }]));
const docHtml = BLOCKS.map(
  (id) => `<p data-block="${id}" style="height:300px;margin:0">Paragraph ${id}</p>`,
).join('');

function anchor(block: string): CommentAnchor {
  return {
    block_id: block,
    quote: `Paragraph ${block}`,
    prefix: '',
    suffix: '',
    start_offset: 0,
    end_offset: 12,
    heading_path: null,
    section_index: null,
    section_index_path: null,
  };
}

function thread(id: string, block: string): Thread {
  return {
    id,
    state: 'open',
    resolution: null,
    link_status: 'linked',
    proposal: null,
    answered_by_thread_ids: [],
    anchor: anchor(block),
    capabilities: {
      reply: true,
      resolve: true,
      accept: false,
      reject: false,
      repair: false,
      reopen: false,
    },
    comments: [
      {
        id: `${id}-c`,
        body: `Comment ${id}`,
        created_at: 1,
        updated_at: 1,
        author: { client_id: 'reviewer', display_name: 'Reviewer' },
        capabilities: { edit: false, delete: false, react: false },
        reactions: [],
      },
    ],
  };
}

const noop = async () => {};
const action = async () => ({ ok: true as const });
const params = new URLSearchParams(location.search);
const stacking = !params.has('nostack');
/** Cards whose text is gone from the document, piled up below the rest. */
const home = params.has('unanchored') ? 'gone' : 'b1';

function Column() {
  const docRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [threads, setThreads] = useState(() => [
    thread('a', home),
    thread('b', home),
    thread('c', home),
  ]);
  const [pending, setPending] = useState<CommentAnchor | null>(null);
  const [scope, setScope] = useState('all');
  Object.assign(window, {
    column: {
      remove: (id: string) => flushSync(() => setThreads((t) => t.filter((x) => x.id !== id))),
      insert: (id: string) => flushSync(() => setThreads((t) => [thread(id, 'b0'), ...t])),
      draft: () => flushSync(() => setPending(anchor('b0'))),
      cancel: () => flushSync(() => setPending(null)),
      /** Text grows above every anchor, as when a proposal is accepted. */
      reflow: () => {
        const added = document.createElement('div');
        added.style.height = '200px';
        docRef.current?.prepend(added);
      },
      post: (id: string) =>
        flushSync(() => {
          setThreads((t) => [thread(id, 'b0'), ...t]);
          setPending(null);
        }),
      narrow: (id: string) =>
        flushSync(() => {
          setThreads((t) => t.filter((x) => x.id === id));
          setScope(id);
        }),
    },
  });
  return (
    <div ref={scrollRef} id="scroller" style={{ height: 700, width: 900, overflowY: 'auto' }}>
      <div className="doc-row doc-row-with-inline" style={{ display: 'flex' }}>
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: fixed markup */}
        <div ref={docRef} style={{ flex: 1 }} dangerouslySetInnerHTML={{ __html: docHtml }} />
        <InlineCommentsLayer
          uid="test"
          threads={threads}
          scopeKey={scope}
          docHtml={docHtml}
          docElementRef={docRef}
          scrollContainerRef={scrollRef}
          blockRanges={blockRanges}
          canComment
          open
          onToggleOpen={() => {}}
          stackingEnabled={stacking}
          onToggleStacking={() => {}}
          hideResolved
          onToggleHideResolved={() => {}}
          onSwitchToFloating={() => {}}
          pendingAnchor={pending}
          focusedThread={null}
          displayName="Reviewer"
          mentionCandidates={[]}
          onCancelPending={() => setPending(null)}
          onCreate={noop}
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
      </div>
    </div>
  );
}

const app = document.getElementById('app');
if (!app) throw new Error('Missing fixture root');
createRoot(app).render(
  <Theme>
    <Column />
  </Theme>,
);
