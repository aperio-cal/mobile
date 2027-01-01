import { useTranslation } from 'react-i18next';
import { AccessibilityInfo, Linking } from 'react-native';

import { errorMessage, mayOpen } from '@aperio/shared';

/**
 * Opens a link outside of the app, the only place that does. A link can come from a text
 * somebody else wrote, and the system hands it to whatever app claims it; so whether it is
 * one that may be opened is asked here, whoever has checked it before.
 */
export async function openLink(url: string): Promise<void> {
  if (mayOpen(url)) await Linking.openURL(url);
}

/** Opens a link from a screen, and says so where that fails. */
export function useOpenPage(): (url: string) => void {
  const { t } = useTranslation();
  return (url) => {
    openLink(url).catch((err: unknown) => {
      AccessibilityInfo.announceForAccessibility(
        t('descriptionLinks.openFailed', { message: errorMessage(err) }),
      );
    });
  };
}
