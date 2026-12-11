import { api, ApiError } from './api';
import { useAuthStore } from '../stores/auth';

/**
 * Query added to the requests a screen repeats on a timer, so the access audit
 * log can tell them apart from requests made by the user.
 */
export const AUTO_REFRESH_QUERY = { refresh: 'auto' } as const;

export type StudentSearchScreen =
  | 'STUDENT_MANAGEMENT'
  | 'DATA_VERIFICATION'
  | 'MY_ASSIGNMENTS'
  | 'CLASS_VIEW'
  | 'CLASS_STUDENTS'
  | 'CLASS_SUMMARY';

/** Student table whose searches are reported. `classId` is set when it shows one class. */
export interface StudentSearchContext {
  screen: StudentSearchScreen;
  classId?: number;
}

/**
 * Access to student data that the API cannot see. A search only carries the
 * number of matching rows and of loaded rows, never the search text.
 */
export type AccessEvent =
  | { action: 'ACCESS_RECORDING_PLAY' | 'ACCESS_RECORDING_DOWNLOAD'; recordingId: number }
  | ({
      action: 'ACCESS_STUDENT_SEARCH';
      recordCount: number;
      loadedCount: number;
    } & StudentSearchContext)
  | { action: 'EXPORT_CLASS_SUMMARY_CSV'; classId: number; recordCount: number }
  | { action: 'EXPORT_CLASS_SUMMARY_PRINT'; classId: number };

type AccessEventReport = AccessEvent & { eventId: string; occurredAt: string };

interface PendingReport {
  /** User who performed the action. The report is only sent while this user is signed in. */
  userId: number;
  report: AccessEventReport;
}

const ENDPOINT = '/audit/access-events';
const STORAGE_KEY = 'opi.accessAudit.pending';

// Retry delays; the last one repeats until the report is accepted
const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

// Statuses a retry cannot fix: the report is dropped
const REJECTED_STATUSES = [400, 403, 404, 409];

let pending: PendingReport[] = loadPending();
let isSending = false;
// Retries scheduled since the last delivered report
let retryCount = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

if (pending.length > 0) {
  scheduleRetry();
}

/**
 * Report an access to the audit log without blocking the action that caused it.
 * A report that cannot be sent stays pending for the browser tab and is retried
 * with the same event id until the API accepts or rejects it.
 */
export function reportAccess(event: AccessEvent): void {
  try {
    const userId = useAuthStore().user?.id;
    if (!userId) {
      return;
    }

    pending.push({
      userId,
      report: { ...event, eventId: createEventId(), occurredAt: new Date().toISOString() },
    });
    savePending();
    void sendPending();
  } catch {
    // Reporting must never break the user action
  }
}

/**
 * Version 4 UUID for a report. `crypto.randomUUID` is missing in older browsers
 * and on pages served without HTTPS; `crypto.getRandomValues` is not.
 */
function createEventId(): string {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }

  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

async function sendPending(): Promise<void> {
  if (isSending) {
    return;
  }

  isSending = true;
  clearTimeout(retryTimer);

  try {
    for (let next = nextReport(); next; next = nextReport()) {
      const isDelivered = await deliver(next.report);
      const others = pending.filter((item) => item !== next);

      // Move a failed report to the back so it does not block the others
      pending = isDelivered ? others : [...others, next];
      savePending();
      if (!isDelivered) {
        break;
      }

      retryCount = 0;
    }
  } finally {
    isSending = false;
  }

  if (pending.length > 0) {
    scheduleRetry();
  }
}

/** Next pending report of the signed-in user. Reports queued by another user wait for that user. */
function nextReport(): PendingReport | undefined {
  const userId = useAuthStore().user?.id;

  return pending.find((item) => item.userId === userId);
}

/** Returns false when the report has to be retried later. */
async function deliver(report: AccessEventReport): Promise<boolean> {
  try {
    await api.post(ENDPOINT, report);
    return true;
  } catch (error) {
    return error instanceof ApiError && REJECTED_STATUSES.includes(error.statusCode);
  }
}

function scheduleRetry(): void {
  const delay = RETRY_DELAYS_MS[Math.min(retryCount, RETRY_DELAYS_MS.length - 1)];

  retryCount += 1;
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => void sendPending(), delay);
}

function loadPending(): PendingReport[] {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? '[]');

    return Array.isArray(stored) ? stored.filter(isPendingReport) : [];
  } catch {
    return [];
  }
}

function isPendingReport(item: unknown): item is PendingReport {
  const candidate = item as Partial<PendingReport> | null;

  return typeof candidate?.userId === 'number' && typeof candidate.report?.eventId === 'string';
}

/** Persist the pending reports so they survive a tab reload. Without storage they stay in memory. */
function savePending(): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(pending));
  } catch {
    // Storage unavailable or full: keep the reports in memory
  }
}
