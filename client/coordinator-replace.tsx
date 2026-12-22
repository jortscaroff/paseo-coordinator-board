import { useRpc } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Switch, Text, View } from "react-native";
import { resolveRoute, type RouteChoice } from "../shared/dispatch";
import { operationState, setupCoordinator, type Operations } from "../shared/operations";
import { Button, type Theme } from "./controls";
import { useBoardLanguage } from "./language";
import { routeEfforts } from "./model-choices";
import { ModelPicker } from "./model-picker";
import { offeredPick, replacementMode, replacementSelection } from "./replace-options";
import { routeName, wrap } from "./route-editor";
import { explainEmptyRoute } from "./route-options";

type Props = {
  theme: Theme; coordinator: string; data: Operations | null; loading: boolean; disabled?: boolean;
  openPicker?: boolean;
  reload: () => void; onReplaced: () => void; onClose?: () => void; extraAction?: (replacing: boolean) => ReactNode; footer?: ReactNode;
};

export function CoordinatorModelPicker({ theme, data, openPicker = false, loading, blocked, choice, target, onPick }:
  Pick<Props, "theme" | "data" | "openPicker" | "loading"> & {
    blocked: boolean; choice: RouteChoice | null; target: RouteChoice | null; onPick: (route: RouteChoice) => void;
  }) {
  const { t } = useBoardLanguage();
  const c = theme.colors;
  const [picking, setPicking] = useState(openPicker);
  const [provider, setProvider] = useState<string>();
  const providers = data?.providers.filter(p => data.catalog.some(m => m.provider === p.id && m.coordinatorMode)) ?? [];
  const providerFilter = providers.some(p => p.id === provider) ? provider : undefined;
  const mode = data && target ? replacementMode(data, target.provider) : null;
  return <>
    <View style={{ ...wrap, alignItems: "center" }}>
      <Text style={{ color: c.foregroundMuted }}>{t("새 코디네이터를 만들 때 쓸 모델", "Model for the next coordinator")}</Text>
      <Button theme={theme} expanded={picking} disabled={blocked || !data}
        label={loading ? t("조회 중…", "Loading…") : (picking ? t("선택 목록 닫기", "Close picker") : t("실행기·모델 고르기", "Choose provider and model")) + " · " + routeName(target ?? null, t)}
        onPress={() => setPicking(!picking)} />
    </View>
    {!loading && target && <Text style={{ color: c.foregroundMuted }}>{mode ? t(`도구 권한 · ${mode.label}`, `Tool permissions · ${mode.label}`)
      : t("권한 모드를 확인할 수 없습니다. 설정에서 실행기·모델을 새로 고쳐 주세요.", "Permission mode unavailable. Refresh providers and models in Settings.")}</Text>}
    {!loading && data && !target && <Text style={{ color: c.foregroundMuted }}>{explainEmptyRoute(data, "M", t)}</Text>}
    {picking && data && <View style={{ gap: 6 }}>
      {providers.length > 1 && <View style={wrap}>
        <Button theme={theme} label={t("모든 실행기", "All providers")} selected={!providerFilter} disabled={blocked} onPress={() => setProvider(undefined)} />
        {providers.map(p => <Button key={p.id} theme={theme} label={p.label} selected={p.id === providerFilter} disabled={blocked} onPress={() => setProvider(p.id)} />)}
      </View>}
      <ModelPicker key={providerFilter ?? "all"} data={data} grade="M" theme={theme} provider={providerFilter} selected={choice} disabled={blocked}
        onPick={route => { onPick(route); setPicking(false); }} />
    </View>}
    {choice && data && routeEfforts(data, choice).length > 1 && <View style={{ gap: 6 }}>
      <Text style={{ color: c.foreground }}>{t("추론 강도", "Reasoning effort")}</Text>
      <View style={wrap}>
        {routeEfforts(data, choice).map(effort => <Button theme={theme} key={effort ?? "default"} disabled={blocked}
          label={effort ?? t("실행기 기본 강도", "Provider default")} selected={effort === choice.effort}
          onPress={() => onPick({ ...choice, effort })} />)}
      </View>
    </View>}
  </>;
}

