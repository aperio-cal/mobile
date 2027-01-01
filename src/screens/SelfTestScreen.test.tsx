import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import SelfTestScreen from './SelfTestScreen';

/** What the screen does around a run; the run itself is tested in `rust/src/self_test_tests.rs`. */

const h = vi.hoisted(() => ({
  said: [] as string[],
  shared: [] as string[],
  asked: [] as { text: string; onPress?: () => void }[][],
  startedIn: [] as string[],
  state: {} as Record<string, unknown>,
  calendars: '[]',
}));
vi.mock('react-native', () => ({
  Alert: { alert: (_: string, __: string, buttons: never[]) => void h.asked.push(buttons) },
  Platform: { OS: 'ios', Version: '26.2' },
  Pressable: (props: { accessibilityLabel: string; onPress: () => void }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress} />
  ),
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Share: {
    share: ({ message }: { message: string }) => {
      h.shared.push(message);
      return Promise.resolve();
    },
  },
  StyleSheet: { create: (styles: unknown) => styles },
  Text: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('../a11y/speechHold', () => ({
  sayWhole: (it: string) => {
    h.said.push(it);
    return Promise.resolve();
  },
}));
vi.mock('../theme', () => ({ useThemedStyles: () => ({}) }));
vi.mock('../components/SelectFieldButton', () => ({
  SelectFieldButton: ({ value }: { value: string }) => <p>{`chosen ${value}`}</p>,
}));
vi.mock('../api/about', () => ({ appVersion: () => ({ version: '1.0.0', build: '80' }) }));
vi.mock('../../modules/cal-ffi', () => ({
  default: {
    selfTestCalendars: () =>
      h.calendars === '' ? Promise.reject(new Error('denied')) : Promise.resolve(h.calendars),
    selfTest: (startIn: string | null) => {
      if (startIn !== null) {
        h.startedIn.push(startIn);
        h.state = { ...h.state, running: true };
      }
      return Promise.resolve(JSON.stringify(h.state));
    },
  },
}));
const translated = vi.hoisted(() => {
  const i18n = { language: 'de-DE' };
  return { useTranslation: () => ({ i18n }) };
});
vi.mock('react-i18next', () => translated);

const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(h, { said: [], shared: [], asked: [], startedIn: [] });
  h.calendars = '[{"id":"3","name":"Privat"}]';
  h.state = { running: false, done: 0, of: 0, differs: 0, steps: 0, left: 0, report: '' };
});
afterEach(() => void vi.useRealTimers());

it('asks before it writes, tells when it is done and shares the report', async () => {
  render(<SelfTestScreen />);
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Selbstprobe starten' }));
  expect(h.startedIn).toEqual([]);
  h.asked[0]!.find((it) => it.text === 'Starten')!.onPress!();
  await settle();
  expect(h.startedIn).toEqual(['3']);
  expect(screen.queryByRole('button')).toBeNull();

  h.state = { running: true, done: 4, of: 15, differs: 0, steps: 6, left: 0, report: 'so far' };
  await settle(1000);
  expect(screen.getByText(/4 von 15/)).toBeTruthy();

  h.state = { running: false, done: 15, of: 15, differs: 2, steps: 21, left: 1, report: 'it all' };
  await settle(1000);
  expect(h.said.at(-1)).toContain('19 von 21');
  expect(screen.getByText(/von Hand/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Bericht teilen' }));
  expect(h.shared).toEqual(['Aperio 1.0.0 (80), ios 26.2\nit all']);
});

it('says what was not tried', async () => {
  h.state = { running: true, done: 0, of: 31, differs: 0, steps: 0, left: 0, report: 'so far' };
  render(<SelfTestScreen />);
  await settle();
  h.state = { ...h.state, running: false, done: 15, steps: 21, report: 'half' };
  await settle(1000);
  expect(h.said).toEqual([expect.stringMatching(/21 von 21 .* 15 von 31 /)]);
});

it('does not call a run done that could not start', async () => {
  h.state = { ...h.state, of: 15, report: 'not started: the calendar is gone' };
  render(<SelfTestScreen />);
  await settle();
  expect(screen.getByText(/konnte nicht beginnen/)).toBeTruthy();
  expect(screen.queryByText(/ist fertig/)).toBeNull();
});

it('says so where it cannot reach a calendar', async () => {
  h.calendars = '';
  render(<SelfTestScreen />);
  await settle();
  expect(screen.getByText(/kommt nicht an die Kalender/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});
