import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { AuthFrame } from '@/components/auth-frame';
import { Button } from '@/components/button';
import { PasswordField } from '@/components/field';
import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useSession } from '@/hooks/use-session';
import { useTheme } from '@/hooks/use-theme';
import { CheckDraw } from '@/motion/check-draw';
import { Presence } from '@/motion/presence';
import { Reveal } from '@/motion/reveal';
import { api, ApiError, describeError } from '@/services/api';

type Stage = 'checking' | 'form' | 'expired' | 'done';

/** Where the mailed link lands: check it is still good, take a new password twice, done. */
export default function ResetPasswordScreen() {
  const theme = useTheme();
  const { user } = useSession();
  const { token } = useLocalSearchParams<{ token?: string }>();
  const [stage, setStage] = useState<Stage>('checking');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<{ valid: boolean }>('/api/v1/auth/reset-password/check', { body: { token: typeof token === 'string' ? token : '' }, auth: false })
      .then((r) => {
        if (!cancelled) setStage(r.valid ? 'form' : 'expired');
      })
      .catch(() => {
        // Could not ask: show the form and let the save say what is wrong.
        if (!cancelled) setStage('form');
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const submit = async () => {
    if (next.length < 8) return setError('Use at least 8 characters');
    if (next !== again) return setError('The two passwords do not match');
    setBusy(true);
    setError(null);
    try {
      await api('/api/v1/auth/reset-password', { body: { token, new_password: next }, auth: false });
      setStage('done');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'invalid_token') setStage('expired');
      else setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  // Signed in as someone already: home is the way out; otherwise the sign-in screen.
  const leave = () => router.replace(user ? '/' : '/sign-in');

  if (stage === 'checking') {
    return (
      <AuthFrame>
        <ActivityIndicator color={theme.accent} />
      </AuthFrame>
    );
  }

  if (stage === 'expired') {
    return (
      <AuthFrame>
        <Reveal y={10} style={styles.block}>
          <View style={[styles.badge, { backgroundColor: theme.warningSoft }]}>
            <SymbolView name={{ ios: 'clock.badge.exclamationmark', android: 'timer_off', web: 'timer_off' }} size={26} tintColor={theme.warning} />
          </View>
          <ThemedText type="display" style={styles.title}>
            This link has run out
          </ThemedText>
          <ThemedText themeColor="textSecondary" style={styles.lead}>
            A reset link works once, for 30 minutes, and a newer one replaces it. Ask for another and use that.
          </ThemedText>
          <Button title={user ? 'Back to SnapClaim' : 'Ask for a new link'} onPress={() => router.replace(user ? '/' : '/forgot-password')} style={styles.wide} />
        </Reveal>
      </AuthFrame>
    );
  }

  if (stage === 'done') {
    return (
      <AuthFrame>
        <Reveal y={10} style={styles.block}>
          <CheckDraw size={72} tone="green" />
          <ThemedText type="display" style={styles.title}>
            Password changed
          </ThemedText>
          <ThemedText themeColor="textSecondary" style={styles.lead}>
            Every device that was signed in has been signed out. Sign in with the new password.
          </ThemedText>
          <Button title={user ? 'Continue' : 'Sign in'} onPress={leave} style={styles.wide} />
        </Reveal>
      </AuthFrame>
    );
  }

  return (
    <AuthFrame>
      <Reveal y={10} style={styles.block}>
        <ThemedText type="display" style={styles.title}>
          Choose a new password
        </ThemedText>
        <ThemedText themeColor="textSecondary" style={styles.lead}>
          At least 8 characters. You will use it on every device from now on.
        </ThemedText>
      </Reveal>
      <Reveal delay={80} y={14} style={styles.form}>
        <PasswordField label="New password" value={next} onChangeText={setNext} autoComplete="new-password" textContentType="newPassword" autoFocus onSubmitEditing={submit} />
        <PasswordField label="Type it again" value={again} onChangeText={setAgain} autoComplete="new-password" textContentType="newPassword" onSubmitEditing={submit} />
        <Presence visible={error !== null} y={6}>
          <ThemedText type="small" style={[styles.error, { color: theme.danger, backgroundColor: theme.dangerSoft }]}>
            {error}
          </ThemedText>
        </Presence>
        <Button title="Save new password" onPress={submit} loading={busy} disabled={!next || !again} />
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
