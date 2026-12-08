import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import AppDataTable from '../../../components/ui/data-table/AppDataTable.vue';
import type { DataTableColumn } from '../../../components/ui/data-table/types';
import type { StudentSearchContext } from '../../../utils/accessAudit';

const { reportAccessMock } = vi.hoisted(() => ({ reportAccessMock: vi.fn() }));

vi.mock('../../../utils/accessAudit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/accessAudit')>()),
  reportAccess: reportAccessMock,
}));

interface Row {
  id: number;
  name: string;
  code: string;
}

const SETTLE_MS = 1000;
const TERM = 'zephyr';

const columns: DataTableColumn<Row>[] = [
  { key: 'name', header: 'Name', value: (row) => row.name },
  { key: 'code', header: 'Code', value: (row) => row.code },
];

/** 30 rows: 12 match TERM, 25 match "alpha", none match "nomatch". */
function makeRows(count = 30): Row[] {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    name: index < 12 ? `Zephyr Test${index}` : `Alpha Sample${index}`,
    code: index < 7 ? `ALPHA-${index}` : `C-${index}`,
  }));
}

function mountTable(props: { data?: Row[]; searchAudit?: StudentSearchContext } = {}) {
  return mount(AppDataTable, {
    props: {
      data: props.data ?? makeRows(),
      columns: columns as DataTableColumn<unknown>[],
      initialPageSize: 10,
      searchAudit: props.searchAudit,
    },
  });
}

function searchInput(wrapper: VueWrapper) {
  return wrapper.find('input[type="text"]');
}

function bodyRowNames(wrapper: VueWrapper): string[] {
  return wrapper.findAll('tbody tr').map((row) => row.findAll('td')[0]?.text() ?? '');
}

function resultsLabel(wrapper: VueWrapper): string {
  const label = wrapper.findAll('span').find((span) => /^\d+ results?$/.test(span.text()));
  return label?.text() ?? '';
}

