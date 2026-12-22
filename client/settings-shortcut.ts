import { useEffect } from "react";
import { Platform } from "react-native";
import { sendModifier } from "./send-shortcut";

const modifier = Platform.OS === "web" && typeof navigator !== "undefined" ? sendModifier(navigator.platform) : null;
export const settingsHint = modifier === "Meta" ? "  ⌘⇧," : modifier ? "  Ctrl+Shift+," : "";

export function useSettingsShortcut(open: (() => void) | null) {
  useEffect(() => {
    if (!open || !modifier || typeof document === "undefined") return;
    const handle = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || !event.shiftKey) return;
      if (event.code !== "Comma" && event.key !== ",") return;
      if (event.metaKey !== (modifier === "Meta") || event.ctrlKey !== (modifier === "Control")) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) open();
    };
    document.addEventListener("keydown", handle, true);
    return () => document.removeEventListener("keydown", handle, true);
  }, [open]);
}
