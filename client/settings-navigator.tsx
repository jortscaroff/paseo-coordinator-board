import { TextInput } from "@getpaseo/plugin/client/ui";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Platform, Pressable, ScrollView, Text, View, type TextInput as Input } from "react-native";
import { Button, type Theme } from "./controls";
import { useBoardLanguage } from "./language";
import { SettingsIcon } from "./settings-icon";
import { findSettings, navigationKey, sectionInView, settingsIndex, type Section, type SettingId } from "./settings-navigation";

type Index = ReturnType<typeof settingsIndex>;
type Location = { node: View; y: number; height: number };
type Navigation = {
  theme: Theme;
  menu: Index["menu"];
  register: (id: SettingId, location: Location | null) => void;
  jump: (id: SettingId) => void;
};
const Context = createContext<Navigation | null>(null);
const web = Platform.OS === "web" && typeof document !== "undefined";

function tint(theme: Theme) {
  const { accent, surface2 } = theme.colors;
  return /^#[0-9a-f]{6}$/i.test(accent) ? accent + "30" : surface2;
}

// Each target is a direct child of the scroll content, including the ones in OperationsPanel.
export function Setting({ id, children }: { id: SettingId; children: ReactNode }) {
  const nav = useContext(Context);
  const { t } = useBoardLanguage();
  const node = useRef<View>(null);

  const register = nav?.register;
  useLayoutEffect(() => () => register?.(id, null), [id, register]);
  if (!nav) return <>{children}</>;
  const c = nav.theme.colors;
  const group = nav.menu.find(item => item.id === id);
  const divider = id === "parallel" || id === "review";
  return <View ref={node} collapsable={false} tabIndex={-1}
    onLayout={event => {
      const { y, height } = event.nativeEvent.layout;
      if (node.current) register?.(id, { node: node.current, y, height });
    }}
    style={{ gap: 12, paddingTop: divider ? 12 : group && id !== "language" ? 10 : 0,
      borderTopWidth: divider ? 1 : 0, borderTopColor: c.border }}>
    {group && <View style={{ flexDirection: "row", alignItems: "center", gap: 10, backgroundColor: tint(nav.theme),
      borderWidth: 1, borderColor: c.border, paddingVertical: 10, paddingHorizontal: 13, borderRadius: 8 }}>
      <SettingsIcon name={group.section} color={c.foreground} size={21} />
      <Text accessibilityRole="header" style={{ flex: 1, fontWeight: "600", fontSize: 18, color: c.foreground }}>
        {t(group.ko, group.en)}
      </Text>
    </View>}
    {children}
  </View>;
}

export function ScopeLink() {
  const nav = useContext(Context);
  const { t } = useBoardLanguage();
  if (!nav) return null;
  return <Button theme={nav.theme} label={t("범위 변경", "Change scope")} onPress={() => nav.jump("scope")} />;
}

type Props = { enabled: boolean; compact: boolean; scroll: RefObject<ScrollView | null>; theme: Theme; children: ReactNode };

