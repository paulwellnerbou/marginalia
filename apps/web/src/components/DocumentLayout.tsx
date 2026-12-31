import type {
  BlockOccurrence,
  BlockSourceRange,
  LocatedBlocks,
} from '@marginalia/renderer/locate-block';
import {
  BookmarkIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  Cross2Icon,
  EnterFullScreenIcon,
  ExitFullScreenIcon,
  LetterCaseToggleIcon,
  MagnifyingGlassIcon,
} from '@radix-ui/react-icons';
import {
  Badge,
  Button,
  Flex,
  IconButton,
  SegmentedControl,
  Tabs,
  Text,
  TextField,
  Tooltip,
} from '@radix-ui/themes';
import { WholeWordIcon } from 'lucide-react';
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useNavigate } from 'react-router-dom';
import { type AnchorSection, resolveThreadScrollTarget } from '../lib/anchor-target.js';
import type {
  CommentAnchor,
  Document,
  DocumentSettingsResponse,
  Thread,
  TocNode,
} from '../lib/api.js';
import {
  ApiError,
  acceptEditProposal as apiAcceptProposal,
  createComment as apiCreate,
  createBookmark as apiCreateBookmark,
  createEditProposal as apiCreateProposal,
  deleteComment as apiDelete,
  deleteThread as apiDeleteThread,
  rejectEditProposal as apiRejectProposal,
  repairEditProposalAnchor as apiRepairProposalAnchor,
  resolveThread as apiResolve,
  resolveEditProposalConflict as apiResolveConflict,
  restoreHistoryVersion as apiRestoreHistoryVersion,
  revertHistoryVersion as apiRevertHistoryVersion,
  setCommentHidden as apiSetCommentHidden,
  setThreadBookmarked as apiSetThreadBookmarked,
  toggleCommentReaction as apiToggleReaction,
  updateComment as apiUpdate,
  updateEditProposal as apiUpdateProposal,
  type Comment,
  fetchThread,
  getDocument,
  getHistoryDiff,
  type HistoryEntry,
  isBookmark,
  isResolved,
  listThreads,
  uploadAsset,
} from '../lib/api.js';
import { apiErrorMessage } from '../lib/apiErrorMessage.js';
import { loadLocatedBlocks } from '../lib/block-range-loader.js';
import {
  type BookmarkMarkerSpec,
  bookmarkMarkerSpecs,
  bookmarkMarking,
} from '../lib/bookmark-markers.js';
import {
  anchorInChapter,
  CHAPTER_HIDDEN_ATTR,
  chapterIndexOf,
  chapterNodes,
  clearChapterView,
  REVEAL_CHAPTER_EVENT,
  revealChapterOf,
  showChapter,
} from '../lib/chapter-reading.js';
import { chapterEditQuery } from '../lib/chapter-scope.js';
import { buildCommentHighlights } from '../lib/comment-highlights.js';
import { useDocAccentDefault } from '../lib/doc-accent.js';
import { useDocColorStyle } from '../lib/doc-colors.js';
import type { DocMetaLinks } from '../lib/doc-meta-fold.js';
import { documentTitle } from '../lib/doc-title.js';
import { readDocViewPref, usePersistDocViewPref, writeDocViewPref } from '../lib/doc-view-prefs.js';
import { subscribeToDocumentEvents } from '../lib/events.js';
import { shareFolderToken } from '../lib/folder.js';
import { isFullViewSearch, withFullView, writeFullViewToUrl } from '../lib/full-view.js';
import { expandAncestors } from '../lib/heading-collapse.js';
import { getClientId, setDisplayName, useDisplayName } from '../lib/identity.js';
import { reportError } from '../lib/log.js';
import { savePendingNewDocumentDraft } from '../lib/new-document-draft.js';
import {
  ensureNotificationPermission,
  notify,
  showErrorToast,
  showToast,
} from '../lib/notifications.js';
import {
  measurePages,
  PAGED_CLASS,
  PAGED_VERTICAL_CLASS,
  pageIndexAt,
  pageIndexOfClientRect,
  pageIndexOfOffset,
  revealElement,
} from '../lib/paged-reading.js';
import { partitionPendingMentions } from '../lib/pending-mentions.js';
import { takeRevealOnOpen } from '../lib/pending-reveal.js';
import {
  loadReadingPosition,
  readingPositionOf,
  resolveReadingPosition,
  saveReadingPosition,
} from '../lib/reading-position.js';
import { retryRequest } from '../lib/retry.js';
import {
  anchorTouchesSections,
  applySectionFilterToDocument,
  collectBlockSectionIds,
  computeSectionRelations,
  reassertSectionFilterOnDocument,
  threadTouchesSections,
} from '../lib/section-filter.js';
import { BOOKMARK_QUOTE_LIMIT, captureBlockAnchor } from '../lib/selection.js';
import { applyTheme, getUserThemeOverride, themeForDocument } from '../lib/themes.js';
import {
  mergeArchiveThreads,
  mergeOpenThreads,
  staleOpenThreads,
  threadContainingComment,
  threadIdOfComment,
} from '../lib/thread-reconcile.js';
import {
  COARSE_POINTER,
  readUiScale,
  resetUiScale,
  setUiScale,
  UI_SCALE_MAX,
  UI_SCALE_MIN,
  UI_SCALE_POINTER_DEFAULT,
  UI_SCALE_TOUCH_DEFAULT,
} from '../lib/ui-scale.js';
import { useMediaQuery } from '../lib/useMediaQuery.js';
import { usePagedReading } from '../lib/usePagedReading.js';
import { AccentControl } from './AccentControl.js';
import { ActivityList } from './ActivityList.js';
import { AppBar } from './AppBar.js';
import { BlockActions } from './BlockActions.js';
import { ChapterPager } from './ChapterPager.js';
import { DisplayStepper } from './DisplayStepper.js';
import { DocColorControls } from './DocColorControls.js';
import {
  type DocumentSearchResult,
  DocumentSearchResultsPane,
} from './DocumentSearchResultsPane.js';
import { DocumentToolbar } from './DocumentToolbar.js';
import { FolderDocuments } from './FolderDocuments.js';
import type { FoldedDialogHandle } from './foldedDialog.js';
import { HistoryList } from './HistoryList.js';
import {
  BookmarkControlsProvider,
  forgetLegacyBookmarkedThreadIds,
  legacyBookmarkedThreadIds,
} from './inline-comments/bookmarkedThreads.js';
import {
  type BookmarkFilter,
  countBookmarkCards,
  loadBookmarkFilter,
  saveBookmarkFilter,
} from './inline-comments/bookmarkFilter.js';
import { FloatingCommentsLayer } from './inline-comments/FloatingCommentsLayer.js';
import { FloatingCommentsToolbar } from './inline-comments/FloatingCommentsToolbar.js';
import { InlineCommentsLayer } from './inline-comments/InlineCommentsLayer.js';
import { InlineCommentsList } from './inline-comments/InlineCommentsList.js';
import { COMMENT_FLASH_MS, type ThreadActionResult } from './inline-comments/inlineUtils.js';
import { MentionRosterContext } from './inline-comments/mentions.js';
import { PendingCommentPopover } from './inline-comments/PendingCommentPopover.js';
import { buildThreadListCards, countThreadListCards } from './inline-comments/threadListCards.js';
import { loadThreadFilters } from './inline-comments/threadListPrefs.js';
import {
  buildThreadLocationIndex,
  ThreadLocationProvider,
} from './inline-comments/threadLocation.js';
import { McpPanel } from './McpPanel.js';
import { PageJump } from './PageJump.js';
import { type DocumentSearchOptions, type FolderLinks, RenderedDoc } from './RenderedDoc.js';
import { ResizeHandle } from './ResizeHandle.js';
import { ScrollingTabList } from './ScrollingTabList.js';
import { type ProposalTarget, SelectionToolbar } from './SelectionToolbar.js';
import { ThemeSelect } from './ThemeSelect.js';
import { ProposalComposer, ProposalEditComposer } from './ThreadComposer.js';
import { Toc } from './Toc.js';

const INLINE_COMMENTS_HIDE_RESOLVED_KEY = 'marginalia.inlineCommentsHideResolved';
/** Per document: the heading id of the chapter last on screen in chapter reading. */
const CHAPTER_KEY_PREFIX = 'marginalia.chapter.';
const COLLAPSED_WIDTH = 36;
/**
 * Text-size range, as a percentage of the theme's own size. The ceiling
 * is generous because the small, dense screens that need it most are the
 * ones where a theme's 19px reads as roughly 13 — a tablet renders CSS
 * pixels at about 1.5x the density a desktop monitor does.
 */
const TEXT_ZOOM_MIN = 80;
const TEXT_ZOOM_MAX = 220;
const DEFAULT_MAX_WIDTH = 72;
const BLOCK_WIDTH_MAX = 200;
const HTML_WIDTH_MIN = 480;
const HTML_WIDTH_STEP = 160;
/** One step past the widest cap, 1600px; the stepper shows it as "Full". */
const HTML_WIDTH_FULL = 1760;
/** How long a pane takes to fold away. Published to the stylesheet, which
 *  runs the animation, so the two can't drift apart. */
const PANE_COLLAPSE_MS = 240;

/**
 * Whether a pane's body should still be rendered: `open` says yes at once,
 * `closed` only once the pane has finished shrinking. Unmounting on the
 * click instead would leave an empty box collapsing — and the tab panels
 * on the right are live enough (activity feeds, history, MCP) that keeping
 * them mounted through the closed state isn't an option either.
 */
function usePaneBody(open: boolean): boolean {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    // Nothing to wait for where the fade the hold exists to cover has
    // been turned off: it would only park an invisible pane's tabs in
    // the tree a fifth of a second longer. Read per collapse, so a
    // preference changed mid-session takes effect at once.
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setMounted(false);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), PANE_COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [open]);
  return mounted;
}

/**
 * Viewport width up to which the three-pane layout does more harm than
 * good. Both side panes open cost 580px, so on any iPad in portrait the
 * document is left with a couple of hundred pixels — narrow enough that
 * the comment column hides itself and the toolbar loses its right half
 * off the edge. At or below this width the panes start collapsed and
 * comments float over the text instead of taking a margin column.
 *
 * Read once at mount, never re-read: a rotation mid-session shouldn't
 * yank the panes and the comment presentation out from under the reader.
 */
const COMPACT_LAYOUT_MAX_WIDTH = 1024;

const COMPACT_LAYOUT_QUERY = `(max-width: ${COMPACT_LAYOUT_MAX_WIDTH}px)`;

function isCompactViewport(): boolean {
  return window.matchMedia(COMPACT_LAYOUT_QUERY).matches;
}

/**
 * `.doc-scroll` content-box width at or below which app.css hides the
 * margin comment column outright (`@container (max-width: 700px)`).
 * Compare against that element, not the pane around it, or a reserved
 * scrollbar puts the two a few pixels out of step. Below it, column mode
 * shows no comments at all.
 */
const COMMENTS_COLUMN_MIN_WIDTH = 700;

const EMPTY_BLOCK_RANGES = new Map<string, BlockSourceRange>();
const EMPTY_BLOCK_OCCURRENCES = new Map<string, BlockOccurrence[]>();
/** Delay before scrolling to a specific reply after the parent thread has expanded (ms). */
const REPLY_SCROLL_DELAY_MS = 900;
const EMPTY_SECTION_FILTER: ReadonlySet<string> = new Set();

interface Props {
  doc: Document;
  /** Called by admin settings when the server-side settings change. */
  onDocSettingsChanged?: (uid: string, s: Partial<DocumentSettingsResponse>) => void;
  /** Where Edit leads, for readers allowed to edit. The toolbar shows it
   *  as a button, or as a menu entry on a pane with no room for one. */
  editHref?: string | undefined;
  /** Another document is on its way in and this one is only still here
   *  to keep the shell standing. Dimmed and made inert: it belongs to
   *  the tab the reader has already left. */
  pending?: boolean;
}

interface ThreadFocusTarget {
  threadId: string;
  nonce: number;
  scroll: boolean;
}

/** How comment threads render in the document pane: a margin column, or floating cards over the text. */
type CommentsDisplayMode = 'column' | 'floating';

/**
 * How the document advances: continuous scrolling, discrete pages like an
 * e-reader, or one chapter at a time, scrolled.
 */
type ReadingMode = 'scroll' | 'paged' | 'chapters';

function storedReadingMode(docUid: string): ReadingMode {
  const saved = readDocViewPref(docUid, 'readingMode');
  return saved === 'paged' || saved === 'chapters' ? saved : 'scroll';
}

/**
 * The chapter on screen in chapter reading, for one document. Held by
 * heading id so a chapter inserted ahead of it doesn't move the reader,
 * with the index as the fallback for when an edit renames the heading
 * out from under them.
 */
interface ChapterChoice {
  docUid: string;
  id: string | null;
  index: number;
}

function storedChapterChoice(docUid: string): ChapterChoice {
  return { docUid, id: localStorage.getItem(CHAPTER_KEY_PREFIX + docUid), index: 0 };
}

type RightTab = 'comments' | 'history' | 'search' | 'activities' | 'mcp' | 'bookmarks';

/**
 * 'search' is deliberately absent: it only exists while a document search
 * has hits, so restoring it would land on a tab that isn't there.
 *
 * 'bookmarks' is remembered, but the tab only exists while the document
 * has a bookmark; an effect drops the reader back to 'comments' when the
 * last one goes (which also covers a reload with none left).
 */
function isRememberedRightTab(value: string | null): value is Exclude<RightTab, 'search'> {
  return (
    value === 'comments' ||
    value === 'history' ||
    value === 'activities' ||
    value === 'mcp' ||
    value === 'bookmarks'
  );
}

type PendingDraft =
  | { mode: 'comment'; anchor: CommentAnchor }
  | { mode: 'proposal'; target: ProposalTarget; answersThreadIds?: string[] };

const NO_THREAD_IDS: ReadonlySet<string> = new Set();

/**
 * Failures used to land in a text slot in the document toolbar, which is
 * a horizontally scrolling row with a hidden scrollbar — on a narrow doc
 * pane the message simply drifted off the right edge, so a failed accept
 * left no trace anywhere the user was looking. A toast is the only
 * channel guaranteed to be in view. Thread workflow failures also travel
 * back to the card that started them, which keeps the reason attached to
 * the proposal after the toast expires.
 *
 * Module scope on purpose: nothing here closes over render state, so it
 * never has to appear in a hook dependency list.
 */
function reportFailure(message: string): void {
  showErrorToast('That didn’t work', message);
}

/**
 * Run `fn` once the browser is idle, falling back to a macrotask where
 * `requestIdleCallback` is missing (Safari). Deliberately not cancellable:
 * callers use it for follow-up work that must still land if the user
 * navigates within the document.
 */
function whenIdle(fn: () => void): void {
  if (window.requestIdleCallback) window.requestIdleCallback(fn, { timeout: 1000 });
  else window.setTimeout(fn, 0);
}

