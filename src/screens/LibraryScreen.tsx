import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';

import { errorMessage } from '@aperio/shared';

import { libraryLicence } from '../api/about';
import { useOpenPage } from '../intl/openLink';
import type { RootStackScreenProps } from '../navigation/types';
import { useThemedStyles, type ThemeColors } from '../theme';

// The licence of one library, paragraph by paragraph: VoiceOver and TalkBack move through it
// one at a time, and a long text does not become one element nobody can navigate.

export default function LibraryScreen({ route }: RootStackScreenProps<'Library'>) {
  const { at, library } = route.params;
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const openPage = useOpenPage();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let left = false;
    libraryLicence(at).then(
      (told) => {
        if (!left) setText(told ?? '');
      },
      (err: unknown) => {
        if (!left) setError(errorMessage(err));
      },
    );
    return () => {
      left = true;
    };
  }, [at]);

  const paragraphs = useMemo(
    () => text.split(/\n\s*\n/).filter((part) => part.trim() !== ''),
    [text],
  );
  const { licence, source, title } = library;
  return (
    <FlatList
      style={styles.screen}
      contentContainerStyle={styles.content}
      data={paragraphs}
      keyExtractor={(_, index) => String(index)}
      ListHeaderComponent={
        <View style={styles.head}>
          <Text style={styles.heading} accessibilityRole="header">
            {licence}
          </Text>
          {error && (
            <Text
              style={styles.error}
              accessibilityRole="alert"
              accessibilityLiveRegion="assertive"
            >
              {error}
            </Text>
          )}
        </View>
      }
      renderItem={({ item }) => (
        <Text style={styles.text} selectable>
          {item}
        </Text>
      )}
      ListFooterComponent={
        source ? (
          <Pressable
            accessibilityRole="link"
            onPress={() => openPage(source)}
            style={({ pressed }) => [styles.link, pressed && styles.pressed]}
          >
            <Text style={styles.linkText}>
              {t('dialogs.settings.about.sourceOf', { title })}
            </Text>
          </Pressable>
        ) : undefined
      }
    />
  );
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: c.background },
    content: { padding: 16, gap: 12 },
    head: { gap: 12 },
    error: { fontSize: 15, color: c.danger },
    heading: { fontSize: 18, fontWeight: '700', color: c.textPrimary },
    text: { fontSize: 15, lineHeight: 21, color: c.textPrimary },
    link: {
      paddingVertical: 14,
      paddingHorizontal: 18,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.surfaceAlt,
    },
    linkText: { fontSize: 16, fontWeight: '600', color: c.link },
    pressed: { opacity: 0.7 },
  });
