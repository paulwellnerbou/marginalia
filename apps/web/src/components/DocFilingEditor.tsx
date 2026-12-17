import { Cross2Icon } from '@radix-ui/react-icons';
import {
  Badge,
  Flex,
  IconButton,
  Popover,
  Separator,
  Text,
  TextField,
  Tooltip,
} from '@radix-ui/themes';
import { FolderIcon, TagIcon } from 'lucide-react';
import { useState } from 'react';
import {
  MAX_GROUP_LENGTH,
  MAX_TAG_LENGTH,
  MAX_TAGS,
  matchGroup,
  normalizeTags,
  tagKey,
} from '../lib/doc-filter.js';
import type { RecentDoc } from '../lib/recent-docs.js';
import { FlipGroup } from './FlipGroup.js';
import { useTagColor } from './TagColors.js';

/** How many of the tags or groups already in use to offer at once. */
const MAX_SUGGESTIONS = 12;

/**
 * The button on a document's card or row that files it, and the popover
 * that sets its group and its tags. Every change is applied at once;
 * there is nothing to save.
 */
export function DocFilingEditor({
  doc,
  knownTags,
  knownGroups,
  synced,
  onTagsChange,
  onGroupChange,
}: {
  doc: RecentDoc;
  /** Every tag in use on this browser, to pick from. */
  knownTags: readonly string[];
  /** Every group in use on this browser, to pick from. */
  knownGroups: readonly string[];
  /** In a project, so the tags and group reach the other devices. */
  synced: boolean;
  onTagsChange: (tags: string[]) => void;
  onGroupChange: (group: string | null) => void;
}) {
  const [draft, setDraft] = useState('');
  const [groupDraft, setGroupDraft] = useState('');
  const tagColor = useTagColor();
  const tags = doc.tags ?? [];
  const full = tags.length >= MAX_TAGS;
  const typed = tagKey(draft.trim());
  const suggestions = knownTags
    .filter((tag) => !tags.some((t) => tagKey(t) === tagKey(tag)))
    .filter((tag) => !typed || tagKey(tag).includes(typed))
    .slice(0, MAX_SUGGESTIONS);
  const group = doc.group ?? null;
  const typedGroup = groupDraft.trim().toLocaleLowerCase();
  const groupSuggestions = knownGroups
    .filter((g) => g.toLocaleLowerCase() !== group?.toLocaleLowerCase())
    .filter((g) => !typedGroup || g.toLocaleLowerCase().includes(typedGroup))
    .slice(0, MAX_SUGGESTIONS);

  function add(tag: string) {
    const next = normalizeTags([...tags, tag]);
    if (next.length !== tags.length) onTagsChange(next);
    setDraft('');
  }

  function remove(tag: string) {
    onTagsChange(tags.filter((t) => t !== tag));
  }

  function fileUnder(next: string | null) {
    if (next !== group) onGroupChange(next);
    setGroupDraft('');
  }

  const label = `Group and tags of ${doc.title}`;
  return (
    <Popover.Root
      onOpenChange={(open) => {
        if (open) return;
        setDraft('');
        setGroupDraft('');
      }}
    >
      <Tooltip content="Group and tags">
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
        {/* What is picked from those in use slides up into place, and back when removed. */}
        <FlipGroup>
          <Flex direction="column" gap="2">
            <Text size="2" weight="medium">
              Group
            </Text>
            {group && (
              <Flex>
                <Badge
                  size="1"
                  variant="soft"
                  color="gray"
                  className="doc-tag-chip"
                  data-flip-key={`group:${group.toLocaleLowerCase()}`}
                >
                  <FolderIcon size={11} aria-hidden />
                  {group}
                  <button
                    type="button"
                    className="doc-tag-remove"
                    aria-label={`Take out of the group ${group}`}
                    onClick={() => fileUnder(null)}
                  >
                    <Cross2Icon width="10" height="10" />
                  </button>
                </Badge>
              </Flex>
            )}
            <TextField.Root
              size="1"
              placeholder={group ? 'Move to another group…' : 'Name a group…'}
              aria-label={group ? 'Move to group' : 'Group'}
              value={groupDraft}
              maxLength={MAX_GROUP_LENGTH}
              onChange={(e) => setGroupDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && groupDraft.trim()) {
                  e.preventDefault();
                  fileUnder(matchGroup(groupDraft, knownGroups));
                }
              }}
            />
            {groupSuggestions.length > 0 && (
              <Flex gap="1" wrap="wrap" role="group" aria-label="Groups in use">
                {groupSuggestions.map((g) => (
                  <button
                    key={g}
                    type="button"
                    data-flip-key={`group:${g.toLocaleLowerCase()}`}
                    className="doc-tag-suggestion doc-group-suggestion"
                    onClick={() => fileUnder(g)}
                  >
                    <FolderIcon size={11} aria-hidden /> {g}
                  </button>
                ))}
              </Flex>
            )}

            <Separator size="4" my="1" />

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
                    color={tagColor(tag)}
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
                    style={{
                      color: `var(--${tagColor(tag)}-11)`,
                      borderColor: `var(--${tagColor(tag)}-7)`,
                    }}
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
