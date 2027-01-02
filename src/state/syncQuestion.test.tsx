import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { hostTold, installHost } from '@aperio/shared';
import { hostThat } from '@aperio/shared/testing/host';
import { asks } from '@aperio/shared/testing/removals';
import { chosen, notChosen } from '@aperio/shared/testing/syncPage';
import { askedAbout, aStanding, newsOf } from '@aperio/shared/testing/syncStanding';

// What the sync waits for, as a native alert that opens by itself.

type Button = { text: string; onPress?: () => void };
const h = vi.hoisted(() => ({
  alerts: [] as {
    title: string;
    text: string;
    buttons: string[];
    press: (name: string) => void;
  }[],
  route: 'Tasks',
  opened: [] as unknown[],
  said: [] as string[],
  asked: [] as string[],
  answer: (_answers: Record<string, string>): unknown => null,
  noSheet: Promise.resolve(),
  isSheetOpen: false,
  isReviewOpen: false,
  cameBack: false,
  standing: null as unknown,
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  Alert: {
    alert: (title: string, text: string, buttons: Button[] = []) =>
      void h.alerts.push({
        title,
        text,
        buttons: buttons.map(({ text }) => text),
        press: (name) => buttons.find(({ text }) => text === name)?.onPress?.(),
      }),
  },
}));
vi.mock('./whenAlertCanShow', () => ({ whenAlertCanShow: () => Promise.resolve(h.cameBack) }));
vi.mock('../a11y/speechHold', () => ({
  announceAround: (text: string) => void h.said.push(text),
  sayWhole: async (text: string) => void h.said.push(`whole: ${text}`),
}));
vi.mock('../a11y/said', () => ({
  sayAfterFocusMoveEverywhere: (text: string) => void h.said.push(`after: ${text}`),
}));
vi.mock('./dayStartRequest', () => ({ isDayStartReviewOpen: () => h.isReviewOpen }));
vi.mock('../navigation/navigationRef', () => ({
  navigationRef: { isReady: () => true, getCurrentRoute: () => ({ name: h.route }) },
  navigateNested: (...to: unknown[]) => void h.opened.push(to),
  whenNoSheet: () => h.noSheet,
  isSheetOpen: () => h.isSheetOpen,
}));
const translated = vi.hoisted(() => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t, i18n: { language: 'de' } }) };
});
vi.mock('react-i18next', () => translated);

import { beginQuestions } from './askQuestion';
import { useIsAnsweringSync, useSyncQuestion } from './useSyncQuestion';

