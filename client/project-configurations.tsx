import { TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import { projectConfigurationLimit, type WorkerSpeed } from "../shared/dispatch";
import type { Operations, ProjectConfigurationChange } from "../shared/operations";
import { Button, type Theme } from "./controls";
import { useBoardLanguage } from "./language";
import { ModelSpeedOverrides, speedLabel } from "./model-speed-overrides";
import { wrap } from "./route-editor";

export function ProjectConfigurationPicker({ data, projectId, theme, disabled, change }: {
  data: Operations; projectId: string; theme: Theme; disabled: boolean;
  change: (input: ProjectConfigurationChange) => Promise<boolean>;
}) {
  const { t } = useBoardLanguage();
  const [draft, setDraft] = useState<string | null>(null);
  const c = theme.colors;
  const state = data.projectConfigurations?.[projectId];
  const activeId = state?.activeId ?? null;
  const choices = [{ id: null, name: t("프로젝트 기본값", "Project default") }, ...(state?.configurations ?? [])];
  const full = (state?.configurations.length ?? 0) >= projectConfigurationLimit;
  const input = { projectId, expectedRevision: data.revision };
  const name = draft?.trim() ?? "";
  const speedChoices: { speed: WorkerSpeed | null; label: string }[] = [
    { speed: null, label: speedLabel("provider-default", t) },
    { speed: "default", label: speedLabel("default", t) },
    { speed: "fast", label: speedLabel("fast", t) },
    { speed: "ultrafast", label: speedLabel("ultrafast", t) },
  ];
  async function save() {
    if (!name || disabled) return;
    if (await change({ ...input, action: "create", name })) setDraft(null);
  }
  return <View style={{ gap: 7, padding: 10, borderWidth: 1, borderColor: c.border, borderRadius: 8 }}>
    <Text accessibilityRole="header" style={{ color: c.foreground, fontWeight: "600" }}>{t("모델 설정", "Model configurations")}</Text>
    <View style={wrap}>
      {choices.map(({ id, name }) => <Button key={id ?? "default"} theme={theme} label={name} selected={id === activeId}
        disabled={disabled} onPress={() => { if (id !== activeId) void change({ ...input, action: "select", id }); }} />)}
      {draft === null && !full && <Button theme={theme} label={t("+ 설정 저장", "+ Save configuration")} disabled={disabled} onPress={() => setDraft("")} />}
    </View>
    {draft !== null && <View style={{ gap: 6 }}>
      <Text style={{ color: c.foregroundMuted }}>{t("현재 모델 배정을 복사해 새 설정을 만듭니다.", "Copy the current model routes into a new configuration.")}</Text>
      <TextInput accessibilityLabel={t("설정 이름", "Configuration name")} placeholder={t("예: 빠른 작업", "E.g. Fast work")}
        placeholderTextColor={c.foregroundMuted} maxLength={60} editable={!disabled} value={draft} onChangeText={setDraft}
        onSubmitEditing={() => void save()}
        style={{ color: c.foreground, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, borderRadius: 6, padding: 8 }} />
      <View style={wrap}>
        <Button theme={theme} label={t("저장하고 적용", "Save and activate")} disabled={disabled || !name} onPress={() => void save()} />
        <Button theme={theme} label={t("취소", "Cancel")} disabled={disabled} onPress={() => setDraft(null)} />
      </View>
    </View>}
    <Text style={{ color: c.foreground, fontWeight: "600" }}>{t("작업 속도", "Worker speed")}</Text>
    <View style={wrap}>
      {speedChoices.map(({ speed, label }) => {
        const selected = speed === (state?.workerSpeed ?? null);
        return <Button key={speed ?? "inherit"} theme={theme} label={label} selected={selected} disabled={disabled}
          onPress={() => { if (!selected) void change({ ...input, action: "set-speed", speed }); }} />;
      })}
    </View>
    <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t(
      "새 작업의 첫 요청부터 적용됩니다. 선택한 속도가 없는 모델은 보통 속도로 시작합니다.",
      "Applies from the first turn for new workers with a Speed control. Models that lack the selected tier start at Normal.",
    )}</Text>
    <ModelSpeedOverrides key={activeId ?? "project-default"} data={data} projectId={projectId} theme={theme}
      disabled={disabled} entries={state?.modelSpeeds ?? []}
      change={(model, speed) => change({ ...input, action: "set-model-speed", model, speed })} />
  </View>;
}
