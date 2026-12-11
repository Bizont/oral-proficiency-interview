import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessEvent } from '../../utils/accessAudit';

const STORAGE_KEY = 'opi.accessAudit.pending';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const NOW = new Date('2026-03-04T05:06:07.890Z');

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<FakeResponse>>();
globalThis.fetch = fetchMock as unknown as typeof fetch;

interface AuthStoreMock {
  token: string | null;
  user: { id: number } | null;
}

interface FakeResponse {
  ok: boolean;
  status: number;
  headers: { get: (name: string) => string | null };
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}

interface SentRequest {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

const authStore: AuthStoreMock = { token: null, user: null };

const playEvent: AccessEvent = { action: 'ACCESS_RECORDING_PLAY', recordingId: 11 };
const downloadEvent: AccessEvent = { action: 'ACCESS_RECORDING_DOWNLOAD', recordingId: 12 };
const searchEvent: AccessEvent = {
  action: 'ACCESS_STUDENT_SEARCH',
  screen: 'CLASS_VIEW',
  classId: 21,
  recordCount: 3,
  loadedCount: 40,
};
const csvEvent: AccessEvent = { action: 'EXPORT_CLASS_SUMMARY_CSV', classId: 22, recordCount: 18 };
const printEvent: AccessEvent = { action: 'EXPORT_CLASS_SUMMARY_PRINT', classId: 23 };

function response(status: number): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => ({}),
    text: async () => (status === 204 ? '' : `{"statusCode":${status}}`),
  };
}

function signIn(userId: number | null): void {
  authStore.user = userId === null ? null : { id: userId };
}

async function loadModule() {
  vi.resetModules();

  vi.doMock('../../auth/mode', () => ({
    isAuth0Mode: false,
    isMockAuthMode: true,
  }));
  vi.doMock('../../stores/auth', () => ({
    useAuthStore: () => authStore,
  }));
  vi.doMock('../../auth/auth0', () => ({
    getAuth0AccessToken: vi.fn().mockResolvedValue(null),
  }));

  return import('../../utils/accessAudit');
}

/** Lets pending promise chains run without moving the fake clock. */
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

function sentRequests(): SentRequest[] {
  return fetchMock.mock.calls.map(([url, init]) => ({
    url,
    method: init?.method,
    headers: init?.headers as Record<string, string>,
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
  }));
}

function lastRequest(): SentRequest {
  const requests = sentRequests();
  return requests[requests.length - 1];
}

function storedItems(): unknown[] {
  return JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? '[]') as unknown[];
}

function respondWith(...statuses: number[]): void {
  statuses.forEach((status) => fetchMock.mockResolvedValueOnce(response(status)));
}

