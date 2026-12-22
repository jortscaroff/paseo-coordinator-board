import { useRpc } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { sameModel, type ModelKey, type ModelSpeed, type ModelSpeedTier } from "../shared/dispatch";
import { workerModelSpeedOptions, type Operations } from "../shared/operations";
import { Button, type Theme } from "./controls";
import { useBoardLanguage, type Translate } from "./language";
import { ModelPicker } from "./model-picker";
import { wrap } from "./route-editor";

export function speedLabel(speed: ModelSpeed | null, t: Translate) {
  switch (speed) {
    case null: return t("작업 속도 따르기", "Use worker speed");
    case "provider-default": return t("실행기 기본값", "Provider default");
    case "default": return t("보통", "Normal");
    case "flex": return "Flex";
    case "fast": return "Fast";
    case "ultrafast": return "Ultrafast";
  }
}

const modelName = ({ provider, model }: ModelKey) => provider + " / " + model;

export function ModelSpeedOverrides({ data, projectId, theme, disabled, entries, change }: {
  data: Operations; projectId: string; theme: Theme; disabled: boolean;
  entries: readonly (ModelKey & { speed: ModelSpeed })[];
  change: (model: ModelKey, speed: ModelSpeed | null) => Promise<boolean>;
}) {
  const { t } = useBoardLanguage();
  const [editor, setEditor] = useState<ModelKey | "pick" | null>(null);
  const title = t("모델별 속도", "Per-model speed");
  const colors = theme.colors;
  return <View style={{ gap: 6, marginTop: 5, paddingTop: 8, borderTopWidth: 1, borderTopColor: colors.border }}>
    <Text style={{ color: colors.foreground, fontWeight: "600" }}>{title}</Text>
    {entries.map(entry => <View key={modelName(entry)} style={{ ...wrap, alignItems: "center" }}>
      <Text style={{ color: colors.foreground, flexShrink: 1 }}>{modelName(entry)} · {speedLabel(entry.speed, t)}</Text>
      <Button theme={theme} label={t("속도 변경", "Change speed")} disabled={disabled}
        accessibilityLabel={t(`${modelName(entry)} 속도 변경`, `Change speed for ${modelName(entry)}`)}
        onPress={() => setEditor(entry)} />
    </View>)}
    <View style={wrap}>
      <Button theme={theme} label={t("+ 모델 속도 설정", "+ Set model speed")} disabled={disabled} onPress={() => setEditor("pick")} />
    </View>
    {editor && <Modal title={title} open onOpenChange={open => { if (!open) setEditor(null); }}>
      <Modal.Content>
        {editor === "pick"
          ? <ModelPicker data={data} grade="D" theme={theme} disabled={disabled} showRouteStatus={false}
              onPick={({ provider, model }) => setEditor({provider, model})} />
          : <ModelSpeedPicker key={modelName(editor)} theme={theme} projectId={projectId} model={editor} disabled={disabled}
              current={entries.find(entry => sameModel(entry, editor))?.speed ?? null} save={async speed => {
                const saved = await change({provider:editor.provider, model:editor.model}, speed);
                if (saved) setEditor(null);
                return saved;
              }} />}
      </Modal.Content>
    </Modal>}
  </View>;
}

function ModelSpeedPicker({ theme, projectId, model, current, disabled, save }: {
  theme: Theme; projectId: string; model: ModelKey; current: ModelSpeed | null; disabled: boolean;
  save: (speed: ModelSpeed | null) => Promise<boolean>;
}) {
  const { t } = useBoardLanguage();
  const fetchSpeeds = useRpc(workerModelSpeedOptions);
  const read = useRef(fetchSpeeds);
  read.current = fetchSpeeds;
  const [speeds, setSpeeds] = useState<ModelSpeedTier[] | null>(null);
  const [readError, setReadError] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [attempt, retry] = useState(0);
  const { provider, model: id } = model;
  useEffect(() => {
    let live = true;
    setSpeeds(null);
    setReadError(false);
    void read.current({ projectId, model: { provider, model: id } }).then(
      result => { if (live) setSpeeds(result.speeds); },
      () => { if (live) setReadError(true); },
    );
    return () => { live = false; };
  }, [projectId, provider, id, attempt]);
  const choices: (ModelSpeed | null)[] = [null, "provider-default", ...(speeds ?? [])];
  const colors = theme.colors;
  return <View style={{ gap: 8 }}>
    <Text style={{ color: colors.foreground, fontWeight: "600" }}>{modelName(model)}</Text>
    {readError && <View style={wrap}>
      <Text style={{ color: colors.statusDanger }}>{t("이 모델의 속도를 확인하지 못했습니다.", "Could not check speeds for this model.")}</Text>
      <Button theme={theme} label={t("다시 시도", "Retry")} onPress={() => retry(n => n + 1)} />
    </View>}
    {!readError && speeds === null && <Text style={{ color: colors.foregroundMuted }}>{t("속도 확인 중…", "Checking speeds…")}</Text>}
    {speeds?.length === 0 && <Text style={{ color: colors.foregroundMuted }}>{t("이 호스트에서 선택할 Codex 속도가 없습니다.", "This model has no selectable Codex speed on this host.")}</Text>}
    {speeds && current && current !== "provider-default" && !speeds.includes(current) && <Text style={{ color: colors.statusWarning }}>
      {t("저장한 속도를 이 호스트에서 사용할 수 없습니다.", "The saved speed is unavailable on this host.")}
    </Text>}
    <View style={wrap}>
      {choices.map(speed => <Button key={speed ?? "inherit"} theme={theme} label={speedLabel(speed, t)}
        selected={speed === current} disabled={disabled || speed === current}
        onPress={() => {
          setSaveError(false);
          void save(speed).then(saved => { if (!saved) setSaveError(true); });
        }} />)}
    </View>
    {saveError && <Text accessibilityLiveRegion="polite" style={{ color: colors.statusDanger }}>
      {t("모델 속도를 저장하지 못했습니다. 최신 설정을 확인하고 다시 시도하세요.", "Could not save model speed. Check the latest settings and try again.")}
    </Text>}
  </View>;
}
