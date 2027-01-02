import { oneRunAtATime, say, type Asker, type Question } from '@aperio/shared';

import { showEventScopeDialog, showNativeChoice } from './eventScopeDialog';
import { whenAlertCanShow } from './whenAlertCanShow';

const takeTurn = oneRunAtATime();

type Translated = (key: string, vars?: Record<string, unknown>) => string;

/**
 * Shows what the core asks (`cal_core::question`) as a native alert. On Android one has
 * room for no more than three buttons, so a question with more answers is the app's own
 * dialog there. Mirrors the desktop's `useQuestions`.
 *
 * It is the way to ask for one run of questions, and `null` while another is on: until its
 * first alert is up, a second tap reaches the row again.
 */
export function beginQuestions(t: Translated, language: string): Asker | null {
  return takeTurn(asAlerts(t, language));
}

/**
 * The same for what asks by itself: it waits for another run to end, since a second alert
 * takes the place of the first one on Android. A question that is not to be asked any more
 * by then (`isOff`) is not shown.
 */
export function beginQuestionsOnceFree(
  t: Translated,
  language: string,
  isOff: () => boolean,
): Asker {
  return takeTurn(asAlerts(t, language, isOff), 'free');
}

function asAlerts(t: Translated, language: string, isOff = () => false): Asker {
  const words = (message: Question['text']) => say(message, t, language);
  // Long ones stand sentence by sentence, as in the desktop's dialog: a fingerprint ends
  // where its line does.
  const lines = (message: Question['text']) =>
    message.length > 3 ? message.map((one) => words([one])).join('\n\n') : words(message);
  return {
    ask: async ({ title, text, choices, leave }) => {
      // It comes some time after the tap: the app may have gone to the background, where
      // iOS loses an alert.
      await whenAlertCanShow();
      if (isOff()) return null;
      return new Promise((resolve) => {
        const show = choices.length > 2 ? showEventScopeDialog : showNativeChoice;
        show({
          title: words(title),
          message: lines(text),
          cancelLabel: leave ? words(leave) : t('dialogs.confirm.cancel'),
          onCancel: () => resolve(null),
          options: choices.map(({ id, label, destructive }) => ({
            key: id,
            label: words(label),
            destructive,
            run: () => resolve(id),
          })),
        });
      });
    },
    // An alert closes by itself with its answer.
    done: () => {},
  };
}
