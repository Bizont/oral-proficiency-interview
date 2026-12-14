/**
 * Actions stored in the access audit log: reads, searches, exports and denied
 * requests. Data changes stay in the existing audit logs.
 */
export const ACCESS_AUDIT_ACTIONS = [
  'ACCESS_STUDENT_VIEW',
  'ACCESS_ASSESSMENT_VIEW',
  'ACCESS_STUDENT_LIST',
  'ACCESS_DENIED',
  'ACCESS_RECORDING_FILE_SERVED',
  'ACCESS_RECORDING_PLAY',
  'ACCESS_RECORDING_DOWNLOAD',
  'ACCESS_STUDENT_SEARCH',
  'EXPORT_RESULTS',
  'EXPORT_PROGRESS',
  'EXPORT_CLASS_SUMMARY_CSV',
  'EXPORT_CLASS_SUMMARY_PRINT',
  'EXPORT_AUDIT_LOG',
] as const;

export type AccessAuditAction = (typeof ACCESS_AUDIT_ACTIONS)[number];

// Actions reported by the web client, because the API cannot see them
export const BROWSER_ACCESS_AUDIT_ACTIONS = [
  'ACCESS_RECORDING_PLAY',
  'ACCESS_RECORDING_DOWNLOAD',
  'ACCESS_STUDENT_SEARCH',
  'EXPORT_CLASS_SUMMARY_CSV',
  'EXPORT_CLASS_SUMMARY_PRINT',
] as const satisfies readonly AccessAuditAction[];

export type BrowserAccessAuditAction = (typeof BROWSER_ACCESS_AUDIT_ACTIONS)[number];

// Web client screens with a student search, stored as the context of the search
export const STUDENT_SEARCH_SCREENS = [
  'STUDENT_MANAGEMENT',
  'DATA_VERIFICATION',
  'MY_ASSIGNMENTS',
  'CLASS_VIEW',
  'CLASS_STUDENTS',
  'CLASS_SUMMARY',
] as const;

export type StudentSearchScreen = (typeof STUDENT_SEARCH_SCREENS)[number];

/**
 * Kind of caller behind an entry. CLIENT is a machine-to-machine token, EXTERNAL
 * an authenticated subject with no application user, UNKNOWN a request with no
 * identity at all.
 */
export type AccessAuditActorType = 'USER' | 'CLIENT' | 'EXTERNAL' | 'UNKNOWN';

// Subset of request.user that identifies the caller
export interface AccessAuditPrincipal {
  id?: number;
  externalAuthId?: string;
  gty?: string;
}

// Largest id an INT column can hold
export const MAX_ID = 2147483647;

/** Small JSON metadata stored with an entry. Never free text typed by a user. */
export type AccessAuditDetails = Record<string, string | number | boolean>;

interface AccessAuditEntryBase {
  action: AccessAuditAction;
  principal: AccessAuditPrincipal;
  /** Route template or screen key, e.g. `GET /admin/students`. Never the requested URL. */
  context: string;
  studentId?: number;
  assessmentId?: number;
  classId?: number;
  recordingId?: number;
  /** Cycle of the accessed data. Entries without a cycle are not deleted by the cycle purge. */
  cycleId?: number;
  recordCount?: number;
  details?: AccessAuditDetails;
}

/** Entry written by the API while serving a request. */
export interface ServerAccessAuditEntry extends AccessAuditEntryBase {
  origin?: 'SERVER';
}

/** Entry reported by the web client. The event id makes retries idempotent. */
export interface BrowserAccessAuditEntry extends AccessAuditEntryBase {
  origin: 'BROWSER';
  eventId: string;
  /** Client time, stored separately from the server time. */
  clientOccurredAt?: Date;
}

export type AccessAuditEntry = ServerAccessAuditEntry | BrowserAccessAuditEntry;

export interface StudentListAccess {
  recordCount: number;
  /** Set for the list of a single class. */
  classId?: number;
  /** Cycle of the listed students, if the caller already knows it. */
  cycleId?: number;
  /** Student or assessment to get the cycle from when cycleId is not known. */
  cycleSource?: { studentId: number } | { assessmentId: number };
  /** Id filters applied to the list. Missing, non-numeric and zero values are dropped. */
  filters?: Record<string, number | undefined>;
  /** True when the client marked the request as an automatic refresh. */
  automatic?: boolean;
}

export interface ReportExport {
  action: 'EXPORT_RESULTS' | 'EXPORT_PROGRESS';
  format: 'JSON' | 'CSV';
  cycleId: number;
  recordCount: number;
  filters?: Record<string, number | undefined>;
}

// source=ACCESS: the access audit entries alone
export const ACCESS_AUDIT_SOURCE = 'ACCESS';

// source=ALL: the assessment changes and the access audit entries together
export const COMBINED_AUDIT_SOURCE = 'ALL';

export const AUDIT_LOG_SOURCES = [ACCESS_AUDIT_SOURCE, COMBINED_AUDIT_SOURCE] as const;

export type AuditLogSource = (typeof AUDIT_LOG_SOURCES)[number];

/** Filters and paging of GET /audit/logs, parsed from the query string. */
export interface AuditLogQuery {
  assessmentId?: number;
  studentId?: number;
  action?: string;
  changedBy?: number;
  dateFrom?: Date;
  dateTo?: Date;
  page?: number;
  limit?: number;
}

/** Summary of an audit log read, stored as its own audit entry. */
export interface AuditLogRead {
  recordCount: number;
  /** Entries matching the filters, across all pages. */
  total?: number;
  /** Undefined when the request had no source (assessment changes only). */
  source?: AuditLogSource;
  query?: AuditLogQuery;
}

/** Access audit entry as returned by GET /audit/logs?source=ACCESS. */
export interface AccessAuditLogItem {
  id: number;
  eventId: string;
  action: string;
  origin: string;
  recordedAt: Date;
  clientOccurredAt: Date | null;
  actorType: string;
  actorUserId: number | null;
  actorSubject: string | null;
  /** Null when there is no matching application user. */
  user: { id: number; firstName: string; lastName: string; email: string } | null;
  context: string;
  studentId: number | null;
  studentNumber: string | null;
  assessmentId: number | null;
  classId: number | null;
  recordingId: number | null;
  cycleId: number | null;
  recordCount: number | null;
  details: AccessAuditDetails | null;
}

export interface AccessAuditLogPage {
  data: AccessAuditLogItem[];
  meta: { total: number; page: number; limit: number; totalPages: number };
}

/**
 * Entry of the combined listing (source=ALL). Assessment changes and access audit
 * entries share one shape; fields that do not apply are null. The id is only
 * unique within its source.
 */
export interface CombinedAuditLogItem extends Omit<AccessAuditLogItem, 'eventId' | 'context'> {
  source: 'ASSESSMENT' | 'ACCESS';
  eventId: string | null;
  context: string | null;
  /** Only set for assessment changes. */
  fieldName: string | null;
  oldValue: string | null;
  newValue: string | null;
}

/**
 * Page of source=ALL. Its entries are read in batches while the response is
 * written, so the page is never held in memory.
 */
export interface CombinedAuditLogListing {
  meta: { total: number; page: number; limit: number; totalPages: number };
  /** Entries the page holds. */
  recordCount: number;
  batches: AsyncIterable<CombinedAuditLogItem[]>;
}
