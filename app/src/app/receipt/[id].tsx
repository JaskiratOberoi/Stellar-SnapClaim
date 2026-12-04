import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Linking, Platform, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ReceiptZoom } from '@/components/receipt-zoom';
import { ErrorNote, Loading, Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useRequest } from '@/hooks/use-request';
import { useTheme } from '@/hooks/use-theme';
import { Sheet } from '@/motion/sheet';
import { api, describeError, downloadFile, receiptImageUrl } from '@/services/api';
import { formatDateTime, receiptFileName } from '@/services/format';
import type { Receipt } from '@/services/types';

/** One receipt on its own: large, zoomable under the pointer or a tap, and with a copy to download. */
export default function ReceiptScreen() {
  const theme = useTheme();
  // `name` is what a downloaded copy is called; the claim screen passes "Receipt-claim-12".
  const { id, name } = useLocalSearchParams<{ id: string; name?: string }>();
  const { data, error, reload } = useRequest(() => api<Receipt>(`/api/v1/receipts/${id}`), [id]);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const url = receiptImageUrl(id);
  const pdf = data?.content_type === 'application/pdf';

  const download = async () => {
    if (!data) return;
    setSaving(true);
    setProblem(null);
    try {
      await downloadFile(`/api/v1/receipts/${id}/download`, receiptFileName(data, typeof name === 'string' ? name : undefined));
    } catch (err) {
      setProblem(describeError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Sheet>
      <Screen title="Receipt" subtitle={data ? `${Math.round(data.byte_size / 1024)} KB · ${formatDateTime(data.created_at)}` : undefined} back>
        {error ? <ErrorNote message={error} onRetry={reload} /> : null}
        {!data && !error ? <Loading /> : null}
        {pdf ? (
          <View style={styles.pdf}>
            <ThemedText themeColor="textSecondary">PDF receipt</ThemedText>
            <Button title={Platform.OS === 'web' ? 'Open in new tab' : 'Open'} onPress={() => Linking.openURL(url)} />
          </View>
        ) : data ? (
          <ReceiptZoom uri={url} style={styles.image} />
        ) : null}
        {data ? (
          <View style={styles.foot}>
            <View style={styles.footText}>
              {pdf ? null : (
                <ThemedText type="small" themeColor="textSecondary">
                  {Platform.OS === 'web' ? 'Move the pointer over the receipt, or tap it, to zoom in. Drag to move around.' : 'The whole receipt, fitted to the screen.'}
                </ThemedText>
              )}
              {data.extraction_status === 'done' && data.extraction ? (
                <ThemedText type="small" themeColor="textMuted">
                  Read from the receipt: {[data.extraction.vendor, data.extraction.spent_on, data.extraction.total !== null ? `${data.extraction.currency ?? ''} ${data.extraction.total}` : null].filter(Boolean).join(' · ')}
                </ThemedText>
              ) : null}
              {problem ? (
                <ThemedText type="small" style={{ color: theme.danger }}>
                  {problem}
                </ThemedText>
              ) : null}
            </View>
            <Button title="Download" variant="secondary" compact icon={{ ios: 'square.and.arrow.down', android: 'download', web: 'download' }} loading={saving} onPress={download} />
          </View>
        ) : null}
      </Screen>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  image: { margin: Spacing.three, marginBottom: 0 },
  pdf: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: Spacing.three },
  foot: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three, padding: Spacing.three },
  footText: { flex: 1, gap: Spacing.half },
});