export function DocumentLayout({ doc, onDocSettingsChanged, editHref, pending }: Props) {
  const navigate = useNavigate();
  const canComment = doc.role !== 'reader';
  const [compactViewport] = useState(isCompactViewport);
  /**
   * Where the side panes cost more width than the document can spare,
   * they slide *over* it instead of squeezing it: on a tablet in
   * portrait a 260px pane out of 744 leaves a column too narrow to read,
   * and in paged mode every open/close would repaginate the whole book
   * under the reader. Live, not sampled at mount — rotating the device
   * has to switch modes, and the pane widths are what decide it.
   */
  const overlayPanes = useMediaQuery(COMPACT_LAYOUT_QUERY);
  const [tocOpen, setTocOpen] = useState(!compactViewport);
  const [commentsOpen, setCommentsOpen] = useState(!compactViewport);
  /**
   * Only the document, its contents and its comment cards: no app bar,
   * toolbar or Threads/History pane. Lives in the address so the link
   * can be sent; `commentsOpen` is kept untouched for the way back.
   */
  const [fullView, setFullViewState] = useState(() => isFullViewSearch(window.location.search));
  const setFullView = useCallback((next: boolean) => {
    setFullViewState(next);
    writeFullViewToUrl(next);
  }, []);
  // Back and Forward can land on an entry made in the other mode, e.g. a
  // heading link followed in full view.
  useEffect(() => {
    const sync = () => setFullViewState(isFullViewSearch(window.location.search));
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  // Full view hides the right pane without closing it, so nothing done in
  // full view touches `commentsOpen`: the pane comes back as it was left.
  const rightPaneOpen = commentsOpen && !fullView;
  /**
   * Overlaid, the two panes would stack on top of each other and bury
   * the document between them, so opening one puts the other away.
   */
  const openToc = useCallback(
    (next: boolean) => {
      setTocOpen(next);
      if (next && overlayPanes && !fullView) setCommentsOpen(false);
    },
    [overlayPanes, fullView],
  );
  const openComments = useCallback(
    (next: boolean) => {
      if (fullView) return;
      setCommentsOpen(next);
      if (next && overlayPanes) setTocOpen(false);
    },
    [overlayPanes, fullView],
  );
  const closeOverlayPanes = useCallback(() => {
    setTocOpen(false);
    if (!fullView) setCommentsOpen(false);
  }, [fullView]);
  const overlayPaneOpen = overlayPanes && (tocOpen || rightPaneOpen);

  // A pane that sat beside the document before a rotation would cover it
  // afterwards. Fold both away as the layout flips rather than dropping a
  // panel over whatever the reader was in the middle of.
  const wasOverlay = useRef(overlayPanes);
  useEffect(() => {
    if (wasOverlay.current === overlayPanes) return;
    wasOverlay.current = overlayPanes;
    if (overlayPanes) closeOverlayPanes();
  }, [overlayPanes, closeOverlayPanes]);

  useEffect(() => {
    if (!overlayPaneOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      closeOverlayPanes();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [overlayPaneOpen, closeOverlayPanes]);
  const [inlineCommentsOpen, setInlineCommentsOpen] = useState<boolean>(() => {
    const saved = readDocViewPref(doc.uid, 'inlineCommentsOpen');
    return saved === null ? true : saved === 'true';
  });
  const [inlineCommentsStacking, setInlineCommentsStacking] = useState<boolean>(() => {
    const saved = readDocViewPref(doc.uid, 'inlineCommentsStacking');
    return saved === null ? true : saved === 'true';
  });
  /**
   * Settled threads stay out of the document until asked for, and every
   * visit asks again: a resolved highlight is invisible in the text, so
   * a remembered "show resolved" would leave the reader clicking words
   * that carry no marker and getting a card they closed sessions ago.
   * Opening a resolved thread from elsewhere flips it back on for as
   * long as that reading lasts.
   */
  const [inlineCommentsHideResolved, setInlineCommentsHideResolved] = useState(true);
  /**
   * Only an explicit choice is stored, so an untouched preference stays
   * free to follow the device: the margin column on a desktop, floating
   * cards on a tablet where the column would have nowhere to live.
   */
  const [storedCommentsDisplayMode, setCommentsDisplayMode] = useState<CommentsDisplayMode | null>(
    () => {
      const saved = readDocViewPref(doc.uid, 'commentsDisplayMode');
      return saved === 'floating' || saved === 'column' ? saved : null;
    },
  );
  const [readingMode, setReadingMode] = useState<ReadingMode>(() => storedReadingMode(doc.uid));
  /**
   * Set when this engine turns out not to paint the sideways pagination
   * (see the effect below), which switches the reader to vertical pages.
   * Kept apart from `readingMode` because it is a property of this
   * document at this text size, not a choice they made.
   */
  const [tooWideForPages, setTooWideForPages] = useState(false);
  const paged = readingMode === 'paged';
  const chapterMode = readingMode === 'chapters';
  /** Pages run down the screen rather than across — same mode, other axis. */
  const pagedVertical = paged && tooWideForPages;
  const commentsDisplayMode: CommentsDisplayMode =
    storedCommentsDisplayMode ?? (compactViewport ? 'floating' : 'column');
  /**
   * Paged mode leaves the margin column nothing to stack against — its
   * cards are placed down a vertical axis the paginated document no
   * longer has — so cards float over the page there regardless of the
   * stored preference, which stays untouched for the way back.
   */
  /**
   * Measured rather than derived from the viewport: both side panes are
   * resizable, so only the element's own width says what still fits. The
   * comment column's `@container` query reads `.doc-scroll`'s content box,
   * which is narrower wherever the platform reserves room for a scrollbar,
   * so that is the box to measure. 0 means "not measured yet" — the layout
   * effect further down fills it in before the first paint.
   */
  const [commentsHostWidth, setCommentsHostWidth] = useState(0);
  /** Offering the switch back to the column would be a dead action where
   *  the stylesheet hides the column outright. */
  const columnModeAvailable =
    commentsHostWidth === 0 || commentsHostWidth > COMMENTS_COLUMN_MIN_WIDTH;
  /**
   * Full view has no Threads pane to fall back to, so where the column
   * cannot show, the cards float over the document instead.
   */
  const floatingComments =
    paged || commentsDisplayMode === 'floating' || (fullView && !columnModeAvailable);
  const [rightTab, setRightTab] = useState<RightTab>(() => {
    const saved = readDocViewPref(doc.uid, 'rightTab');
    return isRememberedRightTab(saved) ? saved : 'comments';
  });
  const [historyVersion, setHistoryVersion] = useState(0);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  // Gates the deferred scrolls launched by `scrollToAnchor` (now
  // async because of the expand wait). A stale promise that resolves
  // after the user clicks a different thread bails out instead of
  // yanking the viewport back.
  const scrollToAnchorSeq = useRef(0);
  const [docSearchOpen, setDocSearchOpen] = useState(false);
  const [docSearchQuery, setDocSearchQuery] = useState('');
  const [docSearchCaseSensitive, setDocSearchCaseSensitive] = useState(false);
  const [docSearchWholeWords, setDocSearchWholeWords] = useState(false);
  const deferredDocSearchQuery = useDeferredValue(docSearchQuery);
  const [searchResults, setSearchResults] = useState<DocumentSearchResult[]>([]);
  const [activeSearchTarget, setActiveSearchTarget] = useState<{
    id: string;
    nonce: number;
  } | null>(null);

  const [maxWidth, setMaxWidth] = useState<number>(() => {
    const saved = Number(readDocViewPref(doc.uid, 'maxWidth'));
    return Number.isFinite(saved) && saved > 0 ? saved : DEFAULT_MAX_WIDTH;
  });
  /** How wide images, tables, code and diagrams may grow; at or below the reading width, they don't. */
  const [blockWidth, setBlockWidth] = useState<number>(() => {
    const saved = Number(readDocViewPref(doc.uid, 'blockWidth'));
    return Number.isFinite(saved) && saved > maxWidth ? Math.min(saved, BLOCK_WIDTH_MAX) : 0;
  });
  /** Width cap for HTML pages, in px; 0 is no cap. Kept apart from the reading width, which is in `ch` of the app's text. */
  const [htmlWidth, setHtmlWidth] = useState<number>(() => {
    const saved = Number(readDocViewPref(doc.uid, 'htmlWidth'));
    return Number.isFinite(saved) && saved >= HTML_WIDTH_MIN && saved < HTML_WIDTH_FULL ? saved : 0;
  });
  // Not in pages: a page is exactly as wide as the screen, and the tap
  // zones that turn it sit in the gutters a wide block would grow into.
  // Not for an HTML page either, which sets its own widths.
  const wideBlocks = blockWidth > maxWidth && !paged && doc.format !== 'html';
  /** Mirrors the stored interface size so the stepper has something to show. */
  const [uiScale, setUiScaleState] = useState<number>(readUiScale);
  /* Live rather than read once, so what the reset advertises and what it
     lands on stay the same answer on a convertible that gains a keyboard
     mid-session. */
  const uiScaleDefault = useMediaQuery(COARSE_POINTER)
    ? UI_SCALE_TOUCH_DEFAULT
    : UI_SCALE_POINTER_DEFAULT;
  const [textZoom, setTextZoom] = useState<number>(() => {
    const saved = Number(readDocViewPref(doc.uid, 'textZoom'));
    return Number.isFinite(saved) && saved >= TEXT_ZOOM_MIN && saved <= TEXT_ZOOM_MAX ? saved : 100;
  });
  const [tocWidth, setTocWidth] = useState<number>(() => {
    const saved = Number(readDocViewPref(doc.uid, 'tocWidth'));
    return Number.isFinite(saved) && saved >= 160 ? saved : 260;
  });
  const [commentsWidth, setCommentsWidth] = useState<number>(() => {
    const saved = Number(readDocViewPref(doc.uid, 'commentsWidth'));
    return Number.isFinite(saved) && saved >= 160 ? saved : 320;
  });

  const [threads, setThreads] = useState<Thread[]>([]);
  /**
   * An empty list reads as "no comments here", so the first read of a
   * document has to say it is still going — `threadsLoaded` is a ref and
   * cannot drive a render. Only the initial per-document read flips this;
   * later refreshes redraw threads that are already on screen.
   */
  const [threadsLoading, setThreadsLoading] = useState(true);
  /** What the mounted Threads tab last counted; null while it is not mounted. */
  const [threadTabVisibleCount, setThreadTabVisibleCount] = useState<{
    docUid: string;
    count: number;
  } | null>(null);
  // Held here rather than in the tab so its badge can count under it while closed.
  const [bookmarkFilter, setBookmarkFilterState] = useState<BookmarkFilter>(() =>
    loadBookmarkFilter(doc.uid),
  );
  const setBookmarkFilter = useCallback(
    (next: BookmarkFilter) => {
      setBookmarkFilterState(next);
      saveBookmarkFilter(doc.uid, next);
    },
    [doc.uid],
  );
  const [mentionCandidates, setMentionCandidates] = useState<string[]>([]);
  /**
   * How many resolved threads the document has, as the server counts them.
   * Every read reports it whatever state it asked for, so the open set
   * carries it too — which is what tells a list holding no threads whether
   * there is anything to fetch. Kept in step with `threads`: whichever read
   * is allowed to set those sets this. The archive itself stays on demand;
   * see `ensureArchive` and InlineCommentsList's `resolvedThreadCount`.
   */
  const [resolvedThreadCount, setResolvedThreadCount] = useState(0);
  /**
   * True while the on-demand archive read is in flight. Lets the Bookmarks
   * tab show "Loading…" rather than "none" in the one window it matters:
   * a reload where a bookmarked thread has since been resolved lives only
   * in the archive, so it is absent until that read lands.
   */
  const [archiveLoading, setArchiveLoading] = useState(false);
  /**
   * Threads the reader has bookmarked in this document, as the server keeps
   * them. Every thread read brings the whole set; a toggle shows at once and
   * then settles on what its own request answers.
   */
  const [bookmarkedThreadIds, setBookmarkedThreadIds] =
    useState<ReadonlySet<string>>(NO_THREAD_IDS);
  /**
   * Bumped by every bookmark write and by a switch of document. A read that
   * began before one carries the set as it was then, and must not undo it.
   */
  const bookmarkWrites = useRef(0);
  /** Whether a read has shown this server keeps bookmarks, which gates uploading local ones. */
  const [bookmarksOnServer, setBookmarksOnServer] = useState(false);
  /** This browser's locally kept bookmarks for the document, until they're uploaded. */
  const [localBookmarksPending, setLocalBookmarksPending] = useState(
    () => legacyBookmarkedThreadIds(doc.uid).length > 0,
  );
  const acceptBookmarkedThreadIds = useCallback(
    (ids: string[] | undefined, writesBefore: number) => {
      if (!ids) return;
      setBookmarksOnServer(true);
      if (writesBefore === bookmarkWrites.current) setBookmarkedThreadIds(new Set(ids));
    },
    [],
  );
  /**
   * Full thread/document reads are authoritative snapshots, but the network
   * does not preserve their freshness order. Only the newest read that was
   * started may replace local state; entity-level mutation responses bump the
   * same counter so a read begun before that mutation cannot undo it.
   */
  const threadSnapshotRequestRef = useRef(0);
  const documentRefreshRequestRef = useRef(0);
  /**
   * Set only while the initial archive read is in flight; collects the ids
   * of threads reconciled locally in that window so the merge does not
   * overwrite them with the older archive copy. Null the rest of the time —
   * once the archive has landed there is nothing to protect against.
   */
  const archiveMergeGuard = useRef<Set<string> | null>(null);
  /** The document the in-flight archive read belongs to, so a stale one
   * cannot merge settled threads into a document that has since changed. */
  const archiveUidRef = useRef<string>('');
  /**
   * Current threads, readable from the realtime callback. The subscription
   * must not re-run per keystroke of somebody else's comment, so it cannot
   * close over `threads` itself.
   */
  const threadsRef = useRef<Thread[]>([]);
  /** Reaction controls are local to a comment row. Keep a resource-level
   * queue as well so duplicate renderings of the same comment cannot toggle
   * it concurrently. Different comments may still update in parallel. */
  const reactionQueuesRef = useRef<Map<string, Promise<void>>>(new Map());
  const [pendingDraft, setPendingDraft] = useState<PendingDraft | null>(null);
  const pendingAnchor = pendingDraft?.mode === 'comment' ? pendingDraft.anchor : null;
  const pendingProposalTarget = pendingDraft?.mode === 'proposal' ? pendingDraft.target : null;
  const pendingProposalAnswersThreadIds =
    pendingDraft?.mode === 'proposal' ? pendingDraft.answersThreadIds : undefined;
  /**
   * Proposal thread whose text is being revised in the edit dialog.
   * A snapshot on purpose: thread refreshes while the dialog is open
   * must not clobber the text under the author's cursor. Unlike
   * `pendingDraft` it survives liveSource changes — the revision is
   * re-anchored server-side against current main on submit anyway.
   */
  const [editingProposal, setEditingProposal] = useState<Thread | null>(null);
  const [focusedThread, setFocusedThread] = useState<ThreadFocusTarget | null>(null);
  /** Nonce of the focus whose floating card has closed — see `revealedResolvedId`. */
  const [releasedFocusNonce, setReleasedFocusNonce] = useState<number | null>(null);
  // The request each list last honoured, kept across their remounts —
  // see InlineCommentsList's handledFocusNonce.
  const threadsListFocus = useRef<number | null>(null);
  const bookmarksListFocus = useRef<number | null>(null);
  /** Mirror of `doc.source` and `doc.rendered`, mutated when a proposal is
   *  accepted (auto-merged) so the displayed doc stays fresh without a reload. */
  const [liveSource, setLiveSource] = useState<string>(doc.source);
  const [liveRendered, setLiveRendered] = useState(doc.rendered);

  // Pending comment / proposal anchors carry block_ids that are only
  // valid for the current document content. Drop any in-flight draft
  // when:
  //  - the document changes (doc.uid), so the composer can't submit a
  //    previous document's anchor against a new one;
  //  - the live source mutates in place (proposal accepted, refresh),
  //    since block_ids are content-derived and may no longer point at
  //    the same content the user originally selected.
  //
  // The snapshots live in `useState`, not refs: under React 19's
  // concurrent renderer an interrupted render can mutate a ref and
  // discard the matching setState, leaving a stale draft open. State
  // updates only commit if the render commits, keeping snapshot and
  // reset in lockstep.
  const [trackedDocUid, setTrackedDocUid] = useState(doc.uid);
  const [trackedLiveSource, setTrackedLiveSource] = useState(liveSource);
  if (trackedDocUid !== doc.uid || trackedLiveSource !== liveSource) {
    // The edit dialog only dies with the document: its thread id and
    // text live server-side and are rebuilt against current main on
    // submit, so a liveSource refresh doesn't invalidate it.
    if (trackedDocUid !== doc.uid) setEditingProposal(null);
    setTrackedDocUid(doc.uid);
    setTrackedLiveSource(liveSource);
    setPendingDraft(null);
  }

  /**
   * Comment ID parsed from the URL hash on mount (e.g. `#comment-<id>`).
   * Cleared after the deep link is processed so thread refreshes don't
   * re-trigger the scroll.
   */
  const pendingDeepLinkCommentId = useRef<string | null>(null);

  /**
   * Whether a thread list has ever been applied for this document.
   *
   * An empty column is indistinguishable from a document with no
   * comments, so a load that never succeeded has to be remembered
   * rather than inferred: it is what tells the realtime reconnect
   * handler to fetch instead of skip.
   */
  const threadsLoaded = useRef(false);

  // Capture the URL hash once on mount so deep links survive async thread load.
  // Re-runs on doc.uid change to handle SPA navigation to a deep-linked document.
  // biome-ignore lint/correctness/useExhaustiveDependencies: doc.uid is the intentional re-run trigger; the body only writes to a ref.
  useEffect(() => {
    const hash = window.location.hash;
    pendingDeepLinkCommentId.current = hash.startsWith('#comment-')
      ? hash.slice('#comment-'.length) || null
      : null;
  }, [doc.uid]);

  /*
   * Per-block source ranges are needed for selection comments and proposal
   * source extraction, but not to display the server-rendered document.
   * Load the format-specific parser after the first paint so Markdown pages
   * never pull in Asciidoctor and neither parser delays the document shell.
   */
  const [loadedBlockRanges, setLoadedBlockRanges] = useState<{
    uid: string;
    source: string;
    format: Document['format'];
    located: LocatedBlocks;
  } | null>(null);
  const blockRangesAvailable =
    loadedBlockRanges?.uid === doc.uid && loadedBlockRanges.format === doc.format;
  const blockRangesReady = blockRangesAvailable && loadedBlockRanges.source === liveSource;
  const blockRanges = blockRangesAvailable ? loadedBlockRanges.located.byId : EMPTY_BLOCK_RANGES;
  const blockOccurrences = blockRangesAvailable
    ? loadedBlockRanges.located.occurrences
    : EMPTY_BLOCK_OCCURRENCES;
  const blockRangeSource = blockRangesAvailable ? loadedBlockRanges.source : liveSource;

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      void loadLocatedBlocks(liveSource, doc.format).then(
        (located) => {
          if (!cancelled) {
            setLoadedBlockRanges({ uid: doc.uid, source: liveSource, format: doc.format, located });
          }
        },
        (err) => reportError('DocumentLayout.blockRanges', err, { uid: doc.uid }),
      );
    };
    const idleHandle = window.requestIdleCallback?.(load, { timeout: 750 });
    const timeoutHandle = idleHandle === undefined ? window.setTimeout(load, 0) : undefined;
    return () => {
      cancelled = true;
      if (idleHandle !== undefined) window.cancelIdleCallback(idleHandle);
      if (timeoutHandle !== undefined) window.clearTimeout(timeoutHandle);
    };
  }, [doc.uid, doc.format, liveSource]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: doc.uid is kept so a doc swap reseeds live state even if the new doc has identical source/rendered strings.
  useEffect(() => {
    // A parent-provided document is newer than any refresh already in flight.
    documentRefreshRequestRef.current += 1;
    setLiveSource(doc.source);
    setLiveRendered(doc.rendered);
  }, [doc.uid, doc.source, doc.rendered]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: doc.uid is the intentional re-run trigger; the body only calls stable setters.
  useEffect(() => {
    setDocSearchOpen(false);
    setDocSearchQuery('');
    setDocSearchCaseSensitive(false);
    setDocSearchWholeWords(false);
    setSearchResults([]);
    setActiveSearchTarget(null);
    setActiveHeadingId(null);
  }, [doc.uid]);

  const docSearchOptions = useMemo<DocumentSearchOptions>(
    () => ({
      caseSensitive: docSearchCaseSensitive,
      wholeWords: docSearchWholeWords,
    }),
    [docSearchCaseSensitive, docSearchWholeWords],
  );

  // Hoisted above the effects/callbacks that list them as deps so the dep
  // array doesn't reference these in their TDZ during render.
  const refreshDoc = useCallback(async () => {
    const requestId = ++documentRefreshRequestRef.current;
    try {
      const fresh = await getDocument(doc.uid);
      if (requestId !== documentRefreshRequestRef.current) return;
      setLiveSource(fresh.source);
      setLiveRendered(fresh.rendered);
    } catch (err) {
      if (requestId !== documentRefreshRequestRef.current) return;
      reportError('DocumentLayout.refreshDoc', err, { uid: doc.uid });
    }
  }, [doc.uid]);

  /** Merge one thread into the list, in the order the server would return it. */
  const landThread = useCallback((thread: Thread) => {
    // A snapshot requested before this mutation completed is stale now.
    threadSnapshotRequestRef.current += 1;
    archiveMergeGuard.current?.add(thread.id);
    setThreads((prev) => {
      const index = prev.findIndex((t) => t.id === thread.id);
      const next = index >= 0 ? prev.map((t, i) => (i === index ? thread : t)) : [...prev, thread];
      next.sort((a, b) => a.comments[0].created_at - b.comments[0].created_at);
      return next;
    });
  }, []);

  threadsRef.current = threads;

  /** Remove a thread that has been deleted or is no longer visible here. */
  const dropThread = useCallback((threadId: string) => {
    threadSnapshotRequestRef.current += 1;
    archiveMergeGuard.current?.add(threadId);
    setThreads((prev) => prev.filter((t) => t.id !== threadId));
  }, []);

  /**
   * Re-read the open threads a fresh open read no longer listed.
   *
   * Events are lost while the socket is down or the app is suspended, so
   * an accept or a resolve made meanwhile shows up only as a thread that
   * vanished from the next open read. The merge has dropped that copy
   * already; reading the thread back lands it in its settled state. An
   * accept also rewrote the document, which this client was not told
   * about either, so the text is re-read along with it.
   */
  const reconcileStaleThreads = useCallback(
    (stale: readonly Thread[]) => {
      if (stale.length === 0) return;
      void Promise.all(
        stale.map((s) => {
          archiveMergeGuard.current?.add(s.id);
          return fetchThread(doc.uid, s.id).then(
            (thread) => {
              if (thread) landThread(thread);
              return thread;
            },
            (err) => {
              reportError('DocumentLayout.reconcileStaleThreads', err, {
                uid: doc.uid,
                threadId: s.id,
              });
              return null;
            },
          );
        }),
      ).then((threads) => {
        if (threads.some((t) => t?.resolution?.kind === 'accept')) void refreshDoc();
      });
    },
    [doc.uid, landThread, refreshDoc],
  );

  /**
   * Re-read the comment threads an accept changed as a side effect.
   *
   * Accepting a proposal resolves the plain comment threads it answers, or
   * — while another proposal for one is still undecided — keeps it open
   * but carries it onto the new text. Every other client hears about a
   * resolve through `comment.updated`; the acting page is deliberately
   * excluded from that broadcast, and the reconcile behind it reads only
   * the open set — where a thread that has just been resolved no longer
   * appears. So without this the accepting user's own list keeps showing
   * them open until a full refresh, and a thread held open keeps pointing
   * at a block the accept replaced until the reconcile lands.
   *
   * Reverting an accept from History goes the other way: the proposal and
   * the comments its accept resolved reopen, and until the reconcile the
   * reverting user's list keeps showing them settled.
   *
   * The response names the resolved ones and the accepted thread lists
   * the rest, but neither carries their new shape, so read each one back
   * rather than reconstructing it here: the server decides `capabilities`
   * and `resolution`, which are what the card renders. Never rejects — this
   * corrects what the reader cannot see yet and must not fail the accept.
   */
  const landAnsweredThreads = useCallback(
    async (threadIds: readonly string[]) => {
      await Promise.all(
        threadIds.map((threadId) => {
          archiveMergeGuard.current?.add(threadId);
          return fetchThread(doc.uid, threadId).then(
            (thread) => {
              if (thread) landThread(thread);
              else dropThread(threadId);
            },
            (err) => {
              reportError('DocumentLayout.landAnsweredThreads', err, { uid: doc.uid, threadId });
            },
          );
        }),
      );
    },
    [doc.uid, landThread, dropThread],
  );

  /*
   * Reconcile the thread list after a local mutation, without making the
   * reader wait for it.
   *
   * Every one of these handlers has already applied what changed — the
   * mutation response carries the authoritative thread, and the ones that
   * delete or react update their own row. The full read exists only to
   * catch what the response cannot describe: accepting a proposal
   * resolves or re-anchors the threads it answers, deleting one unlinks
   * them. That is a safety net, and a safety net must not block the UI.
   *
   * It used to be awaited. On a long review the read is hundreds of
   * kilobytes, and one measured edit sat for thirty seconds with the
   * PATCH long since answered in twenty-eight milliseconds — the comment
   * was saved and the interface simply stopped.
   */
  const reconcileRunning = useRef(false);
  const reconcileQueued = useRef(false);
  const reconcileOpenThreadsRef = useRef<(() => Promise<void>) | null>(null);
  const reconcileThreadsSoon = useCallback(() => {
    // Held until the read settles, not just until it starts. Clearing it
    // earlier would let every mutation made while a read was in flight
    // start another one, so a burst of them — resolving a run of threads,
    // say — would put a read in flight for each instead of one for all.
    if (reconcileRunning.current) {
      reconcileQueued.current = true;
      return;
    }
    reconcileRunning.current = true;
    whenIdle(async () => {
      try {
        // Anything asked for while a read was running is answered by one
        // more read, rather than by one per request.
        do {
          reconcileQueued.current = false;
          await reconcileOpenThreadsRef.current?.();
        } while (reconcileQueued.current);
      } finally {
        reconcileRunning.current = false;
      }
    });
  }, []);

  const refreshThreads = useCallback(async () => {
    // Matched to what this session asked for. A reconnect has to distrust
    // everything local, but only for the part the reader wanted: pulling
    // the archive to recover someone who never asked to see settled work
    // would put the whole load-time payload back on the wire.
    //
    // Keyed to the asking, not to whether it arrived. A failed archive read
    // toasts "Reconnecting will retry", and this is the retry — keying it
    // to success would leave the reader who most needs it, the one whose
    // read failed, as the only one it never runs for.
    const withArchive = archiveWanted.current;
    const requestId = ++threadSnapshotRequestRef.current;
    const bookmarkWritesBefore = bookmarkWrites.current;
    try {
      const res = await retryRequest(() =>
        listThreads(
          doc.uid,
          withArchive
            ? { consumeMentions: false, fresh: true }
            : { state: 'open', consumeMentions: false, fresh: true },
        ),
      );
      if (requestId !== threadSnapshotRequestRef.current) return;
      // Without the archive the fresh open set is not the whole document,
      // so it is merged rather than swapped in — a resolved thread pulled
      // in on its own, by a deep link or a mutation, has to survive.
      const stale = withArchive ? [] : staleOpenThreads(threadsRef.current, res.threads);
      setThreads((prev) => (withArchive ? res.threads : mergeOpenThreads(prev, res.threads)));
      setResolvedThreadCount(res.counts?.resolved ?? 0);
      acceptBookmarkedThreadIds(res.bookmarked_thread_ids, bookmarkWritesBefore);
      // This read was the whole document, so the archive is present again
      // however the last attempt at it ended. Latch it so the next trigger
      // does not fetch it a second time.
      if (withArchive) archiveLoad.current = Promise.resolve();
      setMentionCandidates(res.mention_candidates);
      threadsLoaded.current = true;
      reconcileStaleThreads(stale);
    } catch (err) {
      if (requestId !== threadSnapshotRequestRef.current) return;
      reportError('DocumentLayout.refreshThreads', err, { uid: doc.uid });
    }
  }, [doc.uid, reconcileStaleThreads, acceptBookmarkedThreadIds]);

  /*
   * The read a mutation triggers: the open threads only.
   *
   * `refreshThreads` above re-reads the whole document, which is what a
   * reconnect needs — events were missed, so nothing local can be
   * trusted. A mutation is not that: the change is already applied, and
   * everything settled is still settled. Re-reading it costs 3.17 MB
   * against 32 KB on the document that prompted this.
   */
  const reconcileOpenThreads = useCallback(async () => {
    const requestId = ++threadSnapshotRequestRef.current;
    const bookmarkWritesBefore = bookmarkWrites.current;
    try {
      const res = await retryRequest(() =>
        listThreads(doc.uid, { state: 'open', consumeMentions: false, fresh: true }),
      );
      if (requestId !== threadSnapshotRequestRef.current) return;
      const stale = staleOpenThreads(threadsRef.current, res.threads);
      setThreads((prev) => mergeOpenThreads(prev, res.threads));
      setResolvedThreadCount(res.counts?.resolved ?? 0);
      acceptBookmarkedThreadIds(res.bookmarked_thread_ids, bookmarkWritesBefore);
      setMentionCandidates(res.mention_candidates);
      threadsLoaded.current = true;
      reconcileStaleThreads(stale);
    } catch (err) {
      if (requestId !== threadSnapshotRequestRef.current) return;
      reportError('DocumentLayout.reconcileOpenThreads', err, { uid: doc.uid });
    }
  }, [doc.uid, reconcileStaleThreads, acceptBookmarkedThreadIds]);
  useEffect(() => {
    reconcileOpenThreadsRef.current = reconcileOpenThreads;
  }, [reconcileOpenThreads]);

  /*
   * The resolved archive, read the first time something needs it.
   *
   * This is the largest thing the page ever fetches: one measured document
   * answers `state=all` with 2343 threads and 518 KB against 6.5 KB for the
   * open set, and 98% of it is settled. A default load renders none of it —
   * the thread list opens filtered to unresolved and resolved highlights are
   * invisible until switched on — so it was 518 KB spent on what the reader
   * cannot see.
   *
   * Every path that can put settled work on screen calls this first: showing
   * resolved threads or highlights, searching, following a link into one, or
   * a mention that turns out to live in one. Reads once per document and
   * remembers; a failure clears the latch so a later trigger can retry.
   */
  const archiveLoad = useRef<Promise<void> | null>(null);
  /** Whether anything has asked for the archive, however that ask ended. */
  const archiveWanted = useRef(false);
  const undeliveredMentions = useRef<string[]>([]);
  const ensureArchive = useCallback((): Promise<void> => {
    archiveWanted.current = true;
    const existing = archiveLoad.current;
    if (existing) return existing;
    const uid = doc.uid;
    // Threads reconciled locally while this read is in flight. It answers a
    // question asked before those landed, so it must not undo them.
    const mutatedDuringArchiveRead = new Set<string>();
    archiveMergeGuard.current = mutatedDuringArchiveRead;
    const releaseGuard = () => {
      if (archiveMergeGuard.current === mutatedDuringArchiveRead) {
        archiveMergeGuard.current = null;
      }
    };
    // Clear the flag for whichever document is current when this settles;
    // a stale read finishing for an old document must not touch it.
    const clearLoading = () => {
      if (uid === archiveUidRef.current) setArchiveLoading(false);
    };
    setArchiveLoading(true);
    const bookmarkWritesBefore = bookmarkWrites.current;
    const run = retryRequest(() =>
      listThreads(uid, { state: 'all', consumeMentions: false, fresh: true }),
    ).then(
      (r) => {
        clearLoading();
        if (uid !== archiveUidRef.current) return;
        setMentionCandidates(r.mention_candidates);
        setResolvedThreadCount(r.counts?.resolved ?? 0);
        acceptBookmarkedThreadIds(r.bookmarked_thread_ids, bookmarkWritesBefore);
        setThreads((prev) => mergeArchiveThreads(prev, r.threads, mutatedDuringArchiveRead));
        releaseGuard();
      },
      (err) => {
        clearLoading();
        releaseGuard();
        archiveLoad.current = null;
        if (uid !== archiveUidRef.current || isAbortError(err)) return;
        reportError('DocumentLayout.listThreads.archive', err, { uid });
        // The open threads are already on screen, so this is a partial
        // failure: say what is missing rather than claiming the column
        // failed to load.
        reportFailure(
          apiErrorMessage(err, 'Could not load resolved comments. Reconnecting will retry.'),
        );
      },
    );
    archiveLoad.current = run;
    return run;
  }, [doc.uid, acceptBookmarkedThreadIds]);

  const scrollToAnchor = useCallback(
    (
      blockId: string,
      quote?: string | null,
      threadId?: string,
      scrollOffset = 0,
      section?: AnchorSection | null,
    ): boolean => {
      const root = docRef.current;
      const scroll = docScrollRef.current;
      if (!root || !scroll) return false;

      const target = resolveThreadScrollTarget(root, blockId, quote, threadId, section);
      if (!target) return false;

      // Every navigation to a thread also marks its card, so the reader
      // can tell WHICH thread they landed on — essential when several
      // threads highlight the same text. `scroll: false`: the anchor
      // scroll below already brings the card into view.
      if (threadId) {
        setFocusedThread((prev) => ({ threadId, nonce: (prev?.nonce ?? 0) + 1, scroll: false }));
      }

      // Reveal the target if it sits inside a folded section before
      // measuring — otherwise the scroll lands at the pre-expansion
      // offset and the user ends up at an empty spot. The seq guard
      // discards a stale promise if another thread is clicked during
      // the expand window.
      const seq = ++scrollToAnchorSeq.current;
      void expandAncestors(target).then(() => {
        if (seq !== scrollToAnchorSeq.current) return;
        scrollToTargetAndSettle(scroll, target, scrollOffset, () => {
          return seq === scrollToAnchorSeq.current;
        });
        flashAnchor(target);
      });
      return true;
    },
    [],
  );

  // Reactive across UserMenu, composer, invite-load seeding, other tabs.
  const displayName = useDisplayName();
  const effectiveDisplayName = displayName;
  const [theme, setTheme] = useState<string>(
    () => getUserThemeOverride(doc.uid) ?? doc.default_theme,
  );

  const docRef = useRef<HTMLElement>(null);
  const docPaneRef = useRef<HTMLElement>(null);
  const newDocumentRef = useRef<FoldedDialogHandle>(null);

  // Links between the documents of a folder carry no token, so each needs
  // the one this document was opened with stored under its own uid.
  useEffect(() => {
    shareFolderToken(doc.folder, doc.uid);
  }, [doc.folder, doc.uid]);
  /** Slot at the foot of the doc pane the read-aloud transport renders
   *  into. State, not a ref, so the controls re-render once it exists. */
  const [readAloudDock, setReadAloudDock] = useState<HTMLDivElement | null>(null);
  const docScrollRef = useRef<HTMLDivElement>(null);
  const docSearchInputRef = useRef<HTMLInputElement>(null);
  const [inlineCommentsColumnWidth, setInlineCommentsColumnWidth] = useState(0);

  usePersistDocViewPref(doc.uid, 'maxWidth', String(maxWidth));
  usePersistDocViewPref(doc.uid, 'blockWidth', String(blockWidth));
  usePersistDocViewPref(doc.uid, 'htmlWidth', String(htmlWidth));
  usePersistDocViewPref(doc.uid, 'textZoom', String(textZoom));
  usePersistDocViewPref(doc.uid, 'inlineCommentsOpen', String(inlineCommentsOpen));
  usePersistDocViewPref(doc.uid, 'inlineCommentsStacking', String(inlineCommentsStacking));
  usePersistDocViewPref(doc.uid, 'readingMode', readingMode);
  usePersistDocViewPref(doc.uid, 'commentsDisplayMode', storedCommentsDisplayMode);
  // Deliberately not persisted — see the state declaration. Drop what
  // earlier builds stored so a remembered "show resolved" can't outlive
  // them.
  useEffect(() => {
    localStorage.removeItem(INLINE_COMMENTS_HIDE_RESOLVED_KEY);
  }, []);
  // Search isn't remembered, so it leaves the stored tab as it was.
  usePersistDocViewPref(doc.uid, 'rightTab', isRememberedRightTab(rightTab) ? rightTab : undefined);
  // Only an explicit choice is kept (see the state), so a value nothing
  // can read is dropped rather than left for every later read to skip.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a check of what was stored on opening, not of later choices.
  useEffect(() => {
    if (readDocViewPref(doc.uid, 'commentsDisplayMode') !== null && !storedCommentsDisplayMode) {
      writeDocViewPref(doc.uid, 'commentsDisplayMode', null);
    }
  }, [doc.uid]);
  // Persisted when a drag ends, not on every pixel of it.
  const persistTocWidth = useCallback(
    (px: number) => writeDocViewPref(doc.uid, 'tocWidth', String(px)),
    [doc.uid],
  );
  const persistCommentsWidth = useCallback(
    (px: number) => writeDocViewPref(doc.uid, 'commentsWidth', String(px)),
    [doc.uid],
  );
  // An HTML page styles itself: no theme or color controls, and a width
  // of its own in px rather than the reading width.
  const isHtml = doc.format === 'html';
  /* `100%` rather than `none`: the inline comments column subtracts this
     from the row width. */
  const readingWidth = isHtml ? (htmlWidth ? `${htmlWidth}px` : '100%') : `${maxWidth}ch`;
  useDocAccentDefault(doc.uid, doc.default_accent);
  const docColorOverride = useDocColorStyle(doc.uid, doc.format);
  useEffect(() => {
    void applyTheme(themeForDocument(doc.format, theme));
  }, [theme, doc.format]);

  useEffect(() => {
    setTheme(getUserThemeOverride(doc.uid) ?? doc.default_theme);
  }, [doc.uid, doc.default_theme]);

  useEffect(() => {
    if (!canComment) setPendingDraft(null);
  }, [canComment]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: inlineCommentsOpen / commentsDisplayMode are the intentional re-run triggers so the column is re-measured when the panel toggles or the column (un)mounts.
  useLayoutEffect(() => {
    const scroll = docScrollRef.current;
    const column = scroll?.querySelector<HTMLElement>('.ic-column') ?? null;

    const updateWidth = () => {
      if (!column) {
        setInlineCommentsColumnWidth(0);
        return;
      }
      const style = window.getComputedStyle(column);
      const visible =
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        column.getClientRects().length > 0;
      setInlineCommentsColumnWidth(visible ? column.getBoundingClientRect().width : 0);
    };

    updateWidth();

    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateWidth);
      return () => window.removeEventListener('resize', updateWidth);
    }

    const observer = new ResizeObserver(updateWidth);
    if (scroll) observer.observe(scroll);
    if (column) observer.observe(column);
    window.addEventListener('resize', updateWidth);

    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updateWidth);
    };
  }, [inlineCommentsOpen, commentsDisplayMode]);

  const headingIds = useMemo(() => flattenTocIds(liveRendered.toc), [liveRendered.toc]);
  const headingIdSet = useMemo(() => new Set(headingIds), [headingIds]);

  const chapters = useMemo(
    () => chapterNodes(liveRendered.toc, liveRendered.frontmatter),
    [liveRendered.toc, liveRendered.frontmatter],
  );
  const chapterIndexById = useMemo(
    () => new Map(chapters.map((chapter, index) => [chapter.id, index])),
    [chapters],
  );
  /** Chapter reading with something to step through: one chapter is just the document. */
  const chapterReading = chapterMode && chapters.length > 1;
  const [chapterChoice, setChapterChoice] = useState<ChapterChoice>(() =>
    storedChapterChoice(doc.uid),
  );
  if (chapterChoice.docUid !== doc.uid) setChapterChoice(storedChapterChoice(doc.uid));
  const chapterIndex = useMemo(() => {
    const found = chapterChoice.id === null ? -1 : (chapterIndexById.get(chapterChoice.id) ?? -1);
    return found >= 0 ? found : Math.min(chapterChoice.index, Math.max(chapters.length - 1, 0));
  }, [chapterChoice, chapterIndexById, chapters.length]);
  const currentChapterId = chapters[chapterIndex]?.id ?? null;

  // Keep the choice in step with the chapter on screen: its index current
  // while the heading resolves, so an edit renaming that heading falls back
  // to where the reader is rather than to wherever the choice was loaded
  // from, and the renamed heading's id adopted once it has.
  useEffect(() => {
    if (!chapterReading || !currentChapterId || chapterChoice.docUid !== doc.uid) return;
    if (chapterChoice.id === currentChapterId && chapterChoice.index === chapterIndex) return;
    setChapterChoice({ docUid: doc.uid, id: currentChapterId, index: chapterIndex });
  }, [chapterReading, chapterChoice, currentChapterId, chapterIndex, doc.uid]);

  useEffect(() => {
    if (chapterReading && currentChapterId) {
      localStorage.setItem(CHAPTER_KEY_PREFIX + doc.uid, currentChapterId);
    }
  }, [chapterReading, currentChapterId, doc.uid]);

  /** The chapter headings the view last hid against, for the pager to swap with synchronously. */
  const chapterHeadingsRef = useRef<HTMLElement[]>([]);
  const wasChapterReading = useRef(false);
  const readingHeadingIdRef = useRef(activeHeadingId);
  readingHeadingIdRef.current = activeHeadingId;

  /**
   * Hide everything outside the chapter on screen, and swap chapters for
   * any navigation that reaches into a hidden one — TOC, search, links,
   * comment jumps, read-aloud all announce that through
   * `REVEAL_CHAPTER_EVENT` before they measure.
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: liveRendered.html re-applies against the fresh DOM after an innerHTML rewrite or a patched-in block.
  useEffect(() => {
    const root = docRef.current;
    const scroll = docScrollRef.current;
    const entering = chapterReading && !wasChapterReading.current;
    const leaving = !chapterReading && wasChapterReading.current;
    wasChapterReading.current = chapterReading;
    if (!root) return;

    const headingOf = (id: string) => root.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`);
    const found = chapters.map((chapter) => headingOf(chapter.id));
    const headings = found.filter((el): el is HTMLElement => el !== null);

    if (!chapterReading || headings.length !== chapters.length) {
      chapterHeadingsRef.current = [];
      // Keep the chapter's opening where the reader had it; the offset
      // alone would land them in an earlier chapter once those reappear.
      const clear = () => clearChapterView(root);
      if (leaving && scroll) keepInPlace(scroll, headings[chapterIndex], clear);
      else clear();
      return;
    }
    chapterHeadingsRef.current = headings;

    const choose = (index: number) =>
      setChapterChoice({ docUid: doc.uid, id: chapters[index]?.id ?? null, index });

    // Switching over from another layout opens on the chapter being
    // read, not the one remembered from the last visit.
    const active =
      entering && readingHeadingIdRef.current ? headingOf(readingHeadingIdRef.current) : null;
    if (active && scroll) {
      const index = chapterIndexOf(headings, active);
      keepInPlace(scroll, active, () => showChapter(root, headings, index));
      if (index !== chapterIndex) choose(index);
    } else {
      showChapter(root, headings, chapterIndex);
    }

    const onReveal = (event: Event) => {
      if (!(event.target instanceof Element)) return;
      const index = chapterIndexOf(headings, event.target);
      showChapter(root, headings, index);
      choose(index);
    };
    root.addEventListener(REVEAL_CHAPTER_EVENT, onReveal);
    return () => root.removeEventListener(REVEAL_CHAPTER_EVENT, onReveal);
  }, [chapterReading, chapters, chapterIndex, doc.uid, liveRendered.html]);

  const goToChapter = useCallback(
    (index: number) => {
      const root = docRef.current;
      const headings = chapterHeadingsRef.current;
      const next = Math.min(Math.max(index, 0), chapters.length - 1);
      // Swapped here rather than left to the effect, so the scroll to the
      // top lands in the new chapter and not, for a frame, in the old one.
      if (root && headings.length === chapters.length) showChapter(root, headings, next);
      docScrollRef.current?.scrollTo({ top: 0 });
      setChapterChoice({ docUid: doc.uid, id: chapters[next]?.id ?? null, index: next });
    },
    [chapters, doc.uid],
  );

  /** Heading ids the reader focused via the TOC funnel buttons; empty = no filter. */
  const [sectionFilter, setSectionFilter] = useState<ReadonlySet<string>>(EMPTY_SECTION_FILTER);
  const sectionFilterActive = sectionFilter.size > 0;
  /**
   * block id → enclosing heading-id chain, walked from the live
   * article DOM. `null` until the first walk. Recomputed whenever the
   * rendered HTML is rewritten (this effect runs after RenderedDoc's
   * innerHTML effect — child effects fire first).
   */
  const [blockSectionIds, setBlockSectionIds] = useState<Map<string, string[]> | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: liveRendered.html is the re-walk trigger — after an innerHTML rewrite the same heading ids point at brand-new DOM nodes.
  useEffect(() => {
    const root = docRef.current;
    setBlockSectionIds(root ? collectBlockSectionIds(root, headingIdSet) : null);
  }, [liveRendered.html, headingIdSet]);

  // Heading ids are content-derived slugs, so an edit can invalidate a
  // focused id. Drop the stale ones instead of filtering against
  // sections that no longer exist.
  useEffect(() => {
    setSectionFilter((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set([...prev].filter((id) => headingIdSet.has(id)));
      if (next.size === prev.size) return prev;
      return next.size === 0 ? EMPTY_SECTION_FILTER : next;
    });
  }, [headingIdSet]);

  const sectionRelations = useMemo(
    () => (sectionFilterActive ? computeSectionRelations(liveRendered.toc, sectionFilter) : null),
    [sectionFilterActive, liveRendered.toc, sectionFilter],
  );

  /**
   * Enforce the filter on the document's collapse state, and keep
   * enforcing it: outside code (deep links, thread jumps, TOC clicks)
   * calls `expandAncestors`, which reopens held-closed sections — each
   * such change fires `marginalia:collapse-toggle`, and the listener
   * re-asserts. The `applying` flag ignores the events our own
   * (synchronous) application dispatches.
   */
  const prevSectionFilterRef = useRef<ReadonlySet<string>>(EMPTY_SECTION_FILTER);
  // biome-ignore lint/correctness/useExhaustiveDependencies: liveRendered.html re-applies against the fresh DOM after an innerHTML rewrite wipes the filter's markers.
  useEffect(() => {
    const root = docRef.current;
    if (!root) return;
    const prev = prevSectionFilterRef.current;
    prevSectionFilterRef.current = sectionFilter;
    const added = new Set([...sectionFilter].filter((id) => !prev.has(id)));

    let applying = true;
    applySectionFilterToDocument(root, sectionRelations, added);
    applying = false;

    // A section focused from the TOC can sit in a chapter chapter reading
    // has hidden, which would leave the reader looking at nothing but the
    // folded headings of this one.
    const focused = [...added]
      .map((id) => root.querySelector(`[id="${CSS.escape(id)}"]`))
      .find((el) => el !== null);
    if (focused?.closest(`[${CHAPTER_HIDDEN_ATTR}]`)) {
      revealElement(focused, { behavior: 'auto', block: 'start' });
    }

    if (!sectionRelations) return;
    // Re-assert only when the toggled section is one the filter locks
    // (unrelated: held closed, ancestor: held open). Reader toggles
    // inside focused sections are free and shouldn't pay any pass at
    // all, and the enforce-only re-assert flips just the wrappers that
    // drifted — no undo sweep, no event storm for other listeners.
    // The event fires on the `.collapse-section` wrapper, whose
    // previous sibling is its heading.
    const reassert = (event: Event) => {
      if (applying) return;
      const wrapper = event.target instanceof HTMLElement ? event.target : null;
      const headingId = wrapper?.previousElementSibling?.id;
      const relation = headingId ? sectionRelations.get(headingId) : undefined;
      if (relation !== 'unrelated' && relation !== 'ancestor') return;
      applying = true;
      reassertSectionFilterOnDocument(root, sectionRelations);
      applying = false;
    };
    root.addEventListener('marginalia:collapse-toggle', reassert);
    return () => root.removeEventListener('marginalia:collapse-toggle', reassert);
  }, [sectionRelations, sectionFilter, liveRendered.html]);

  const toggleSectionFilter = useCallback((id: string) => {
    setSectionFilter((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      // Removing the last id hands back the canonical empty set, so
      // "no filter" keeps one stable identity everywhere.
      return next.size === 0 ? EMPTY_SECTION_FILTER : next;
    });
  }, []);
  const clearSectionFilter = useCallback(() => {
    setSectionFilter(EMPTY_SECTION_FILTER);
  }, []);
  const headingIdsKey = useMemo(() => headingIds.join('\u0000'), [headingIds]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: headingIdsKey is the deduped trigger derived from headingIds; liveRendered.html drives a re-attach against the new DOM nodes.
  useEffect(() => {
    const container = docScrollRef.current;
    const root = docRef.current;
    if (!container || !root || headingIds.length === 0) {
      setActiveHeadingId(null);
      return;
    }

    const headings = headingIds
      .map((id) => root.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`))
      .filter((heading): heading is HTMLElement => Boolean(heading));

    if (headings.length === 0) {
      setActiveHeadingId(null);
      return;
    }

    let frame = 0;
    const updateActiveHeading = () => {
      frame = 0;
      const containerRect = container.getBoundingClientRect();
      // Skip headings hidden inside a folded `.collapse-section` —
      // their `getBoundingClientRect()` still reports the wrapper's
      // collapsed position, so without this filter the TOC would
      // happily highlight a heading the reader can't see.
      const visible = headings.filter(
        (h) => !h.closest(`.collapse-section.is-collapsed, [${CHAPTER_HIDDEN_ATTR}]`),
      );
      if (visible.length === 0) {
        // Every heading is currently inside a folded section — clear
        // the highlight so the TOC doesn't keep pointing at one of
        // them.
        setActiveHeadingId(null);
        return;
      }
      let current = visible[0]!.id;

      // Paged mode has no "how far down the page" to threshold against:
      // a heading counts as reached once its page is the one on screen.
      // Metrics are hoisted out of the loop — reading clientWidth per
      // heading would force a layout on every one of them.
      const pitch = paged ? measurePages(container).pitch : 0;
      const scrolled = pagedVertical ? container.scrollTop : container.scrollLeft;
      const currentPage = paged ? pageIndexAt(scrolled, pitch) : 0;
      const threshold = containerRect.top + 96;

      for (const heading of visible) {
        const rect = heading.getBoundingClientRect();
        const start = pagedVertical
          ? rect.top - containerRect.top + scrolled
          : rect.left - containerRect.left + scrolled;
        const reached = paged
          ? pageIndexOfOffset(start, pitch) <= currentPage
          : rect.top <= threshold;
        if (reached) {
          current = heading.id;
          continue;
        }
        break;
      }

      setActiveHeadingId((prev) => (prev === current ? prev : current));
    };

    const scheduleUpdate = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(updateActiveHeading);
    };

    scheduleUpdate();
    container.addEventListener('scroll', scheduleUpdate, { passive: true });
    window.addEventListener('resize', scheduleUpdate);
    // Section-collapse toggles change which headings are visible
    // without firing scroll or resize, so the scan would otherwise
    // keep highlighting a heading that just got hidden until the
    // next scroll.
    root.addEventListener('marginalia:collapse-toggle', scheduleUpdate);
    return () => {
      container.removeEventListener('scroll', scheduleUpdate);
      window.removeEventListener('resize', scheduleUpdate);
      root.removeEventListener('marginalia:collapse-toggle', scheduleUpdate);
      if (frame) window.cancelAnimationFrame(frame);
    };
    // `paged` re-runs the scan: switching layout fires neither scroll
    // nor resize, so the highlight would sit on a stale heading. So does
    // swapping chapters.
  }, [headingIdsKey, liveRendered.html, paged, pagedVertical, chapterReading, chapterIndex]);

  /**
   * A section fragment in the URL goes stale the moment the reader moves
   * on — scrolling away, jumping to comments — yet it would sit in the
   * address bar forever. Track where a fragment navigation settled and
   * drop the fragment once the active section leaves that baseline.
   * (#comment- fragments are consumed by the deep-link effect instead.)
   */
  const activeHeadingIdRef = useRef<string | null>(null);
  const hashKeeperSyncRef = useRef<(() => void) | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: headingIdsKey is the deduped stand-in for headingIds.
  useEffect(() => {
    const scroll = docScrollRef.current;
    if (!scroll) return;
    const headingIdSet = new Set(headingIds);
    let tracked: { hash: string; baseline: string | null } | null = null;
    let settleTimer: number | null = null;

    const sectionIdOf = (hash: string): string | null => {
      if (hash.length <= 1) return null;
      let id = hash.slice(1);
      try {
        id = decodeURIComponent(id);
      } catch {
        // keep the raw id
      }
      return headingIdSet.has(id) ? id : null;
    };

    /** Record where a fragment navigation parked the reader (scroll idle). */
    const settle = () => {
      const hash = window.location.hash;
      const id = sectionIdOf(hash);
      if (!id) {
        tracked = null;
        return;
      }
      if (tracked?.hash !== hash) tracked = { hash, baseline: null };
      if (tracked.baseline === null) tracked.baseline = activeHeadingIdRef.current;
    };

    /** Drop the fragment once the reader has moved to another section. */
    const sync = () => {
      const hash = window.location.hash;
      const id = sectionIdOf(hash);
      if (!id) {
        tracked = null;
        return;
      }
      if (tracked?.hash !== hash) tracked = { hash, baseline: null };
      const active = activeHeadingIdRef.current;
      if (active === id) {
        // Reader is at the fragment's own section — it's accurate.
        tracked.baseline = id;
        return;
      }
      // Never clear before the navigation has settled somewhere (a smooth
      // scroll toward the target passes through other sections).
      if (tracked.baseline === null || active === tracked.baseline) return;
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      tracked = null;
    };

    hashKeeperSyncRef.current = sync;
    const onScroll = () => {
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(settle, 320);
    };
    scroll.addEventListener('scroll', onScroll, { passive: true });
    // Fragment navigations that need no scrolling never fire a scroll
    // event — record their baseline shortly after (re)load as well.
    const initialTimer = window.setTimeout(settle, 600);
    return () => {
      hashKeeperSyncRef.current = null;
      scroll.removeEventListener('scroll', onScroll);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      window.clearTimeout(initialTimer);
    };
  }, [headingIdsKey]);

  useEffect(() => {
    activeHeadingIdRef.current = activeHeadingId;
    hashKeeperSyncRef.current?.();
  }, [activeHeadingId]);

  useEffect(() => {
    if (!docSearchOpen) return;
    const input = docSearchInputRef.current;
    if (!input) return;
    const frame = window.requestAnimationFrame(() => input.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [docSearchOpen]);

  // Beside the document the results list is a bonus. Overlaid it would
  // slide over the search field it belongs to, and the scrim over the
  // matches: there the reader opens it when they want the list.
  useEffect(() => {
    if (!docSearchOpen || overlayPanes) return;
    openComments(true);
  }, [docSearchOpen, overlayPanes, openComments]);

  useEffect(() => {
    if (!docSearchOpen || deferredDocSearchQuery.trim()) return;
    setActiveSearchTarget(null);
  }, [deferredDocSearchQuery, docSearchOpen]);

  useEffect(() => {
    if (!docSearchOpen || !deferredDocSearchQuery.trim()) return;
    if (searchResults.length === 0) {
      setActiveSearchTarget(null);
      return;
    }

    setActiveSearchTarget((prev) => {
      if (prev && searchResults.some((result) => result.id === prev.id)) return prev;
      return { id: searchResults[0]!.id, nonce: (prev?.nonce ?? 0) + 1 };
    });
  }, [docSearchOpen, deferredDocSearchQuery, searchResults]);

  /*
   * Opening a document reads the open threads and nothing else.
   *
   * The archive is fetched by `ensureArchive`, on demand. Mention
   * consumption moves here with the read that now happens on load: it is a
   * server-side side effect that may only happen once, so it cannot sit on
   * a read that may never be made. What it costs is that a mention inside a
   * settled thread has no comment to name yet — those ids are carried over
   * and delivered once the archive arrives.
   */
  useEffect(() => {
    let cancelled = false;
    threadsLoaded.current = false;
    setThreadsLoading(true);
    setResolvedThreadCount(0);
    // A new epoch: an answer about the previous document's bookmarks must
    // not land in this one's.
    const bookmarkWritesBefore = ++bookmarkWrites.current;
    setBookmarkedThreadIds(NO_THREAD_IDS);
    setBookmarksOnServer(false);
    const requestId = ++threadSnapshotRequestRef.current;
    archiveUidRef.current = doc.uid;
    archiveLoad.current = null;
    archiveWanted.current = false;
    setArchiveLoading(false);
    undeliveredMentions.current = [];

    retryRequest(() => listThreads(doc.uid, { state: 'open' })).then(
      (r) => {
        if (cancelled) return;
        setThreadsLoading(false);
        // A mutation that landed while this was in flight outranks it.
        if (requestId === threadSnapshotRequestRef.current) {
          setThreads(r.threads);
          setResolvedThreadCount(r.counts?.resolved ?? 0);
          acceptBookmarkedThreadIds(r.bookmarked_thread_ids, bookmarkWritesBefore);
          threadsLoaded.current = true;
        }
        setMentionCandidates(r.mention_candidates);
        // Consumed server-side already, so anything not deliverable from
        // the open threads has to be chased rather than dropped. The effect
        // below does the delivering — this only has to make sure the
        // threads it needs get fetched.
        undeliveredMentions.current = r.pending_mentions;
        if (r.pending_mentions.length > 0) void ensureArchive();
      },
      (err) => {
        if (cancelled) return;
        // The read is over either way; a pane still claiming to load
        // would outlast the failure toast below.
        setThreadsLoading(false);
        if (requestId !== threadSnapshotRequestRef.current || isAbortError(err)) return;
        reportError('DocumentLayout.listThreads', err, { uid: doc.uid });
        // Silence here reads as "this document has no comments" — the
        // column, the highlights and the thread count all agree on it.
        // Say so instead; the realtime reconnect below is what actually
        // recovers, and this explains the gap until it does.
        reportFailure(
          apiErrorMessage(err, 'Could not load comments. They will reappear once you reconnect.'),
        );
      },
    );
    return () => {
      cancelled = true;
    };
  }, [doc.uid, ensureArchive, acceptBookmarkedThreadIds]);

  // Show resolved threads anywhere and the archive has to be there.
  useEffect(() => {
    if (!inlineCommentsHideResolved) void ensureArchive();
  }, [inlineCommentsHideResolved, ensureArchive]);

  /*
   * Deliver pending mentions as soon as a thread carrying one is on screen.
   *
   * Driven by the threads themselves rather than by whichever read produced
   * them, because the reads race: a remembered "show all" filter starts the
   * archive on mount, alongside the open read that discovers what is still
   * pending. Either can land first, so neither can be the one place that
   * delivers — the archive would find nothing pending yet and then latch,
   * and the open read would get a settled promise back. The server has
   * already cleared these, so a miss here is a notification nobody gets.
   */
  useEffect(() => {
    if (undeliveredMentions.current.length === 0) return;
    undeliveredMentions.current = notifyPendingMentions(threads, undeliveredMentions.current);
  }, [threads]);

  // Process a pending deep-link comment once threads have loaded.
  useEffect(() => {
    const commentId = pendingDeepLinkCommentId.current;
    // Emptiness is now an answer, not a wait: a document whose threads are
    // all settled reads back no open ones, and bailing out on length would
    // never reach the archive fetch below — which is exactly where a link
    // from a mention notification points.
    if (!commentId || !threadsLoaded.current) return;

    const thread = threads.find((t) => t.comments.some((c) => c.id === commentId));
    if (!thread) {
      // A link into a settled thread lands before the archive does. Keep
      // the id pending and fetch it; this effect re-runs when it merges.
      void ensureArchive();
      return;
    }

    // Clear so subsequent thread refreshes don't re-scroll.
    pendingDeepLinkCommentId.current = null;

    // Ensure the inline comments column is visible. In floating mode
    // there is no column, and forcing the flag would clobber the
    // user's persisted column preference.
    if (!floatingComments) setInlineCommentsOpen(true);

    // The fragment is consumed now — drop it from the address bar so it
    // doesn't outlive the navigation it described.
    if (window.location.hash.startsWith('#comment-')) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }

    // Scroll the DOCUMENT to the thread's anchor (which also focuses and
    // flashes its card). Scrolling the card into view instead would use
    // the card's current stacked position — unrelated to the anchor while
    // the column is stacked at the top on load. Threads whose anchor no
    // longer resolves fall back to centering the card itself.
    const blockId = thread.anchor.block_id;
    const jumped = blockId
      ? scrollToAnchor(blockId, thread.anchor.quote, thread.id, 0, thread.anchor)
      : false;
    if (!jumped) {
      setFocusedThread((prev) => ({
        threadId: thread.id,
        nonce: (prev?.nonce ?? 0) + 1,
        scroll: true,
      }));
    }

    // For reply comments, additionally scroll to and flash the specific reply
    // element after the thread card has had time to expand.
    const isReply = thread.comments[0]?.id !== commentId;
    if (!isReply) return;

    // innerTimer is assigned inside the outer callback; the ref lets the
    // cleanup cancel it even if the component unmounts after the outer fires.
    const innerTimer = { current: null as number | null };
    const outerTimer = window.setTimeout(() => {
      const el = document.getElementById(`comment-${commentId}`);
      const scroll = docScrollRef.current;
      if (!el || !scroll) return;
      // Usually the anchor scroll has already pinned the thread card at
      // the top, reply row in view — then only flash. If the row sits
      // outside the viewport (very long thread, interrupted scroll),
      // supersede the anchor settle and center the row itself.
      const rowRect = el.getBoundingClientRect();
      const scrollRect = scroll.getBoundingClientRect();
      const fullyVisible = rowRect.top >= scrollRect.top && rowRect.bottom <= scrollRect.bottom;
      if (!fullyVisible) {
        const seq = ++scrollToAnchorSeq.current;
        const centerOffset = Math.max(0, (scroll.clientHeight - rowRect.height) / 2);
        scrollToTargetAndSettle(scroll, el, centerOffset, () => seq === scrollToAnchorSeq.current);
      }
      el.classList.add('ic-row-flash');
      innerTimer.current = window.setTimeout(
        () => el.classList.remove('ic-row-flash'),
        COMMENT_FLASH_MS,
      );
    }, REPLY_SCROLL_DELAY_MS);

    return () => {
      window.clearTimeout(outerTimer);
      if (innerTimer.current !== null) window.clearTimeout(innerTimer.current);
    };
    // threads is the real trigger; scrollToAnchor is a stable useCallback;
    // setInlineCommentsOpen/setFocusedThread are stable useState dispatchers;
    // pendingDeepLinkCommentId is a ref (not reactive).
  }, [threads, floatingComments, scrollToAnchor, ensureArchive]);

  useEffect(() => {
    let cancelled = false;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    function scheduleRefresh() {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        void refreshThreads();
      }, 300);
    }

    /*
     * Realtime reconciliation is per thread, not per document.
     *
     * Every one of these events used to schedule a full `state=all` read.
     * On a document with a large review history that is megabytes re-read,
     * re-parsed and re-rendered because one person typed one reply — and
     * during an active discussion it repeated every few seconds. The event
     * already names the thread that changed, so read back just that one.
     *
     * The server is still the authority on the thread's wire shape: this
     * re-reads the thread rather than reconstructing it from the event
     * payload, so the card cannot drift from what a full read would say.
     */
    const pending = new Map<string, ReturnType<typeof setTimeout>>();
    function reconcileThread(threadId: string) {
      // Coalesce a burst on one thread — a reply and its mention arrive
      // together — while leaving different threads independent.
      const queued = pending.get(threadId);
      if (queued) clearTimeout(queued);
      pending.set(
        threadId,
        setTimeout(() => {
          pending.delete(threadId);
          if (cancelled) return;
          archiveMergeGuard.current?.add(threadId);
          fetchThread(doc.uid, threadId).then(
            (thread) => {
              if (cancelled) return;
              // Null means gone or no longer visible to this viewer;
              // either way it should leave the column.
              if (thread) landThread(thread);
              else dropThread(threadId);
            },
            (err) => {
              if (cancelled) return;
              // Fall back to a full reconcile rather than leaving the
              // column showing a thread that has moved on without it.
              reportError('DocumentLayout.reconcileThread', err, { uid: doc.uid, threadId });
              scheduleRefresh();
            },
          );
        }, 150),
      );
    }

    void ensureNotificationPermission();
    const sub = subscribeToDocumentEvents(
      doc.uid,
      (event) => {
        switch (event.type) {
          case 'comment.created':
          case 'comment.updated': {
            const id = threadIdOfComment(event.comment);
            if (id) reconcileThread(id);
            else scheduleRefresh();
            break;
          }
          case 'edit_proposal.updated': {
            const id = typeof event.edit_proposal.id === 'string' ? event.edit_proposal.id : null;
            if (id) reconcileThread(id);
            else scheduleRefresh();
            break;
          }
          case 'comment.deleted': {
            // A deleted root leaves outright; a deleted reply means its
            // root has to be re-read to lose that reply.
            const root = threadContainingComment(threadsRef.current, event.comment_id);
            if (root === event.comment_id || root === null) dropThread(event.comment_id);
            else reconcileThread(root);
            break;
          }
          case 'edit_proposal.deleted': {
            dropThread(event.edit_proposal_id);
            break;
          }
          case 'mention.created': {
            const requestId = ++threadSnapshotRequestRef.current;
            const bookmarkWritesBefore = bookmarkWrites.current;
            void listThreads(doc.uid)
              .then((res) => {
                if (cancelled) return;
                notifyPendingMentions(res.threads, res.pending_mentions);
                if (requestId !== threadSnapshotRequestRef.current) return;
                setThreads(res.threads);
                setResolvedThreadCount(res.counts?.resolved ?? 0);
                acceptBookmarkedThreadIds(res.bookmarked_thread_ids, bookmarkWritesBefore);
                setMentionCandidates(res.mention_candidates);
              })
              .catch((err) => {
                if (cancelled || requestId !== threadSnapshotRequestRef.current) return;
                reportError('DocumentLayout.mention.created', err, { uid: doc.uid });
              });
            break;
          }
          case 'edit_proposal.created': {
            const raw = event.edit_proposal as Record<string, unknown>;
            const id = typeof raw.id === 'string' ? raw.id : null;
            if (id) reconcileThread(id);
            else scheduleRefresh();
            const comment = raw.comment as Record<string, unknown> | undefined;
            const author = comment?.author as
              | { client_id?: string; display_name?: string }
              | undefined;
            // Made in another tab or on a paired device: not news to anyone.
            if (author?.client_id === getClientId()) break;
            notify('New edit proposal', `${author?.display_name ?? 'Someone'} proposed a change.`);
            break;
          }
          case 'document.updated': {
            setHistoryVersion((v) => v + 1);
            notify('Document updated', `${event.author} saved a new version.`, {
              label: 'Reload',
              onClick: () => window.location.reload(),
            });
            break;
          }
        }
      },
      {
        /*
         * Whatever took the socket down took the thread reads with it —
         * a server restart mid-navigation (a redeploy landing between
         * the document GET and the thread GET) leaves the column empty
         * for the rest of the session, and a drop later on silently
         * swallows every comment posted while it was gone. Reconcile on
         * the way back up. The threadsLoaded guard is what separates
         * "recover a load that never happened" (fetch now) from "catch
         * up on missed events" (coalesce with any pending refresh).
         */
        onReconnect: () => {
          if (cancelled) return;
          if (threadsLoaded.current) scheduleRefresh();
          else void refreshThreads();
        },
        // The open set is enough here: if the socket turns out to be dead,
        // `onReconnect` follows with the full catch-up. A first load still in
        // flight is left alone: this read would supersede its answer, and
        // the column would stay empty if this one then failed.
        onForeground: () => {
          if (!cancelled && threadsLoaded.current) reconcileThreadsSoon();
        },
      },
    );
    return () => {
      cancelled = true;
      if (refreshTimer) clearTimeout(refreshTimer);
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
      sub.close();
    };
  }, [
    doc.uid,
    refreshThreads,
    reconcileThreadsSoon,
    landThread,
    dropThread,
    acceptBookmarkedThreadIds,
  ]);

  // Memoized so downstream useCallbacks can list it as a single dep instead
  // of mirroring [displayName, effectiveDisplayName] each time.
  const resolveIdentity = useCallback(
    (providedName?: string) => {
      const name = providedName?.trim() || effectiveDisplayName;
      if (!name) return null;
      // setDisplayName fires an in-app event → useDisplayName re-runs, so all
      // mirror components (AppBar UserMenu, etc.) stay in sync. The server
      // now treats subsequent-visit header names as authoritative, so
      // renames always flow through here cleanly.
      if (name !== displayName) setDisplayName(name);
      return { clientId: getClientId(), displayName: name };
    },
    [displayName, effectiveDisplayName],
  );

  const onCreate = useCallback(
    async (payload: {
      anchor: CommentAnchor;
      body: string;
      display_name?: string;
    }): Promise<boolean> => {
      if (!canComment) {
        reportFailure('You have read-only access to this document.');
        return false;
      }
      const identity = resolveIdentity(payload.display_name);
      if (!identity) {
        reportFailure('Please set your display name first.');
        return false;
      }
      try {
        const created = await apiCreate(
          doc.uid,
          { anchor: payload.anchor, body: payload.body },
          identity,
        );
        // Land the new thread before dropping the draft, in one commit.
        // Waiting for the refresh instead leaves a gap with neither the
        // draft's highlight nor the thread's — on a heavily commented
        // document that re-read takes about a second, and the reader
        // watches their own highlight blink out and come back.
        landThread(created);
        setPendingDraft(null);
        // A comment on a spot the section filter hides (preamble, an
        // ancestor heading) would vanish the moment it posts — lift
        // the filter so the author sees their own thread.
        if (
          sectionFilterActive &&
          blockSectionIds &&
          !anchorTouchesSections(payload.anchor, blockSectionIds, sectionFilter)
        ) {
          clearSectionFilter();
        }
        reconcileThreadsSoon();
        return true;
      } catch (err) {
        reportError('DocumentLayout.createComment', err, { uid: doc.uid });
        reportFailure(apiErrorMessage(err, 'Could not post that comment'));
        return false;
      }
    },
    [
      canComment,
      doc.uid,
      landThread,
      resolveIdentity,
      reconcileThreadsSoon,
      sectionFilterActive,
      blockSectionIds,
      sectionFilter,
      clearSectionFilter,
    ],
  );

  const onReply = useCallback(
    async (threadId: string, body: string, name?: string): Promise<boolean> => {
      const identity = resolveIdentity(name);
      if (!identity) {
        reportFailure('Please set your display name first.');
        return false;
      }
      try {
        const updated = await apiCreate(doc.uid, { parent_id: threadId, body }, identity);
        landThread(updated);
        reconcileThreadsSoon();
        return true;
      } catch (err) {
        reportError('DocumentLayout.replyToThread', err, { uid: doc.uid, threadId });
        reportFailure(apiErrorMessage(err, 'Could not post that reply'));
        return false;
      }
    },
    [doc.uid, landThread, resolveIdentity, reconcileThreadsSoon],
  );

  const onResolveThread = useCallback(
    async (
      id: string,
      kind: 'resolve' | 'reopen' | 'accept' | 'reject',
      body?: string,
      name?: string,
    ): Promise<ThreadActionResult> => {
      const identity = resolveIdentity(name);
      if (!identity) {
        // Match the other identity-gated actions in this file — without
        // this, the diff dialog's Accept/Reject just silently no-ops for
        // generic invitees who haven't set a display name yet.
        const message = 'Please set your display name first.';
        reportFailure(message);
        return { ok: false, message };
      }
      try {
        if (kind === 'resolve' || kind === 'reopen') {
          const { thread: updated, reopenedAnsweredThreadIds } = await apiResolve(
            doc.uid,
            id,
            kind === 'resolve',
            identity,
            body,
          );
          landThread(updated);
          if (reopenedAnsweredThreadIds.length > 0) {
            void landAnsweredThreads(reopenedAnsweredThreadIds).then(reconcileThreadsSoon);
            // Another proposal's accept had closed these; they come back
            // with no click of the user's on them, so say why.
            const n = reopenedAnsweredThreadIds.length;
            showToast({
              title: n === 1 ? 'Comment reopened' : `${n} comments reopened`,
              body: `This proposal answers ${n === 1 ? 'it' : 'them'}, so ${n === 1 ? 'it stays' : 'they stay'} open until the proposal is decided.`,
            });
          } else {
            reconcileThreadsSoon();
          }
        } else if (kind === 'accept') {
          const {
            thread: updated,
            document: accepted,
            resolvedAnsweredThreadIds,
          } = await apiAcceptProposal(doc.uid, id, identity, body);
          landThread(updated);
          // The response already carries the rewritten document, so only fall
          // back to a re-fetch if an older server left it out.
          if (accepted) {
            setLiveSource(accepted.source);
            setLiveRendered(accepted.rendered);
            // A snapshot requested before this accept described the old text.
            documentRefreshRequestRef.current += 1;
            // The new text and the card's own state are what the user is
            // waiting on, and both are in hand now. Re-reading the thread
            // list and the history panel only corrects things they cannot
            // see yet, so let this action finish and do that work at idle —
            // otherwise the button sits spinning through a full re-render of
            // every comment card.
            whenIdle(() => setHistoryVersion((v) => v + 1));
          } else {
            void refreshDoc();
            setHistoryVersion((v) => v + 1);
          }
          // Before the reconcile, not alongside it: landing a thread marks
          // any read already in flight as stale, so doing these afterwards
          // would throw away the very reconcile they precede.
          const answeredThreadIds = new Set([
            ...resolvedAnsweredThreadIds,
            ...(updated.proposal?.answers_thread_ids ?? []),
          ]);
          void landAnsweredThreads([...answeredThreadIds]).then(reconcileThreadsSoon);
        } else {
          const updated = await apiRejectProposal(doc.uid, id, identity, body);
          landThread(updated);
          reconcileThreadsSoon();
        }
        return { ok: true };
      } catch (err) {
        reportError('DocumentLayout.resolveThread', err, { id, kind });
        const message = apiErrorMessage(err, `Could not ${kind} this thread`);
        reportFailure(message);
        // A refused accept is the moment the server records *why* — a
        // conflict or a dead anchor — so the card can offer the way out.
        // Without this the badge and its button appear only on the next
        // unrelated refresh.
        if (kind === 'accept') reconcileThreadsSoon();
        // Signal failure so callers (composer / diff dialog) don't clear
        // drafts or close on a failed accept/reject. Don't re-throw —
        // `void runWorkflow(...)` callsites would surface the rejection
        // through `unhandledrejection` even though it's already toasted.
        return { ok: false, message };
      }
    },
    [doc.uid, landThread, resolveIdentity, reconcileThreadsSoon, refreshDoc, landAnsweredThreads],
  );

  const onResolveConflict = useCallback(
    async (
      id: string,
      payload: { resolvedText?: string; comment?: string },
    ): Promise<ThreadActionResult> => {
      const identity = resolveIdentity();
      if (!identity) {
        const message = 'Please set your display name first.';
        reportFailure(message);
        return { ok: false, message };
      }
      try {
        const body: Parameters<typeof apiResolveConflict>[2] = {};
        if (payload.resolvedText !== undefined) body.resolved_text = payload.resolvedText;
        if (payload.comment) body.comment = payload.comment;
        const updated = await apiResolveConflict(doc.uid, id, body, identity);
        landThread(updated);
        // The proposal was rebuilt on current main, which re-anchors it
        // and can settle other proposals' mergeability too — refresh the
        // whole set rather than patching this one thread in.
        reconcileThreadsSoon();
        return { ok: true };
      } catch (err) {
        reportError('DocumentLayout.resolveConflict', err, { id });
        const message = apiErrorMessage(err, 'Could not resolve this conflict');
        reportFailure(message);
        return { ok: false, message };
      }
    },
    [doc.uid, landThread, resolveIdentity, reconcileThreadsSoon],
  );

  const onRepairThread = useCallback(
    async (id: string): Promise<ThreadActionResult> => {
      const identity = resolveIdentity();
      if (!identity) {
        const message = 'Please set your display name first.';
        reportFailure(message);
        return { ok: false, message };
      }
      try {
        const repaired = await apiRepairProposalAnchor(doc.uid, id, identity);
        threadSnapshotRequestRef.current += 1;
        setThreads((prev) => {
          const index = prev.findIndex((thread) => thread.id === repaired.id);
          const next =
            index >= 0
              ? prev.map((thread, idx) => (idx === index ? repaired : thread))
              : [...prev, repaired];
          next.sort((a, b) => a.comments[0].created_at - b.comments[0].created_at);
          return next;
        });
        reconcileThreadsSoon();
        return { ok: true };
      } catch (err) {
        reportError('DocumentLayout.repairThread', err, { id });
        const message = apiErrorMessage(err, 'Could not repair the anchor');
        reportFailure(message);
        return { ok: false, message };
      }
    },
    [doc.uid, resolveIdentity, reconcileThreadsSoon],
  );

  const onEdit = useCallback(
    async (id: string, body: string): Promise<boolean> => {
      const identity = resolveIdentity();
      if (!identity) {
        reportFailure('Please set your display name first.');
        return false;
      }
      try {
        const updated = await apiUpdate(doc.uid, id, body, identity);
        // The response is the thread. Editing a body changes nothing
        // else, so there is nothing to reconcile against.
        landThread(updated);
        return true;
      } catch (err) {
        reportError('DocumentLayout.editComment', err, { commentId: id });
        reportFailure(apiErrorMessage(err, 'Could not save that edit'));
        return false;
      }
    },
    [doc.uid, landThread, resolveIdentity],
  );

  const onSetCommentHidden = useCallback(
    async (id: string, hidden: boolean) => {
      const identity = resolveIdentity();
      if (!identity) return;
      try {
        const updated = await apiSetCommentHidden(doc.uid, id, hidden, identity);
        landThread(updated);
      } catch (err) {
        reportError('DocumentLayout.setCommentHidden', err, { commentId: id, hidden });
        const onBookmark = threadsRef.current.some((t) => t.id === id && isBookmark(t));
        const title = onBookmark
          ? hidden
            ? 'Could not make that bookmark private'
            : 'Could not share that bookmark'
          : hidden
            ? 'Could not hide comment'
            : 'Could not unhide comment';
        showErrorToast(title, apiErrorMessage(err, title));
      }
    },
    [doc.uid, landThread, resolveIdentity],
  );

  const canEdit = doc.role === 'admin' || doc.role === 'editor';
  // Memoized: RenderedDoc keeps it in a ref and only watches what it offers.
  // Anyone who can propose gets "Edit", as with Edit chapter; only editors
  // are offered the missing regions.
  const docMetaLinks = useMemo<DocMetaLinks | undefined>(
    () =>
      canComment && doc.format !== 'html'
        ? {
            href: (kind) => `/d/${doc.uid}/edit?meta=${kind}`,
            open: (kind) => navigate(`/d/${doc.uid}/edit?meta=${kind}`),
            canAdd: canEdit && !!editHref,
          }
        : undefined,
    [canComment, canEdit, editHref, doc.uid, doc.format, navigate],
  );
  const folderLinks = useMemo<FolderLinks | undefined>(
    () =>
      doc.folder
        ? { folder: doc.folder, search: fullView ? withFullView('', true) : '', navigate }
        : undefined,
    [doc.folder, fullView, navigate],
  );

  // Editors can fill missing-asset placeholders directly in view mode
  // without navigating to the editor. Upload, then re-fetch so the
  // server-rewritten HTML points the <img> at the new proxy URL.
  const onMissingAssetUpload = useCallback(
    async (refName: string, file: File) => {
      const identity = resolveIdentity();
      if (!identity) {
        reportFailure('Please set your display name first.');
        return;
      }
      try {
        await uploadAsset(doc.uid, refName, file, identity);
        await refreshDoc();
      } catch (err) {
        reportError('DocumentLayout.uploadAsset', err, { uid: doc.uid, refName });
        reportFailure(apiErrorMessage(err, 'Upload failed'));
      }
    },
    [doc.uid, resolveIdentity, refreshDoc],
  );

  const onCreateProposal = useCallback(
    async (payload: { proposed_text: string; rationale?: string; display_name?: string }) => {
      if (!pendingProposalTarget) return;
      const identity = resolveIdentity(payload.display_name);
      if (!identity) {
        reportFailure('Please set your display name first.');
        return;
      }
      try {
        const req: Parameters<typeof apiCreateProposal>[1] = {
          anchor_block_id: pendingProposalTarget.block_id,
          anchor_quote: pendingProposalTarget.block_text,
          anchor_section: pendingProposalTarget.section ?? null,
          proposed_text: payload.proposed_text,
        };
        if (pendingProposalTarget.end_block_id) {
          req.anchor_end_block_id = pendingProposalTarget.end_block_id;
        }
        if (pendingProposalAnswersThreadIds?.length) {
          req.answers_thread_ids = pendingProposalAnswersThreadIds;
        }
        if (payload.rationale) req.rationale = payload.rationale;
        const created = await apiCreateProposal(doc.uid, req, identity);
        landThread(created);
        setPendingDraft(null);
        if (
          sectionFilterActive &&
          blockSectionIds &&
          !anchorTouchesSections(
            {
              block_id: pendingProposalTarget.block_id,
              end_block_id: pendingProposalTarget.end_block_id ?? null,
            },
            blockSectionIds,
            sectionFilter,
          )
        ) {
          clearSectionFilter();
        }
        reconcileThreadsSoon();
      } catch (err) {
        reportError('DocumentLayout.createProposal', err, { uid: doc.uid });
        reportFailure(apiErrorMessage(err, 'Could not create that proposal'));
      }
    },
    [
      doc.uid,
      landThread,
      resolveIdentity,
      reconcileThreadsSoon,
      pendingProposalTarget,
      pendingProposalAnswersThreadIds,
      sectionFilterActive,
      blockSectionIds,
      sectionFilter,
      clearSectionFilter,
    ],
  );

  const onCreateProposalForComment = useCallback(
    (thread: Thread) => {
      const blockId = thread.anchor.block_id;
      const range = blockId ? blockRanges.get(blockId) : undefined;
      if (!blockId || !range) {
        reportFailure('This comment is no longer linked to an editable paragraph.');
        return;
      }

      const blockElement = Array.from(
        docRef.current?.querySelectorAll<HTMLElement>('[data-block]') ?? [],
      ).find((element) => element.dataset.block === blockId);
      const renderedText = (blockElement?.textContent ?? '').replace(/\s+/gu, ' ').trim();
      const sourceText = blockRangeSource.slice(range.start, range.end).trim();

      // Only one proposal editor at a time. This reuses the ordinary
      // paragraph proposal composer, adding the answer link at submit.
      setEditingProposal(null);
      setPendingDraft({
        mode: 'proposal',
        answersThreadIds: [thread.id],
        target: {
          block_id: blockId,
          end_block_id: null,
          block_text: renderedText || thread.anchor.quote || sourceText,
          block_count: 1,
          section: {
            heading_path: thread.anchor.heading_path ?? null,
            section_index: thread.anchor.section_index ?? null,
            section_index_path: thread.anchor.section_index_path ?? null,
          },
        },
      });
    },
    [blockRanges, blockRangeSource],
  );

  const onEditProposal = useCallback((thread: Thread) => {
    // Only one composer at a time — an open create-draft would sit
    // underneath the edit dialog and reopen on close, disoriented.
    setPendingDraft(null);
    setEditingProposal(thread);
  }, []);

  const onUpdateProposal = useCallback(
    async (payload: { proposed_text: string; comment?: string; display_name?: string }) => {
      if (!editingProposal) return;
      const identity = resolveIdentity(payload.display_name);
      if (!identity) {
        reportFailure('Please set your display name first.');
        return;
      }
      try {
        const req: Parameters<typeof apiUpdateProposal>[2] = {
          proposed_text: payload.proposed_text,
        };
        if (payload.comment) req.comment = payload.comment;
        const updated = await apiUpdateProposal(doc.uid, editingProposal.id, req, identity);
        landThread(updated);
        setEditingProposal(null);
        reconcileThreadsSoon();
      } catch (err) {
        reportError('DocumentLayout.updateProposal', err, {
          uid: doc.uid,
          threadId: editingProposal.id,
        });
        reportFailure(apiErrorMessage(err, 'Could not update that proposal'));
      }
    },
    [doc.uid, editingProposal, landThread, resolveIdentity, reconcileThreadsSoon],
  );

  const onDeleteThread = useCallback(
    async (threadId: string) => {
      const identity = resolveIdentity();
      if (!identity) return;
      try {
        await apiDeleteThread(doc.uid, threadId, identity);
        dropThread(threadId);
        reconcileThreadsSoon();
      } catch (err) {
        reportError('DocumentLayout.deleteThread', err, { threadId });
        reportFailure(apiErrorMessage(err, 'Delete failed'));
        reconcileThreadsSoon();
      }
    },
    [doc.uid, resolveIdentity, reconcileThreadsSoon, dropThread],
  );

  const onDeleteNode = useCallback(
    async (nodeId: string) => {
      const identity = resolveIdentity();
      if (!identity) return;
      try {
        await apiDelete(doc.uid, nodeId, identity);
        threadSnapshotRequestRef.current += 1;
        setThreads((prev) =>
          prev.map((t) => {
            if (!t.comments.slice(1).some((r) => r.id === nodeId)) return t;
            const [head, ...tail] = t.comments;
            return {
              ...t,
              comments: [head, ...tail.filter((c) => c.id !== nodeId)] as [Comment, ...Comment[]],
            };
          }),
        );
        reconcileThreadsSoon();
      } catch (err) {
        reportError('DocumentLayout.deleteNode', err, { nodeId });
      }
    },
    [doc.uid, resolveIdentity, reconcileThreadsSoon],
  );

  const onReact = useCallback(
    async (nodeId: string, emoji: string) => {
      const identity = resolveIdentity();
      if (!identity) {
        reportFailure('Please set your display name first.');
        return;
      }
      const previous = reactionQueuesRef.current.get(nodeId) ?? Promise.resolve();
      const operation = previous
        .catch(() => undefined)
        .then(async () => {
          try {
            const updated = await apiToggleReaction(doc.uid, nodeId, emoji, identity);
            const updatedComment = updated.comments.find((comment) => comment.id === nodeId);
            threadSnapshotRequestRef.current += 1;
            setThreads((prev) => {
              const existing = prev.find((thread) => thread.id === updated.id);
              if (!existing) {
                const next = [...prev, updated];
                next.sort((a, b) => a.comments[0].created_at - b.comments[0].created_at);
                return next;
              }
              // A reaction changes one comment, not the surrounding thread.
              // Merging that row preserves reactions that completed in parallel
              // on another comment in the same thread.
              if (!updatedComment) {
                return prev.map((thread) => (thread.id === updated.id ? updated : thread));
              }
              return prev.map((thread) =>
                thread.id === updated.id
                  ? {
                      ...thread,
                      comments: thread.comments.map((comment) =>
                        comment.id === nodeId ? updatedComment : comment,
                      ) as [Comment, ...Comment[]],
                    }
                  : thread,
              );
            });
            reconcileThreadsSoon();
          } catch (err) {
            reportError('DocumentLayout.toggleReaction', err, { nodeId });
            reportFailure(apiErrorMessage(err, 'Could not save that reaction'));
          }
        });
      reactionQueuesRef.current.set(nodeId, operation);
      try {
        await operation;
      } finally {
        if (reactionQueuesRef.current.get(nodeId) === operation) {
          reactionQueuesRef.current.delete(nodeId);
        }
      }
    },
    [doc.uid, resolveIdentity, reconcileThreadsSoon],
  );

  const onRestoreHistoryVersion = useCallback(
    async (oid: string) => {
      const identity = resolveIdentity();
      if (!identity) {
        reportFailure('Please set your display name first.');
        throw new Error('display-name-required');
      }
      try {
        await apiRestoreHistoryVersion(doc.uid, oid, identity);
        reconcileThreadsSoon();
        void refreshDoc();
        setHistoryVersion((v) => v + 1);
      } catch (err) {
        reportError('DocumentLayout.restoreHistoryVersion', err, { oid, uid: doc.uid });
        reportFailure(apiErrorMessage(err, 'Restore failed'));
        throw err;
      }
    },
    [doc.uid, resolveIdentity, refreshDoc, reconcileThreadsSoon],
  );

  const onRestoreAsNewDocument = useCallback(
    async (oid: string) => {
      try {
        const diff = await getHistoryDiff(doc.uid, oid);
        savePendingNewDocumentDraft({
          source: diff.after,
          format: doc.format,
        });
        navigate('/');
      } catch (err) {
        reportError('DocumentLayout.restoreAsNewDocument', err, { oid, uid: doc.uid });
        reportFailure(apiErrorMessage(err, 'Could not open as a new document'));
        throw err;
      }
    },
    [doc.format, doc.uid, navigate],
  );

  /**
   * The grid tracks, and the variables the collapse animation runs on.
   * Overlaid panes leave their track at the collapsed rail whatever they
   * are doing — that is what keeps the document (and, in paged mode, the
   * pagination) still while a pane opens over it. The rail itself holds
   * one icon button, so it scales with the chrome.
   */
  const railPx = Math.round(COLLAPSED_WIDTH * (uiScale / 100));
  const tocPx = tocOpen && !overlayPanes ? tocWidth : railPx;
  const commentsPx = fullView ? 0 : rightPaneOpen && !overlayPanes ? commentsWidth : railPx;
  const tocBody = usePaneBody(tocOpen);
  const commentsBody = usePaneBody(rightPaneOpen);
  const gridStyle = {
    gridTemplateColumns: `${tocPx}px 1fr ${commentsPx}px`,
    '--pane-collapse-duration': `${PANE_COLLAPSE_MS}ms`,
    // Where a collapsed pane's expand button parks, so it can hold still
    // while the column travels past it.
    '--pane-collapsed-width': `${railPx}px`,
    // Overlaid, the column never travels, so the pane slides over the
    // document under its own transform at these widths instead.
    ...(overlayPanes
      ? {
          '--pane-overlay-toc-width': `${tocWidth}px`,
          '--pane-overlay-comments-width': `${commentsWidth}px`,
        }
      : {}),
  } as React.CSSProperties;

  /**
   * Bumped when the columns have finished moving. Everything downstream
   * measures the panes rather than reading their target widths, and until
   * the transition lands those two disagree.
   */
  const [panesSettled, setPanesSettled] = useState(0);
  const onPanesSettled = useCallback((e: React.TransitionEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget && e.propertyName === 'grid-template-columns') {
      setPanesSettled((n) => n + 1);
    }
  }, []);

  // Every way the measured width can change is a window resize or one of
  // the two side-column widths in the deps.
  // biome-ignore lint/correctness/useExhaustiveDependencies: tocPx / commentsPx / overlayPanes / panesSettled are the intentional re-measure triggers — the body reads widths only they can have changed.
  useLayoutEffect(() => {
    const measure = () => {
      if ((docPaneRef.current?.clientWidth ?? 0) <= 0) return;
      setCommentsHostWidth(docScrollRef.current?.clientWidth ?? 0);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [tocPx, commentsPx, overlayPanes, panesSettled]);

  /**
   * Everything that repaginates the document, as a single identity: new
   * content, a different reading width or text size, a theme swap, either
   * side pane resizing. The hook re-measures and holds the reader's place
   * whenever it changes.
   *
   * A memoised tuple rather than a joined string, so the HTML travels by
   * reference: its length alone would miss any edit that happens to keep
   * the document the same size, and concatenating it would rebuild the
   * whole document into a key on every render.
   *
   * A collapsing pane counts twice: page geometry measured while the
   * column is still in flight describes a width the document is about to
   * leave, so `panesSettled` asks for the answer again at rest.
   */
  const pageLayoutKey = useMemo(
    () => [
      liveRendered.html,
      readingWidth,
      textZoom,
      uiScale,
      theme,
      tocPx,
      commentsPx,
      panesSettled,
    ],
    [liveRendered.html, readingWidth, textZoom, uiScale, theme, tocPx, commentsPx, panesSettled],
  );
  const pages = usePagedReading(docScrollRef, paged, pageLayoutKey, pagedVertical);

  /**
   * Keep the reader in pages even where the sideways ones stop painting.
   * On WebKit a long enough column run goes blank partway through — the
   * page counter and the TOC keep working, the pages are just empty — so
   * a book-length document turns its pages downwards instead. That gives
   * up the browser's column fragmentation, which is why it is a fallback
   * and not the default.
   */
  useEffect(() => {
    if (!pages.tooWideToPaint) return;
    setTooWideForPages(true);
    showToast({
      title: 'Pages now turn downwards',
      body: 'This document is too long for this browser to paginate sideways. A smaller text size brings the usual pages back.',
    });
  }, [pages.tooWideToPaint]);

  /**
   * Anything that repaginates deserves a fresh verdict — dropping the
   * text size or widening the reading column can bring the pagination
   * back under the limit, and sideways pages are the better ones.
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: pageLayoutKey is a pure trigger for re-deciding, not a value read here.
  useEffect(() => {
    setTooWideForPages(false);
  }, [pageLayoutKey]);

  /** False until the opening scroll has been sent, so the top of the page
   *  the document mounts at is never written over where the reader was. */
  const readingPositionRestored = useRef(false);

  // Note where the reader is once they stop scrolling. A layout effect so
  // the cleanup still finds this document's DOM: switching tabs within
  // the settle delay would otherwise lose the last stretch read.
  useLayoutEffect(() => {
    const scroll = docScrollRef.current;
    if (!scroll) return;
    const uid = doc.uid;
    readingPositionRestored.current = false;
    let timer = 0;
    const note = () => {
      timer = 0;
      const root = docRef.current;
      const position = root && readingPositionOf(scroll, root);
      if (position) saveReadingPosition(uid, position);
    };
    const onScroll = () => {
      if (!readingPositionRestored.current) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(note, READING_POSITION_SETTLE_MS);
    };
    const flush = () => {
      if (!timer) return;
      window.clearTimeout(timer);
      note();
    };
    scroll.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pagehide', flush);
    return () => {
      flush();
      scroll.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', flush);
    };
  }, [doc.uid]);

  // Open where the reader is expected: a block the editor just handed
  // over, else wherever they left off — unless the URL names a place of
  // its own. Declared after the pager so its pages are measured first,
  // and runs after RenderedDoc's own effect has put the html in place.
  useEffect(() => {
    const blockId = takeRevealOnOpen(doc.uid);
    if (blockId) {
      scrollToAnchor(blockId);
    } else if (!window.location.hash) {
      const saved = loadReadingPosition(doc.uid);
      const root = docRef.current;
      const scroll = docScrollRef.current;
      const place = saved && root && resolveReadingPosition(root, saved);
      if (saved && place && scroll) {
        const seq = ++scrollToAnchorSeq.current;
        scrollToTargetAndSettle(
          scroll,
          place,
          saved.top,
          () => seq === scrollToAnchorSeq.current,
          'auto',
        );
      }
    }
    readingPositionRestored.current = true;
  }, [doc.uid, scrollToAnchor]);

  const title = documentTitle(doc);

  /**
   * Bookmarks — the reader's own and those others shared — arrive as
   * threads, but nothing that lists discussion shows them: they belong to
   * the Bookmarks tab and to the ribbons beside the text alone.
   */
  const commentThreads = useMemo(() => threads.filter((t) => !isBookmark(t)), [threads]);
  /**
   * Whether the floating pill has anything to offer. Counted before the
   * resolved and section filters, not after: with every thread resolved
   * the pill is where "Show resolved" lives, and hiding it on an empty
   * count would lock the reader out of them.
   */
  const hasAnyThread = commentThreads.length > 0 || resolvedThreadCount > 0;
  const bookmarkThreads = useMemo(() => threads.filter(isBookmark), [threads]);

  /**
   * Threads inside the focused sections — every thread while no filter
   * is set. Feeds the inline column, the Threads tab, and its badge.
   * Activities and the in-document highlights keep the full list: the
   * feed is a log, and highlights in held-closed sections are invisible
   * anyway.
   */
  const sectionVisibleThreads = useMemo(() => {
    if (!sectionFilterActive || !blockSectionIds) return commentThreads;
    return commentThreads.filter((t) => threadTouchesSections(t, blockSectionIds, sectionFilter));
  }, [commentThreads, sectionFilterActive, blockSectionIds, sectionFilter]);
  const threadTabReportedCount =
    threadTabVisibleCount?.docUid === doc.uid ? threadTabVisibleCount.count : null;
  /*
   * The badge has to agree with the tab when it opens, so while the tab is
   * not mounted it counts the way the tab will: its cards, its remembered
   * filters, and the card it will reveal for a focus request it has yet
   * to honour. The raw thread total is thousands once the archive is in.
   */
  const threadTabFallbackNeeded = threadTabReportedCount === null;
  // The list only advances threadsListFocus while mounted, and then this count goes unused.
  const threadTabFallbackCount = useMemo(() => {
    if (!threadTabFallbackNeeded) return 0;
    const unhonoured =
      focusedThread && focusedThread.nonce !== threadsListFocus.current
        ? focusedThread.threadId
        : null;
    return countThreadListCards(
      buildThreadListCards(sectionVisibleThreads).cards,
      loadThreadFilters(doc.uid),
      getClientId(),
      unhonoured,
    );
  }, [threadTabFallbackNeeded, sectionVisibleThreads, focusedThread, doc.uid]);
  const threadCount = threadTabReportedCount ?? threadTabFallbackCount;
  const onThreadTabVisibleCountChange = useCallback(
    (count: number | null) => {
      setThreadTabVisibleCount((current) => {
        if (count === null) return null;
        if (current?.docUid === doc.uid && current.count === count) return current;
        return { docUid: doc.uid, count };
      });
    },
    [doc.uid],
  );

  // Bookmarks answer to the chapter filter but not the resolved/status
  // filters, so they start from the section-visible set — resolved ones
  // and all — and keep only what the reader has starred, beside the
  // passages they bookmarked outright.
  const bookmarkedThreads = useMemo(() => {
    const starred = sectionVisibleThreads.filter((t) => bookmarkedThreadIds.has(t.id));
    const marked =
      sectionFilterActive && blockSectionIds
        ? bookmarkThreads.filter((t) => threadTouchesSections(t, blockSectionIds, sectionFilter))
        : bookmarkThreads;
    return [...starred, ...marked];
  }, [
    sectionVisibleThreads,
    bookmarkedThreadIds,
    bookmarkThreads,
    sectionFilterActive,
    blockSectionIds,
    sectionFilter,
  ]);
  const hasBookmarks = bookmarkedThreadIds.size > 0 || bookmarkThreads.length > 0;
  const bookmarkCount = useMemo(
    () => countBookmarkCards(bookmarkedThreads, bookmarkFilter),
    [bookmarkedThreads, bookmarkFilter],
  );
  // "No bookmarks" is only known once a read has answered and this browser's
  // local ones are uploaded; until then a remembered tab stays put rather
  // than being switched away, and that choice saved, for good.
  const bookmarksKnown = bookmarksOnServer && !localBookmarksPending;
  const showBookmarksTab = hasBookmarks || (rightTab === 'bookmarks' && !bookmarksKnown);

  // Serialized so the ribbons re-sync when one would move, not on every
  // thread update — a reply elsewhere must not touch the document's DOM.
  const bookmarkMarkersKey = useMemo(
    () => JSON.stringify(bookmarkMarkerSpecs(bookmarkThreads)),
    [bookmarkThreads],
  );
  const bookmarkMarkers = useMemo(
    () => JSON.parse(bookmarkMarkersKey) as BookmarkMarkerSpec[],
    [bookmarkMarkersKey],
  );
  // The hover button adds and removes the reader's own bookmark; one
  // somebody else shared on the same block is not theirs to take off.
  const ownBookmarkMarkers = useMemo(() => bookmarkMarkers.filter((b) => b.own), [bookmarkMarkers]);
  const blockBookmark = useCallback(
    (el: HTMLElement): { label: string; shared: boolean } | null => {
      const root = docRef.current;
      const marking = root ? bookmarkMarking(root, el, ownBookmarkMarkers) : null;
      if (!marking) return null;
      const opener = bookmarkThreads.find((t) => t.id === marking.threadId)?.comments[0];
      return { label: opener?.body.trim() ?? '', shared: opener ? opener.hidden !== true : false };
    },
    [ownBookmarkMarkers, bookmarkThreads],
  );
  // Blocks with a bookmark request still out: the hover button stays under
  // the cursor, and a second click before the first lands would post twice.
  const bookmarkRequests = useRef(new Set<HTMLElement>());
  const onToggleBlockBookmark = useCallback(
    async (el: HTMLElement) => {
      const root = docRef.current;
      if (!root || bookmarkRequests.current.has(el)) return;
      bookmarkRequests.current.add(el);
      try {
        const existing = bookmarkMarking(root, el, ownBookmarkMarkers);
        if (existing) {
          await onDeleteThread(existing.threadId);
          return;
        }
        const anchor = captureBlockAnchor(root, el, BOOKMARK_QUOTE_LIMIT);
        if (!anchor) {
          reportFailure('There is no text in this block to bookmark.');
          return;
        }
        const identity = resolveIdentity();
        if (!identity) return;
        try {
          landThread(await apiCreateBookmark(doc.uid, anchor, identity));
          reconcileThreadsSoon();
        } catch (err) {
          reportError('DocumentLayout.createBookmark', err, { uid: doc.uid });
          reportFailure(apiErrorMessage(err, 'Could not add that bookmark'));
        }
      } finally {
        bookmarkRequests.current.delete(el);
      }
    },
    [
      ownBookmarkMarkers,
      doc.uid,
      landThread,
      onDeleteThread,
      reconcileThreadsSoon,
      resolveIdentity,
    ],
  );
  // Thread bookmarks are private, so the document's realtime channel carries
  // no event for them and other tabs of this browser are told directly.
  const bookmarksChannel = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel('marginalia:thread-bookmarks');
    bookmarksChannel.current = channel;
    channel.onmessage = (e: MessageEvent<{ uid?: unknown; ids?: unknown }>) => {
      const { uid, ids } = e.data ?? {};
      if (uid !== doc.uid || !Array.isArray(ids)) return;
      setBookmarkedThreadIds(new Set(ids.filter((id): id is string => typeof id === 'string')));
    };
    return () => {
      channel.close();
      if (bookmarksChannel.current === channel) bookmarksChannel.current = null;
    };
  }, [doc.uid]);
  const toggleBookmark = useCallback(
    (threadId: string): void => {
      const identity = resolveIdentity();
      if (!identity) return;
      const bookmarked = !bookmarkedThreadIds.has(threadId);
      const write = ++bookmarkWrites.current;
      const flipped = (on: boolean) => (prev: ReadonlySet<string>) => {
        const next = new Set(prev);
        if (on) next.add(threadId);
        else next.delete(threadId);
        return next;
      };
      setBookmarkedThreadIds(flipped(bookmarked));
      apiSetThreadBookmarked(doc.uid, threadId, bookmarked, identity).then(
        (ids) => {
          // A superseded answer can land after the newer one, and other tabs
          // keep whichever set reaches them last.
          if (write !== bookmarkWrites.current) return;
          setBookmarkedThreadIds(new Set(ids));
          bookmarksChannel.current?.postMessage({ uid: doc.uid, ids });
        },
        (err) => {
          reportError('DocumentLayout.setThreadBookmarked', err, { uid: doc.uid, threadId });
          reportFailure(
            apiErrorMessage(
              err,
              bookmarked ? 'Could not bookmark that thread' : 'Could not remove that bookmark',
            ),
          );
          if (write === bookmarkWrites.current) setBookmarkedThreadIds(flipped(!bookmarked));
          // An earlier toggle still out may fail too, after this one's revert;
          // a fresh read settles every thread on what the server holds.
          reconcileThreadsSoon();
        },
      );
    },
    [bookmarkedThreadIds, doc.uid, resolveIdentity, reconcileThreadsSoon],
  );

  // Bookmarks this browser set while they were kept locally. Sent up once a
  // read has shown the server keeps them, then dropped here — so one taken
  // off on another device is never put back by this browser later.
  useEffect(() => {
    if (!bookmarksOnServer) return;
    const uid = doc.uid;
    const legacy = legacyBookmarkedThreadIds(uid);
    if (legacy.length === 0) {
      setLocalBookmarksPending(false);
      return;
    }
    const identity = resolveIdentity();
    if (!identity) return;
    let cancelled = false;
    const writesBefore = bookmarkWrites.current;
    void (async () => {
      try {
        let ids: string[] | null = null;
        for (const threadId of legacy) {
          try {
            ids = await apiSetThreadBookmarked(uid, threadId, true, identity);
          } catch (err) {
            // Deleted, or no longer visible: nothing left to keep.
            if (err instanceof ApiError && err.status === 404) continue;
            // Anything else gets another try on the next visit.
            reportError('DocumentLayout.uploadLocalBookmarks', err, { uid });
            return;
          }
        }
        forgetLegacyBookmarkedThreadIds(uid);
        // A toggle made meanwhile answers with a newer set of its own.
        if (cancelled || !ids || writesBefore !== bookmarkWrites.current) return;
        bookmarkWrites.current += 1;
        setBookmarkedThreadIds(new Set(ids));
        bookmarksChannel.current?.postMessage({ uid, ids });
      } finally {
        if (!cancelled) setLocalBookmarksPending(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bookmarksOnServer, doc.uid, resolveIdentity]);
  // The Bookmarks tab badge counts the in-scope bookmarks under the owner
  // filter directly, so it has no use for the list's search-filtered count.
  const ignoreVisibleCount = useCallback(() => {}, []);
  // Given to every card through context so the toggle works the same in
  // the list, the margin column and the floating layer without drilling.
  const bookmarkControls = useMemo(
    () => ({ isBookmarked: (id: string) => bookmarkedThreadIds.has(id), toggle: toggleBookmark }),
    [bookmarkedThreadIds, toggleBookmark],
  );
  const mentionRoster = useMemo(
    () => ({ names: mentionCandidates, self: effectiveDisplayName }),
    [mentionCandidates, effectiveDisplayName],
  );
  const threadLocations = useMemo(
    () => buildThreadLocationIndex(liveRendered.blocks),
    [liveRendered.blocks],
  );

  // A bookmarked thread that was resolved before this page load lives only
  // in the archive, so the tab has to pull it in to show it. Lazy on the
  // tab, not the bookmark, so a document nobody looks at still skips the
  // largest read the page makes.
  useEffect(() => {
    if (rightTab === 'bookmarks') void ensureArchive();
  }, [rightTab, ensureArchive]);

  // The tab is gone once its last bookmark is — don't strand the reader on
  // an empty panel. Also covers a reload that remembered 'bookmarks' for a
  // document whose bookmarks have all been cleared elsewhere.
  useEffect(() => {
    if (rightTab === 'bookmarks' && !showBookmarksTab) setRightTab('comments');
  }, [rightTab, showBookmarksTab]);

  /**
   * A settled thread the reader opened by name — from Activities, History,
   * the Threads tab, a deep link — gets its card while resolved ones are
   * hidden, the way the Threads tab reveals one card past its filters.
   * Turning "Show resolved" on for it would put every settled thread in
   * the document back on the page and in the count. The next thread
   * opened supersedes it, and closing its floating card ends it.
   */
  const revealedResolvedId = useMemo(() => {
    if (!focusedThread || focusedThread.nonce === releasedFocusNonce) return null;
    const id = focusedThread.threadId;
    return commentThreads.some((t) => t.id === id && isResolved(t)) ? id : null;
  }, [focusedThread, releasedFocusNonce, commentThreads]);

  /**
   * Threads that get a card: the section filter, then the
   * show/hide-resolved switch. Applied once here so the column, the
   * floating cards and their toolbars can never disagree about which
   * cards exist — each used to filter its own copy, and the floating
   * toolbar counted threads the layer never showed.
   */
  const commentSurfaceThreads = useMemo(() => {
    const shown = inlineCommentsHideResolved
      ? sectionVisibleThreads.filter((t) => !isResolved(t) || t.id === revealedResolvedId)
      : sectionVisibleThreads;
    // A card anchored in a hidden chapter has nothing on screen to sit
    // beside. The Threads tab keeps them all, and opening one from there
    // brings its chapter up.
    if (!chapterReading || !blockSectionIds) return shown;
    return shown.filter((t) =>
      anchorInChapter(t.anchor, blockSectionIds, chapterIndexById, chapterIndex),
    );
  }, [
    sectionVisibleThreads,
    inlineCommentsHideResolved,
    revealedResolvedId,
    chapterReading,
    blockSectionIds,
    chapterIndexById,
    chapterIndex,
  ]);

  /** Names the part of the document `commentSurfaceThreads` is narrowed to. */
  const commentScopeKey = `${chapterReading ? chapterIndex : ''}|${[...sectionFilter].join(' ')}`;

  /**
   * Highlights share only the resolved half of that filter. A section
   * the filter excludes is held collapsed in the document, so its marks
   * are unreachable either way, and rebuilding them on every funnel
   * toggle would unwrap and re-wrap ranges nobody can see.
   */
  const commentHighlights = useMemo(
    () =>
      buildCommentHighlights(commentThreads, {
        hideResolved: inlineCommentsHideResolved,
        revealThreadId: revealedResolvedId,
        pendingAnchor: canComment ? pendingAnchor : null,
      }),
    [canComment, commentThreads, pendingAnchor, inlineCommentsHideResolved, revealedResolvedId],
  );

  /**
   * Where a new comment gets composed. It is always over the document —
   * never in a side pane — and the margin column can only host it while
   * it is actually on screen. Everything else (floating mode, a column
   * the container query has hidden, a column the reader collapsed)
   * falls to the popover at the selection.
   *
   * Reactive by construction: `columnModeAvailable` re-measures on
   * resize and on either pane width, so narrowing the window hands the
   * draft over mid-edit rather than leaving it in a hidden column.
   */
  const composerInColumn = !floatingComments && inlineCommentsOpen && columnModeAvailable;

  /**
   * The inline column can be off-screen even when `inlineCommentsOpen`
   * is true: the container query on `.doc-scroll` hides `.ic-column`
   * on narrow viewports. Detect the rendered visibility of the column
   * directly so this stays in sync with CSS — duplicating the
   * breakpoint in JS would drift the moment someone tweaks the rule.
   */
  const inlineCommentsVisible = useCallback((): boolean => {
    if (!inlineCommentsOpen) return false;
    const scroll = docScrollRef.current;
    if (!scroll) return true;
    const column = scroll.querySelector<HTMLElement>('.ic-column');
    if (!column) return false;
    const style = window.getComputedStyle(column);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return column.getClientRects().length > 0;
  }, [inlineCommentsOpen]);

  const startCommentDraft = useCallback((anchor: CommentAnchor) => {
    // Deliberately does not open the column: `composerInColumn` routes
    // the draft to whichever surface is already showing, and forcing
    // the column open would both override a reader who collapsed it and
    // shove the text sideways at the moment they asked to write.
    const scrollTop = docScrollRef.current?.scrollTop ?? null;
    setPendingDraft({ mode: 'comment', anchor });

    if (scrollTop === null) return;

    // The pending card entering the column reflows it; hold the reader
    // where they were.
    const restoreScroll = () => {
      const scroll = docScrollRef.current;
      if (scroll) scroll.scrollTop = scrollTop;
    };

    restoreScroll();
    window.requestAnimationFrame(() => {
      restoreScroll();
      window.requestAnimationFrame(restoreScroll);
    });
  }, []);

  const openCommentThread = useCallback(
    (
      threadId: string,
      options?: {
        scroll?: boolean;
        jumpToAnchor?: boolean;
      },
    ) => {
      const thread = threads.find((t) => t.id === threadId);
      // A thread whose card lives in another chapter — a span clicked at
      // its tail — has nothing to open on this one, so go to where it starts.
      const inOtherChapter =
        chapterReading &&
        !!blockSectionIds &&
        !!thread &&
        !anchorInChapter(thread.anchor, blockSectionIds, chapterIndexById, chapterIndex);
      const jumpToAnchor = (options?.jumpToAnchor ?? true) || inOtherChapter;
      const scroll = options?.scroll ?? !jumpToAnchor;
      // Opening a thread the section filter hides (from Activities,
      // History, a deep link) wins over the filter — lift it so the
      // thread card can actually appear.
      if (sectionFilterActive && !sectionVisibleThreads.some((t) => t.id === threadId)) {
        clearSectionFilter();
      }
      // Prefer the inline column when it's actually visible; otherwise
      // fall back to the right pane (and open it if it's collapsed).
      // Floating mode always shows the thread as a popover in the doc
      // pane, so the right pane stays untouched.
      //
      // Kept even though a *draft* never falls back here any more:
      // reading an existing thread is a different question. Column mode
      // has no popover for thread cards — only for the composer — so
      // dropping this would leave a highlight click with nowhere to
      // land whenever the column is hidden or collapsed.
      if (!floatingComments && !inlineCommentsVisible()) {
        if (fullView) {
          setInlineCommentsOpen(true);
        } else {
          openComments(true);
          setRightTab('comments');
        }
      }

      if (jumpToAnchor) {
        const blockId = thread?.anchor.block_id;
        if (thread && blockId) {
          scrollToAnchor(blockId, thread.anchor.quote, thread.id, 0, thread.anchor);
        }
      }

      setFocusedThread((prev) => ({ threadId, nonce: (prev?.nonce ?? 0) + 1, scroll }));
    },
    [
      floatingComments,
      fullView,
      inlineCommentsVisible,
      openComments,
      scrollToAnchor,
      threads,
      sectionFilterActive,
      sectionVisibleThreads,
      clearSectionFilter,
      chapterReading,
      blockSectionIds,
      chapterIndexById,
      chapterIndex,
    ],
  );

  const onRevertHistoryEdit = useCallback(
    async (entry: HistoryEntry) => {
      const identity = resolveIdentity();
      if (!identity) {
        reportFailure('Please set your display name first.');
        throw new Error('display-name-required');
      }
      try {
        const res = await apiRevertHistoryVersion(doc.uid, entry.oid, identity);
        const reopened = res.reopened_proposal_id
          ? [res.reopened_proposal_id, ...(res.reopened_answered_thread_ids ?? [])]
          : [];
        if (reopened.length > 0) void landAnsweredThreads(reopened).then(reconcileThreadsSoon);
        else reconcileThreadsSoon();
        void refreshDoc();
        setHistoryVersion((v) => v + 1);
        if (res.reopened_proposal_id) openCommentThread(res.reopened_proposal_id);
      } catch (err) {
        reportError('DocumentLayout.revertHistoryEdit', err, {
          oid: entry.oid,
          uid: doc.uid,
        });
        reportFailure(apiErrorMessage(err, 'Revert failed'));
        throw err;
      }
    },
    [
      doc.uid,
      resolveIdentity,
      openCommentThread,
      refreshDoc,
      reconcileThreadsSoon,
      landAnsweredThreads,
    ],
  );

  const updateSearchResults = useCallback((results: DocumentSearchResult[]) => {
    setSearchResults(results);
  }, []);

  const focusSearchResult = useCallback(
    (id: string) => {
      // Overlaid, the list the result was picked from covers the match.
      if (overlayPanes) closeOverlayPanes();
      else openComments(true);
      setRightTab('search');
      setActiveSearchTarget((prev) => ({ id, nonce: (prev?.nonce ?? 0) + 1 }));
    },
    [overlayPanes, closeOverlayPanes, openComments],
  );

  const navigateSearchResult = useCallback(
    (direction: -1 | 1) => {
      if (searchResults.length === 0) return;

      const currentIndex = activeSearchTarget
        ? searchResults.findIndex((result) => result.id === activeSearchTarget.id)
        : -1;
      const baseIndex = currentIndex >= 0 ? currentIndex : direction > 0 ? -1 : 0;
      const nextIndex = (baseIndex + direction + searchResults.length) % searchResults.length;
      const next = searchResults[nextIndex];
      if (!next) return;

      setActiveSearchTarget((prev) => ({ id: next.id, nonce: (prev?.nonce ?? 0) + 1 }));
    },
    [activeSearchTarget, searchResults],
  );

  const closeDocumentSearch = useCallback(() => {
    setDocSearchOpen(false);
    setDocSearchQuery('');
    setSearchResults([]);
    setActiveSearchTarget(null);
    setRightTab((prev) => (prev === 'search' ? 'comments' : prev));
  }, []);

  // Search is opened from the toolbar and lists its results in the right
  // pane; full view has neither.
  useEffect(() => {
    if (fullView) closeDocumentSearch();
  }, [fullView, closeDocumentSearch]);

  const toggleDocumentSearch = useCallback(() => {
    if (docSearchOpen) closeDocumentSearch();
    else setDocSearchOpen(true);
  }, [docSearchOpen, closeDocumentSearch]);

  const activeSearchIndex = activeSearchTarget
    ? searchResults.findIndex((result) => result.id === activeSearchTarget.id)
    : -1;
  const hasSearchResults = docSearchOpen && searchResults.length > 0;

  useEffect(() => {
    if (rightTab !== 'search') return;
    if (hasSearchResults) return;
    setRightTab('comments');
  }, [hasSearchResults, rightTab]);

  /**
   * How the document reads — layout, width, zoom, theme. A two-column grid
   * of label and control: read down the first column to find a setting,
   * across to change it. Labels are plain text rather than `<label>`
   * because most of these controls are composites with no single field to
   * point at; the theme select is the one that can be, and is.
   */
  const displayControls = (
    <div className="doc-view-grid">
      <Text size="1" color="gray">
        Layout
      </Text>
      <SegmentedControl.Root
        size="1"
        value={readingMode}
        onValueChange={(next) => {
          // Choosing "Pages" again re-measures, so a reader who has
          // since shrunk the text gets them back — and one who hasn't
          // gets the toast saying why, rather than a dead control.
          setTooWideForPages(false);
          setReadingMode(next === 'paged' || next === 'chapters' ? next : 'scroll');
        }}
        aria-label="Reading layout"
      >
        <SegmentedControl.Item value="scroll">Scroll</SegmentedControl.Item>
        <SegmentedControl.Item value="paged">Pages</SegmentedControl.Item>
        <SegmentedControl.Item value="chapters">Chapters</SegmentedControl.Item>
      </SegmentedControl.Root>

      {isHtml ? (
        <>
          <Text size="1" color="gray">
            Page width
          </Text>
          <DisplayStepper
            ariaLabel="Page width"
            min={HTML_WIDTH_MIN}
            max={HTML_WIDTH_FULL}
            step={HTML_WIDTH_STEP}
            defaultValue={HTML_WIDTH_FULL}
            value={htmlWidth || HTML_WIDTH_FULL}
            format={(v) => (v < HTML_WIDTH_FULL ? `${v}px` : 'Full')}
            onCommit={(next) => setHtmlWidth(next < HTML_WIDTH_FULL ? next : 0)}
            onReset={() => setHtmlWidth(0)}
          />
        </>
      ) : (
        <>
          <Text size="1" color="gray">
            Reading width
          </Text>
          <DisplayStepper
            ariaLabel="Reading width"
            min={40}
            max={120}
            step={4}
            defaultValue={DEFAULT_MAX_WIDTH}
            value={maxWidth}
            format={(v) => `${v}ch`}
            onCommit={(next) => {
              setMaxWidth(next);
              // A block width the text has caught up with reads as "Text", so
              // it must be off too, or narrowing the text again revives it.
              setBlockWidth((b) => (b > next ? b : 0));
            }}
          />

          <Text size="1" color="gray">
            Block width
          </Text>
          {/* Kept apart from the reading width rather than relative to it, so
              widening the text never drags the blocks along. Anything at or
              under the reading width reads as "Text" and is stored as off. */}
          <DisplayStepper
            ariaLabel="Block width"
            min={maxWidth}
            max={Math.max(maxWidth, BLOCK_WIDTH_MAX)}
            step={8}
            defaultValue={maxWidth}
            value={Math.max(blockWidth, maxWidth)}
            format={(v) => (v > maxWidth ? `${v}ch` : 'Text')}
            onCommit={(next) => setBlockWidth(next > maxWidth ? next : 0)}
            onReset={() => setBlockWidth(0)}
          />
        </>
      )}

      <Text size="1" color="gray">
        Text size
      </Text>
      <DisplayStepper
        ariaLabel="Text size"
        min={TEXT_ZOOM_MIN}
        max={TEXT_ZOOM_MAX}
        step={5}
        defaultValue={100}
        value={textZoom}
        format={(v) => `${v}%`}
        onCommit={setTextZoom}
      />

      <Text size="1" color="gray">
        Interface size
      </Text>
      <DisplayStepper
        ariaLabel="Interface size"
        min={UI_SCALE_MIN}
        max={UI_SCALE_MAX}
        step={5}
        defaultValue={uiScaleDefault}
        value={uiScale}
        format={(v) => `${v}%`}
        onCommit={(next) => {
          setUiScale(next);
          setUiScaleState(next);
        }}
        onReset={() => setUiScaleState(resetUiScale())}
      />

      {!isHtml && (
        <>
          <Text size="1" color="gray" as="label" htmlFor="doc-theme-select">
            Theme
          </Text>
          <ThemeSelect
            id="doc-theme-select"
            doc={doc}
            theme={theme}
            onThemeChange={setTheme}
            onDocSettingsChanged={onDocSettingsChanged}
          />

          <DocColorControls
            docUid={doc.uid}
            paperRef={docScrollRef}
            inkRef={docRef}
            theme={theme}
          />
          <AccentControl
            doc={doc}
            inkRef={docRef}
            theme={theme}
            onDocSettingsChanged={onDocSettingsChanged}
          />
        </>
      )}

      <Text size="1" color="gray">
        Full view
      </Text>
      <Button size="1" variant="soft" onClick={() => setFullView(true)}>
        <EnterFullScreenIcon />
        Document only
      </Button>
    </div>
  );

  /**
   * Hoisted because paged mode hangs it somewhere else in the tree: its
   * geometry is "host space", offsets from the positioning host, and in
   * paged mode the host must be the still scrollport rather than the
   * row, which slides sideways with the pages.
   */
  const floatingCommentsLayer = floatingComments ? (
    <FloatingCommentsLayer
      uid={doc.uid}
      threads={commentSurfaceThreads}
      docHtml={liveRendered.html}
      docElementRef={docRef}
      scrollContainerRef={docScrollRef}
      canComment={canComment}
      pendingAnchor={canComment ? pendingAnchor : null}
      focusedThread={focusedThread}
      onFocusReleased={setReleasedFocusNonce}
      displayName={effectiveDisplayName}
      mentionCandidates={mentionCandidates}
      onReply={onReply}
      onEdit={onEdit}
      onSetHidden={onSetCommentHidden}
      onDeleteNode={onDeleteNode}
      onDeleteThread={onDeleteThread}
      onResolveThread={onResolveThread}
      onRepairThread={onRepairThread}
      onResolveConflict={onResolveConflict}
      onReact={onReact}
      onCreateProposal={onCreateProposalForComment}
      onEditProposal={onEditProposal}
      onScrollToAnchor={scrollToAnchor}
    />
  ) : null;

  /**
   * Hoisted for the same reason as the layer above, and mounted in the
   * same two places: the composer is the one popover column mode also
   * puts over the document, so it has to follow paged mode's host too.
   */
  const pendingCommentPopover = (
    <PendingCommentPopover
      anchor={canComment && !composerInColumn ? pendingAnchor : null}
      docHtml={liveRendered.html}
      docElementRef={docRef}
      scrollContainerRef={docScrollRef}
      displayName={effectiveDisplayName}
      mentionCandidates={mentionCandidates}
      onCancel={() => setPendingDraft(null)}
      onCreate={onCreate}
    />
  );

  return (
    <BookmarkControlsProvider value={bookmarkControls}>
      <ThreadLocationProvider value={threadLocations}>
        <MentionRosterContext.Provider value={mentionRoster}>
          <div className={`doc-page${fullView ? ' doc-page-full' : ''}`}>
            {!fullView && (
              <AppBar
                docTitle={title}
                role={doc.role}
                docUid={doc.uid}
                passwordProtected={doc.password_protected}
                onLogout={() => window.location.reload()}
                format={doc.format}
              />
            )}

            {pending && (
              <span className="doc-pending" role="progressbar" aria-label="Loading document" />
            )}

            <div
              className={`doc-layout${overlayPanes ? ' doc-layout-overlay' : ''}${pending ? ' doc-layout--pending' : ''}${fullView ? ' doc-layout-full' : ''}`}
              style={gridStyle}
              onTransitionEnd={onPanesSettled}
              inert={pending}
            >
              {overlayPaneOpen && (
                <button
                  type="button"
                  className="pane-scrim"
                  aria-label="Close panel"
                  onClick={closeOverlayPanes}
                />
              )}
              <aside className={`pane pane-toc ${tocOpen ? 'open' : 'closed'}`}>
                <Flex align="center" gap="2" px="2" py="2" className="pane-header">
                  <Tooltip content={tocOpen ? 'Collapse' : 'Expand contents'}>
                    <IconButton variant="ghost" size="1" onClick={() => openToc(!tocOpen)}>
                      <ChevronLeftIcon className="pane-toggle-icon" />
                    </IconButton>
                  </Tooltip>
                  <Text size="1" color="gray" weight="medium" className="pane-header-label">
                    Contents
                  </Text>
                </Flex>
                {tocBody && (
                  /* Held at the open width so the headings don't re-wrap their
               way through the collapse; the pane clips what won't fit. */
                  <div className="pane-body" style={{ width: tocWidth }} inert={!tocOpen}>
                    {doc.folder && (
                      <FolderDocuments
                        folder={doc.folder}
                        currentUid={doc.uid}
                        currentTitle={title}
                        linkSearch={fullView ? withFullView('', true) : ''}
                        onAdd={
                          // The dialog it opens lives in the toolbar.
                          !fullView && (doc.role === 'admin' || doc.role === 'editor')
                            ? () => newDocumentRef.current?.open()
                            : undefined
                        }
                      />
                    )}
                    <Toc
                      nodes={liveRendered.toc}
                      activeId={activeHeadingId}
                      filterIds={sectionFilter}
                      // Focusing folds the other sections, and HTML pages have no folds.
                      onToggleFilter={isHtml ? undefined : toggleSectionFilter}
                      onClearFilter={clearSectionFilter}
                    />
                  </div>
                )}
                {fullView && (
                  <Flex align="center" gap="2" px="2" py="2" className="pane-footer">
                    <Tooltip content="Back to the normal view">
                      <IconButton
                        variant="ghost"
                        size="1"
                        aria-label="Exit full view"
                        onClick={() => setFullView(false)}
                      >
                        <ExitFullScreenIcon />
                      </IconButton>
                    </Tooltip>
                    <Text size="1" color="gray" weight="medium" className="pane-header-label">
                      Exit full view
                    </Text>
                  </Flex>
                )}
                {tocOpen && (
                  <ResizeHandle
                    side="left"
                    width={tocWidth}
                    onResize={setTocWidth}
                    onResizeEnd={persistTocWidth}
                  />
                )}
              </aside>

              <main className="pane pane-doc" ref={docPaneRef}>
                {/* Document-specific toolbar lives inside the doc pane so it sits
              only over the document column, not above the side panes. */}
                {!fullView && (
                  <DocumentToolbar
                    doc={doc}
                    rendered={liveRendered}
                    source={liveSource}
                    theme={theme}
                    reviewExportEnabled={inlineCommentsOpen || floatingComments}
                    onDocSettingsChanged={onDocSettingsChanged}
                    newDocumentRef={newDocumentRef}
                    viewControls={displayControls}
                    readAloud={{
                      docUid: doc.uid,
                      rootRef: docRef,
                      htmlKey: liveRendered.html,
                      frontmatter: liveRendered.frontmatter,
                      inlineCommentsOffset: inlineCommentsColumnWidth,
                      dock: readAloudDock,
                    }}
                    searchOpen={docSearchOpen}
                    onToggleSearch={toggleDocumentSearch}
                    uiScale={uiScale}
                    editHref={editHref}
                  />
                )}
                {docSearchOpen && (
                  <div
                    className="doc-search-popover"
                    style={
                      inlineCommentsColumnWidth > 0
                        ? ({
                            '--doc-search-inline-comments-offset': `${inlineCommentsColumnWidth}px`,
                          } as React.CSSProperties)
                        : undefined
                    }
                  >
                    <Flex align="center" gap="2" className="doc-search-toolbar">
                      <TextField.Root
                        ref={docSearchInputRef}
                        size="1"
                        type="search"
                        value={docSearchQuery}
                        onChange={(event) => setDocSearchQuery(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                          event.preventDefault();
                          navigateSearchResult(event.shiftKey ? -1 : 1);
                        }}
                        placeholder="Search this document"
                        className="doc-search-field"
                      >
                        <TextField.Slot>
                          <MagnifyingGlassIcon />
                        </TextField.Slot>
                      </TextField.Root>
                      <Tooltip
                        content={
                          docSearchCaseSensitive
                            ? 'Disable case sensitivity'
                            : 'Enable case sensitivity'
                        }
                      >
                        <IconButton
                          size="1"
                          variant="ghost"
                          color="gray"
                          className="doc-toolbar-toggle"
                          aria-label={
                            docSearchCaseSensitive
                              ? 'Disable case-sensitive search'
                              : 'Enable case-sensitive search'
                          }
                          aria-pressed={docSearchCaseSensitive}
                          onClick={() => {
                            setDocSearchCaseSensitive((prev) => !prev);
                            docSearchInputRef.current?.focus({ preventScroll: true });
                          }}
                        >
                          <LetterCaseToggleIcon />
                        </IconButton>
                      </Tooltip>
                      <Tooltip
                        content={
                          docSearchWholeWords
                            ? 'Disable whole-word matching'
                            : 'Match whole words only'
                        }
                      >
                        <IconButton
                          size="1"
                          variant="ghost"
                          color="gray"
                          className="doc-toolbar-toggle"
                          aria-label={
                            docSearchWholeWords
                              ? 'Disable whole-word search'
                              : 'Enable whole-word search'
                          }
                          aria-pressed={docSearchWholeWords}
                          onClick={() => {
                            setDocSearchWholeWords((prev) => !prev);
                            docSearchInputRef.current?.focus({ preventScroll: true });
                          }}
                        >
                          <WholeWordIcon />
                        </IconButton>
                      </Tooltip>
                      <Text size="1" color="gray" className="doc-search-count">
                        {searchResults.length === 0
                          ? '0 results'
                          : `${activeSearchIndex >= 0 ? activeSearchIndex + 1 : 1}/${searchResults.length}`}
                      </Text>
                      <IconButton
                        size="1"
                        variant="ghost"
                        color="gray"
                        aria-label="Previous search result"
                        onClick={() => navigateSearchResult(-1)}
                        disabled={searchResults.length === 0}
                      >
                        <ChevronLeftIcon />
                      </IconButton>
                      <IconButton
                        size="1"
                        variant="ghost"
                        color="gray"
                        aria-label="Next search result"
                        onClick={() => navigateSearchResult(1)}
                        disabled={searchResults.length === 0}
                      >
                        <ChevronRightIcon />
                      </IconButton>
                      <IconButton
                        size="1"
                        variant="ghost"
                        color="gray"
                        aria-label="Close document search"
                        onClick={closeDocumentSearch}
                      >
                        <Cross2Icon />
                      </IconButton>
                    </Flex>
                  </div>
                )}
                {floatingComments && hasAnyThread && (
                  <FloatingCommentsToolbar
                    threads={commentSurfaceThreads}
                    hideResolved={inlineCommentsHideResolved}
                    onToggleHideResolved={() => setInlineCommentsHideResolved((v) => !v)}
                    onSwitchToColumn={() => setCommentsDisplayMode('column')}
                    columnModeAvailable={columnModeAvailable && !paged}
                    docHtml={liveRendered.html}
                    docElementRef={docRef}
                    scrollContainerRef={docScrollRef}
                    currentThreadId={focusedThread?.threadId ?? null}
                    onOpenThread={openCommentThread}
                  />
                )}
                {/* The reading width is published here rather than on the row
              so the edge tap zones — siblings of the scrollport, not
              descendants — can size themselves to the gutter it leaves.
              Everything that read it inside the row still inherits it. */}
                <div
                  className="doc-viewport"
                  style={{ ['--md-max-width' as string]: readingWidth }}
                >
                  {/* `marginalia-theme` is applied here (not just inside the
              article) so the inline comments column inherits the
              document's themed background — otherwise it would sit on
              the surrounding pane-doc background and look like a
              different surface. */}
                  <div
                    className={`doc-scroll marginalia-theme${
                      paged ? ` ${pagedVertical ? PAGED_VERTICAL_CLASS : PAGED_CLASS}` : ''
                    }`}
                    ref={docScrollRef}
                    style={docColorOverride}
                  >
                    <div
                      className={`doc-row${!floatingComments && inlineCommentsOpen ? ' doc-row-with-inline' : ''}`}
                    >
                      <div
                        className={wideBlocks ? 'doc-body doc-body-wide' : 'doc-body'}
                        style={
                          wideBlocks
                            ? { ['--md-wide-width' as string]: `${blockWidth}ch` }
                            : undefined
                        }
                      >
                        <RenderedDoc
                          rendered={liveRendered}
                          elRef={docRef}
                          maxWidth={readingWidth}
                          colorStyle={docColorOverride}
                          textZoom={textZoom / 100}
                          highlights={commentHighlights}
                          bookmarks={bookmarkMarkers}
                          searchQuery={docSearchOpen ? deferredDocSearchQuery : ''}
                          searchOptions={docSearchOptions}
                          activeSearchResultId={activeSearchTarget?.id ?? null}
                          activeSearchVersion={activeSearchTarget?.nonce ?? 0}
                          onSearchResultsChange={updateSearchResults}
                          onHighlightClick={(threadId) =>
                            openCommentThread(threadId, { scroll: false, jumpToAnchor: false })
                          }
                          onMissingAssetUpload={canEdit ? onMissingAssetUpload : undefined}
                          docMetaKey={doc.uid}
                          docMetaLinks={docMetaLinks}
                          folderLinks={folderLinks}
                        />
                        {canComment && blockRangesReady && (
                          <SelectionToolbar
                            rootRef={docRef}
                            docFormat={doc.format}
                            blockRanges={blockRanges}
                            onAdd={startCommentDraft}
                            onPropose={(target) => setPendingDraft({ mode: 'proposal', target })}
                          />
                        )}
                        {canComment && blockRangesReady && (
                          <BlockActions
                            rootRef={docRef}
                            onComment={startCommentDraft}
                            onPropose={(target) => setPendingDraft({ mode: 'proposal', target })}
                            bookmarkOf={blockBookmark}
                            onToggleBookmark={(el) => void onToggleBlockBookmark(el)}
                            onEditChapter={(headingBlockId, headingCopy) =>
                              navigate(
                                `/d/${doc.uid}/edit${chapterEditQuery(headingBlockId, headingCopy)}`,
                              )
                            }
                            onEditDocMeta={(kind) => navigate(`/d/${doc.uid}/edit?meta=${kind}`)}
                          />
                        )}
                      </div>
                      {floatingComments ? (
                        paged ? null : (
                          floatingCommentsLayer
                        )
                      ) : (
                        <InlineCommentsLayer
                          uid={doc.uid}
                          threads={commentSurfaceThreads}
                          scopeKey={commentScopeKey}
                          docHtml={liveRendered.html}
                          docElementRef={docRef}
                          scrollContainerRef={docScrollRef}
                          blockRanges={blockRanges}
                          canComment={canComment}
                          open={inlineCommentsOpen}
                          onToggleOpen={() => setInlineCommentsOpen((v) => !v)}
                          stackingEnabled={inlineCommentsStacking}
                          onToggleStacking={() => setInlineCommentsStacking((v) => !v)}
                          hideResolved={inlineCommentsHideResolved}
                          onToggleHideResolved={() => setInlineCommentsHideResolved((v) => !v)}
                          onSwitchToFloating={() => setCommentsDisplayMode('floating')}
                          pendingAnchor={canComment && composerInColumn ? pendingAnchor : null}
                          focusedThread={focusedThread}
                          displayName={effectiveDisplayName}
                          mentionCandidates={mentionCandidates}
                          onCancelPending={() => setPendingDraft(null)}
                          onCreate={onCreate}
                          onReply={onReply}
                          onEdit={onEdit}
                          onSetHidden={onSetCommentHidden}
                          onDeleteNode={onDeleteNode}
                          onDeleteThread={onDeleteThread}
                          onResolveThread={onResolveThread}
                          onRepairThread={onRepairThread}
                          onResolveConflict={onResolveConflict}
                          onReact={onReact}
                          onCreateProposal={onCreateProposalForComment}
                          onEditProposal={onEditProposal}
                          onScrollToAnchor={scrollToAnchor}
                        />
                      )}
                      {paged ? null : pendingCommentPopover}
                    </div>
                  </div>
                  {paged && (
                    <>
                      <button
                        type="button"
                        className="doc-page-zone doc-page-zone-prev"
                        aria-label="Previous page"
                        disabled={pages.page <= 0}
                        onClick={() => pages.tap(-1)}
                      />
                      <button
                        type="button"
                        className="doc-page-zone doc-page-zone-next"
                        aria-label="Next page"
                        disabled={pages.page >= pages.pageCount - 1}
                        onClick={() => pages.tap(1)}
                      />
                      {floatingCommentsLayer}
                      {pendingCommentPopover}
                    </>
                  )}
                </div>
                {/* Where the read-aloud transport lives. Empty until it opens;
              the stylesheet decides whether it then floats over the top of
              the document or sits here, in flow, as a bar above the pager. */}
                <div className="read-aloud-dock" ref={setReadAloudDock} />
                {paged && (
                  <Flex className="doc-pager" align="center" gap="2">
                    <IconButton
                      variant="ghost"
                      size="1"
                      aria-label="Previous page"
                      disabled={pages.page <= 0}
                      onClick={() => pages.turn(-1)}
                    >
                      <ChevronLeftIcon />
                    </IconButton>
                    <PageJump
                      page={pages.page}
                      pageCount={pages.pageCount}
                      // Instant: a jump is rarely to the next page, and smooth
                      // scrolling a hundred pitches is a long blur of columns.
                      onGoTo={(index) => pages.goTo(index, 'auto')}
                    />
                    <IconButton
                      variant="ghost"
                      size="1"
                      aria-label="Next page"
                      disabled={pages.page >= pages.pageCount - 1}
                      onClick={() => pages.turn(1)}
                    >
                      <ChevronRightIcon />
                    </IconButton>
                  </Flex>
                )}
                {chapterReading && (
                  <ChapterPager chapters={chapters} index={chapterIndex} onGoTo={goToChapter} />
                )}
              </main>

              <aside className={`pane pane-right ${rightPaneOpen ? 'open' : 'closed'}`}>
                {rightPaneOpen && (
                  <ResizeHandle
                    side="right"
                    width={commentsWidth}
                    onResize={setCommentsWidth}
                    onResizeEnd={persistCommentsWidth}
                  />
                )}
                {/* Out of flow, so it can cross-fade with a body that is still
              on its way out. */}
                <Flex
                  align="center"
                  justify="center"
                  py="2"
                  className="pane-expand"
                  inert={commentsOpen}
                >
                  <Tooltip content="Expand comments / history">
                    <IconButton variant="ghost" size="1" onClick={() => openComments(true)}>
                      <ChevronLeftIcon />
                    </IconButton>
                  </Tooltip>
                </Flex>
                {commentsBody && (
                  <div className="pane-body" style={{ width: commentsWidth }} inert={!commentsOpen}>
                    <Tabs.Root
                      value={rightTab}
                      onValueChange={(v) => setRightTab(v as RightTab)}
                      className="right-tabs"
                    >
                      <Flex align="center" px="2" pt="2" className="pane-header">
                        <ScrollingTabList value={rightTab}>
                          <Tabs.Trigger value="activities">Activities</Tabs.Trigger>
                          <Tabs.Trigger value="comments">
                            <Flex align="center" gap="2">
                              Threads
                              {threadCount > 0 && (
                                <Badge size="1" variant="soft" color="gray" radius="full">
                                  {threadCount}
                                </Badge>
                              )}
                            </Flex>
                          </Tabs.Trigger>
                          {showBookmarksTab && (
                            <Tabs.Trigger value="bookmarks">
                              <Flex align="center" gap="2">
                                <BookmarkIcon aria-hidden />
                                Bookmarks
                                {bookmarkCount > 0 && (
                                  <Badge size="1" variant="soft" color="gray" radius="full">
                                    {bookmarkCount}
                                  </Badge>
                                )}
                              </Flex>
                            </Tabs.Trigger>
                          )}
                          <Tabs.Trigger value="history">History</Tabs.Trigger>
                          <Tabs.Trigger value="mcp">MCP</Tabs.Trigger>
                          {hasSearchResults && (
                            <Tabs.Trigger value="search">
                              <Flex align="center" gap="2">
                                Search Results
                                <Badge size="1" variant="soft" color="gray" radius="full">
                                  {searchResults.length}
                                </Badge>
                              </Flex>
                            </Tabs.Trigger>
                          )}
                        </ScrollingTabList>
                        <span className="spacer" />
                        <Tooltip content="Collapse">
                          <IconButton variant="ghost" size="1" onClick={() => openComments(false)}>
                            <ChevronRightIcon />
                          </IconButton>
                        </Tooltip>
                      </Flex>
                      <Tabs.Content value="activities" className="right-tab-panel">
                        <ActivityList
                          uid={doc.uid}
                          version={historyVersion}
                          threads={commentThreads}
                          onOpenThread={openCommentThread}
                          canRevert={canEdit}
                          onRevertEdit={onRevertHistoryEdit}
                        />
                      </Tabs.Content>
                      <Tabs.Content value="comments" className="right-tab-panel">
                        <InlineCommentsList
                          uid={doc.uid}
                          threads={sectionVisibleThreads}
                          loading={threadsLoading}
                          onVisibleCountChange={onThreadTabVisibleCountChange}
                          resolvedThreadCount={resolvedThreadCount}
                          sectionFilterCount={sectionFilter.size}
                          onClearSectionFilter={clearSectionFilter}
                          blockRanges={blockRanges}
                          canComment={canComment}
                          focusedThread={focusedThread}
                          handledFocusNonce={threadsListFocus}
                          displayName={effectiveDisplayName}
                          mentionCandidates={mentionCandidates}
                          onReply={onReply}
                          onEdit={onEdit}
                          onSetHidden={onSetCommentHidden}
                          onDeleteNode={onDeleteNode}
                          onDeleteThread={onDeleteThread}
                          onResolveThread={onResolveThread}
                          onRepairThread={onRepairThread}
                          onResolveConflict={onResolveConflict}
                          onReact={onReact}
                          onCreateProposal={onCreateProposalForComment}
                          onEditProposal={onEditProposal}
                          onScrollToAnchor={scrollToAnchor}
                          onNeedResolvedThreads={ensureArchive}
                        />
                      </Tabs.Content>
                      {showBookmarksTab && (
                        <Tabs.Content value="bookmarks" className="right-tab-panel">
                          <InlineCommentsList
                            uid={doc.uid}
                            variant="bookmarks"
                            threads={bookmarkedThreads}
                            loading={threadsLoading || archiveLoading}
                            onVisibleCountChange={ignoreVisibleCount}
                            bookmarkFilter={bookmarkFilter}
                            onBookmarkFilterChange={setBookmarkFilter}
                            resolvedThreadCount={resolvedThreadCount}
                            sectionFilterCount={sectionFilter.size}
                            onClearSectionFilter={clearSectionFilter}
                            blockRanges={blockRanges}
                            canComment={canComment}
                            focusedThread={focusedThread}
                            handledFocusNonce={bookmarksListFocus}
                            displayName={effectiveDisplayName}
                            mentionCandidates={mentionCandidates}
                            onReply={onReply}
                            onEdit={onEdit}
                            onSetHidden={onSetCommentHidden}
                            onDeleteNode={onDeleteNode}
                            onDeleteThread={onDeleteThread}
                            onResolveThread={onResolveThread}
                            onRepairThread={onRepairThread}
                            onResolveConflict={onResolveConflict}
                            onReact={onReact}
                            onCreateProposal={onCreateProposalForComment}
                            onEditProposal={onEditProposal}
                            onScrollToAnchor={scrollToAnchor}
                            onNeedResolvedThreads={ensureArchive}
                          />
                        </Tabs.Content>
                      )}
                      <Tabs.Content value="mcp" className="right-tab-panel">
                        <McpPanel uid={doc.uid} canManageInvites={doc.role === 'admin'} />
                      </Tabs.Content>
                      <Tabs.Content value="history" className="right-tab-panel">
                        <HistoryList
                          uid={doc.uid}
                          version={historyVersion}
                          canRestore={canEdit}
                          onRestoreAsNewDocument={onRestoreAsNewDocument}
                          onRevertEdit={onRevertHistoryEdit}
                          onOpenThread={openCommentThread}
                          {...(canEdit ? { onRestoreVersion: onRestoreHistoryVersion } : {})}
                        />
                      </Tabs.Content>
                      {hasSearchResults && (
                        <Tabs.Content value="search" className="right-tab-panel">
                          <DocumentSearchResultsPane
                            query={deferredDocSearchQuery}
                            results={searchResults}
                            activeResultId={activeSearchTarget?.id ?? null}
                            onSelectResult={focusSearchResult}
                          />
                        </Tabs.Content>
                      )}
                    </Tabs.Root>
                  </div>
                )}
              </aside>
            </div>

            {/*
        Proposal composer lives here (outside the right sidebar) so it
        stays mounted — and therefore openable — even when the user has
        the Threads/History pane collapsed. Radix Dialog portals the
        actual overlay to the body, so its DOM position here doesn't
        affect rendering.
      */}
            <ProposalComposer
              target={pendingProposalTarget}
              docUid={doc.uid}
              docSource={blockRangeSource}
              docFormat={doc.format}
              blockOccurrences={blockOccurrences}
              attachedAssets={doc.attached_assets}
              needsName={!displayName}
              onCancel={() => setPendingDraft(null)}
              onSubmit={onCreateProposal}
            />
            <ProposalEditComposer
              thread={editingProposal}
              docUid={doc.uid}
              docFormat={doc.format}
              attachedAssets={doc.attached_assets}
              needsName={!displayName}
              onCancel={() => setEditingProposal(null)}
              onSubmit={onUpdateProposal}
            />
          </div>
        </MentionRosterContext.Provider>
      </ThreadLocationProvider>
    </BookmarkControlsProvider>
  );
}

const ANCHOR_FLASH_MS = 1600;
const flashTimers = new WeakMap<HTMLElement, number>();

/** Restartable anchor flash — re-navigating to the same element (e.g.
 *  two threads sharing one mark) retriggers the animation instead of
 *  silently re-adding the class mid-run. */
function flashAnchor(el: HTMLElement): void {
  const prev = flashTimers.get(el);
  if (prev !== undefined) {
    window.clearTimeout(prev);
    el.classList.remove('anchor-flash');
    // Style flush so re-adding the class restarts the CSS animation.
    void el.offsetWidth;
  }
  el.classList.add('anchor-flash');
  flashTimers.set(
    el,
    window.setTimeout(() => {
      el.classList.remove('anchor-flash');
      flashTimers.delete(el);
    }, ANCHOR_FLASH_MS),
  );
}

const SETTLE_TICK_MS = 150;
/** Quiet time after the last scroll before noting where the reader is (ms). */
const READING_POSITION_SETTLE_MS = 250;
const SETTLE_IDLE_MS = 140;
const SETTLE_MAX_MS = 2600;
const SETTLE_TOLERANCE_PX = 2;
const SETTLE_USER_EVENTS = ['wheel', 'touchstart', 'mousedown'] as const;

/**
 * Bring `target` to the top of the container (minus `offset`) — or, in
 * paged mode, to the start of the page holding it — then keep verifying
 * until the position sticks. Late layout shifts — webfont and image
 * loads, mermaid renders — move the target mid-flight, and some
 * environments drop smooth scrolling entirely; each idle check
 * re-measures and corrects instantly until two consecutive checks agree,
 * the user takes over, or a newer navigation supersedes this one.
 *
 * Repagination makes that verification matter more, not less: a late
 * image load doesn't just shift the target down the page, it can move
 * it onto a different page entirely.
 */
function scrollToTargetAndSettle(
  scroll: HTMLElement,
  target: HTMLElement | Range,
  offset: number,
  isCurrent: () => boolean,
  behavior: ScrollBehavior = 'smooth',
): void {
  const element =
    target instanceof Range
      ? target.startContainer instanceof Element
        ? target.startContainer
        : target.startContainer.parentElement
      : target;
  if (!element) return;
  revealChapterOf(element);
  const vertical = scroll.classList.contains(PAGED_VERTICAL_CLASS);
  const paged = scroll.classList.contains(PAGED_CLASS) || vertical;
  /** Where the reader should end up, on whichever axis is in play. */
  const intended = (): number | null => {
    if (!element.isConnected) return null;
    if (paged) {
      const page = pageIndexOfClientRect(scroll, target.getBoundingClientRect());
      // `offset` centres a card in the scroll flow; a page has no such
      // freedom — the target's page starts where it starts.
      if (page === null) return null;
      // Not `clientHeight`: vertical pages are sized to a whole number
      // of lines and carry a fraction of a pixel, which `measurePages`
      // keeps and the rounded box does not.
      return page * measurePages(scroll).pitch;
    }
    const top =
      target.getBoundingClientRect().top -
      scroll.getBoundingClientRect().top +
      scroll.scrollTop -
      offset;
    return Math.max(0, Math.min(Math.round(top), scroll.scrollHeight - scroll.clientHeight));
  };
  // Vertical pages scroll down the block axis like the unpaged document,
  // so only horizontal paging moves along `scrollLeft`. Getting this
  // wrong doesn't just land in the wrong place — the settle loop reads a
  // position that never moves and corrects until it gives up.
  const alongX = paged && !vertical;
  const position = () => (alongX ? scroll.scrollLeft : scroll.scrollTop);
  const scrollTo = (value: number, behavior: ScrollBehavior) =>
    scroll.scrollTo(alongX ? { left: value, behavior } : { top: value, behavior });

  const first = intended();
  if (first === null) return;
  scrollTo(first, behavior);

  let lastScrollAt = performance.now();
  let stableChecks = 0;
  let corrections = 0;
  const onScroll = () => {
    lastScrollAt = performance.now();
  };
  const stop = () => {
    window.clearInterval(timer);
    window.clearTimeout(deadline);
    scroll.removeEventListener('scroll', onScroll);
    for (const ev of SETTLE_USER_EVENTS) scroll.removeEventListener(ev, stop);
  };
  const timer = window.setInterval(() => {
    if (!isCurrent()) return stop();
    if (performance.now() - lastScrollAt < SETTLE_IDLE_MS) return; // still gliding
    const want = intended();
    if (want === null) return stop();
    if (Math.abs(position() - want) <= SETTLE_TOLERANCE_PX) {
      if (++stableChecks >= 2) stop();
      return;
    }
    stableChecks = 0;
    if (++corrections > 4) return stop();
    scrollTo(want, 'auto');
  }, SETTLE_TICK_MS);
  const deadline = window.setTimeout(stop, SETTLE_MAX_MS);
  scroll.addEventListener('scroll', onScroll, { passive: true });
  for (const ev of SETTLE_USER_EVENTS) {
    scroll.addEventListener(ev, stop, { passive: true, once: true });
  }
}

/**
 * Run a DOM change that moves content above `anchor`, then scroll by
 * however far that moved it, so the reader sees the same text after.
 */
function keepInPlace(scroll: HTMLElement, anchor: Element | undefined, change: () => void): void {
  const before = anchor?.getBoundingClientRect().top;
  change();
  if (!anchor || before === undefined) return;
  scroll.scrollTop += anchor.getBoundingClientRect().top - before;
}

/**
 * A read the browser tore down, because the reader navigated away or the
 * view unmounted while it was in flight. Nothing failed that the reader
 * needs telling about — `isTransientError` likewise treats it as final
 * rather than something to retry.
 */
function isAbortError(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === 'AbortError';
}

/**
 * Notify for each pending mention these threads can describe, and return
 * the ids they could not. See `partitionPendingMentions` for why the
 * leftovers matter.
 */
function notifyPendingMentions(threads: Thread[], pendingMentionIds: string[]): string[] {
  const { deliverable, undelivered } = partitionPendingMentions(threads, pendingMentionIds);
  for (const node of deliverable) {
    notify('Mentioned in a comment', `${node.author.display_name}: ${node.body.slice(0, 120)}`);
  }
  return undelivered;
}

function flattenTocIds(nodes: readonly TocNode[]): string[] {
  const ids: string[] = [];

  const visit = (entries: readonly TocNode[]) => {
    for (const entry of entries) {
      ids.push(entry.id);
      visit(entry.children);
    }
  };

  visit(nodes);
  return ids;
}
