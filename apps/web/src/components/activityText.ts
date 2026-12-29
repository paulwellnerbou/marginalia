import { describeEntry, historyActorLabel } from '../lib/history-format.js';
import type { Activity } from './ActivityList.js';

/** Who an activity row names. */
export function activityActorName(activity: Activity): string {
  switch (activity.kind) {
    case 'history':
      return historyActorLabel(activity.entry.actor.display_name, activity.entry.actor.client_id);
    case 'thread':
      return activity.thread.comments[0].author.display_name;
    case 'reply':
      return activity.comment.author.display_name;
    case 'edit':
      return activity.edit.by_name || 'Unknown';
    case 'resolution':
      return activity.resolution.by_name || 'Unknown';
  }
}

/** What an activity row says that person did. */
export function activityDescription(activity: Activity): string {
  if (activity.kind === 'history') return describeEntry(activity.entry);

  const { thread } = activity;
  const noun = thread.proposal !== null ? 'proposal' : 'thread';
  const threadAuthorName = thread.comments[0].author.display_name || 'someone';
  switch (activity.kind) {
    case 'thread':
      return thread.proposal !== null ? 'Proposed a change' : 'Started a thread';
    case 'reply':
      return `Replied to ${noun} by ${threadAuthorName}`;
    case 'edit':
      return activity.comment.id === thread.id
        ? `Edited ${noun}`
        : `Edited reply to ${noun} by ${threadAuthorName}`;
    case 'resolution':
      if (activity.resolution.kind === 'accept') return 'Accepted proposal';
      if (activity.resolution.kind === 'reject') return 'Rejected proposal';
      return 'Resolved thread';
  }
}
