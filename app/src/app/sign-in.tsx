import { router } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { AuthFrame } from '@/components/auth-frame';
import { VersionTag } from '@/components/changelog';
import { Button } from '@/components/button';
import { Field, PasswordField } from '@/components/field';
import { InstallCard } from '@/components/install-card';
import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useSession } from '@/hooks/use-session';
import { useTheme } from '@/hooks/use-theme';
import { Presence } from '@/motion/presence';
import { Reveal } from '@/motion/reveal';
import { SnapMark } from '@/motion/snap-mark';
import { Tap } from '@/motion/tap';
import { API_URL, describeError } from '@/services/api';
import { signInDraft } from '@/services/draft';

export default function SignInScreen() {
  const theme = useTheme();
  const { signIn } = useSession();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!email.trim() || !password) {
      setError('Enter your email and password');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await signIn(email.trim(), password);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const forgot = () => {
    signInDraft.email = email.trim();
    router.push('/forgot-password');
  };

  return (
    <AuthFrame>
      <SnapMark size={76} />
      <Reveal delay={240} y={10}>
        <ThemedText type="displayLarge" style={styles.brand}>
          SnapClaim
        </ThemedText>
      </Reveal>
      <Reveal delay={340} y={8}>
        <ThemedText type="serifItalic" themeColor="textMuted" style={styles.tagline}>
          Snap the bill. Clear the claim.
        </ThemedText>
      </Reveal>
      <Reveal delay={400} y={6}>
        <VersionTag style={styles.version} />
      </Reveal>

      <Reveal delay={420} y={16} style={styles.form}>
        <Field
          label="Work email"
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          autoComplete="email"
          keyboardType="email-address"
          textContentType="username"
          placeholder="you@company.com"
          onSubmitEditing={submit}
        />
        <View style={styles.passwordBlock}>
          <PasswordField label="Password" value={password} onChangeText={setPassword} autoComplete="password" textContentType="password" placeholder="••••••••" onSubmitEditing={submit} />
          <Tap accessibilityRole="link" hitSlop={8} scale={0.97} onPress={forgot} outerStyle={styles.forgotOuter} style={styles.forgot}>
            <ThemedText type="smallSemi" style={{ color: theme.accentStrong }}>
              Forgot password?
            </ThemedText>
          </Tap>
        </View>
        <Presence visible={error !== null} y={6}>
          <ThemedText type="small" style={[styles.error, { color: theme.danger, backgroundColor: theme.dangerSoft }]}>
            {error}
          </ThemedText>
        </Presence>
        <Button title="Sign in" onPress={submit} loading={busy} />
      </Reveal>

      <Reveal delay={560} y={0} style={styles.install}>
        <InstallCard />
      </Reveal>
      <Reveal delay={620} y={0}>
        <ThemedText type="small" themeColor="textMuted" style={styles.footer}>
          Ask your administrator for an account. Connected to {API_URL.replace(/^https?:\/\//, '')}.
        </ThemedText>
      </Reveal>
    </AuthFrame>
  );
}

const styles = StyleSheet.create({
  brand: { marginTop: Spacing.three },
  tagline: { marginBottom: Spacing.one, fontSize: 19, lineHeight: 26 },
  version: { marginBottom: Spacing.four, textAlign: 'center' },
  form: { width: '100%', gap: Spacing.three },
  passwordBlock: { gap: Spacing.two },
  forgotOuter: { alignSelf: 'flex-end' },
  forgot: { paddingVertical: Spacing.one, paddingHorizontal: Spacing.one },
  error: { paddingHorizontal: Spacing.three, paddingVertical: Spacing.two, borderRadius: 14, overflow: 'hidden' },
  footer: { textAlign: 'center', marginTop: Spacing.four, lineHeight: 20 },
  install: { width: '100%', marginHorizontal: -Spacing.three, marginTop: Spacing.two },
});
