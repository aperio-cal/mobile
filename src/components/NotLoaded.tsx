import { useEffect, useRef } from 'react';
import { AccessibilityInfo, StyleSheet, Text } from 'react-native';
import { useTranslation } from 'react-i18next';

import { say, type Message } from '@aperio/shared';

import { useDeferredLoading } from '../hooks/useDeferredLoading';
import { useThemedStyles, type ThemeColors } from '../theme';

/**
 * Which calendars were never read for the days a view shows (`CalendarView.unread`): an empty
 * day may be none there. Most are read within the second it waits; said once for these days,
 * so give it their start as its `key`. Queued, so it does not cut off the period VoiceOver is
 * reading out.
 */
export function NotLoaded({ unread }: { unread: Message | null }) {
  const { t, i18n } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const isShown = useDeferredLoading(unread !== null, 1000);
  const text = unread === null ? '' : say(unread, t, i18n.language);
  // Calendar after calendar goes from it: that is to see, and not said each time.
  const latest = useRef(text);
  useEffect(() => {
    latest.current = text;
  }, [text]);
  // Nor again where the calendars shown are others, and the same one is still missing.
  const said = useRef('');
  useEffect(() => {
    if (!isShown || latest.current === '' || latest.current === said.current) return;
    said.current = latest.current;
    AccessibilityInfo.announceForAccessibilityWithOptions(latest.current, { queue: true });
  }, [isShown]);
  return isShown && text !== '' ? (
    <Text style={styles.notice} accessibilityRole="text">
      {text}
    </Text>
  ) : null;
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    notice: { fontSize: 15, color: c.textSecondary, paddingHorizontal: 16, paddingVertical: 8 },
  });