describe('AppDataTable search audit', () => {
  let wrapper: VueWrapper | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    reportAccessMock.mockReset();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    vi.useRealTimers();
  });

  it('never reports without searchAudit and filters the rows the same way as with it', async () => {
    wrapper = mountTable();
    const audited = mountTable({ searchAudit: { screen: 'STUDENT_MANAGEMENT' } });

    for (const table of [wrapper, audited]) {
      await searchInput(table).setValue(TERM);
    }

    expect(bodyRowNames(wrapper)).toEqual(bodyRowNames(audited));
    expect(resultsLabel(wrapper)).toBe('12 results');
    expect(resultsLabel(audited)).toBe('12 results');
    audited.unmount();
    reportAccessMock.mockReset();

    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    await searchInput(wrapper).trigger('blur');
    await searchInput(wrapper).trigger('keydown', { key: 'Enter' });
    wrapper.unmount();
    wrapper = undefined;

    expect(reportAccessMock).not.toHaveBeenCalled();
  });

  it('reports a settled search with the matches over all loaded rows and the class', async () => {
    wrapper = mountTable({ searchAudit: { screen: 'CLASS_VIEW', classId: 41 } });

    await searchInput(wrapper).setValue(TERM);
    expect(bodyRowNames(wrapper)).toHaveLength(10);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);

    expect(reportAccessMock).toHaveBeenCalledTimes(1);
    expect(reportAccessMock).toHaveBeenCalledWith({
      action: 'ACCESS_STUDENT_SEARCH',
      screen: 'CLASS_VIEW',
      classId: 41,
      recordCount: 12,
      loadedCount: 30,
    });
  });

  it('reports a settled search without classId on a table that shows no single class', async () => {
    wrapper = mountTable({ searchAudit: { screen: 'STUDENT_MANAGEMENT' } });

    await searchInput(wrapper).setValue('alpha');
    await vi.advanceTimersByTimeAsync(SETTLE_MS);

    expect(reportAccessMock).toHaveBeenCalledTimes(1);
    const [event] = reportAccessMock.mock.calls[0] as [Record<string, unknown>];
    expect(event).toEqual({
      action: 'ACCESS_STUDENT_SEARCH',
      screen: 'STUDENT_MANAGEMENT',
      recordCount: 25,
      loadedCount: 30,
    });
    expect('classId' in event).toBe(false);
  });

  it('reports a search with no matches as recordCount 0', async () => {
    wrapper = mountTable({ searchAudit: { screen: 'CLASS_STUDENTS', classId: 5 } });

    await searchInput(wrapper).setValue('nomatch');
    await vi.advanceTimersByTimeAsync(SETTLE_MS);

    expect(reportAccessMock).toHaveBeenCalledTimes(1);
    expect(reportAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ recordCount: 0, loadedCount: 30 }),
    );
  });

  it('reports keystrokes typed within a second as one search with the final count', async () => {
    wrapper = mountTable({ searchAudit: { screen: 'MY_ASSIGNMENTS' } });
    const input = searchInput(wrapper);

    for (const partial of ['z', 'ze', 'zep', 'zeph', 'zephy', TERM]) {
      await input.setValue(partial);
      await vi.advanceTimersByTimeAsync(400);
    }
    await input.setValue(`${TERM} test1`);
    await vi.advanceTimersByTimeAsync(SETTLE_MS - 1);
    expect(reportAccessMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);

    expect(reportAccessMock).toHaveBeenCalledTimes(1);
    expect(reportAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ recordCount: 3, loadedCount: 30 }),
    );
  });

  it.each([
    ['blur', (target: VueWrapper) => searchInput(target).trigger('blur')],
    ['Enter', (target: VueWrapper) => searchInput(target).trigger('keydown', { key: 'Enter' })],
  ] as const)('reports immediately on %s and only once', async (_label, complete) => {
    wrapper = mountTable({ searchAudit: { screen: 'DATA_VERIFICATION' } });

    await searchInput(wrapper).setValue(TERM);
    await complete(wrapper);
    expect(reportAccessMock).toHaveBeenCalledTimes(1);
    expect(reportAccessMock).toHaveBeenCalledWith(expect.objectContaining({ recordCount: 12 }));

    await complete(wrapper);
    await vi.advanceTimersByTimeAsync(SETTLE_MS * 5);
    wrapper.unmount();
    wrapper = undefined;

    expect(reportAccessMock).toHaveBeenCalledTimes(1);
  });

  it('reports the same search again when Enter is pressed after coming back to the field', async () => {
    wrapper = mountTable({ searchAudit: { screen: 'CLASS_VIEW', classId: 41 } });
    const input = searchInput(wrapper);

    await input.trigger('focus');
    await input.setValue(TERM);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    await input.trigger('keydown', { key: 'Enter' });
    await input.trigger('blur');
    expect(reportAccessMock).toHaveBeenCalledTimes(1);

    await input.trigger('focus');
    await input.trigger('blur');
    expect(reportAccessMock).toHaveBeenCalledTimes(1);

    await input.trigger('focus');
    await input.trigger('keydown', { key: 'Enter' });
    await input.trigger('keydown', { key: 'Enter' });

    expect(reportAccessMock).toHaveBeenCalledTimes(2);
    expect(reportAccessMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ recordCount: 12, loadedCount: 30 }),
    );
  });

  it('does not take Enter that confirms a composed character as the end of the search', async () => {
    wrapper = mountTable({ searchAudit: { screen: 'CLASS_VIEW', classId: 41 } });
    const input = searchInput(wrapper);

    await input.setValue(TERM);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    await input.trigger('focus');
    await input.trigger('keydown', { key: 'Enter', isComposing: true });

    expect(reportAccessMock).toHaveBeenCalledTimes(1);
  });

  it('reports nothing when Enter is pressed in an empty field', async () => {
    wrapper = mountTable({ searchAudit: { screen: 'CLASS_VIEW', classId: 41 } });
    const input = searchInput(wrapper);

    await input.trigger('focus');
    await input.trigger('keydown', { key: 'Enter' });
    await vi.advanceTimersByTimeAsync(SETTLE_MS * 5);

    expect(reportAccessMock).not.toHaveBeenCalled();
  });

  it('reports immediately on unmount and not again when the timer would have fired', async () => {
    wrapper = mountTable({ searchAudit: { screen: 'CLASS_VIEW', classId: 41 } });

    await searchInput(wrapper).setValue(TERM);
    wrapper.unmount();
    wrapper = undefined;
    expect(reportAccessMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SETTLE_MS * 5);
    expect(reportAccessMock).toHaveBeenCalledTimes(1);
  });

  it('does not report again when new rows arrive while the search stays the same', async () => {
    wrapper = mountTable({ searchAudit: { screen: 'CLASS_VIEW', classId: 41 } });

    await searchInput(wrapper).setValue(TERM);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(reportAccessMock).toHaveBeenCalledTimes(1);

    await wrapper.setProps({ data: makeRows(40) });
    await vi.advanceTimersByTimeAsync(SETTLE_MS * 5);
    await searchInput(wrapper).trigger('blur');
    wrapper.unmount();
    wrapper = undefined;

    expect(reportAccessMock).toHaveBeenCalledTimes(1);
  });

  it('reports nothing when the field is cleared and reports the same term typed again', async () => {
    wrapper = mountTable({ searchAudit: { screen: 'CLASS_VIEW', classId: 41 } });
    const input = searchInput(wrapper);

    await input.setValue(TERM);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    await input.setValue('');
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    await input.trigger('blur');
    expect(reportAccessMock).toHaveBeenCalledTimes(1);

    await input.setValue(TERM);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);

    expect(reportAccessMock).toHaveBeenCalledTimes(2);
    expect(reportAccessMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ recordCount: 12, loadedCount: 30 }),
    );
  });

  it('reports a changed term as a new search', async () => {
    wrapper = mountTable({ searchAudit: { screen: 'CLASS_VIEW', classId: 41 } });
    const input = searchInput(wrapper);

    await input.setValue(TERM);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    await input.setValue('alpha');
    await vi.advanceTimersByTimeAsync(SETTLE_MS);

    expect(reportAccessMock).toHaveBeenCalledTimes(2);
    expect(reportAccessMock).toHaveBeenLastCalledWith(expect.objectContaining({ recordCount: 25 }));
  });

  it('does not report again when only spaces or letter case change', async () => {
    wrapper = mountTable({ searchAudit: { screen: 'CLASS_VIEW', classId: 41 } });
    const input = searchInput(wrapper);

    await input.setValue(TERM);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);

    for (const variant of [`  ${TERM}  `, TERM.toUpperCase(), ` ZePhYr`]) {
      await input.setValue(variant);
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
      await input.trigger('blur');
      await input.trigger('keydown', { key: 'Enter' });
    }
    wrapper.unmount();
    wrapper = undefined;

    expect(reportAccessMock).toHaveBeenCalledTimes(1);
  });

  it('never includes the typed text in a report', async () => {
    const term = 'qx-zephyr';
    const rows = makeRows().map((row, index) =>
      index < 4 ? { ...row, code: `${term}-${index}` } : row,
    );
    wrapper = mountTable({ data: rows, searchAudit: { screen: 'CLASS_VIEW', classId: 41 } });
    const input = searchInput(wrapper);

    await input.setValue(term);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    await input.setValue(`${term}-1`);
    await input.trigger('blur');
    await input.setValue(term.toUpperCase());
    await input.trigger('keydown', { key: 'Enter' });
    await input.setValue(`${term}-2`);
    wrapper.unmount();
    wrapper = undefined;

    expect(reportAccessMock.mock.calls.length).toBeGreaterThanOrEqual(3);
    for (const call of reportAccessMock.mock.calls) {
      const serialized = JSON.stringify(call).toLowerCase();
      expect(serialized).not.toContain(term);
      expect(serialized).not.toContain('zephyr');
    }
  });
});
