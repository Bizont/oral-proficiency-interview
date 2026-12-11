import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import AssessmentFormPage from '../../../pages/evaluator/AssessmentFormPage.vue';
import AudioRecorder from '../../../components/audio/AudioRecorder.vue';

const { reportAccessMock, apiGetMock } = vi.hoisted(() => ({
  reportAccessMock: vi.fn(),
  apiGetMock: vi.fn(),
}));

vi.mock('../../../utils/accessAudit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/accessAudit')>()),
  reportAccess: reportAccessMock,
}));

vi.mock('../../../utils/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/api')>()),
  api: { get: apiGetMock, post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

vi.mock('../../../stores/auth', () => ({
  useAuthStore: () => ({
    user: { id: 3, firstName: 'Eval', lastName: 'Sample', email: 'eval@example.test' },
    isAdmin: false,
    isCoordinator: false,
    getToken: async () => null,
  }),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { assessmentId: '501' },
    query: {},
    fullPath: '/evaluator/assessments/501',
  }),
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
}));

const ASSESSMENT_ID = 501;

interface FakeResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  blob: () => Promise<Blob>;
}

const assessment = {
  id: ASSESSMENT_ID,
  status: 'IN_PROGRESS',
  isLocked: false,
  student: { id: 9, studentNumber: 'S-900', firstName: 'Testa', lastName: 'Sample' },
};

const recordings = [
  {
    id: 71,
    fileName: 'recording-one.mp3',
    fileSizeBytes: 2048,
    downloadUrl: `/api/v1/assessments/${ASSESSMENT_ID}/audio/71/download`,
    uploader: { firstName: 'Eval', lastName: 'Sample' },
  },
  {
    id: 72,
    fileName: 'recording-two.mp3',
    fileSizeBytes: 4096,
    downloadUrl: `/api/v1/assessments/${ASSESSMENT_ID}/audio/72/download`,
    uploader: { firstName: 'Eval', lastName: 'Sample' },
  },
];

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<FakeResponse>>();
let failDownloads = false;

function fakeResponse(ok: boolean, body: unknown = {}): FakeResponse {
  return {
    ok,
    status: ok ? 200 : 500,
    json: async () => body,
    blob: async () => new Blob(['audio'], { type: 'audio/mpeg' }),
  };
}

function routeFetch(url: string, init?: RequestInit): FakeResponse {
  if (url.endsWith(`/assessments/${ASSESSMENT_ID}`)) {
    return fakeResponse(true, assessment);
  }
  if (url.endsWith('/assessments/opi-levels')) {
    return fakeResponse(true, []);
  }
  if (url.endsWith(`/assessments/${ASSESSMENT_ID}/audio`) && init?.method === 'POST') {
    return fakeResponse(true, { id: 73 });
  }
  if (url.endsWith('/download')) {
    return fakeResponse(!failDownloads);
  }
  throw new Error(`Unexpected request: ${url}`);
}

function downloadRequests(recordingId: number): unknown[] {
  return fetchMock.mock.calls.filter(([url]) => url.endsWith(`/audio/${recordingId}/download`));
}

async function mountPage(): Promise<VueWrapper> {
  const wrapper = mount(AssessmentFormPage, {
    global: {
      stubs: {
        AppShell: { template: '<div><slot /></div>' },
        AdminSubNav: true,
        AssessmentHistoryTimeline: true,
        AudioRecorder: true,
      },
    },
  });
  await flushPromises();
  return wrapper;
}

function player(wrapper: VueWrapper, recordingId: number) {
  const audio = wrapper.find(`#audio-player-${recordingId}`);
  if (!audio.exists()) {
    throw new Error(`Player not found for recording ${recordingId}`);
  }
  return audio;
}

function downloadButton(wrapper: VueWrapper, recordingId: number) {
  const card = player(wrapper, recordingId).element.parentElement;
  const button = Array.from(card?.querySelectorAll('button') ?? []).find(
    (candidate) => candidate.textContent?.trim() === 'Download',
  );
  if (!button) {
    throw new Error(`Download button not found for recording ${recordingId}`);
  }
  return button;
}

async function clickDownload(wrapper: VueWrapper, recordingId: number): Promise<void> {
  downloadButton(wrapper, recordingId).click();
  await flushPromises();
}