/** Does it, until everything after it is through. */
const through = (does: () => unknown) =>
  act(async () => {
    does();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
const tell = (...told: Parameters<typeof newsOf>) =>
  through(() => {
    h.standing = told[0];
    hostTold({ kind: 'sync_status', of: newsOf(...told) });
  });
const press = (name: string) => through(() => h.alerts.at(-1)?.press(name));

beforeEach(() => {
  Object.assign(h, { alerts: [], route: 'Tasks', opened: [], said: [], asked: [] });
  h.isSheetOpen = false;
  h.cameBack = false;
  h.standing = aStanding();
  h.answer = () => chosen('Es geht weiter.');
  h.noSheet = Promise.resolve();
  installHost(
    hostThat({
      get_sync_status: () => h.standing as never,
      answer_sync_question: ({ about, said }) => {
        h.asked.push(about);
        return h.answer(said.answers as Record<string, string>) as never;
      },
    }),
  );
});

const mounted = async () => {
  renderHook(() => useSyncQuestion());
  await act(async () => {});
};

describe('what the sync waits for', () => {
  it('is asked once, and the answer goes on', async () => {
    await mounted();
    await tell(askedAbout('snapshot'));
    await tell(askedAbout('snapshot'));
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0].buttons).toEqual(['syncQuestion.later', 'Weiter']);
    await press('syncQuestion.later');
    await tell(askedAbout('snapshot'));
    expect(h.alerts).toHaveLength(1);
    expect(h.asked).toEqual([]);

    await tell(aStanding());
    await tell(askedAbout('snapshot'));
    await press('Weiter');
    expect(h.asked).toEqual(['snapshot']);
    expect(h.said).toEqual(['whole: Läuft', 'Es geht weiter.']);
  });

  it('waits for an editor to close, and for another question to be answered', async () => {
    let close = () => {};
    h.noSheet = new Promise((resolve) => {
      close = resolve;
    });
    const other = beginQuestions((key) => key, 'de');
    void other?.ask(asks('delete', 'Löschen?', { yes: 'Ja' }));
    await mounted();
    await tell(askedAbout('snapshot'));
    expect(h.alerts.map(({ title }) => title)).toHaveLength(1);
    await through(close);
    expect(h.alerts).toHaveLength(1);
    await through(() => other?.done());
    expect(h.alerts).toHaveLength(2);
    expect(h.alerts[1].buttons).toEqual(['syncQuestion.later', 'Weiter']);
    await press('syncQuestion.later');
  });

  it('lets an editor go first that opened while another question was up', async () => {
    const other = beginQuestions((key) => key, 'de');
    await mounted();
    await tell(askedAbout('snapshot'));
    let close = () => {};
    h.noSheet = new Promise((resolve) => {
      close = resolve;
    });
    h.isSheetOpen = true;
    await through(() => other?.done());
    expect(h.alerts).toHaveLength(0);
    // What is asked there is not kept waiting.
    const editor = beginQuestions((key) => key, 'de');
    expect(editor).not.toBeNull();
    editor?.done();
    h.isSheetOpen = false;
    await through(close);
    expect(h.alerts).toHaveLength(1);
    await press('syncQuestion.later');
  });

  it('is not asked any more where it is over by then', async () => {
    const other = beginQuestions((key) => key, 'de');
    await mounted();
    await tell(askedAbout('snapshot'));
    await tell(aStanding());
    await through(() => other?.done());
    expect(h.alerts).toHaveLength(0);
  });

  it('asks the next thing as an alert too, and shows why it was refused', async () => {
    h.answer = (answers) =>
      'join' in answers
        ? notChosen('Netzwerkfehler.')
        : { ...asks('join', 'Zusammenführen?', { yes: 'Ja' }), then: { in_steps: false } };
    await mounted();
    await tell(askedAbout('joining'));
    await press('Weiter');
    await press('Ja');
    expect(h.asked).toEqual(['joining', 'joining']);
    expect(h.alerts.at(-1)).toMatchObject({
      title: 'Die Frage',
      text: 'Netzwerkfehler.',
      buttons: ['syncQuestion.later', 'Weiter'],
    });
    expect(h.said).toEqual(['whole: Läuft', 'whole: Läuft']);
    await press('syncQuestion.later');
    expect(beginQuestions((key) => key, 'de')?.done()).toBeUndefined();
  });

  it('asks the next thing once what you went on with is through', async () => {
    let looked = (_step: unknown) => {};
    const join = { ...asks('join', 'Zusammenführen?', { yes: 'Ja' }), then: { in_steps: false } };
    h.answer = (answers) =>
      'join' in answers
        ? chosen('Zusammengeführt.')
        : new Promise((resolve) => {
            looked = resolve;
          });
    await mounted();
    await tell(askedAbout('joining'));
    await press('Weiter');
    // While the dataset is looked at, an editor opens, and asks something itself.
    let close = () => {};
    h.noSheet = new Promise((resolve) => {
      close = resolve;
    });
    h.isSheetOpen = true;
    await through(() => looked(join));
    const other = beginQuestions((key) => key, 'de');
    expect(other).not.toBeNull();
    h.isSheetOpen = false;
    await through(close);
    expect(h.alerts).toHaveLength(1);
    await through(() => other?.done());
    expect(h.alerts.at(-1)?.title).toBe('Zusammenführen? (Titel)');
    await press('Ja');
    expect(h.said.at(-1)).toBe('Zusammengeführt.');
  });

  it('is on its way for the screen of the sync, and is said whole to who comes back', async () => {
    let done = () => {};
    h.answer = () =>
      new Promise((resolve) => {
        done = () => resolve(chosen('Es geht weiter.'));
      });
    await mounted();
    const { result } = renderHook(() => useIsAnsweringSync());
    await tell(askedAbout('snapshot'));
    expect(result.current).toBe(false);
    await press('Weiter');
    expect(result.current).toBe(true);
    h.cameBack = true;
    await through(() => done());
    expect(result.current).toBe(false);
    expect(h.said).toEqual(['whole: Läuft', 'whole: Es geht weiter.']);
  });

  it('comes of it behind the cursor for who looks on, on the screen of the sync', async () => {
    h.answer = () => {
      h.route = 'Sync';
      return chosen('Es geht weiter.');
    };
    await mounted();
    await tell(askedAbout('snapshot'));
    await press('Weiter');
    expect(h.said).toEqual(['whole: Läuft', 'after: Es geht weiter.']);
  });

  it('does not come over the day-start review', async () => {
    h.isReviewOpen = true;
    let close = () => {};
    h.noSheet = new Promise((resolve) => {
      close = resolve;
    });
    await mounted();
    await tell(askedAbout('snapshot'));
    expect(h.alerts).toHaveLength(0);
    h.isReviewOpen = false;
    await through(close);
    expect(h.alerts).toHaveLength(1);
    await press('syncQuestion.later');
  });

  it('says what was refused where nothing is asked any more', async () => {
    h.answer = () => {
      h.standing = aStanding();
      hostTold({ kind: 'sync_status', of: newsOf(aStanding()) });
      return notChosen('Netzwerkfehler.');
    };
    await mounted();
    await tell(askedAbout('snapshot'));
    await press('Weiter');
    expect(h.alerts).toHaveLength(1);
    expect(h.said.at(-1)).toBe('Netzwerkfehler.');
  });

  it('leads to the screen with the field for a passphrase, and is quiet on it', async () => {
    await mounted();
    await tell(askedAbout('passphrase', 'Passphrase'));
    await press('Weiter');
    expect(h.opened).toEqual([['SettingsTab', 'Sync', undefined]]);
    expect(h.asked).toEqual([]);
    await tell(aStanding());
    h.route = 'Sync';
    await tell(askedAbout('passphrase', 'Passphrase'));
    expect(h.alerts).toHaveLength(1);
  });
});
