import { Cross2Icon } from '@radix-ui/react-icons';
import { Badge, Flex, IconButton, Popover, Text, TextField, Tooltip } from '@radix-ui/themes';
import { TagIcon } from 'lucide-react';
import { useState } from 'react';
import { MAX_TAG_LENGTH, MAX_TAGS, normalizeTags, tagKey } from '../lib/doc-filter.js';
import type { RecentDoc } from '../lib/recent-docs.js';
import { FlipGroup } from './FlipGroup.js';

/** How many of the tags already in use to offer at once. */
const MAX_SUGGESTIONS = 12;

/**
 * The tag button on a document's card or row, and the popover that edits
 * its tags. Every change is applied at once; there is nothing to save.
 */
export function DocTagsEditor({
  doc,
  knownTags,
  synced,
  onChange,
}: {
  doc: RecentDoc;
  /** Every tag in use on this browser, to pick from. */
  knownTags: readonly string[];
  /** In a project, so the tags reach the other devices. */
  synced: boolean;
  onChange: (tags: string[]) => void;
}) {
  const [draft, setDraft] = useState('');
  const tags = doc.tags ?? [];
  const full = tags.length >= MAX_TAGS;
  const typed = tagKey(draft.trim());
  const suggestions = knownTags
    .filter((tag) => !tags.some((t) => tagKey(t) === tagKey(tag)))
    .filter((tag) => !typed || tagKey(tag).includes(typed))
    .slice(0, MAX_SUGGESTIONS);

  function add(tag: string) {
    const next = normalizeTags([...tags, tag]);
    if (next.length !== tags.length) onChange(next);
    setDraft('');
  }

  function remove(tag: string) {
    onChange(tags.filter((t) => t !== tag));
  }

  const label = `Tags of ${doc.title}`;
  return (
    <Popover.Root onOpenChange={(open) => !open && setDraft('')}>
      <Tooltip content="Tags">
        <Popover.Trigger>
          <IconButton
            variant="ghost"
            size="1"
            color="gray"
            aria-label={label}
            className="recent-card-action"
            onClick={(e) => e.stopPropagation()}
          >
            <TagIcon size={15} aria-hidden />
          </IconButton>
        </Popover.Trigger>
      </Tooltip>
      <Popover.Content size="1" width="300px" align="end" aria-label={label}>
        {/* A tag picked from those in use slides up among the document's, and back when removed. */}
        <FlipGroup>
          <Flex direction="column" gap="2">
            <Text size="2" weight="medium">
              Tags
            </Text>
            {tags.length > 0 && (
              <Flex gap="1" wrap="wrap" role="list" aria-label="Current tags">
                {tags.map((tag) => (
                  <Badge
                    key={tag}
                    size="1"
                    variant="soft"
                    role="listitem"
                    className="doc-tag-chip"
                    data-flip-key={`tag:${tagKey(tag)}`}
                  >
                    {tag}
                    <button
                      type="button"
                      className="doc-tag-remove"
                      aria-label={`Remove tag ${tag}`}
                      onClick={() => remove(tag)}
                    >
                      <Cross2Icon width="10" height="10" />
                    </button>
                  </Badge>
                ))}
              </Flex>
            )}
            <TextField.Root
              size="1"
              placeholder={full ? `At most ${MAX_TAGS} tags` : 'Add a tag…'}
              aria-label="New tag"
              value={draft}
              disabled={full}
              maxLength={MAX_TAG_LENGTH}
              onChange={(e) => setDraft(e.target.value.replace(/,/g, ''))}
              onKeyDown={(e) => {
                if ((e.key === 'Enter' || e.key === ',') && draft.trim()) {
                  e.preventDefault();
                  add(draft);
                } else if (e.key === 'Backspace' && !draft && tags.length) {
                  const last = tags[tags.length - 1];
                  if (last) remove(last);
                }
              }}
            />
            {!full && suggestions.length > 0 && (
              <Flex gap="1" wrap="wrap" role="group" aria-label="Tags in use">
                {suggestions.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    data-flip-key={`tag:${tagKey(tag)}`}
                    className="doc-tag-suggestion"
                    onClick={() => add(tag)}
                  >
                    + {tag}
                  </button>
                ))}
              </Flex>
            )}
            <Text size="1" color="gray">
              {synced
                ? 'Synced to every device in its project.'
                : 'Kept on this browser: the document is in no project.'}
            </Text>
          </Flex>
        </FlipGroup>
      </Popover.Content>
    </Popover.Root>
  );
}
