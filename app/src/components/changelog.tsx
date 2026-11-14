import { StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { formatDate } from '@/services/format';

import bundled from '../../public/changelog.json';

export type Release = { id: string; date: string; title: string; items: string[] };

/**
 * What changed, release by release, newest first. The file ships twice: inside
 * the bundle (what this copy of the app is) and at /changelog.json on the
 * site (what the newest build is), which is how an update can say what it brings.
 * Add an entry at the top with every deploy people will notice.
 */
export const CHANGELOG: Release[] = bundled.releases;

/** The releases in `latest` that this copy of the app does not have yet. */
export function newerThanBundled(latest: Release[]): Release[] {
  const mine = CHANGELOG[0]?.id;
  const at = latest.findIndex((r) => r.id === mine);
  return at === -1 ? latest.slice(0, 1) : latest.slice(0, at);
}

export function ReleaseNotes({ releases }: { releases: Release[] }) {
  const theme = useTheme();
  return (
    <View style={styles.list}>
      {releases.map((r) => (
        <View key={r.id} style={styles.release}>
          <View style={styles.head}>
            <ThemedText type="semibold" style={styles.title}>
              {r.title}
            </ThemedText>
            <ThemedText type="caption" themeColor="textMuted">
              {formatDate(r.date)}
            </ThemedText>
          </View>
          {r.items.map((item) => (
            <View key={item} style={styles.item}>
              <View style={[styles.dot, { backgroundColor: theme.accent }]} />
              <ThemedText type="small" themeColor="textSecondary" style={styles.itemText}>
                {item}
              </ThemedText>
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: Spacing.three + Spacing.one },
  release: { gap: Spacing.two },
  head: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: Spacing.two },
  title: { flex: 1 },
  item: { flexDirection: 'row', gap: Spacing.two + Spacing.half, alignItems: 'flex-start' },
  dot: { width: 6, height: 6, borderRadius: 3, marginTop: 7 },
  itemText: { flex: 1, lineHeight: 20 },
});
