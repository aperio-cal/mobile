import { useEffect, useRef, useSyncExternalStore, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import {
  askedBetween,
  readSyncStanding,
  say,
  syncStanding,
  watchSyncStanding,
  type Asker,
  type Message,
  type SyncActions,
  type SyncQuestion,
  type SyncWaitsFor,
} from '@aperio/shared';

import { sayAfterFocusMoveEverywhere } from '../a11y/said';
import { announceAround, sayWhole } from '../a11y/speechHold';
import {
  isSheetOpen,
  navigateNested,
  navigationRef,
  whenNoSheet,
} from '../navigation/navigationRef';
import { beginQuestionsOnceFree } from './askQuestion';
import { isDayStartReviewOpen } from './dayStartRequest';
import { useSyncActions } from './useSyncActions';
import { whenAlertCanShow } from './whenAlertCanShow';

/** What the sync waits for. Only that, as with the flag: a round is none of the shell's. */
const waitsFor = (): SyncWaitsFor | null => syncStanding()?.question?.about ?? null;

// The screen of the sync has the question as long as the answer is on its way.
let answering = 0;
const answerWatchers = new Set<() => void>();
const watchAnswering = (changed: () => void) => {
  answerWatchers.add(changed);
  return () => void answerWatchers.delete(changed);
};
const isAnswering = (): boolean => answering > 0;
const nowAnswering = (by: 1 | -1) => {
  answering += by;
  answerWatchers.forEach((changed) => changed());
};

/** Whether what was answered in the alert is being done. */
export const useIsAnsweringSync = (): boolean =>
  useSyncExternalStore(watchAnswering, isAnswering);

/** An editor is open, or the day-start review. */
const isInFront = (): boolean => isSheetOpen() || isDayStartReviewOpen();

const isOnSyncScreen = (): boolean =>
  navigationRef.isReady() && navigationRef.getCurrentRoute()?.name === 'Sync';

interface Tools {
  t: (key: string, vars?: Record<string, unknown>) => string;
  language: string;
  actions: SyncActions;
}

/**
 * What the sync waits for (`SyncStanding.question`) is asked once as it comes up, as a
 * native alert, and not amid something that is being typed or asked. Where a passphrase is
 * needed, the answer leads to the screen of the sync, which has a field for it, and keeps
 * the question for whoever leaves it for later. Mount once at the root. Mirrors the
 * desktop's `SyncQuestionDialog`.
 */
export function useSyncQuestion(): void {
  const { t, i18n } = useTranslation();
  const { language } = i18n;
  const actions = useSyncActions();
  const about = useSyncExternalStore(watchSyncStanding, waitsFor);
  const tools = useRef<Tools>({ t, language, actions });
  useEffect(() => {
    tools.current = { t, language, actions };
  });
  useEffect(() => {
    if (about === null) return;
    let isGone = false;
    void asked(about, tools, () => isGone || waitsFor() !== about);
    return () => {
      isGone = true;
    };
  }, [about]);
}

/** Asks what the sync waits for, and does what is answered. */
async function asked(
  about: SyncWaitsFor,
  tools: RefObject<Tools>,
  isOver: () => boolean,
): Promise<void> {
  // The screen of the sync has the question already, but not what comes of an answer here.
  let isFirst = true;
  const asker = onceInFront(tools.current, () => isOver() || (isFirst && isOnSyncScreen()));
  let refused: string | null = null;
  for (;;) {
    const question = syncStanding()?.question;
    if (question?.about !== about) break;
    const answer = await asker.ask({
      id: 'sync',
      title: question.title,
      text: refused === null ? question.text : [{ words: refused }],
      choices: [{ id: 'yes', label: question.yes, destructive: false }],
      leave: [{ key: 'syncQuestion.later', slots: {} }],
    });
    asker.done();
    if (answer === null) break;
    if (question.passphrase) {
      navigateNested('SettingsTab', 'Sync', undefined);
      return;
    }
    isFirst = false;
    refused = await goesOn(question, tools.current, asker);
    if (refused === null) return;
  }
  // Nothing is asked any more, and nobody has read yet what was refused.
  if (refused !== null && isOver()) await sayOnceBack(refused);
}

/** You may have left the app meanwhile, where it is not heard, and as you come back the
 *  system has its own to say. */
async function sayOnceBack(said: string): Promise<void> {
  if (await whenAlertCanShow()) await sayWhole(said);
  // There the cursor moves off the question, which is gone.
  else if (isOnSyncScreen()) sayAfterFocusMoveEverywhere(said);
  else announceAround(said);
}

/** It may take minutes: that it goes on is said, and what became of it. What was refused is
 *  the answer. */
async function goesOn(
  question: SyncQuestion,
  { t, language, actions }: Tools,
  asker: Asker,
): Promise<string | null> {
  const words = (message: Message) => say(message, t, language);
  // Said at once it would be cut off: the alert is just closing.
  const works = (is: boolean) => {
    if (is) void sayWhole(words(question.busy_label));
  };
  works(true);
  nowAnswering(1);
  let told;
  try {
    told = await actions.answer(question.about, '', askedBetween(asker, works));
    if (told !== null) await readSyncStanding().catch(() => {});
  } finally {
    nowAnswering(-1);
  }
  if (told === null) return null;
  if (told.stands === 'nothing') return told.said;
  await sayOnceBack(told.said);
  return null;
}

/** Asks as soon as nothing else is in front, also what comes after the first question. A
 *  sheet may open while another question is waited for, and that one would wait for this in
 *  turn: then it waits anew. */
function onceInFront({ t, language }: Tools, isOver: () => boolean): Asker {
  let isInTheWay = false;
  const asker = beginQuestionsOnceFree(t, language, () => {
    isInTheWay = isInFront();
    return isInTheWay || isOver();
  });
  return {
    async ask(question) {
      for (;;) {
        if (isInFront()) asker.done();
        await whenNoSheet(isInFront);
        if (isOver()) return null;
        const answer = await asker.ask(question);
        if (!isInTheWay) return answer;
        asker.done();
      }
    },
    done: asker.done,
  };
}
