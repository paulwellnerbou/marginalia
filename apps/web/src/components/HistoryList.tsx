import { AlertDialog, Box, Button, Code, Flex, Text } from '@radix-ui/themes';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getDocument, getHistory, getHistoryDiff, type HistoryEntry } from '../lib/api.js';
import { formatTimestamp, formatTimestampLong } from '../lib/format-time.js';
import {
  canRevertEntry,
  describeEntry,
  historyActorLabel,
  shortOid,
} from '../lib/history-format.js';
import { reportError } from '../lib/log.js';
import { DiffDialog } from './DiffDialog.js';
import { estimateHistoryHeight } from './historyRowHeight.js';
import { useWindowedList } from './inline-comments/useWindowedList.js';
import { ShowDiffButton } from './ShowDiffButton.js';

interface SelectedDiff {
  oid: string;
  title: string;
  before: string;
  after: string;
}

interface Props {
  uid: string;
  version: number;
  canRestore?: boolean;
  onRestoreVersion?: (oid: string) => Promise<void>;
  onRevertEdit?: (entry: HistoryEntry) => Promise<void>;
  onRestoreAsNewDocument?: (oid: string) => Promise<void>;
  onOpenThread?: (threadId: string) => void;
}

/**
 * Key a row's height is remembered under. A revision gains buttons once it is
 * no longer the current one, so the two states must not share a height.
 */
function heightKey(oid: string, currentOid: string | null): string {
  return oid === currentOid ? `current:${oid}` : oid;
}

/**
 * Right-pane view of the document's git log. Loads on mount; re-renders
 * when the `version` prop increments (bumped on document.updated events).
 */
