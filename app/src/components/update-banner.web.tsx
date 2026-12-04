import { SymbolView } from 'expo-symbols';
import { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Button } from '@/components/button';
import { newerThanBundled, ReleaseNotes, VERSION, type Release } from '@/components/changelog';
import { ThemedText } from '@/components/themed-text';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { Presence } from '@/motion/presence';

const CHECK_EVERY = 30 * 60 * 1000;

/**
 * Registers the service worker and watches for a newer build. When one has
 * installed and is waiting, a dialog says so and lists what the update brings,
 * read from the site's own changelog. "Update now" swaps the worker and
 * reloads; "Later" leaves a pill at the top to do it when convenient. It also
 * checks whenever the page comes back into view, so the installed app notices
 * a deploy promptly.
 */
export function UpdateBanner() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  const [notes, setNotes] = useState<Release[]>([]);
  // The version the waiting build is, as the site's changelog names it.
  const [newest, setNewest] = useState<string | null>(null);
  const [later, setLater] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    let reg: ServiceWorkerRegistration | null = null;
    let cancelled = false;
    const found = (worker: ServiceWorker) => {
      // What does the waiting build bring? Ask the site, never the cache.
      fetch('/changelog.json', { cache: 'no-store' })
        .then((r) => (r.ok ? (r.json() as Promise<{ releases: Release[] }>) : null))
        .then((j) => {
          if (cancelled || !j?.releases) return;
          setNotes(newerThanBundled(j.releases));
          setNewest(j.releases[0]?.version ?? null);
        })
        .catch(() => undefined)
        .finally(() => {
          if (!cancelled) setWaiting(worker);
        });
    };
    const watch = (r: ServiceWorkerRegistration) => {
      if (r.waiting && navigator.serviceWorker.controller) found(r.waiting);
      r.addEventListener('updatefound', () => {
        const next = r.installing;
        if (!next) return;
        next.addEventListener('statechange', () => {
          if (next.state === 'installed' && navigator.serviceWorker.controller) found(next);
        });
      });
    };
    navigator.serviceWorker
      .register('/sw.js')
      .then((r) => {
        if (cancelled) return;
        reg = r;
        watch(r);
      })
      .catch(() => undefined);
    const check = () => {
      if (document.visibilityState === 'visible') reg?.update().catch(() => undefined);
    };
    const timer = setInterval(check, CHECK_EVERY);
    document.addEventListener('visibilitychange', check);
    // The new worker has taken over: load the new build.
    let reloading = false;
    const onChange = () => {
      if (reloading) return;
      reloading = true;
      window.location.reload();
    };
    navigator.serviceWorker.addEventListener('controllerchange', onChange);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      navigator.serviceWorker.removeEventListener('controllerchange', onChange);
    };
  }, []);

  const dialog = waiting !== null && !later;
  // Named only when it really is a later version; a rebuild of the same one is just "an update".
  const brings = newest && newest !== VERSION ? newest : null;

  // Escape is "Later".
  useEffect(() => {
    if (!dialog) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLater(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dialog]);

  const update = () => {
    if (!waiting) return;
    setBusy(true);
    waiting.postMessage({ type: 'SKIP_WAITING' });
    // If the worker never takes over (an odd browser), a plain reload still picks the build up.
    setTimeout(() => window.location.reload(), 4000);
  };

  return (
    <>
      <View style={[styles.pillRoot, { top: insets.top + Spacing.two }]} pointerEvents="box-none">
        <Presence visible={waiting !== null && later} y={-16}>
          <View accessibilityLiveRegion="polite" style={[styles.pill, { backgroundColor: theme.text, shadowColor: theme.shadow }]}>
            <SymbolView name={{ ios: 'sparkles', android: 'auto_awesome', web: 'auto_awesome' }} size={16} tintColor={theme.textOnAccent} />
            <ThemedText type="smallSemi" style={{ color: theme.textOnAccent }} numberOfLines={1}>
              {brings ? `Version ${brings} is ready` : 'A new version is ready'}
            </ThemedText>
            <Button title="Update" compact loading={busy} onPress={update} style={styles.pillButton} />
          </View>
        </Presence>
      </View>

      {dialog ? <View style={[StyleSheet.absoluteFill, styles.scrim, { backgroundColor: theme.scrim }]} /> : null}
      <View style={[StyleSheet.absoluteFill, styles.centre]} pointerEvents="box-none">
        <Presence visible={dialog} y={18}>
          <View accessibilityRole="alert" accessibilityViewIsModal style={[styles.card, { backgroundColor: theme.surface, shadowColor: theme.shadow, maxHeight: height - 64 }]}>
            <View style={styles.cardHead}>
              <View style={[styles.badge, { backgroundColor: theme.accentSoft }]}>
                <SymbolView name={{ ios: 'sparkles', android: 'auto_awesome', web: 'auto_awesome' }} size={22} tintColor={theme.accentStrong} />
              </View>
              <View style={styles.cardTitles}>
                <ThemedText type="serif">{brings ? `SnapClaim ${brings} is ready` : 'SnapClaim has an update'}</ThemedText>
                <ThemedText type="small" themeColor="textMuted">
                  {VERSION ? `You have version ${VERSION}. ` : ''}It takes a second, and you stay signed in.
                </ThemedText>
              </View>
            </View>
            <ScrollView style={styles.notes} contentContainerStyle={styles.notesInner}>
              {notes.length > 0 ? (
                <ReleaseNotes releases={notes} />
              ) : (
                <ThemedText type="small" themeColor="textSecondary">
                  Fixes and small improvements.
                </ThemedText>
              )}
            </ScrollView>
            <View style={styles.actions}>
              <Button title="Later" variant="ghost" onPress={() => setLater(true)} />
              <Button title="Update now" icon={{ ios: 'arrow.clockwise', android: 'refresh', web: 'refresh' }} loading={busy} onPress={update} />
            </View>
          </View>
        </Presence>
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  pillRoot: { position: 'absolute', left: 0, right: 0, alignItems: 'center', zIndex: 20 },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two + Spacing.half,
    paddingLeft: Spacing.three,
    paddingRight: Spacing.one + Spacing.half,
    paddingVertical: Spacing.one + Spacing.half,
    borderRadius: Radius.pill,
    shadowOpacity: 0.25,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    maxWidth: 420,
  },
  pillButton: { minHeight: 32 },
  scrim: { zIndex: 30 },
  centre: { alignItems: 'center', justifyContent: 'center', padding: Spacing.three, zIndex: 31 },
  card: {
    width: '100%',
    maxWidth: 440,
    borderRadius: Radius.large,
    padding: Spacing.four,
    gap: Spacing.three,
    shadowOpacity: 0.24,
    shadowRadius: 40,
    shadowOffset: { width: 0, height: 20 },
  },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three },
  badge: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
  cardTitles: { flex: 1, gap: Spacing.half },
  notes: { flexGrow: 0 },
  notesInner: { paddingVertical: Spacing.one },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap' },
});
