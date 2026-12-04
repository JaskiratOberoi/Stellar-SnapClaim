import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { Chip } from '@/components/chip';
import { Field } from '@/components/field';
import { Card } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Radius, Spacing, Tones, type ToneName } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { Tap } from '@/motion/tap';
import { api, describeError } from '@/services/api';
import { formatDateTime } from '@/services/format';
import type { ClaimComment, ClaimDetail } from '@/services/types';

type Props = {
  claimId: string;
  comments: ClaimComment[];
  /** The claim's receipts in order, so a comment can be about "receipt 2" and say so. */
  receiptIds: string[];
  /** Who will read a comment written here, for the empty state: "your approvers" or a first name. */
  reader: string;
  /** The claim as it stands once a comment has been posted. */
  onPosted: (detail: ClaimDetail) => void;
  /** Bring a receipt into view when its comment's tag is pressed. */
  onShowReceipt?: (index: number) => void;
};

const TAG: Record<ClaimComment['author_tag'], { label: string; tone: ToneName }> = {
  submitter: { label: 'Submitter', tone: 'sage' },
  approver: { label: 'Approver', tone: 'indigo' },
  admin: { label: 'Admin', tone: 'plum' },
  viewer: { label: 'Viewer', tone: 'tan' },
};

/**
 * The conversation about a claim, between whoever filed it and whoever looks
 * at it. A comment is about the expense or about one of its receipts; a reply
 * sits under the comment it answers. Nothing here is edited or removed later.
 */
export function Comments({ claimId, comments, receiptIds, reader, onPosted, onShowReceipt }: Props) {
  const theme = useTheme();
  const [text, setText] = useState('');
  // What the next comment is about: the expense (null) or a receipt; or the comment it answers.
  const [about, setAbout] = useState<string | null>(null);
  const [replyTo, setReplyTo] = useState<ClaimComment | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const roots = comments.filter((c) => c.parent_id === null);
  const repliesTo = (id: string) => comments.filter((c) => c.parent_id === id);

  const post = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const detail = await api<ClaimDetail>(`/api/v1/claims/${claimId}/comments`, {
        body: { body: text.trim(), receipt_id: replyTo ? null : about, parent_id: replyTo?.id ?? null },
      });
      setText('');
      setReplyTo(null);
      setAbout(null);
      onPosted(detail);
    } catch (err) {
      setProblem(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const one = (c: ClaimComment) => {
    const tag = TAG[c.author_tag];
    const receipt = c.receipt_id ? receiptIds.indexOf(c.receipt_id) : -1;
    return (
      <View style={styles.comment}>
        <View style={styles.head}>
          <ThemedText type="smallSemi" numberOfLines={1} style={styles.name}>
            {c.mine ? 'You' : c.author_name}
          </ThemedText>
          <View style={[styles.tag, { backgroundColor: Tones[tag.tone].soft }]}>
            <ThemedText type="caption" style={{ color: Tones[tag.tone].ink, fontWeight: 600 }}>
              {tag.label}
            </ThemedText>
          </View>
          {c.is_new ? (
            <View style={[styles.tag, { backgroundColor: theme.warningSoft }]}>
              <ThemedText type="caption" style={{ color: theme.warning, fontWeight: 600 }}>
                New
              </ThemedText>
            </View>
          ) : null}
          <ThemedText type="caption" themeColor="textMuted" style={styles.when}>
            {formatDateTime(c.created_at)}
          </ThemedText>
        </View>
        {receipt >= 0 ? (
          <Tap accessibilityRole="button" disabled={!onShowReceipt} hitSlop={4} scale={0.97} onPress={() => onShowReceipt?.(receipt)} style={styles.aboutTag}>
            <ThemedText type="caption" style={{ color: theme.accentStrong, fontWeight: 600 }}>
              About receipt{receiptIds.length > 1 ? ` ${receipt + 1}` : ''}
            </ThemedText>
          </Tap>
        ) : null}
        <ThemedText type="small" style={styles.body} selectable>
          {c.body}
        </ThemedText>
      </View>
    );
  };

  return (
    <Card style={styles.card}>
      {roots.length === 0 ? (
        <ThemedText type="small" themeColor="textSecondary">
          No comments yet. Ask a question or leave a note here and {reader} will see it.
        </ThemedText>
      ) : null}
      {roots.map((root, i) => (
        <View key={root.id} style={[styles.thread, { borderTopColor: theme.border, borderTopWidth: i === 0 ? 0 : StyleSheet.hairlineWidth }]}>
          {one(root)}
          {repliesTo(root.id).map((r) => (
            <View key={r.id} style={[styles.reply, { borderLeftColor: theme.border }]}>
              {one(r)}
            </View>
          ))}
          <Tap accessibilityRole="button" hitSlop={6} scale={0.97} onPress={() => setReplyTo(replyTo?.id === root.id ? null : root)} style={styles.replyLink}>
            <ThemedText type="caption" style={{ color: theme.accentStrong, fontWeight: 600 }}>
              {replyTo?.id === root.id ? 'Not replying' : 'Reply'}
            </ThemedText>
          </Tap>
        </View>
      ))}

      <View style={[styles.composer, { borderTopColor: theme.border, borderTopWidth: roots.length === 0 ? 0 : StyleSheet.hairlineWidth }]}>
        {replyTo ? (
          <ThemedText type="caption" themeColor="textSecondary" numberOfLines={2}>
            Replying to {replyTo.mine ? 'your comment' : replyTo.author_name}: “{replyTo.body}”
          </ThemedText>
        ) : receiptIds.length > 0 ? (
          <View style={styles.aboutRow}>
            <Chip label="The expense" selected={about === null} onPress={() => setAbout(null)} />
            {receiptIds.map((id, i) => (
              <Chip key={id} label={receiptIds.length > 1 ? `Receipt ${i + 1}` : 'The receipt'} selected={about === id} onPress={() => setAbout(id)} />
            ))}
          </View>
        ) : null}
        <Field label={replyTo ? 'Your reply' : 'Add a comment'} value={text} onChangeText={setText} placeholder={replyTo ? 'Write your reply' : 'A question, or something the other person should know'} multiline maxLength={2000} />
        {problem ? (
          <ThemedText type="small" style={{ color: theme.danger }}>
            {problem}
          </ThemedText>
        ) : null}
        <View style={styles.send}>
          <Button title={replyTo ? 'Reply' : 'Comment'} compact icon={{ ios: 'paperplane.fill', android: 'send', web: 'send' }} loading={busy} disabled={busy || !text.trim()} onPress={post} />
        </View>
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  card: { gap: 0 },
  thread: { gap: Spacing.two, paddingVertical: Spacing.two + Spacing.half },
  comment: { gap: Spacing.half },
  head: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: Spacing.one + Spacing.half },
  name: { flexShrink: 1 },
  tag: { paddingHorizontal: Spacing.two, paddingVertical: 1, borderRadius: Radius.pill },
  when: { marginLeft: 'auto' },
  aboutTag: { alignSelf: 'flex-start' },
  body: { lineHeight: 21 },
  reply: { marginLeft: Spacing.two, paddingLeft: Spacing.three, borderLeftWidth: 2 },
  replyLink: { alignSelf: 'flex-start' },
  composer: { gap: Spacing.two, paddingTop: Spacing.two + Spacing.half },
  aboutRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  send: { flexDirection: 'row', justifyContent: 'flex-end' },
});
