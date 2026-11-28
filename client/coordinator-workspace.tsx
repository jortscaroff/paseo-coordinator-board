import { defineTranslations, type PluginButtonContentProps, type PluginButtonRegistration, type PluginClientContext, type PluginText, type PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { ScrollView, WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useSyncExternalStore } from "react";
import { coordinatorWorkspace, type CoordinatorWorkspace } from "../shared/coordinator-workspace";
import { CoordinatorReplaceLoader } from "./coordinator-replace";
import { BoardLanguageProvider, useBoardLanguage } from "./language";

const labels = defineTranslations({ resources: {
  en: { active: "Active coordinator", model: "Coordinator model", change: "Change coordinator provider" },
  ko: { active: "현재 코디네이터", model: "코디네이터 모델", change: "코디네이터 실행기 변경" },
} });

export function registerCoordinatorWorkspaceControls(client: PluginClientContext) {
  let current: CoordinatorWorkspace = null;
  let header: PluginButtonRegistration<PluginText> | null = null;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const read = () => current;

  function Badge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
    const active = useSyncExternalStore(subscribe, read);
    const { t } = useBoardLanguage();
    if (active?.workspaceId !== workspaceId) return null;
    return <WorkspaceRowBadge icon="LayoutDashboard" label={t("현재 코디네이터", "Active coordinator")} tone="info" />;
  }
  function WorkspaceBadge(props: PluginWorkspaceRowBadgeItemProps) {
    return <BoardLanguageProvider><Badge {...props} /></BoardLanguageProvider>;
  }
  function Picker({ workspaceId, theme, close }: PluginButtonContentProps) {
    const active = useSyncExternalStore(subscribe, read);
    if (active?.workspaceId !== workspaceId) return null;
    return <BoardLanguageProvider>
      <ScrollView style={{ maxHeight: 500 }} keyboardShouldPersistTaps="handled">
        <CoordinatorReplaceLoader theme={theme} coordinator={active.sessionId} openPicker onClose={close} onReplaced={close} />
      </ScrollView>
    </BoardLanguageProvider>;
  }
  const removeBadge = client.addWorkspaceRowBadgeItem({
    id: "active-coordinator", title: labels.message("active"), icon: "LayoutDashboard", Component: WorkspaceBadge,
  });
  function update(next: CoordinatorWorkspace) {
    const prior = current;
    if (prior?.workspaceId === next?.workspaceId && prior?.sessionId === next?.sessionId) return;
    current = next;
    if (prior?.workspaceId !== next?.workspaceId) {
      header?.remove();
      header = next && client.addHeaderButton({
        id: "coordinator-model", workspaceId: next.workspaceId,
        button: {
          icon: "SlidersHorizontal", label: labels.message("model"), title: labels.message("change"),
          behavior: { kind: "popover", Content: Picker },
        },
      });
    }
    for (const listener of listeners) listener();
  }
  const subscription = client.subscribe(coordinatorWorkspace, {}, update, { onClosed: () => update(null) });
  void subscription.ready.catch(() => update(null));
  return () => {
    subscription();
    removeBadge();
    update(null);
  };
}
