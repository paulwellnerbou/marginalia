import { useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { FlipGroup } from '../../src/components/FlipGroup.js';

const ITEM = { height: 60, margin: 0, boxSizing: 'border-box' as const, border: '1px solid #888' };

function List() {
  const [items, setItems] = useState(['a', 'b', 'c', 'd']);
  const [rows, setRows] = useState(false);
  const [tagged, setTagged] = useState(false);
  const [, setRenders] = useState(0);
  Object.assign(window, {
    flip: {
      remove: (id: string) => flushSync(() => setItems((all) => all.filter((x) => x !== id))),
      insert: (id: string) => flushSync(() => setItems((all) => [id, ...all])),
      /** Arrives, then the list renders again with nothing changed. */
      insertThenRerender: (id: string) => {
        flushSync(() => setItems((all) => [id, ...all]));
        setTimeout(() => flushSync(() => setRenders((n) => n + 1)), 60);
      },
      reverse: () => flushSync(() => setItems((all) => [...all].reverse())),
      /** Each item becomes another element, as a tile becomes a list row. */
      relayout: () => flushSync(() => setRows((r) => !r)),
      /** A tag appears inside the first item, which also moves. */
      tagAndMove: () =>
        flushSync(() => {
          setTagged(true);
          setItems((all) => [...all.slice(1), all[0] as string]);
        }),
    },
  });
  return (
    <FlipGroup>
      {items.map((id) =>
        rows ? (
          <section key={id} data-flip-key={id} data-name={id} style={{ ...ITEM, width: 400 }}>
            {id}
          </section>
        ) : (
          <div key={id} data-flip-key={id} data-name={id} style={{ ...ITEM, width: 200 }}>
            {id}
            {tagged && id === 'a' && (
              <span data-flip-key={`${id}|tag`} data-name="tag" style={{ marginLeft: 20 }}>
                tag
              </span>
            )}
          </div>
        ),
      )}
    </FlipGroup>
  );
}

const app = document.getElementById('app');
if (app) createRoot(app).render(<List />);
