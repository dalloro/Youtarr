import { useDebouncedCallback } from './useDebouncedCallback';
import { useSocketEvents } from './useSocketEvents';

const REFRESH_DEBOUNCE_MS = 1000;
const REORGANIZE_PROGRESS_TYPE = 'tvReorganizeProgress';
// A reorganize broadcasts its progress; these statuses mean it ended.
const REORGANIZE_RUNNING_STATUSES = new Set(['starting', 'running']);
const LISTING_MESSAGE_TYPES = [
  'videosUpdated',
  'downloadComplete',
  'jobsUpdated',
  REORGANIZE_PROGRESS_TYPE,
];

interface ReorganizePayload {
  status?: string;
}

function isReorganizeEnd(payload: unknown): boolean {
  const status = (payload as ReorganizePayload | null | undefined)?.status ?? 'running';
  return !REORGANIZE_RUNNING_STATUSES.has(status);
}

/**
 * Calls onRefresh (debounced) when a download job is enqueued or starts
 * (jobsUpdated), a download batch persists a video (videosUpdated), a job
 * finishes (downloadComplete), a reorganize ends (files and episodes moved, or
 * the change was undone), or the connection comes back, so listing pages can
 * refetch without a manual reload.
 */
export function useDownloadListingsRefresh(onRefresh: () => void): void {
  const scheduleRefresh = useDebouncedCallback(onRefresh, REFRESH_DEBOUNCE_MS);
  useSocketEvents(
    LISTING_MESSAGE_TYPES,
    (payload, type) => {
      if (type === REORGANIZE_PROGRESS_TYPE && !isReorganizeEnd(payload)) {
        return;
      }
      scheduleRefresh();
    },
    scheduleRefresh
  );
}
