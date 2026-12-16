import type { CommentAnchor, Thread } from '../../src/lib/api.js';

export function anchor(block: string): CommentAnchor {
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

export function thread(id: string, block: string): Thread {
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