// Replace the coordinator, optionally with a model picked right here: pick, choose a model, confirm.
export function CoordinatorReplace({ theme, coordinator, data, loading, disabled = false, openPicker = false, reload, onReplaced, onClose, extraAction, footer }: Props) {
  const { t, language, languageReady } = useBoardLanguage();
  const setup = useRpc(setupCoordinator);
  const [picked, setPicked] = useState<RouteChoice | null>(null);
  const [remember, setRemember] = useState(false);
  const [skipHandoff, setSkipHandoff] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const live = useRef(true), pending = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const resetReplacement = useCallback(() => {
    setConfirm(false); setPicked(null); setRemember(false); setSkipHandoff(false);
  }, []);
  useEffect(resetReplacement, [coordinator, openPicker, resetReplacement]);

  const c = theme.colors;
  const current = data?.currentCoordinator?.id === coordinator ? data.currentCoordinator : null;
  const usual = data && resolveRoute("M", data.routing, data.catalog, false, data.usageRouting ? data.usage : undefined);
  const choice = offeredPick(data, picked);
  const target = choice ?? usual;
  const mode = data && target ? replacementMode(data, target.provider) : null;
  const blocked = disabled || busy || loading || !languageReady;
  const freshLabel = t("인계 없이 새로 시작", "Start fresh without a handoff");
  const rememberLabel = t("다음 교체에도 이 모델을 기본으로 사용", "Use this model as the default for later replacements");

  async function replace() {
    const plan = replacementSelection(choice, usual, remember);
    if (!plan || !mode || blocked || pending.current) return;
    pending.current = true;
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await setup({ expectedCoordinator: coordinator, replace: true, expectedRoute: plan.route, expectedModeId: mode.id, language,
        ...(skipHandoff ? { skipHandoff: true } : {}),
        ...(plan.selection ? { selection: plan.selection } : {}) });
      if (!live.current) return;
      resetReplacement();
      setNotice(result.pinFailed ? t("운영 세션을 연결했습니다. 사이드바 고정은 설정에서 다시 시도해 주세요.", "Coordinator connected. Retry sidebar pinning in Settings.")
        : result.defaultSaved === false ? t("운영 세션을 연결했습니다. 고른 모델을 기본값으로 저장하지는 못했습니다.", "Coordinator connected. The picked model could not be saved as the default.")
          : t("운영 세션을 연결했습니다.", "Coordinator session connected."));
      onReplaced();
      reload();
    } catch (e) {
      if (live.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      pending.current = false;
      if (live.current) setBusy(false);
    }
  }

  return <View style={{ gap: 10, backgroundColor: c.surface1, padding: 14, borderRadius: 10 }}>
    <View style={{ ...wrap, alignItems: "center", justifyContent: "space-between" }}>
      <Text accessibilityRole="header" style={{ color: c.foreground, fontWeight: "600", fontSize: 17 }}>{t("운영 세션 교체", "Replace coordinator")}</Text>
      {onClose && <Button theme={theme} label={t("닫기", "Close")} onPress={onClose} />}
    </View>
    {current && <Text selectable style={{ color: c.foreground }}>{t("현재 코디네이터", "Current coordinator")} · {[current.provider, current.model].filter(Boolean).join(" / ")}</Text>}
    <CoordinatorModelPicker key={coordinator} theme={theme} data={data} openPicker={openPicker}
      loading={loading} blocked={blocked} choice={choice} target={target}
      onPick={route => { setPicked(route); setConfirm(true); setError(""); setNotice(""); }} />
    {confirm && target && <Text accessibilityLiveRegion="polite" style={{ color: c.foreground }}>
      {t(`교체할 모델 · ${routeName(target, t)}`, `Replacing with ${routeName(target, t)}`)}{mode ? " · " + t(`도구 권한 · ${mode.label}`, `Tool permissions · ${mode.label}`) : ""}{"\n"}
      {t("새 운영 세션이 준비되면 담당자를 바꿉니다. 진행 중인 작업과 결정 카드는 유지됩니다.", "The new session takes over when ready. Current work and decisions stay on the board.")}{"\n"}
      {skipHandoff
        ? t("새 세션은 시작 메시지 없이 열리며 이전 대화나 열린 카드를 자동으로 읽지 않습니다.",
          "The new session starts without a message and skips the previous conversation and open cards.")
        : t("새 세션은 보드에서 이전 코디네이터의 최근 기록과 열린 카드를 읽고 이어 갑니다.",
          "The new session picks up from the previous coordinator's recent history and open cards on the board.")}
    </Text>}
    {confirm && target && <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Switch accessibilityRole="switch" accessibilityLabel={freshLabel} value={skipHandoff} disabled={blocked} onValueChange={setSkipHandoff}
        trackColor={{ false: c.border, true: c.accent }} thumbColor={skipHandoff ? c.accentForeground : c.foregroundMuted} />
      <Text onPress={blocked ? undefined : () => setSkipHandoff(!skipHandoff)} style={{ flexShrink: 1, color: c.foreground, fontSize: 13 }}>{freshLabel}</Text>
    </View>}
    {confirm && choice && <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Switch accessibilityRole="switch" accessibilityLabel={rememberLabel} value={remember} disabled={blocked} onValueChange={setRemember}
        trackColor={{ false: c.border, true: c.accent }} thumbColor={remember ? c.accentForeground : c.foregroundMuted} />
      <Text onPress={blocked ? undefined : () => setRemember(!remember)} style={{ flexShrink: 1, color: c.foreground, fontSize: 13 }}>{rememberLabel}</Text>
    </View>}
    <View style={wrap}>
      {!confirm && <Button theme={theme} label={t("새 코디네이터로 교체…", "Replace coordinator…")} disabled={blocked || !target || !mode} onPress={() => setConfirm(true)} />}
      {confirm && <Button theme={theme} selected={!blocked && !!target && !!mode} disabled={blocked || !target || !mode}
        label={skipHandoff ? t("새로 시작", "Start fresh") : choice ? t("이 모델로 교체", "Replace with this model") : t("새 세션으로 교체", "Switch to new session")} onPress={() => void replace()} />}
      {confirm && <Button theme={theme} disabled={busy} label={choice ? t("선택 취소", "Clear selection") : t("교체 취소", "Cancel replacement")}
        onPress={resetReplacement} />}
      {extraAction?.(busy)}
    </View>
    {!!error && <Text accessibilityLiveRegion="polite" selectable style={{ color: c.statusDanger }}>{error}</Text>}
    {!!notice && <Text accessibilityLiveRegion="polite" style={{ color: c.foreground }}>{notice}</Text>}
    {footer}
  </View>;
}

// The same box outside Settings, where the providers and models have not been loaded yet.
export function CoordinatorReplaceLoader(props: Omit<Props, "data" | "loading" | "reload">) {
  const fetchState = useRpc(operationState);
  const latest = useRef(fetchState);
  latest.current = fetchState;
  const generation = useRef(0);
  const { t } = useBoardLanguage();
  const [data, setData] = useState<Operations | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    const token = ++generation.current;
    setLoading(true); setFailed(false);
    try {
      const result = await latest.current({});
      if (token === generation.current) setData(result);
    } catch {
      if (token === generation.current) setFailed(true);
    } finally {
      if (token === generation.current) setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); return () => { generation.current++; }; }, [load]);
  return <View style={{ gap: 6 }}>
    <CoordinatorReplace {...props} data={data} loading={loading} reload={() => void load()} />
    {failed && <View style={{ ...wrap, alignItems: "center" }}>
      <Text accessibilityLiveRegion="polite" style={{ color: props.theme.colors.statusDanger }}>{t("실행기와 모델을 읽지 못했습니다.", "Could not load providers and models.")}</Text>
      <Button theme={props.theme} label={t("다시 조회", "Retry")} onPress={() => void load()} />
    </View>}
  </View>;
}
