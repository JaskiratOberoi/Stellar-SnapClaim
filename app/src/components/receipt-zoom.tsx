import { Image } from 'expo-image';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { Radius } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

type Props = {
  uri: string;
  /** A fixed height; without one it fills the space it is given. */
  height?: number;
  style?: StyleProp<ViewStyle>;
};

/** The receipt, fitted to its frame. The web build magnifies it under the pointer or a tap; here it is shown whole. */
export function ReceiptZoom({ uri, height, style }: Props) {
  const theme = useTheme();
  return (
    <View style={[styles.frame, height ? { height } : styles.fill, { backgroundColor: theme.backgroundElement }, style]}>
      <Image source={{ uri }} style={styles.image} contentFit="contain" transition={200} />
    </View>
  );
}

const styles = StyleSheet.create({
  frame: { borderRadius: Radius.medium, overflow: 'hidden' },
  fill: { flex: 1, minHeight: 240 },
  image: { flex: 1 },
});
