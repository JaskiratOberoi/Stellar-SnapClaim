import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { Platform, StyleSheet, View, type ViewStyle } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { Tap } from '@/motion/tap';
import { webTransition } from '@/motion/transition';

const ROW = 52;

export type OrderItem = { id: string; label: string };

type Props = {
  items: OrderItem[];
  /** The ids in their new order, once a row is dropped somewhere else. */
  onReorder: (ids: string[]) => void;
  onRemove: (id: string) => void;
};

const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));

/**
 * A short numbered list whose order matters, reordered by dragging a row by
 * its grip: the row follows the finger or the pointer, the others step aside,
 * and the numbers renumber as it goes. Each row can also be taken out.
 */
export function OrderList({ items, onReorder, onRemove }: Props) {
  const theme = useTheme();
  // The row in hand: where it started and how far it has been carried. Nothing is reordered until it is dropped.
  const [drag, setDrag] = useState<{ id: string; from: number; startY: number; dy: number } | null>(null);
  const last = items.length - 1;
  const to = drag ? clamp(Math.round(drag.from + drag.dy / ROW), 0, last) : -1;

  /** The slot a row occupies right now: its own, or one aside to make room for the row in hand. */
  const slot = (index: number) => {
    if (!drag) return index;
    if (index === drag.from) return to;
    if (drag.from < to && index > drag.from && index <= to) return index - 1;
    if (drag.from > to && index >= to && index < drag.from) return index + 1;
    return index;
  };

  const drop = (from: number, dy: number) => {
    const landed = clamp(Math.round(from + dy / ROW), 0, last);
    setDrag(null);
    if (landed === from) return;
    const ids = items.map((i) => i.id);
    const [moved] = ids.splice(from, 1);
    ids.splice(landed, 0, moved);
    onReorder(ids);
  };

  const step = (from: number, by: number) => {
    const landed = clamp(from + by, 0, last);
    if (landed !== from) drop(from, (landed - from) * ROW);
  };

  return (
    <View style={[styles.list, { height: items.length * ROW, borderColor: theme.border, backgroundColor: theme.surface }, Platform.OS === 'web' ? (styles.noSelect as ViewStyle) : null]}>
      {items.map((item, index) => {
        const held = drag?.id === item.id;
        const top = held ? clamp(drag.from * ROW + drag.dy, 0, last * ROW) : slot(index) * ROW;
        return (
          <View
            key={item.id}
            style={[
              styles.row,
              { top, backgroundColor: theme.surface, borderBottomColor: theme.border, borderBottomWidth: !held && slot(index) === last ? 0 : StyleSheet.hairlineWidth },
              held ? [styles.held, { shadowColor: theme.shadow, borderColor: theme.accent }] : webTransition('top', 180),
            ]}>
            {/* The grip takes the touch for itself, so the page does not scroll under a drag. */}
            <View
              accessible
              accessibilityRole="adjustable"
              accessibilityLabel={`Reorder ${item.label}, level ${index + 1} of ${items.length}`}
              accessibilityHint="Drag up or down to change the order"
              accessibilityActions={[
                { name: 'increment', label: 'Move down' },
                { name: 'decrement', label: 'Move up' },
              ]}
              onAccessibilityAction={(e) => step(index, e.nativeEvent.actionName === 'increment' ? 1 : -1)}
              onStartShouldSetResponder={() => true}
              onMoveShouldSetResponder={() => true}
              onResponderTerminationRequest={() => false}
              onResponderGrant={(e) => setDrag({ id: item.id, from: index, startY: e.nativeEvent.pageY, dy: 0 })}
              onResponderMove={(e) => {
                const y = e.nativeEvent.pageY;
                setDrag((d) => (d ? { ...d, dy: y - d.startY } : d));
              }}
              onResponderRelease={(e) => drop(index, drag ? e.nativeEvent.pageY - drag.startY : 0)}
              onResponderTerminate={() => drop(index, drag ? drag.dy : 0)}
              style={[styles.grip, Platform.OS === 'web' ? (styles.gripWeb as ViewStyle) : null]}>
              <SymbolView name={{ ios: 'line.3.horizontal', android: 'drag_indicator', web: 'drag_indicator' }} size={20} tintColor={held ? theme.accent : theme.textMuted} />
            </View>
            <View style={[styles.number, { backgroundColor: held ? theme.accent : theme.backgroundElement }]}>
              <ThemedText type="caption" style={{ color: held ? '#FFFFFF' : theme.textSecondary, fontWeight: 600 }}>
                {slot(index) + 1}
              </ThemedText>
            </View>
            <ThemedText type="medium" numberOfLines={1} style={styles.label}>
              {item.label}
            </ThemedText>
            <Tap accessibilityRole="button" accessibilityLabel={`Remove ${item.label}`} hitSlop={8} scale={0.85} onPress={() => onRemove(item.id)} style={styles.remove}>
              <SymbolView name={{ ios: 'xmark', android: 'close', web: 'close' }} size={16} tintColor={theme.textMuted} />
            </Tap>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { position: 'relative', borderWidth: 1, borderRadius: Radius.medium, overflow: 'hidden' },
  row: { position: 'absolute', left: 0, right: 0, height: ROW, flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingRight: Spacing.two },
  held: { zIndex: 2, borderWidth: 1, borderRadius: Radius.small, shadowOpacity: 0.18, shadowRadius: 16, shadowOffset: { width: 0, height: 6 }, elevation: 6 },
  grip: { width: 44, height: ROW, alignItems: 'center', justifyContent: 'center' },
  number: { width: 24, height: 24, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  label: { flex: 1 },
  remove: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  // Web only: a drag must not select text or scroll the page.
  noSelect: { userSelect: 'none' } as object,
  gripWeb: { cursor: 'grab', touchAction: 'none' } as object,
});