export function HistoryList({
  uid,
  version,
  canRestore = false,
  onRestoreVersion,
  onRevertEdit,
  onRestoreAsNewDocument,
  onOpenThread,
}: Props) {
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [loadingDiffOid, setLoadingDiffOid] = useState<string | null>(null);
  const [restoringOid, setRestoringOid] = useState<string | null>(null);
  const [openingNewDocumentOid, setOpeningNewDocumentOid] = useState<string | null>(null);
  const [selectedDiff, setSelectedDiff] = useState<SelectedDiff | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<HistoryEntry | null>(null);
  const [revertTarget, setRevertTarget] = useState<HistoryEntry | null>(null);
  const diffRequestToken = useRef(0);
  const rowsRef = useRef<HTMLDivElement>(null);
  const currentOid = entries?.[0]?.oid ?? null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: version is the explicit refetch trigger so a save bumps it and we re-pull history.
  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    setDiffError(null);
    setRestoreError(null);
    getHistory(uid).then(
      (r) => {
        if (!cancelled) setEntries(r.history);
      },
      (err) => {
        if (cancelled) return;
        reportError('HistoryList.load', err, { uid });
        setLoadError('Could not load history');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [uid, version]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: uid is the intentional reset trigger when the document changes; the body only writes refs/state.
  useEffect(() => {
    diffRequestToken.current += 1;
    setLoadingDiffOid(null);
    setRestoringOid(null);
    setOpeningNewDocumentOid(null);
    setSelectedDiff(null);
    setDiffOpen(false);
    setDiffError(null);
    setRestoreError(null);
    setRestoreTarget(null);
    setRevertTarget(null);
  }, [uid]);

  // An error takes the rows off the page. Emptying the list with them makes
  // the windowing attach to the new elements when they come back.
  const displayedEntries = useMemo(() => (loadError ? [] : (entries ?? [])), [entries, loadError]);

  // A long-lived document has thousands of revisions; rendered whole, each
  // click on the page pays for all of them.
  const entryKeys = useMemo(
    () => displayedEntries.map((e) => heightKey(e.oid, currentOid)),
    [displayedEntries, currentOid],
  );
  const canOpenThread = onOpenThread !== undefined;
  const canRevertEdits = canRestore && onRevertEdit !== undefined;
  const canRestoreVersions = canRestore && onRestoreVersion !== undefined;
  const estimateHeight = useCallback(
    (index: number, width: number) => {
      const entry = displayedEntries[index];
      if (!entry) return 0;
      return estimateHistoryHeight(entry, index === 0, width, {
        openThread: canOpenThread,
        revert: canRevertEdits,
        restore: canRestoreVersions,
      });
    },
    [displayedEntries, canOpenThread, canRevertEdits, canRestoreVersions],
  );
  const win = useWindowedList({ keys: entryKeys, estimateHeight, rootRef: rowsRef });

  async function handleShowDiff(entry: HistoryEntry): Promise<void> {
    if (loadingDiffOid || restoringOid || openingNewDocumentOid) return;

    const requestToken = diffRequestToken.current + 1;
    diffRequestToken.current = requestToken;
    setDiffError(null);
    setLoadingDiffOid(entry.oid);
    try {
      const diff = await getHistoryDiff(uid, entry.oid);
      if (diffRequestToken.current !== requestToken) return;
      setSelectedDiff({
        oid: entry.oid,
        title: `${describeEntry(entry)} · ${shortOid(entry.oid)}`,
        before: diff.before,
        after: diff.after,
      });
      setDiffOpen(true);
    } catch (err) {
      if (diffRequestToken.current !== requestToken) return;
      reportError('HistoryList.loadDiff', err, { uid, oid: entry.oid });
      setDiffError('Could not load diff');
    } finally {
      if (diffRequestToken.current === requestToken) {
        setLoadingDiffOid(null);
      }
    }
  }

  async function handleCompareWithCurrent(entry: HistoryEntry): Promise<void> {
    if (loadingDiffOid || restoringOid || openingNewDocumentOid || entry.oid === currentOid) {
      return;
    }

    const requestToken = diffRequestToken.current + 1;
    diffRequestToken.current = requestToken;
    setDiffError(null);
    setLoadingDiffOid(entry.oid);
    try {
      const [diff, latestDoc] = await Promise.all([
        getHistoryDiff(uid, entry.oid),
        getDocument(uid),
      ]);
      if (diffRequestToken.current !== requestToken) return;
      setSelectedDiff({
        oid: entry.oid,
        title: `Compare ${shortOid(entry.oid)} with current`,
        before: diff.after,
        after: latestDoc.source,
      });
      setDiffOpen(true);
    } catch (err) {
      if (diffRequestToken.current !== requestToken) return;
      reportError('HistoryList.compareCurrent', err, { uid, oid: entry.oid });
      setDiffError('Could not compare with current');
    } finally {
      if (diffRequestToken.current === requestToken) {
        setLoadingDiffOid(null);
      }
    }
  }

  async function handleRestoreConfirmed(): Promise<void> {
    if (!restoreTarget || !onRestoreVersion || restoringOid) return;
    setRestoreError(null);
    setRestoringOid(restoreTarget.oid);
    try {
      await onRestoreVersion(restoreTarget.oid);
      setRestoreTarget(null);
    } catch (err) {
      reportError('HistoryList.restoreVersion', err, { uid, oid: restoreTarget.oid });
      setRestoreError(
        err instanceof Error && err.message === 'display-name-required'
          ? 'Please set your display name first'
          : 'Could not restore this version',
      );
    } finally {
      setRestoringOid(null);
    }
  }

  async function handleRevertConfirmed(): Promise<void> {
    if (!revertTarget || !onRevertEdit || loadingDiffOid || restoringOid || openingNewDocumentOid) {
      return;
    }
    setRestoreError(null);
    setRestoringOid(revertTarget.oid);
    try {
      await onRevertEdit(revertTarget);
      setRevertTarget(null);
    } catch (err) {
      reportError('HistoryList.revertEdit', err, { uid, oid: revertTarget.oid });
      setRestoreError(
        err instanceof Error && err.message === 'display-name-required'
          ? 'Please set your display name first'
          : 'Could not revert this edit',
      );
    } finally {
      setRestoringOid(null);
    }
  }

  async function handleRestoreAsNewDocument(): Promise<void> {
    if (
      !restoreTarget ||
      !onRestoreAsNewDocument ||
      loadingDiffOid ||
      restoringOid ||
      openingNewDocumentOid
    ) {
      return;
    }

    setRestoreError(null);
    setOpeningNewDocumentOid(restoreTarget.oid);
    try {
      await onRestoreAsNewDocument(restoreTarget.oid);
      setRestoreTarget(null);
    } catch (err) {
      reportError('HistoryList.restoreAsNewDocument', err, { uid, oid: restoreTarget.oid });
      setRestoreError('Could not open version as new document');
    } finally {
      setOpeningNewDocumentOid(null);
    }
  }

  if (loadError)
    return (
      <Box p="3">
        <Text size="1" color="red">
          {loadError}
        </Text>
      </Box>
    );
  if (!entries)
    return (
      <Box p="3">
        <Text size="1" color="gray">
          Loading…
        </Text>
      </Box>
    );
  if (entries.length === 0) {
    return (
      <Box p="3">
        <Text size="1" color="gray">
          No history yet.
        </Text>
      </Box>
    );
  }

  return (
    <>
      <Box p="3" className="history-list">
        {diffError ? (
          <Box pb="2">
            <Text size="1" color="red">
              {diffError}
            </Text>
          </Box>
        ) : null}
        {restoreError ? (
          <Box pb="2">
            <Text size="1" color="red">
              {restoreError}
            </Text>
          </Box>
        ) : null}
        <div ref={rowsRef}>
          {win.padTop > 0 && <div style={{ height: win.padTop }} aria-hidden="true" />}
          {displayedEntries.slice(win.start, win.end).map((entry) => {
            const isCurrent = entry.oid === currentOid;
            const revertTitle =
              entry.action === 'accept-proposal'
                ? 'Revert and reopen the change proposal'
                : 'Undo this plain edit with git';
            const actorName = historyActorLabel(entry.actor.display_name, entry.actor.client_id);
            const proposal = entry.proposal;
            const proposalAuthor = proposal
              ? historyActorLabel(proposal.author.display_name, proposal.author.client_id)
              : 'Unknown user';

            return (
              <Flex
                key={entry.oid}
                ref={win.measure(heightKey(entry.oid, currentOid))}
                direction="column"
                gap="2"
                py="2"
                className="history-entry"
              >
                <Flex align="start" justify="between" gap="3">
                  <Box style={{ flex: 1, minWidth: 0 }}>
                    <Flex align="baseline" gap="2" wrap="wrap">
                      <Text size="2" weight="medium">
                        {describeEntry(entry)}
                      </Text>
                      <Text size="1" color="gray" title={formatTimestampLong(entry.timestamp)}>
                        {formatTimestamp(entry.timestamp)}
                      </Text>
                    </Flex>
                    <Text size="1" color="gray">
                      by {actorName} · <Code size="1">{shortOid(entry.oid)}</Code>
                    </Text>
                    {proposal ? (
                      <Flex direction="column" gap="1" mt="2">
                        <Text size="1" color="gray">
                          Proposal by {proposalAuthor}
                          {proposal.deleted ? ' · discussion deleted' : ''}
                        </Text>
                        <Text size="1">“{proposal.summary}”</Text>
                      </Flex>
                    ) : null}
                    {entry.restored_from_oid ? (
                      <Text size="1" color="gray" mt="2">
                        Restored from <Code size="1">{shortOid(entry.restored_from_oid)}</Code>
                      </Text>
                    ) : null}
                    {entry.reverted_oid ? (
                      <Text size="1" color="gray" mt="2">
                        Reverted <Code size="1">{shortOid(entry.reverted_oid)}</Code>
                      </Text>
                    ) : null}
                    <Flex gap="2" wrap="wrap" mt="2">
                      <ShowDiffButton
                        onClick={() => void handleShowDiff(entry)}
                        disabled={
                          loadingDiffOid !== null ||
                          restoringOid !== null ||
                          openingNewDocumentOid !== null
                        }
                        loading={loadingDiffOid === entry.oid}
                      />
                      {!isCurrent ? (
                        <Button
                          size="1"
                          variant="soft"
                          onClick={() => void handleCompareWithCurrent(entry)}
                          disabled={
                            loadingDiffOid !== null ||
                            restoringOid !== null ||
                            openingNewDocumentOid !== null
                          }
                        >
                          Compare with current
                        </Button>
                      ) : null}
                      {proposal && !proposal.deleted && onOpenThread ? (
                        <Button
                          size="1"
                          variant="soft"
                          onClick={() => onOpenThread(proposal.id)}
                          disabled={
                            loadingDiffOid !== null ||
                            restoringOid !== null ||
                            openingNewDocumentOid !== null
                          }
                        >
                          Open proposal
                        </Button>
                      ) : null}
                      {canRevertEdits && canRevertEntry(entry, isCurrent) ? (
                        <Button
                          size="1"
                          variant="soft"
                          color="amber"
                          title={revertTitle}
                          onClick={() => {
                            setRestoreError(null);
                            setRevertTarget(entry);
                          }}
                          disabled={
                            loadingDiffOid !== null ||
                            restoringOid !== null ||
                            openingNewDocumentOid !== null
                          }
                        >
                          {restoringOid === entry.oid ? 'Reverting…' : 'Revert'}
                        </Button>
                      ) : null}
                      {canRestoreVersions && !isCurrent ? (
                        <Button
                          size="1"
                          variant="soft"
                          color="amber"
                          onClick={() => {
                            setRestoreError(null);
                            setRestoreTarget(entry);
                          }}
                          disabled={
                            loadingDiffOid !== null ||
                            restoringOid !== null ||
                            openingNewDocumentOid !== null
                          }
                        >
                          Restore version...
                        </Button>
                      ) : null}
                    </Flex>
                  </Box>
                </Flex>
              </Flex>
            );
          })}
          {win.padBottom > 0 && <div style={{ height: win.padBottom }} aria-hidden="true" />}
        </div>
      </Box>

      <DiffDialog
        open={diffOpen}
        onOpenChange={setDiffOpen}
        title={selectedDiff?.title ?? 'Revision diff'}
        before={selectedDiff?.before ?? ''}
        after={selectedDiff?.after ?? ''}
      />

      <AlertDialog.Root
        open={restoreTarget !== null}
        onOpenChange={(open) => {
          if (open) return;
          if (restoringOid || openingNewDocumentOid) return;
          setRestoreTarget(null);
          setRestoreError(null);
        }}
      >
        <AlertDialog.Content maxWidth="520px" className="dialog-content--fixed-footer">
          <div className="dialog-scroll-body">
            <AlertDialog.Title>Restore this version?</AlertDialog.Title>
            <AlertDialog.Description size="2" mb="3">
              Choose what to do with version{' '}
              <Code size="1">{restoreTarget ? shortOid(restoreTarget.oid) : ''}</Code>.
            </AlertDialog.Description>
            <Flex direction="column" gap="2">
              <Text size="2" as="p">
                <b>Restore version</b> replaces the current document source, creates a new history
                entry, and re-anchors comments and proposals where possible.
              </Text>
              <Text size="2" as="p">
                <b>Restore as new document</b> opens the New document modal with this version's
                source prefilled, leaving the current document untouched.
              </Text>
            </Flex>
          </div>
          <Flex className="dialog-footer" gap="2" justify="end" mt="4">
            <AlertDialog.Cancel>
              <Button
                variant="soft"
                color="gray"
                disabled={restoringOid !== null || openingNewDocumentOid !== null}
              >
                Cancel
              </Button>
            </AlertDialog.Cancel>
            {onRestoreAsNewDocument ? (
              <Button
                variant="soft"
                onClick={() => void handleRestoreAsNewDocument()}
                disabled={restoringOid !== null || openingNewDocumentOid !== null}
              >
                {openingNewDocumentOid === restoreTarget?.oid
                  ? 'Opening…'
                  : 'Restore as new document'}
              </Button>
            ) : null}
            <Button
              color="amber"
              onClick={() => void handleRestoreConfirmed()}
              disabled={restoringOid !== null || openingNewDocumentOid !== null}
            >
              {restoringOid ? 'Restoring…' : 'Restore version'}
            </Button>
          </Flex>
        </AlertDialog.Content>
      </AlertDialog.Root>

      <AlertDialog.Root
        open={revertTarget !== null}
        onOpenChange={(open) => {
          if (open || restoringOid) return;
          setRevertTarget(null);
          setRestoreError(null);
        }}
      >
        <AlertDialog.Content maxWidth="480px">
          <AlertDialog.Title>Revert this edit?</AlertDialog.Title>
          <AlertDialog.Description size="2">
            {revertTarget?.action === 'accept-proposal' ? (
              <>
                The document will return to its state before proposal{' '}
                <Code size="1">{shortOid(revertTarget.oid)}</Code> was accepted, and that proposal
                will be reopened, along with the comments its accept resolved.
              </>
            ) : (
              <>
                This edit will be reverted and recorded as a new history entry. Comments and
                proposals will not be reopened.
              </>
            )}
          </AlertDialog.Description>
          <Flex gap="2" justify="end" mt="4">
            <AlertDialog.Cancel>
              <Button variant="soft" color="gray" disabled={restoringOid !== null}>
                Cancel
              </Button>
            </AlertDialog.Cancel>
            <Button
              color="amber"
              onClick={() => void handleRevertConfirmed()}
              disabled={restoringOid !== null}
            >
              {restoringOid ? 'Reverting…' : 'Revert edit'}
            </Button>
          </Flex>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </>
  );
}
