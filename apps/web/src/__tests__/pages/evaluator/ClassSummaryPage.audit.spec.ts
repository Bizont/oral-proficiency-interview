import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import ClassSummaryPage from '../../../pages/evaluator/ClassSummaryPage.vue';
import AppDataTable from '../../../components/ui/data-table/AppDataTable.vue';

const { reportAccessMock, apiGetMock } = vi.hoisted(() => ({
  reportAccessMock: vi.fn(),
  apiGetMock: vi.fn(),
}));

vi.mock('../../../utils/accessAudit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/accessAudit')>()),
  reportAccess: reportAccessMock,
}));

vi.mock('../../../utils/api', () => ({
  api: { get: apiGetMock },
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { id: '41' }, fullPath: '/evaluator/classes/41/summary' }),
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('chart.js', () => ({
  Chart: class {
    static register(): void {}
    destroy(): void {}
  },
  registerables: [],
}));

const CLASS_ID = 41;

const students = [
  {
    id: 1,
    firstName: 'Testa',
    lastName: 'One',
    studentNumber: 'S-001',
    status: 'COMPLETED',
    level: 'Novice High',
    audio: 1,
  },
  {
    id: 2,
    firstName: 'Testb',
    lastName: 'Two',
    studentNumber: 'S-002',
    status: 'IN_PROGRESS',
    level: null,
    audio: 0,
  },
  {
    id: 3,
    firstName: 'Testc',
    lastName: 'Three',
    studentNumber: 'S-003',
    status: null,
    level: null,
    audio: 0,
  },
];

const summary = {
  class: {
    classCode: 'FR-TEST-01',
    courseTitle: 'Sample Course',
    grade: 7,
    school: { name: 'Sample School' },
    classStudents: students.map((student) => ({
      student: {
        id: student.id,
        firstName: student.firstName,
        lastName: student.lastName,
        studentNumber: student.studentNumber,
        assessments: student.status
          ? [
              {
                id: 100 + student.id,
                status: student.status,
                score: student.level ? { opiLevel: { description: student.level } } : null,
                audioRecordings: Array.from({ length: student.audio }, (_, index) => ({
                  id: index,
                })),
              },
            ]
          : [],
      },
    })),
  },
  completionStats: { totalStudents: 3, completedAssessments: 1 },
  scoreDistribution: { levels: { 'Novice High': 1 }, averageScore: 3 },
};

const expectedCsv = [
  'Student Name,Student Number,Status,OPI Level,Has Audio',
  'Testa One,S-001,COMPLETED,Novice High,Yes',
  'Testb Two,S-002,IN_PROGRESS,N/A,No',
  'Testc Three,S-003,NOT_STARTED,N/A,No',
].join('\n');

function mockApi(): void {
  apiGetMock.mockImplementation(async (endpoint: string) => {
    if (endpoint === `/classes/${CLASS_ID}/summary`) {
      return { data: summary };
    }
    if (endpoint === `/classes/${CLASS_ID}/submission-status`) {
      return { data: { canSubmit: false } };
    }
    throw new Error(`Unexpected request: ${endpoint}`);
  });
}

async function mountPage(): Promise<VueWrapper> {
  const wrapper = mount(ClassSummaryPage, {
    global: { stubs: { SubmitConfirmationModal: true } },
  });
  await flushPromises();
  return wrapper;
}

function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

function buttonByText(wrapper: VueWrapper, text: string) {
  const button = wrapper.findAll('button').find((candidate) => candidate.text() === text);
  if (!button) {
    throw new Error(`Button not found: ${text}`);
  }
  return button;
}

describe('ClassSummaryPage access audit', () => {
  let createdBlobs: Blob[];

  beforeEach(() => {
    reportAccessMock.mockReset();
    apiGetMock.mockReset();
    mockApi();
    createdBlobs = [];
    Object.assign(URL, {
      createObjectURL: vi.fn((blob: Blob) => {
        createdBlobs.push(blob);
        return 'blob:class-summary';
      }),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    vi.spyOn(window, 'print').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports nothing when the page loads', async () => {
    const wrapper = await mountPage();

    expect(wrapper.text()).toContain('FR-TEST-01');
    expect(reportAccessMock).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('reports one CSV export with the number of students and keeps the CSV content', async () => {
    const wrapper = await mountPage();

    await buttonByText(wrapper, 'Export to CSV').trigger('click');
    await flushPromises();

    expect(reportAccessMock).toHaveBeenCalledTimes(1);
    expect(reportAccessMock).toHaveBeenCalledWith({
      action: 'EXPORT_CLASS_SUMMARY_CSV',
      classId: CLASS_ID,
      recordCount: students.length,
    });
    expect(createdBlobs).toHaveLength(1);
    expect(await readBlob(createdBlobs[0])).toBe(expectedCsv);
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('reports one print export and opens the print dialog', async () => {
    const wrapper = await mountPage();

    await buttonByText(wrapper, 'Print Summary').trigger('click');

    expect(reportAccessMock).toHaveBeenCalledTimes(1);
    expect(reportAccessMock).toHaveBeenCalledWith({
      action: 'EXPORT_CLASS_SUMMARY_PRINT',
      classId: CLASS_ID,
    });
    expect(window.print).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('marks its student table for search audit with the class', async () => {
    const wrapper = await mountPage();

    expect(wrapper.findComponent(AppDataTable).props('searchAudit')).toEqual({
      screen: 'CLASS_SUMMARY',
      classId: CLASS_ID,
    });
    wrapper.unmount();
  });
});
