import { Theme } from '@radix-ui/themes';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { ActivityList } from '../../src/components/ActivityList.js';
import { HistoryList } from '../../src/components/HistoryList.js';
import type { Thread } from '../../src/lib/api.js';
import { mixedThreads } from './activity-feed.js';
import { thread } from './thread.js';

/** Later threads are newer, so they list first. Each settled one adds two rows. */
function settled(i: number): Thread {
  const t = thread(`t${i}`, 'b1');
  t.anchor.quote = 'A passage the thread is about. '.repeat(1 + (i % 5));
  const at = i * 1000;
  return {
    ...t,
    state: 'resolved',
    resolution: { kind: 'resolve', at: at + 1, by_name: 'Reviewer' },
    comments: [{ ...t.comments[0], created_at: at, updated_at: at }],
  };
}

const params = new URLSearchParams(location.search);
const count = Number(params.get('count') ?? 1000);
/** Every kind of row, with names of all lengths, instead of plain settled threads. */
const mixed = params.has('mixed');
const opened: string[] = [];

function Fixture() {
  const [threads, setThreads] = useState(() =>
    mixed ? mixedThreads(count) : Array.from({ length: count }, (_, i) => settled(i + 1)),
  );
  Object.assign(window, {
    opened,
    addThread() {
      flushSync(() => setThreads((prev) => [...prev, settled(prev.length + 1)]));
    },
  });
  return (
    <ActivityList
      uid={mixed ? 'mixed' : 'test'}
      version={0}
      threads={threads}
      onOpenThread={(id) => opened.push(id)}
    />
  );
}

function HistoryFixture() {
  const [version, setVersion] = useState(0);
  Object.assign(window, { reload: () => flushSync(() => setVersion((v) => v + 1)) });
  const done = async () => {};
  return (
    <HistoryList
      uid={params.get('history') || 'mixed'}
      version={version}
      canRestore
      onRestoreVersion={done}
      onRevertEdit={done}
      onRestoreAsNewDocument={done}
      onOpenThread={(id) => opened.push(id)}
    />
  );
}

const app = document.getElementById('app');
if (!app) throw new Error('Missing fixture root');
createRoot(app).render(
  <Theme>
    <div
      id="scroller"
      role="tabpanel"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the tab panel this stands in for is focusable
      tabIndex={0}
      style={{ height: 600, width: 420, overflowY: 'auto' }}
    >
      {params.has('history') ? <HistoryFixture /> : <Fixture />}
    </div>
  </Theme>,
);
