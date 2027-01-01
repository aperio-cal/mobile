import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AccessibilityInfo,
  Alert,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { errorMessage } from '@aperio/shared';

import { SelectFieldButton } from '../components/SelectFieldButton';
import {
  selfTest,
  selfTestCalendars,
  selfTestReport,
  selfTestWords,
  type SelfTestState,
} from '../state/selfTest';
import { useThemedStyles, type ThemeColors } from '../theme';

// Settings → Logs → the self-test of the series in the phone's own calendars
// (state/selfTest.ts). It goes on by itself once started; the screen asks how far it is.

const ASK_AGAIN_MS = 1000;

export default function SelfTestScreen() {
  const { i18n } = useTranslation();
  const words = selfTestWords(i18n.language);
  const styles = useThemedStyles(makeStyles);
  const [calendars, setCalendars] = useState<{ id: string; name: string }[] | null>(null);
  const [chosen, setChosen] = useState('');
  const [state, setState] = useState<SelfTestState | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let left = false;
    selfTestCalendars().then(
      (found) => {
        if (left) return;
        setCalendars(found);
        setChosen((id) => id || (found[0]?.id ?? ''));
      },
      () => {
        if (!left) setError(words.noAccess);
      },
    );
    // One that was started before the screen was left.
    selfTest().then(
      (now) => {
        if (!left) setState(now);
      },
      () => undefined,
    );
    return () => {
      left = true;
    };
  }, [words]);

  const running = state?.running === true;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      selfTest().then((now) => {
        setState(now);
        if (now.running) return;
        AccessibilityInfo.announceForAccessibility(words.done(now.steps - now.differs, now.steps));
      }, () => undefined);
    }, ASK_AGAIN_MS);
    return () => clearInterval(timer);
  }, [running, words]);

  const start = useCallback(async () => {
    setError(null);
    try {
      setState(await selfTest(chosen));
      AccessibilityInfo.announceForAccessibility(words.started);
    } catch (err) {
      const why = words.failed(errorMessage(err));
      setError(why);
      AccessibilityInfo.announceForAccessibility(why);
    }
  }, [chosen, words]);

  const ask = () => {
    const name = calendars?.find((it) => it.id === chosen)?.name ?? '';
    Alert.alert(words.ask, words.askBody(name), [
      { text: words.cancel, style: 'cancel' },
      { text: words.go, onPress: () => void start() },
    ]);
  };

  const share = (told: SelfTestState) =>
    Share.share({ message: selfTestReport(told) }).catch((err: unknown) =>
      AccessibilityInfo.announceForAccessibility(words.failed(errorMessage(err))),
    );

  const button = (label: string, onPress: () => void) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [styles.button, pressed && styles.pressed]}
    >
      <Text style={styles.buttonText} importantForAccessibility="no">
        {label}
      </Text>
    </Pressable>
  );

  const ended = state !== null && !running && state.report !== '' ? state : null;
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.text}>{words.hint}</Text>
      <Text style={styles.text}>{words.which}</Text>
      {error !== null && <Text style={styles.error}>{error}</Text>}
      {calendars?.length === 0 && <Text style={styles.error}>{words.noCalendar}</Text>}
      {calendars !== null && calendars.length > 0 && !running && (
        <View style={styles.section}>
          <SelectFieldButton
            label={words.calendar}
            value={chosen}
            options={calendars.map(({ id, name }) => ({ value: id, label: name }))}
            onChange={setChosen}
          />
          {button(words.start, ask)}
        </View>
      )}
      {running && <Text style={styles.text}>{words.running(state.done, state.of)}</Text>}
      {ended && (
        <View style={styles.section}>
          <Text style={styles.text}>{words.done(ended.steps - ended.differs, ended.steps)}</Text>
          {ended.left > 0 && <Text style={styles.error}>{words.left}</Text>}
          {button(words.share, () => void share(ended))}
          <Text style={styles.heading} accessibilityRole="header">
            {words.report}
          </Text>
          {ended.report
            .split('\n')
            .filter(Boolean)
            .map((line, at) => (
              <Text key={at} style={styles.line} selectable>
                {line}
              </Text>
            ))}
        </View>
      )}
    </ScrollView>
  );
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: c.background },
    content: { padding: 16, gap: 16 },
    section: { gap: 12 },
    text: { fontSize: 15, color: c.textPrimary, lineHeight: 21 },
    error: { fontSize: 15, color: c.danger, lineHeight: 21 },
    heading: { fontSize: 17, fontWeight: '700', color: c.textLabel },
    line: { fontSize: 13, color: c.textPrimary, lineHeight: 18 },
    button: {
      paddingVertical: 14,
      paddingHorizontal: 18,
      borderRadius: 10,
      backgroundColor: c.accent,
      alignItems: 'center',
    },
    buttonText: { fontSize: 16, fontWeight: '700', color: c.textOnAccent },
    pressed: { opacity: 0.7 },
  });
