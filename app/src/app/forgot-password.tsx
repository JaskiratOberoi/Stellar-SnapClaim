import { router } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { AuthFrame } from '@/components/auth-frame';
import { Button } from '@/components/button';
import { Field } from '@/components/field';
import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { Presence } from '@/motion/presence';
import { Reveal } from '@/motion/reveal';
import { api, describeError } from '@/services/api';
import { signInDraft } from '@/services/draft';

type Delivery = 'email' | 'admin';

const back = () => (router.canGoBack() ? router.back() : router.replace('/sign-in'));

/**
 * Forgot password. One field, then one of two endings, chosen by the server:
 * a reset link in the inbox where mail is set up, otherwise a request that
 * lands with the people who manage the account. The wording never says
 * whether the address has an account.
 */
export default function ForgotPasswordScreen() {
  const theme = useTheme();
  const [email, setEmail] = useState(signInDraft.email);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<Delivery | null>(null);

  const submit = async () => {
    const address = email.trim();
    if (!address.includes('@')) {
      setError('Enter the work email you sign in with');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ delivery: Delivery }>('/api/v1/auth/forgot-password', { body: { email: address }, auth: false });
      setSent(res.delivery);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  if (sent) {
    const byMail = sent === 'email';
    return (
      <AuthFrame>
        <Reveal y={10} style={styles.block}>
          <View style={[styles.badge, { backgroundColor: theme.accentSoft }]}>
            <SymbolView name={byMail ? { ios: 'envelope.fill', android: 'mail', web: 'mail' } : { ios: 'person.2.fill', android: 'support_agent', web: 'support_agent' }} size={26} tintColor={theme.accentStrong} />
          </View>
          <ThemedText type="display" style={styles.title}>
            {byMail ? 'Check your inbox' : 'Your administrator has it'}
          </ThemedText>
          <ThemedText themeColor="textSecondary" style={styles.lead}>
            {byMail
              ? `If ${email.trim()} has a SnapClaim account, a reset link is on its way. It works once, for 30 minutes.`
              : `If ${email.trim()} has a SnapClaim account, the people who manage it can now see you need a new password. They will set a temporary one and pass it to you.`}
          </ThemedText>
          <ThemedText type="small" themeColor="textMuted" style={styles.lead}>
            {byMail ? 'Nothing after a minute? Look in spam, or ask again.' : 'Once you are in, change it under Settings, Account.'}
          </ThemedText>
          <Button title="Back to sign in" onPress={() => router.replace('/sign-in')} style={styles.wide} />
          {byMail ? <Button title="Send it again" variant="ghost" onPress={() => setSent(null)} /> : null}
        </Reveal>
      </AuthFrame>
    );
  }

  return (
    <AuthFrame>
      <Reveal y={10} style={styles.block}>
        <ThemedText type="display" style={styles.title}>
          Forgot your password?
        </ThemedText>
        <ThemedText themeColor="textSecondary" style={styles.lead}>
          Enter the work email you sign in with and we will get you back in.
        </ThemedText>
      </Reveal>
      <Reveal delay={80} y={14} style={styles.form}>
        <Field
          label="Work email"
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          autoComplete="email"
          keyboardType="email-address"
          textContentType="username"
          placeholder="you@company.com"
          autoFocus
          onSubmitEditing={submit}
        />
        <Presence visible={error !== null} y={6}>
          <ThemedText type="small" style={[styles.error, { color: theme.danger, backgroundColor: theme.dangerSoft }]}>
            {error}
          </ThemedText>
        </Presence>
        <Button title="Reset my password" onPress={submit} loading={busy} />
        <Button title="Back to sign in" variant="ghost" onPress={back} />
      </Reveal>
    </AuthFrame>
  );
}

const styles = StyleSheet.create({
  block: { width: '100%', alignItems: 'center', gap: Spacing.two },
  badge: { width: 64, height: 64, borderRadius: 32, alignItems: 'center', justifyContent: 'center', marginBottom: Spacing.two },
  title: { textAlign: 'center' },
  lead: { textAlign: 'center', lineHeight: 24, marginBottom: Spacing.two },
  form: { width: '100%', gap: Spacing.three, marginTop: Spacing.two },
  error: { paddingHorizontal: Spacing.three, paddingVertical: Spacing.two, borderRadius: 14, overflow: 'hidden' },
  wide: { alignSelf: 'stretch', marginTop: Spacing.two },
});
