import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { Theme } from "./controls";

export function RemoveButton({ label, accessibilityLabel, theme, disabled, onPress }: {
  label: string; accessibilityLabel: string; theme: Theme; disabled: boolean; onPress: () => void;
}) {
  const c = theme.colors;
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={{ disabled }}
    disabled={disabled} onPress={onPress}
    style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 5, borderRadius: 7, paddingHorizontal: 10,
      paddingVertical: 7, borderWidth: 1, borderColor: c.statusDanger, backgroundColor: c.surface0, opacity: disabled || pressed ? 0.6 : 1 })}>
    <View aria-hidden>
      <Icon name="Trash2" color={c.statusDanger} size={15} />
    </View>
    <Text style={{ color: c.statusDanger, fontSize: 13, fontWeight: "500" }}>{label}</Text>
  </Pressable>;
}