describe('AssessmentFormPage access audit', () => {
  let wrapper: VueWrapper | undefined;

  beforeEach(() => {
    failDownloads = false;
    reportAccessMock.mockReset();
    apiGetMock.mockReset();
    apiGetMock.mockResolvedValue(recordings);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => routeFetch(url, init));
    vi.stubGlobal('fetch', fetchMock);
    let blobCount = 0;
    Object.assign(URL, {
      createObjectURL: vi.fn(() => {
        blobCount += 1;
        return `blob:recording-${blobCount}`;
      }),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('lists the two recordings without reporting anything', async () => {
    wrapper = await mountPage();

    expect(wrapper.text()).toContain('Uploaded Recordings');
    expect(wrapper.findAll('audio')).toHaveLength(2);
    expect(apiGetMock).toHaveBeenCalledWith(`/assessments/${ASSESSMENT_ID}/audio`);
    expect(reportAccessMock).not.toHaveBeenCalled();
  });

  it('reports a playback when the player starts playing', async () => {
    wrapper = await mountPage();

    await player(wrapper, 71).trigger('playing');

    expect(reportAccessMock).toHaveBeenCalledTimes(1);
    expect(reportAccessMock).toHaveBeenCalledWith({
      action: 'ACCESS_RECORDING_PLAY',
      recordingId: 71,
    });
  });

  it('does not report a resume after a pause as a new playback', async () => {
    wrapper = await mountPage();
    const audio = player(wrapper, 71);

    await audio.trigger('playing');
    await audio.trigger('pause');
    await audio.trigger('playing');

    expect(reportAccessMock).toHaveBeenCalledTimes(1);
  });

  it('reports a replay after the end as a new playback', async () => {
    wrapper = await mountPage();
    const audio = player(wrapper, 71);

    await audio.trigger('playing');
    await audio.trigger('ended');
    await audio.trigger('playing');

    expect(reportAccessMock).toHaveBeenCalledTimes(2);
    expect(reportAccessMock).toHaveBeenLastCalledWith({
      action: 'ACCESS_RECORDING_PLAY',
      recordingId: 71,
    });
  });

  it('tracks the playback of each recording separately', async () => {
    wrapper = await mountPage();

    await player(wrapper, 71).trigger('playing');
    await player(wrapper, 72).trigger('playing');
    await player(wrapper, 71).trigger('playing');

    expect(reportAccessMock.mock.calls).toEqual([
      [{ action: 'ACCESS_RECORDING_PLAY', recordingId: 71 }],
      [{ action: 'ACCESS_RECORDING_PLAY', recordingId: 72 }],
    ]);
  });

  it('reports a new playback after the recordings list is fetched again', async () => {
    wrapper = await mountPage();
    await player(wrapper, 71).trigger('playing');

    wrapper
      .findComponent(AudioRecorder)
      .vm.$emit('audio-recorded', new Blob(['new'], { type: 'audio/webm' }));
    await flushPromises();
    expect(apiGetMock).toHaveBeenCalledTimes(2);

    await player(wrapper, 71).trigger('playing');

    expect(reportAccessMock).toHaveBeenCalledTimes(2);
    expect(reportAccessMock).toHaveBeenLastCalledWith({
      action: 'ACCESS_RECORDING_PLAY',
      recordingId: 71,
    });
  });

  it('reports every download click and fetches the file only once', async () => {
    wrapper = await mountPage();

    await clickDownload(wrapper, 72);
    await clickDownload(wrapper, 72);

    expect(downloadRequests(72)).toHaveLength(1);
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(2);
    expect(reportAccessMock.mock.calls).toEqual([
      [{ action: 'ACCESS_RECORDING_DOWNLOAD', recordingId: 72 }],
      [{ action: 'ACCESS_RECORDING_DOWNLOAD', recordingId: 72 }],
    ]);
  });

  it('reports nothing when the file cannot be fetched', async () => {
    failDownloads = true;
    wrapper = await mountPage();

    await clickDownload(wrapper, 71);

    expect(downloadRequests(71)).toHaveLength(1);
    expect(wrapper.text()).toContain('Unable to download audio file');
    expect(reportAccessMock).not.toHaveBeenCalled();
  });
});
