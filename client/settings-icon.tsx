import { Icon } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";

export function SettingsIcon({ name, color, size = 18 }: {
  name: keyof typeof icons;
  color: string;
  size?: number;
}) {
  return (
    <View aria-hidden>
      <Icon icon={icons[name]} color={color} size={size} />
    </View>
  );
}

function outline(path: string) {
  return {
    svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`,
  };
}

const icons = {
  preferences: outline("M4 6h7m4 0h5M4 12h3m4 0h9M4 18h9m4 0h3 M15 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M11 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M17 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0"),
  projects: outline("M3 8V6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18"),
  automation: outline("M13.5 2 4 14h7L10 22l10-13h-7.5Z"),
  providers: outline("M4 4h16a1 1 0 0 1 1 1v5H3V5a1 1 0 0 1 1-1Zm-1 10h18v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Zm4-7h1m-1 10h1"),
  routing: outline("M9 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Zm12-7a3 3 0 1 1-6 0 3 3 0 1 1 6 0Zm0 14a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM9 12h1a2 2 0 0 0 2-2V7a2 2 0 0 1 2-2h1m-6 7h1a2 2 0 0 1 2 2v3a2 2 0 0 0 2 2h1"),
  coordinator: outline("M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 1-2Zm4 5h9m-9 4h5"),
  search: outline("M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5"),
  menu: outline("M4 6h16M4 12h16M4 18h16"),
  down: outline("m6 9 6 6 6-6"),
};
