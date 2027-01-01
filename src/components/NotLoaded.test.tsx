import { act, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Message } from '@aperio/shared';

import { NotLoaded } from './NotLoaded';

const h = vi.hoisted(() => ({ said: [] as [string, unknown][] }));
vi.mock('react-native', () => ({
  AccessibilityInfo: {
    announceForAccessibilityWithOptions: (text: string, options: unknown) =>
      void h.said.push([text, options]),
  },
  StyleSheet: { create: (styles: unknown) => styles },
  Text: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}));
vi.mock('../theme', () => ({ useThemedStyles: () => ({}) }));
const translated = vi.hoisted(() => {
  const t = (key: string, slots: { count: number; name: string }) =>
    `${key} ${slots.count} ${slots.name}`;
  return { useTranslation: () => ({ t, i18n: { language: 'de' } }) };
});
vi.mock('react-i18next', () => translated);

const unread = (count: number): Message => [
  { key: 'views.notLoaded', slots: { count, name: 'Arbeit' } },
];
const said = (count: number) => `views.notLoaded ${count} Arbeit`;
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

beforeEach(() => {
  vi.useFakeTimers();
  h.said = [];
});
afterEach(() => void vi.useRealTimers());

it('says nothing of what is read within a moment', () => {
  const { rerender, container } = render(<NotLoaded unread={unread(1)} />);
  wait(900);
  rerender(<NotLoaded unread={null} />);
  wait(5000);
  expect(container.textContent).toBe('');
  expect(h.said).toEqual([]);
});

it('names what stays away, and says it once while the others arrive', () => {
  const { rerender, container } = render(<NotLoaded unread={unread(2)} />);
  wait(1000);
  screen.getByText(said(2));
  rerender(<NotLoaded unread={unread(1)} />);
  screen.getByText(said(1));
  expect(h.said).toEqual([[said(2), { queue: true }]]);
  rerender(<NotLoaded unread={null} />);
  expect(container.textContent).toBe('');
});

it('does not say the same again where other calendars are shown', () => {
  const { rerender } = render(<NotLoaded unread={unread(1)} />);
  wait(1000);
  for (const next of [unread(1), unread(2)]) {
    rerender(<NotLoaded unread={null} />);
    rerender(<NotLoaded unread={next} />);
    wait(1000);
  }
  screen.getByText(said(2));
  expect(h.said.map(([text]) => text)).toEqual([said(1), said(2)]);
});
