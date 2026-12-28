import { eligibleProvider, includedCatalog, projectProviderExclusions, routingForProject, type Grade, type ProviderEntry, type RouteChoice } from "../shared/dispatch";
import type { Operations } from "../shared/operations";
import type { Translate } from "./language";

export const koreanText: Translate = ko => ko;

export function projectRoutingSettings(data: Operations, projectId: string | null) {
  if (!projectId) return { data, projectExclusions: undefined };
  const routing = routingForProject(data.routing, data.projectRouting, projectId);
  if (!data.projectExcludedProviders) return { data: { ...data, routing }, projectExclusions: undefined };
  const projectExclusions = projectProviderExclusions(data.projectExcludedProviders, projectId);
  return {
    data: {
      ...data, routing,
      catalog: includedCatalog(data.catalog, projectExclusions),
      providers: data.providers.map(p => projectExclusions.includes(p.id) ? { ...p, included: false } : p),
    },
    projectExclusions,
  };
}

type ModelDirectory = Pick<Operations, "providers" | "catalog" | "routing">;

export function savedCandidateIssue(data: ModelDirectory, grade: Grade, row: RouteChoice, t: Translate = koreanText) {
  const p = data.providers.find(p => p.id === row.provider);
  if (!p) return t("Paseo 목록에 없는 실행기", "Provider missing from Paseo");
  if (!p.included) return t("자동 배정에서 꺼짐", "Turned off for automatic assignment");
  if (!eligibleProvider(grade, p.id, false, data.catalog)) return t("이 등급에서 허용하지 않는 실행기", "Provider ineligible for this grade");
  if (!p.available || p.status === "unavailable") return t("연결을 확인할 실행기", "Check the provider connection");
  if (p.status === "error") return t("모델 조회 실패", "Model lookup failed");
  if (p.status === "empty") return t("선택할 모델 없음", "No models available");
  const model = data.catalog.find(m => m.provider === row.provider && m.model === row.model);
  if (!model) return t("현재 목록에 없는 모델", "Model missing from the current catalog");
  if (row.effort !== null && !model.efforts.includes(row.effort)) return t("현재 지원하지 않는 추론 강도", "Reasoning effort no longer supported");
  return null;
}

export function explainEmptyRoute(
  data: ModelDirectory,
  grade: Grade,
  t: Translate = koreanText,
  resetLabel: string | null = t("추천으로 되돌리기", "Back to recommended"),
) {
  const saved = data.routing[grade];
  if (saved !== undefined && saved.length === 0) {
    const message = t("이 등급에는 저장된 배정 후보가 없습니다.", "No assignment candidates are saved for this grade.");
    return resetLabel ? message + t(` ‘${resetLabel}’을 선택해 다시 배정할 수 있습니다.`, ` Choose ${resetLabel} to restore routing.`) : message;
  }
  if (saved !== undefined) {
    const problems = [...new Set(saved.map(row => savedCandidateIssue(data, grade, row, t)).filter(Boolean))];
    const message = t(`저장된 후보를 사용할 수 없습니다 (${problems.join(", ")}). 실행기 설정을 확인하거나 배정 후보를 바꿔 주세요.`,
      `Saved candidates are unavailable (${problems.join(", ")}). Check provider settings or change the candidate list.`);
    return resetLabel ? message + t(` ‘${resetLabel}’을 선택할 수도 있습니다.`, ` You can also choose ${resetLabel}.`) : message;
  }
  if (!data.providers.length) return t("Paseo에서 실행기를 연결한 뒤 목록을 새로 고쳐 주세요.", "Connect a provider in Paseo, then refresh the catalog.");
  const eligible = data.providers.filter(p => eligibleProvider(grade, p.id, false, data.catalog) ||
    (grade === "M" && (!p.included || !p.available || p.status !== "ready") && ["claude", "codex", "opencode", "copilot"].includes(p.id)));
  if (!eligible.length) {
    if (grade === "M") {
      return t("코디네이터용 도구와 권한 모드를 확인할 수 없습니다. Claude Code, Codex, OpenCode 또는 Copilot 연결을 확인하거나, 설정에서 Paseo MCP를 사용하는 기존 세션을 코디네이터로 지정하세요.", "No verified coordinator mode is available. Check the connection to Claude Code, Codex, OpenCode or Copilot, or designate an existing session with Paseo MCP in Settings.");
    }
    return t("연결된 실행기의 허용 등급을 확인하고, 이 작업을 맡을 실행기를 Paseo에 연결하세요.", "Check the grades supported by your providers, then connect an eligible provider in Paseo.");
  }
  const included = eligible.filter(p => p.included);
  const disabled = eligible.filter(p => !p.included);
  const notes: string[] = [];
  const names = (list: ProviderEntry[]) => list.map(p => p.label).join(", ");
  const groups = [
    { list: included.filter(p => !p.available || p.status === "unavailable"), action: t("Paseo에서 실행기 연결을 확인하세요.", "Check the provider connection in Paseo.") },
    { list: included.filter(p => p.available && p.status === "error"), action: t("모델 조회에 실패했습니다. 목록을 새로 고쳐 주세요.", "Model lookup failed. Refresh the catalog.") },
    { list: included.filter(p => p.available && p.status === "empty"), action: t("선택할 모델이 없습니다. Paseo에서 모델 설정을 확인하세요.", "No models are available. Check model settings in Paseo.") },
    { list: disabled, action: t("자동 배정에서 꺼져 있습니다. ‘계정과 사용량’에서 다시 켜 주세요.", "Turned off for automatic assignment. Turn it back on under Accounts and usage.") },
  ];
  for (const { list, action } of groups) {
    if (list.length) notes.push(`${names(list)} · ${action}`);
  }
  return notes.join("\n") || t("이 등급에 사용할 수 있는 모델이 없습니다. 실행기와 모델 목록을 새로 고쳐 주세요.", "No models are available for this grade. Refresh the providers and model catalog.");
}
