/**
 * Actions stored in the access audit log. They describe reads, searches,
 * exports and denied attempts; data changes stay in the existing audit logs.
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

/** Actions the API cannot observe. The web client reports them. */
export const BROWSER_ACCESS_AUDIT_ACTIONS = [
  'ACCESS_RECORDING_PLAY',
  'ACCESS_RECORDING_DOWNLOAD',
  'ACCESS_STUDENT_SEARCH',
  'EXPORT_CLASS_SUMMARY_CSV',
  'EXPORT_CLASS_SUMMARY_PRINT',
] as const satisfies readonly AccessAuditAction[];

export type BrowserAccessAuditAction = (typeof BROWSER_ACCESS_AUDIT_ACTIONS)[number];

/** Screens of the web client whose table searches students. Stored as the context of a search. */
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
 * Kind of caller behind an entry. CLIENT is a machine-to-machine token,
 * EXTERNAL an authenticated subject that has no application user, and
 * UNKNOWN a request that carried no identity at all.
 */
export type AccessAuditActorType = 'USER' | 'CLIENT' | 'EXTERNAL' | 'UNKNOWN';

/** Fields of the request principal that identify the caller. */
export interface AccessAuditPrincipal {
  id?: number;
  externalAuthId?: string;
  gty?: string;
}

/** Short metadata stored as JSON with an entry. Never free text typed by a user. */
export type AccessAuditDetails = Record<string, string | number | boolean>;

interface AccessAuditEntryBase {
  action: AccessAuditAction;
  principal: AccessAuditPrincipal;
  /** Route template or screen key, e.g. `GET /admin/students`. Never a URL with its query string. */
  context: string;
  studentId?: number;
  assessmentId?: number;
  classId?: number;
  recordingId?: number;
  /** Cycle the accessed data belongs to. Entries without it are not removed by the cycle purge. */
  cycleId?: number;
  /** Rows returned or matched. */
  recordCount?: number;
  details?: AccessAuditDetails;
}

/** Access observed by the API while serving a request. */
export interface ServerAccessAuditEntry extends AccessAuditEntryBase {
  origin?: 'SERVER';
}

/** Access reported by the web client. The event id makes a repeated report idempotent. */
export interface BrowserAccessAuditEntry extends AccessAuditEntryBase {
  origin: 'BROWSER';
  eventId: string;
  /** Time reported by the web client, kept apart from the server time. */
  clientOccurredAt?: Date;
}

export type AccessAuditEntry = ServerAccessAuditEntry | BrowserAccessAuditEntry;

/** A list of students delivered to a caller. */
export interface StudentListAccess {
  /** Student rows delivered. */
  recordCount: number;
  /** Class the list belongs to, when it is the list of one class. */
  classId?: number;
  /** Cycle of the listed students, when the caller already has it. */
  cycleId?: number;
  /** A delivered student or assessment that identifies the cycle when the caller does not have it. */
  cycleSource?: { studentId: number } | { assessmentId: number };
  /** Identifier filters applied to the list. Missing, non-numeric and zero values are left out. */
  filters?: Record<string, number | undefined>;
  /** Retrieval flagged by the client as an automatic refresh. */
  automatic?: boolean;
}

/** A report delivered by one of the export routes. */
export interface ReportExport {
  action: 'EXPORT_RESULTS' | 'EXPORT_PROGRESS';
  format: 'JSON' | 'CSV';
  cycleId: number;
  /** Rows delivered. */
  recordCount: number;
  /** Identifier filters applied to the report. Missing, non-numeric and zero values are left out. */
  filters?: Record<string, number | undefined>;
}

/** Value of the `source` query parameter that selects the access audit entries. */
export const ACCESS_AUDIT_SOURCE = 'ACCESS';

/** Filters and paging of an audit log listing, as parsed from the query string. */
export interface AuditLogQuery {
  assessmentId?: number;
  action?: string;
  changedBy?: number;
  dateFrom?: Date;
  dateTo?: Date;
  page?: number;
  limit?: number;
}

/** Audit log entries delivered by one of the audit routes. */
export interface AuditLogRead {
  /** Entries delivered. */
  recordCount: number;
  /** Entries that match the filters, over every page. */
  total?: number;
  /** Set when the access audit entries were read instead of the assessment changes. */
  source?: typeof ACCESS_AUDIT_SOURCE;
  query?: AuditLogQuery;
}

/** An access audit entry as delivered by the audit log listing. */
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
  /** Application user behind the entry, when there is one. */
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
