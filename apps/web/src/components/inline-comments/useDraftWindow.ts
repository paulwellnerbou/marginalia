import { type RefObject, useEffect, useRef, useState } from 'react';
import type { CommentAnchor } from '../../lib/api.js';
import type { ComposerDraft } from './InlineComposer.js';

/**
 * Identity and text of the new-comment draft.
 *
 * Every anchor gets an id of its own, so a draft opened while another is
 * still there, or still fading out, is a window of its own with a fresh
 * autofocus. What was typed lives outside the windows, because picking other
 * text to comment on must not lose it; it is dropped once no draft is open.
 */
export function useDraftWindow(anchor: CommentAnchor | null): {
  id: string;
  draftRef: RefObject<ComposerDraft>;
} {
  const [last, setLast] = useState({ anchor, count: 0 });
  const count = anchor && anchor !== last.anchor ? last.count + 1 : last.count;
  if (anchor !== last.anchor) setLast({ anchor, count });

  const draftRef = useRef<ComposerDraft>({ body: '', name: '' });
  useEffect(() => {
    if (!anchor) draftRef.current = { body: '', name: '' };
  }, [anchor]);

  return { id: `__pending__${count}`, draftRef };
}