describe('reportAccess', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    fetchMock.mockReset();
    sessionStorage.clear();
    signIn(7);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([playEvent, downloadEvent, searchEvent, csvEvent, printEvent])(
    'sends $action as one POST with the event fields plus eventId and occurredAt',
    async (event) => {
      const { reportAccess } = await loadModule();
      fetchMock.mockResolvedValue(response(204));

      reportAccess(event);
      await flush();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const request = lastRequest();
      expect(request.url).toMatch(/\/audit\/access-events$/);
      expect(request.method).toBe('POST');
      expect(request.headers['Content-Type']).toBe('application/json');
      expect(Object.keys(request.body).sort()).toEqual(
        [...Object.keys(event), 'eventId', 'occurredAt'].sort(),
      );
      expect(request.body).toEqual({
        ...event,
        eventId: request.body.eventId,
        occurredAt: NOW.toISOString(),
      });
      expect(request.body.eventId).toMatch(UUID_PATTERN);
    },
  );

  it('gives each report its own eventId', async () => {
    const { reportAccess } = await loadModule();
    fetchMock.mockResolvedValue(response(204));

    reportAccess(playEvent);
    reportAccess(playEvent);
    await flush();

    const [first, second] = sentRequests();
    expect(first.body.eventId).not.toBe(second.body.eventId);
  });

  it('returns synchronously while the request is still pending', async () => {
    const { reportAccess } = await loadModule();
    fetchMock.mockReturnValue(new Promise<FakeResponse>(() => undefined));

    const result: unknown = reportAccess(playEvent);

    expect(result).toBeUndefined();
    expect(storedItems()).toHaveLength(1);
  });

  it('returns synchronously and does not throw while the request is failing', async () => {
    const { reportAccess } = await loadModule();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    expect(() => reportAccess(playEvent)).not.toThrow();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not throw when the report cannot be prepared', async () => {
    const { reportAccess } = await loadModule();
    vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
      throw new TypeError('crypto.randomUUID is not a function');
    });

    expect(() => reportAccess(playEvent)).not.toThrow();
    await flush();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('builds the eventId itself where crypto.randomUUID is missing', async () => {
    const { reportAccess } = await loadModule();
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    fetchMock.mockResolvedValue(response(204));

    reportAccess(playEvent);
    reportAccess(playEvent);
    await flush();

    const [first, second] = sentRequests();
    expect(first.body.eventId).toMatch(UUID_V4_PATTERN);
    expect(second.body.eventId).toMatch(UUID_V4_PATTERN);
    expect(first.body.eventId).not.toBe(second.body.eventId);
  });

  it('sends and stores nothing when no user is signed in', async () => {
    const { reportAccess } = await loadModule();
    signIn(null);
    fetchMock.mockResolvedValue(response(204));

    reportAccess(playEvent);
    await vi.advanceTimersByTimeAsync(120_000);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('removes an accepted report from storage', async () => {
    const { reportAccess } = await loadModule();
    respondWith(204);

    reportAccess(csvEvent);
    expect(storedItems()).toHaveLength(1);
    await flush();

    expect(storedItems()).toEqual([]);
  });

  describe.each([
    ['a network error', 'network'],
    ['a 500 response', 500],
    ['a 503 response', 503],
    ['a 401 response', 401],
    ['a 429 response', 429],
  ] as const)('after %s', (_label, failure) => {
    function fail(): void {
      if (failure === 'network') {
        fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      } else {
        respondWith(failure);
      }
    }

    it('keeps the report and sends it again on the retry schedule until accepted', async () => {
      const { reportAccess } = await loadModule();
      for (let attempt = 0; attempt < 8; attempt += 1) {
        fail();
      }
      respondWith(204);

      reportAccess(searchEvent);
      await flush();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const firstBody = lastRequest().body;
      expect(storedItems()).toHaveLength(1);

      const delays = [2_000, 5_000, 15_000, 30_000, 60_000, 60_000, 60_000, 60_000];
      for (const [index, delay] of delays.entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(fetchMock).toHaveBeenCalledTimes(index + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(fetchMock).toHaveBeenCalledTimes(index + 2);
        expect(lastRequest().body).toEqual(firstBody);
      }

      expect(storedItems()).toEqual([]);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(fetchMock).toHaveBeenCalledTimes(delays.length + 1);
    });

    it('keeps the failed report in storage with its eventId', async () => {
      const { reportAccess } = await loadModule();
      fail();

      reportAccess(printEvent);
      await flush();

      expect(storedItems()).toEqual([
        {
          userId: 7,
          report: {
            ...printEvent,
            eventId: lastRequest().body.eventId,
            occurredAt: NOW.toISOString(),
          },
        },
      ]);
    });
  });

  it.each([400, 403, 404, 409])(
    'drops a report rejected with %i and does not send it again',
    async (status) => {
      const { reportAccess } = await loadModule();
      respondWith(status);
      fetchMock.mockResolvedValue(response(204));

      reportAccess(downloadEvent);
      await flush();

      expect(storedItems()).toEqual([]);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('sends one report per attempt while they fail and all of them once accepted', async () => {
    const { reportAccess } = await loadModule();
    fetchMock.mockResolvedValue(response(503));

    reportAccess(playEvent);
    await flush();
    reportAccess(downloadEvent);
    await flush();
    reportAccess(printEvent);
    await flush();

    expect(sentRequests().map((request) => request.body.action)).toEqual([
      'ACCESS_RECORDING_PLAY',
      'ACCESS_RECORDING_PLAY',
      'ACCESS_RECORDING_DOWNLOAD',
    ]);
    expect(storedItems()).toHaveLength(3);

    fetchMock.mockResolvedValue(response(204));
    await vi.advanceTimersByTimeAsync(60_000);

    const delivered = sentRequests()
      .slice(3)
      .map((request) => request.body.action);
    expect(delivered).toEqual([
      'ACCESS_RECORDING_PLAY',
      'EXPORT_CLASS_SUMMARY_PRINT',
      'ACCESS_RECORDING_DOWNLOAD',
    ]);
    expect(storedItems()).toEqual([]);
  });

  it('does not hold back the other reports when one keeps failing', async () => {
    const { reportAccess } = await loadModule();
    fetchMock.mockImplementation(async (_url, init) =>
      response(String(init?.body).includes('ACCESS_RECORDING_PLAY') ? 500 : 204),
    );

    reportAccess(playEvent);
    await flush();
    reportAccess(downloadEvent);
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(sentRequests().map((request) => request.body.action)).toContain(
      'ACCESS_RECORDING_DOWNLOAD',
    );
    expect(storedItems()).toHaveLength(1);
    expect(storedItems()[0]).toMatchObject({ report: { action: 'ACCESS_RECORDING_PLAY' } });
  });

  it('makes an immediate attempt when a new report arrives during a long wait', async () => {
    const { reportAccess } = await loadModule();
    fetchMock.mockResolvedValue(response(500));

    reportAccess(playEvent);
    await flush();
    await vi.advanceTimersByTimeAsync(2_000 + 5_000 + 15_000 + 30_000);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    const pendingId = lastRequest().body.eventId;

    fetchMock.mockResolvedValue(response(204));
    reportAccess(csvEvent);
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(7);
    const [retried, fresh] = sentRequests().slice(-2);
    expect(retried.body.eventId).toBe(pendingId);
    expect(fresh.body.action).toBe('EXPORT_CLASS_SUMMARY_CSV');
    expect(storedItems()).toEqual([]);
  });

  it('delivers a pending report after a reload, with the same eventId', async () => {
    const firstLoad = await loadModule();
    respondWith(500);

    firstLoad.reportAccess(playEvent);
    await flush();
    const eventId = lastRequest().body.eventId;
    vi.clearAllTimers();
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(response(204));

    await loadModule();
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lastRequest().body).toEqual({ ...playEvent, eventId, occurredAt: NOW.toISOString() });
    expect(storedItems()).toEqual([]);
  });

  it('never sends a report of one user while another user is signed in', async () => {
    const { reportAccess } = await loadModule();
    signIn(7);
    respondWith(500);
    reportAccess(playEvent);
    await flush();
    const firstUserEventId = lastRequest().body.eventId;

    signIn(8);
    fetchMock.mockResolvedValue(response(204));
    reportAccess(csvEvent);
    await vi.advanceTimersByTimeAsync(300_000);

    const whileSecondUser = sentRequests().slice(1);
    expect(whileSecondUser).toHaveLength(1);
    expect(whileSecondUser[0].body.action).toBe('EXPORT_CLASS_SUMMARY_CSV');
    expect(whileSecondUser[0].headers['X-Mock-User-Id']).toBe('8');
    expect(storedItems()).toEqual([expect.objectContaining({ userId: 7 })]);

    signIn(7);
    await vi.advanceTimersByTimeAsync(60_000);

    const delivered = lastRequest();
    expect(delivered.body.eventId).toBe(firstUserEventId);
    expect(delivered.headers['X-Mock-User-Id']).toBe('7');
    expect(storedItems()).toEqual([]);
  });

  it.each([
    ['text that is not JSON', '{not json'],
    ['JSON that is not an array', '{"userId":7,"report":{"eventId":"x"}}'],
    [
      'items without userId or report.eventId',
      JSON.stringify([
        null,
        'text',
        { report: { eventId: 'x' } },
        { userId: 7 },
        { userId: 7, report: { eventId: 5 } },
      ]),
    ],
  ])('ignores %s in storage', async (_label, stored) => {
    sessionStorage.setItem(STORAGE_KEY, stored);
    fetchMock.mockResolvedValue(response(500));

    const { reportAccess } = await loadModule();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchMock).not.toHaveBeenCalled();

    expect(() => reportAccess(printEvent)).not.toThrow();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(storedItems()).toEqual([expect.objectContaining({ userId: 7 })]);
  });

  it('still delivers the report when storage cannot be written', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    const { reportAccess } = await loadModule();
    respondWith(500, 204);

    expect(() => reportAccess(playEvent)).not.toThrow();
    await flush();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [failed, retried] = sentRequests();
    expect(retried.body).toEqual(failed.body);
    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });
});
