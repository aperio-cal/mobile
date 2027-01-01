import { fireEvent, render, screen } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import { taskFormOf, taskFormShown, type TaskForm, type TaskList } from '@aperio/shared';
import { DEFAULT_TASK_CAPABILITIES } from '@aperio/shared/testing/capabilities';
import { aTask, repeating } from '@aperio/shared/testing/items';

import { TaskRecurrenceSelector } from './TaskRecurrenceSelector';

/** What the phone shows of a repeat its list does not keep, as the iPhone's reminders do not
 *  with one made on demand. What a list keeps is tested in the core (`cal_core::task_repeat`). */

const h = vi.hoisted(() => ({ landedOn: [] as unknown[] }));
vi.mock('react-native', () => ({
  Pressable: (props: { accessibilityLabel: string; onPress: () => void }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress} />
  ),
  StyleSheet: { create: (styles: unknown) => styles },
  Text: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('../theme', () => ({ useThemedStyles: () => ({}) }));
vi.mock('../a11y/useListFocusManager', () => ({
  useListFocusManager: () => ({
    registerRow: () => () => {},
    registerAdd: () => {},
    onAdd: () => {},
    onRemove: () => {},
  }),
}));
vi.mock('../a11y/landOn', () => ({
  landSoonOn: (spot: { current: unknown }) => void h.landedOn.push(spot.current),
}));
vi.mock('./SelectFieldButton', () => ({
  SelectFieldButton: ({ label, buttonRef }: { label: string; buttonRef?: unknown }) => {
    if (buttonRef) (buttonRef as { current: unknown }).current = label;
    return <h2>{label}</h2>;
  },
}));
vi.mock('./NumberField', () => ({ NumberField: () => null }));
vi.mock('./MultiSelectFieldButton', () => ({ MultiSelectFieldButton: () => null }));
vi.mock('./DateTimeFieldButton', () => ({ DateTimeFieldButton: () => null }));
const translated = vi.hoisted(() => {
  const t = (key: string) => key.replace('dialogs.task.recurrence.', '');
  return { useTranslation: () => ({ t }) };
});
vi.mock('react-i18next', () => translated);

const REMINDERS = {
  id: 'L1',
  task_capabilities: {
    ...DEFAULT_TASK_CAPABILITIES,
    recurrence: { ...DEFAULT_TASK_CAPABILITIES.recurrence, on_demand: false },
  },
} as unknown as TaskList;

/** The picker with `repeat` in a list of the iPhone's reminders. */
function show(repeat: Partial<TaskForm['repeat']>) {
  const task = aTask({
    list_id: 'L1',
    scheduled_date: '2026-12-01',
    recurrence: repeating('weekly'),
  });
  function Editor() {
    const [form, setForm] = useState<TaskForm>(() => {
      const opened = taskFormOf(task);
      return { ...opened, repeat: { ...opened.repeat, ...repeat } };
    });
    const { repeat: shown } = taskFormShown(form, null, [REMINDERS]);
    return (
      shown && (
        <TaskRecurrenceSelector
          value={form.repeat}
          shown={shown}
          onChange={(next) => setForm({ ...form, repeat: next })}
          onFrequency={() => {}}
          onStep={() => {}}
        />
      )
    );
  }
  render(<Editor />);
}

/** The field the hint stands below, one after the other. */
const hinted = () =>
  screen.queryAllByText('unsupportedHint').map((hint) => hint.previousElementSibling?.textContent);

beforeEach(() => void (h.landedOn = []));

it('says below a field what the list does not keep of it', () => {
  show({ placement: 'backlog', anchor: 'from_completion' });
  expect(hinted()).toEqual(['placementLabel', 'anchorLabel']);
});

it('says nothing where the list keeps it all', () => {
  show({});
  expect(hinted()).toEqual([]);
  expect(screen.queryByText('fixedDatesLabel')).toBeNull();
});

it('goes on to the next field when the last fixed date takes its own along', () => {
  show({ fixed_dates: [{ month: 4, day: 1 }, { month: 10, day: 1 }] });
  fireEvent.click(screen.getAllByRole('button', { name: 'fixedDateRemove' })[1]!);
  expect(h.landedOn).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'fixedDateRemove' }));
  expect(screen.queryByText('fixedDatesLabel')).toBeNull();
  expect(h.landedOn).toEqual(['endLabel']);
});
