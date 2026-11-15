import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { Card } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { describeError, downloadFile } from '@/services/api';
import type { MonthFile } from '@/services/types';

type Props = {
  title: string;
  files: MonthFile[];
  /** What each kind of file holds, in a line. */
  about: Record<MonthFile['kind'], string>;
  /** Told when a download fails (with the reason) and when one starts (with null). */
  onProblem: (message: string | null) => void;
};

const NAME: Record<MonthFile['kind'], string> = { xlsx: 'Excel summary', pdf: 'Claims with receipts, PDF' };

/** A person's month as files, each with a button that downloads it (web) or opens the share sheet (phone). */
export function FilesCard({ title, files, about, onProblem }: Props) {
  const theme = useTheme();
  const [opening, setOpening] = useState<string | null>(null);

  const open = async (file: MonthFile) => {
    setOpening(file.kind);
    onProblem(null);
    try {
      await downloadFile(file.path, file.name);
    } catch (err) {
      onProblem(describeError(err));
    } finally {
      setOpening(null);
    }
  };

  return (
    <Card style={styles.files}>
      <ThemedText type="caption" themeColor="textSecondary" style={styles.title}>
        {title}
      </ThemedText>
      {files.map((file) => (
        <View key={file.kind} style={[styles.file, { borderTopColor: theme.border }]}>
          <SymbolView
            name={file.kind === 'xlsx' ? { ios: 'tablecells', android: 'table_chart', web: 'table_chart' } : { ios: 'doc.richtext', android: 'picture_as_pdf', web: 'picture_as_pdf' }}
            size={20}
            tintColor={theme.textSecondary}
          />
          <View style={styles.text}>
            <ThemedText type="small">{NAME[file.kind]}</ThemedText>
            <ThemedText type="caption" themeColor="textMuted">
              {about[file.kind]}
            </ThemedText>
          </View>
          <Button title={Platform.OS === 'web' ? 'Download' : 'Open'} variant="secondary" compact loading={opening === file.kind} disabled={opening !== null && opening !== file.kind} onPress={() => open(file)} />
        </View>
      ))}
    </Card>
  );
}

const styles = StyleSheet.create({
  files: { padding: 0, gap: 0, overflow: 'hidden' },
  title: { fontWeight: 600, paddingHorizontal: Spacing.three, paddingVertical: Spacing.two },
  file: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three, paddingHorizontal: Spacing.three, paddingVertical: Spacing.two + Spacing.half, borderTopWidth: StyleSheet.hairlineWidth },
  text: { flex: 1, gap: Spacing.half },
});