export function BoardScroll({ enabled, compact, scroll, theme, children }: Props) {
  const { t } = useBoardLanguage();
  const c = theme.colors;
  const root = useRef<View>(null);
  const trigger = useRef<View>(null);
  const sidebar = useRef<View>(null);
  const [viewport, setViewport] = useState(0);
  const [tail, setTail] = useState(0);
  const offset = useRef(0);
  const input = useRef<Input>(null);
  const [wide, setWide] = useState(!compact);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<Section>("preferences");
  const locations = useRef(new Map<SettingId, Location>());
  const [index, setIndex] = useState(() => settingsIndex(new Set()));
  const { menu } = index;
  const register = useCallback<Navigation["register"]>((id, entry) => {
    const map = locations.current;
    const changed = map.has(id) !== !!entry;
    if (entry) map.set(id, entry);
    else map.delete(id);
    if (changed) setIndex(settingsIndex(new Set(map.keys())));
    if (id === "replace" || id === "assign") {
      const replace = map.get("replace")?.height ?? 0;
      const assign = map.get("assign")?.height ?? 0;
      setTail(replace + assign + (replace && assign ? 14 : 0));
    }
  }, []);
  const padding = compact ? 12 : 18;
  const position = useCallback((location: Location) => {
    // On the web a row can move without resizing when the row above expands.
    if (web) {
      const node = location.node as unknown as HTMLElement;
      const pane = scroll.current?.getScrollableNode() as HTMLElement | undefined;
      if (pane?.getBoundingClientRect && node.getBoundingClientRect) {
        return node.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;
      }
    }
    return location.y;
  }, [scroll]);
  const track = useCallback((y: number) => {
    offset.current = y;
    const tops = menu.flatMap(({ id, section }) => {
      const location = locations.current.get(id);
      return location ? [{ section, y: position(location) }] : [];
    });
    const next = sectionInView(tops, y + padding);
    if (next) setActive(next);
  }, [menu, padding, position]);
  useLayoutEffect(() => { if (enabled) track(offset.current); }, [enabled, track, viewport, tail]);

  const close = useCallback(() => {
    input.current?.blur();
    setQuery("");
    setOpen(false);
  }, []);
  const jump = useCallback((id: SettingId) => {
    const location = locations.current.get(id);
    if (!location) return;
    close();
    if (web) scroll.current?.getScrollableNode()?.removeAttribute("inert");
    scroll.current?.scrollTo({ y: Math.max(0, position(location) - padding), animated: false });
    if (web) (location.node as unknown as HTMLElement).focus({ preventScroll: true });
    const item = index.items.find(item => item[0] === id);
    if (item) setActive(item[1]);
  }, [close, index, padding, position, scroll]);
  const nav = useMemo(() => ({ register, theme, menu, jump }), [register, theme, menu, jump]);
  const searching = query.trim().length > 0;
  const results = useMemo(() => findSettings(index, query), [index, query]);
  const showMenu = enabled && !wide && open;
  useLayoutEffect(() => {
    if (!web) return;
    const node = scroll.current?.getScrollableNode() as HTMLElement | undefined;
    node?.toggleAttribute("inert", showMenu);
    return () => node?.removeAttribute("inert");
  }, [scroll, showMenu]);
  const showSearch = useCallback(() => {
    setOpen(!wide);
    if (wide || open) input.current?.focus();
    else requestAnimationFrame(() => input.current?.focus());
  }, [wide, open]);

  useEffect(() => {
    if (!enabled) { close(); offset.current = 0; setActive("preferences"); return; }
    if (web) (root.current as unknown as HTMLElement)?.focus({ preventScroll: true });
  }, [enabled, close]);

  useEffect(() => {
    if (!web || !enabled) return;
    const container = root.current as unknown as HTMLElement;
    const handle = (event: KeyboardEvent) => {
      if (!(event.target instanceof HTMLElement) || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape" && (showMenu || (sidebar.current as unknown as HTMLElement)?.contains(event.target))) {
        event.preventDefault();
        event.stopPropagation();
        close();
        ((trigger.current as unknown as HTMLElement) ?? container).focus({ preventScroll: true });
        return;
      }
      const key = navigationKey(event, event.target.isContentEditable || !!event.target.closest("input, textarea, select, [role=textbox]"));
      if (!key) return;
      const target = menu.find(entry => entry.digit === key);
      if (key !== "/" && !target) return;
      event.preventDefault();
      event.stopPropagation();
      if (target) jump(target.id);
      else showSearch();
    };
    container.addEventListener("keydown", handle, true);
    return () => container.removeEventListener("keydown", handle, true);
  }, [enabled, showMenu, menu, close, jump, showSearch]);

  const current = menu.find(item => item.section === active) ?? menu[0];
  const placeholder = t("설정 검색", "Find a setting");
  const menuView = enabled && (wide || open) && <View ref={sidebar} style={{ backgroundColor: c.surface0, gap: 10, padding: 10,
    ...(wide ? { width: 224, borderRightWidth: 1, borderColor: c.border } :
      { position: "absolute", top: 0, left: 0, right: 0, maxHeight: "100%", zIndex: 2, borderBottomWidth: 1, borderColor: c.border }) }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 9, backgroundColor: c.surface1, borderRadius: 7, borderWidth: 1, borderColor: c.border }}>
      <SettingsIcon name="search" color={c.foregroundMuted} size={16} />
      <TextInput ref={input} style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 14, paddingVertical: 9 }}
        placeholder={placeholder} placeholderTextColor={c.foregroundMuted} accessibilityLabel={placeholder}
        value={query} onChangeText={setQuery} autoCapitalize="none" autoCorrect={false} returnKeyType="search"
        onSubmitEditing={() => { if (searching && results[0]) jump(results[0][0]); }} />
      {query.length > 0 ? <Pressable accessibilityLabel={t("검색어 지우기", "Clear search")} accessibilityRole="button"
        onPress={() => setQuery("")} hitSlop={6}><Text style={{ color: c.foreground, fontSize: 20 }}>×</Text></Pressable>
        : web && <Text style={{ color: c.foregroundMuted }}>/</Text>}
    </View>
    <ScrollView style={{ flexShrink: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 3 }}>
      {searching ? results.length ? results.map(([id, section, ko, en]) => <Pressable accessibilityRole="button" key={id}
        onPress={() => jump(id)} style={({ pressed }) => ({ padding: 10, gap: 3, borderRadius: 7,
          backgroundColor: pressed || id === results[0][0] ? tint(theme) : c.surface0 })}>
        <Text style={{ color: c.foreground }}>{t(ko, en)}</Text>
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{menu.filter(row => row.section === section).map(row => t(row.ko,row.en))}</Text>
      </Pressable>) : <Text accessibilityLiveRegion="polite" style={{ color: c.foregroundMuted }}>{t("일치하는 설정이 없습니다.", "No matching settings.")}</Text>
      : menu.map(({ id, section, ko, en, digit }) => {
        const selected = current?.section === section;
        return <Pressable key={section} accessibilityRole="button" accessibilityState={{ selected }}
          aria-current={web && selected ? "location" : undefined}
          onPress={() => jump(id)} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44,
            paddingVertical: 8, paddingHorizontal: 8, borderRadius: 7, borderLeftWidth: 3, borderLeftColor: selected ? c.accent : "transparent",
            backgroundColor: pressed ? c.surface2 : selected ? tint(theme) : c.surface0 })}>
          <SettingsIcon name={section} color={selected ? c.foreground : c.foregroundMuted} />
          <Text style={{ flex: 1, color: c.foreground, fontSize: 14, fontWeight: selected ? "600" : "400" }}>{t(ko,en)}</Text>
          {web && <Text style={{ fontSize: 12, borderWidth: 1, borderRadius: 5, borderColor: c.border,
            paddingHorizontal: 6, paddingVertical: 2, color: c.foregroundMuted }}>{digit}</Text>}
        </Pressable>;
      })}
    </ScrollView>
  </View>;

  return <Context.Provider value={enabled ? nav : null}>
    <View ref={root} tabIndex={-1} style={{ flex: 1 }} onLayout={event => setWide(event.nativeEvent.layout.width >= 640)}>
      {enabled && !wide && <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: c.border }}>
        <Pressable ref={trigger} accessibilityRole="button" accessibilityState={{ expanded: open }} aria-expanded={open} style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minHeight: 44 }}
          onPress={() => open ? close() : setOpen(true)}>
          <SettingsIcon name="menu" color={c.foreground} />
          <Text style={{ flex: 1, color: c.foreground, fontWeight: "600" }}>{current ? t(current.ko, current.en) : t("설정", "Settings")}</Text>
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("구역", "Sections")}</Text>
          <SettingsIcon name="down" color={c.foregroundMuted} size={15} />
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={placeholder} style={{ padding: 12 }}
          onPress={showSearch}>
          <SettingsIcon name="search" color={c.foreground} />
        </Pressable>
      </View>}
      <View style={{ flex: 1, flexDirection: "row" }}>
        {menuView}
        {showMenu && <Pressable accessibilityRole="button" accessibilityLabel={t("구역 닫기", "Close sections")} onPress={() => { close(); if (web) (trigger.current as unknown as HTMLElement)?.focus(); }}
          style={{ position: "absolute", top: 0, right: 0, left: 0, bottom: 0, zIndex: 1, backgroundColor: "#0004" }} />}
        <ScrollView ref={scroll} style={{ flex: 1, backgroundColor: c.surface0 }} aria-hidden={showMenu}
          onLayout={event => setViewport(event.nativeEvent.layout.height)}
          contentContainerStyle={{ gap: enabled ? 14 : 20, padding: compact ? 12 : 22, paddingTop: padding,
            paddingBottom: enabled && tail ? Math.max(padding, viewport - tail - padding) : undefined }}
          onContentSizeChange={enabled ? () => track(offset.current) : undefined}
          scrollEventThrottle={32} onScroll={enabled ? event => track(event.nativeEvent.contentOffset.y) : undefined}>
          {children}
        </ScrollView>
      </View>
    </View>
  </Context.Provider>;
}
