import { useEffect } from 'react';
import { onSettings, settingsSettled, type DateFormat } from '@aperio/shared';

import i18n, { detectSystemLanguage } from '../../i18n';

/** How the dates on screen are written. */
let written: DateFormat = 'language';

/** Speak the language you chose, and write dates as you chose. The app starts in the
 *  device's, and what is said early waits here until the choice is read. */
export async function speakChosenLanguage(): Promise<void> {
  const { language, dateFormat } = await settingsSettled();
  const chosen = language === 'system' ? detectSystemLanguage() : language;
  if (i18n.language === chosen && written === dateFormat) return;
  written = dateFormat;
  // The same language again draws anew whatever has words in it.
  await i18n.changeLanguage(chosen);
}

/** Speak it from the start on, and another as soon as you choose it, here or on another
 *  device. For the root of the app, which is not drawn again for a setting: that would
 *  take the cursor of the screen reader from where it is. */
export function useChosenLanguage(): void {
  useEffect(() => {
    void speakChosenLanguage();
    return onSettings(() => void speakChosenLanguage());
  }, []);
}
