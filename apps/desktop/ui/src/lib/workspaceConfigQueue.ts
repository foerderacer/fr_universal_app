import type { WorkspaceOverview_Serialize } from "../bindings/tauri";

/**
 * App-level FIFO queue and latest-overview snapshot shared across views
 * (`App`, `SettingsView`, `DocsView`).
 *
 * Ensures that:
 * 1. Config mutations initiated in `SettingsView` still commit their persisted
 *    `WorkspaceOverview` to `App` even if the user navigates to another module
 *    while the save is in flight and `SettingsView` unmounts.
 * 2. Follow-up edits in `DocsView` or `SettingsView` (e.g. adding/removing a
 *    notebook) run strictly after any in-flight save and read the latest
 *    committed `docsNotebooks` list rather than a stale React prop closure.
 */
let mutationTail: Promise<void> = Promise.resolve();
let latestOverview: WorkspaceOverview_Serialize | null = null;

export function syncLatestWorkspaceOverview(
  overview: WorkspaceOverview_Serialize | null,
): void {
  latestOverview = overview;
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
  latestOverview = updated;
  onOverviewUpdated(updated);
}

export function resetWorkspaceConfigQueueForTests(): void {
  mutationTail = Promise.resolve();
  latestOverview = null;
}
