/**
 * What a FLIP pass animates, worked out from where each keyed element was
 * before a render and where it is after. Pure, so the rules are tested
 * without a browser; `FlipGroup` measures and plays it.
 */

export interface FlipBox {
  /** Distinguishes a remounted element from the one that held the key before. */
  elementId: number;
  /** The nearest keyed ancestor: a box inside one moves with it. */
  parent: string | null;
  left: number;
  top: number;
  width: number;
  height: number;
}

export type FlipBoxes = ReadonlyMap<string, FlipBox>;

export interface FlipMove {
  key: string;
  dx: number;
  dy: number;
  /** A new element in the old one's place, which fades in as it slides. */
  remounted: boolean;
}

export interface FlipPlan {
  moves: FlipMove[];
  /** Arrived, outermost only: what is inside an arrival arrives with it. */
  enters: string[];
  /** Left or remounted, outermost only, to fade out where they were. */
  exits: string[];
}

export function planFlip(before: FlipBoxes, after: FlipBoxes, viewportHeight: number): FlipPlan {
  const plan: FlipPlan = { moves: [], enters: [], exits: [] };
  const onScreen = (box: FlipBox) => box.top < viewportHeight && box.top + box.height > 0;
  const isRemounted = (key: string | null): boolean => {
    const was = key === null ? undefined : before.get(key);
    const now = key === null ? undefined : after.get(key);
    return !!was && !!now && was.elementId !== now.elementId;
  };

  for (const [key, now] of after) {
    const was = before.get(key);
    if (!was) {
      if (now.parent !== null && !before.has(now.parent)) continue;
      if (onScreen(now)) plan.enters.push(key);
      continue;
    }
    const remounted = was.elementId !== now.elementId;
    // A remounted parent's ghost already shows the old child.
    if (remounted && onScreen(was) && !isRemounted(was.parent)) plan.exits.push(key);
    if (!onScreen(was) && !onScreen(now)) continue;
    // Inside a parent that is still there, only the move within it counts;
    // the parent's own slide carries the rest.
    const wasParent = was.parent === now.parent && now.parent ? before.get(now.parent) : undefined;
    const nowParent = wasParent && now.parent ? after.get(now.parent) : undefined;
    const dx = was.left - now.left - (wasParent && nowParent ? wasParent.left - nowParent.left : 0);
    const dy = was.top - now.top - (wasParent && nowParent ? wasParent.top - nowParent.top : 0);
    if (!remounted && Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
    plan.moves.push({ key, dx, dy, remounted });
  }

  for (const [key, was] of before) {
    if (after.has(key)) continue;
    if (was.parent !== null && !after.has(was.parent)) continue;
    if (onScreen(was)) plan.exits.push(key);
  }
  return plan;
}
