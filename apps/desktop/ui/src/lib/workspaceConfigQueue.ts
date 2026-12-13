import type { WorkspaceOverview_Serialize } from "../bindings/tauri";

/**
 * App-level FIFO queue and latest-overview snapshot shared across views
 * (`App`, `SettingsView`, `DocsView`).
 *
 * Design invariant: passive React `useEffect` hooks MUST NEVER overwrite
 * `latestOverview` — only synchronous state commits (initial seed when unset or
 * monotonic commits from completed commands) advance it so a delayed effect from
 * an earlier render can never roll back a newer saved snapshot.
 */
let mutationTail: Promise<void> = Promise.resolve();
let latestOverview: WorkspaceOverview_Serialize | null = null;
let commitGeneration = 0;

export function seedWorkspaceOverviewIfUnset(
  overview: WorkspaceOverview_Serialize | null,
): void {
  if (latestOverview === null && overview !== null) {
    latestOverview = overview;
  }
}

export function getLatestWorkspaceOverview(): WorkspaceOverview_Serialize | null {
  return latestOverview;
}

export function enqueueWorkspaceConfigMutation<T>(
  op: () => Promise<T>,
): Promise<T> {
  const run = mutationTail.then(op, op);
  mutationTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function commitWorkspaceOverview(
  updated: WorkspaceOverview_Serialize,
  onOverviewUpdated: (overview: WorkspaceOverview_Serialize) => void,
): void {
  commitGeneration += 1;
  latestOverview = updated;
  onOverviewUpdated(updated);
}

/**
 * Patches ONLY specific fields on `latestOverview` imperatively (outside React state updaters)
 * so concurrent non-config updates (account info, login connection) can never roll back newer
 * queued config saves.
 */
export function patchLatestWorkspaceOverview(
  patcher: (
    current: WorkspaceOverview_Serialize,
  ) => WorkspaceOverview_Serialize,
): void {
  if (latestOverview !== null) {
    latestOverview = patcher(latestOverview);
  }
}

/**
 * Applies a fresh `WorkspaceOverview` loaded from a non-queued lifecycle flow
 * (initial boot, Nextcloud login/logout) only if no newer config mutation has
 * already committed since `baseGeneration`.
 */
export function getWorkspaceOverviewGeneration(): number {
  return commitGeneration;
}

export function resetWorkspaceConfigQueueForTests(): void {
  mutationTail = Promise.resolve();
  latestOverview = null;
  commitGeneration = 0;
}
