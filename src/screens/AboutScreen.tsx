import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';

import { errorMessage, type About } from '@aperio/shared';

import { about, appVersion } from '../api/about';
import { useOpenPage } from '../intl/openLink';
import type { RootStackScreenProps } from '../navigation/types';
import { useThemedStyles, type ThemeColors } from '../theme';

const WEBSITE = 'https://aperiocal.app';
const SOURCE_CODE = 'https://github.com/aperio-cal';

// Settings → Über Aperio: its version and licence, and the libraries in it. A list, as there
// are some hundreds; each row opens the licence of one (LibraryScreen).

export default function AboutScreen({ navigation }: RootStackScreenProps<'About'>) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const openPage = useOpenPage();
  const [told, setTold] = useState<About | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let left = false;
    about().then(
      (said) => {
        if (!left) setTold(said);
      },
      (err: unknown) => {
        if (!left) setError(errorMessage(err));
      },
    );
    return () => {
      left = true;
    };
  }, []);

  const { version, build } = appVersion();
  const shown = build ? `${version} (${build})` : version;
  const page = (key: 'website' | 'sourceCode', url: string) => (
    <Pressable
      accessibilityRole="link"
      onPress={() => openPage(url)}
      style={({ pressed }) => [styles.link, pressed && styles.pressed]}
    >
      <Text style={styles.linkText}>{t(`dialogs.settings.about.${key}`)}</Text>
    </Pressable>
  );
  return (
    <FlatList
      style={styles.screen}
      contentContainerStyle={styles.content}
      data={told?.libraries ?? []}
      keyExtractor={(_, at) => String(at)}
      ListHeaderComponent={
        <View style={styles.head}>
          {told && (
            <Text style={styles.text}>
              {t('dialogs.settings.about.version', { version: shown, core: told.core })}
            </Text>
          )}
          {error && (
            <Text
              style={styles.error}
              accessibilityRole="alert"
              accessibilityLiveRegion="assertive"
            >
              {error}
            </Text>
          )}
          <Text style={styles.text}>{t('dialogs.settings.about.licence')}</Text>
          {page('website', WEBSITE)}
          {page('sourceCode', SOURCE_CODE)}
          <Text style={styles.heading} accessibilityRole="header">
            {t('dialogs.settings.about.libraries')}
          </Text>
          <Text style={styles.hint}>{t('dialogs.settings.about.librariesHint')}</Text>
        </View>
      }
      renderItem={({ item, index }) => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('dialogs.settings.about.library', {
            title: item.title,
            licence: item.licence,
          })}
          onPress={() => navigation.navigate('Library', { at: index, library: item })}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          <Text style={styles.linkText}>{item.title}</Text>
          <Text style={styles.hint}>{item.licence}</Text>
        </Pressable>
      )}
    />
  );
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: c.background },
    content: { padding: 16, gap: 8 },
    head: { gap: 12, paddingBottom: 4 },
    text: { fontSize: 16, color: c.textPrimary },
    error: { fontSize: 16, color: c.danger },
    heading: { fontSize: 18, fontWeight: '700', color: c.textPrimary, marginTop: 8 },
    hint: { fontSize: 14, color: c.textSecondary },
    link: {
      paddingVertical: 14,
      paddingHorizontal: 18,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.surfaceAlt,
    },
    row: {
      paddingVertical: 10,
      paddingHorizontal: 18,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: c.border,
    },
    linkText: { fontSize: 16, fontWeight: '600', color: c.link },
    pressed: { opacity: 0.7 },
  });
