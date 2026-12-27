export const sections = [
  ["preferences", "환경설정", "Preferences"],
  ["projects", "프로젝트와 호스트", "Projects & hosts"],
  ["automation", "자동화", "Automation"],
  ["providers", "실행기와 사용량", "Providers & usage"],
  ["routing", "모델 배정", "Model routing"],
  ["coordinator", "코디네이터", "Coordinator"],
] as const;
export type Section = typeof sections[number][0];

// Registration order can change as the host loads projects and capabilities.
export const settings = [
  ["language", "preferences", "보드 언어", "Board language", "한국어 영어 Korean English"],
  ["parallel", "preferences", "병렬 세션 제안까지 대기 시간", "Offer a parallel session after", "분 wait time minutes delay"],
  ["review", "preferences", "미처리 검토 표시 기준 시간", "Flag unattended reviews after", "확인 대기 시간 threshold hours"],
  ["manage", "projects", "보드에서 관리할 프로젝트 선택", "Choose projects to manage", "다이제스트 추가 제거 select projects for your digest managed add remove"],
  ["links", "projects", "다른 프로젝트의 세션 하나 연결", "Link a session from another project", "세션 연결 session links"],
  ["repositories", "projects", "프로젝트별 GitHub 저장소", "GitHub repositories by project", "PR 조회 pull requests repo"],
  ["import", "projects", "PR 작업 가져오기", "Import PRs as tasks", "pull requests"],
  ["hosts", "projects", "Paseo 호스트", "Paseo hosts", "배정 호스트 등록 안내 서버 register an assignment host remote server"],
  ["sessions", "projects", "기기별 세션 찾아보기", "Browse sessions by host", "호스트별 remote"],
  ["replies", "automation", "사실 질문 자동 답장", "Automatic replies to factual questions", "다이제스트 digest facts questions"],
  ["merge", "automation", "병합 카드에 코디네이터 확인 요구", "Require a coordinator check for merge cards", "PR GitHub pull requests checks"],
  ["pin", "automation", "사이드바 고정", "Sidebar pinning", "워크스페이스 workspace auto-pin"],
  ["scope", "providers", "배정 설정 범위", "Routing scope", "프로젝트 기본값 project defaults"],
  ["accounts", "providers", "Paseo 실행기", "Paseo providers", "계정 권한 permissions accounts refresh"],
  ["usage", "providers", "계정과 사용량", "Accounts and usage", "사용량으로 순서 정하기 order by remaining usage ordering priority"],
  ["models", "routing", "모델 배정", "Model routing", "등급 후보 강도 예비 grade effort fallback priority"],
  ["replace", "coordinator", "운영 세션 교체", "Replace coordinator", "코디네이터 교체 인계 다이제스트 요청 다음 모델 handoff request digest next model switch choose model"],
  ["assign", "coordinator", "기존 세션에서 코디네이터 지정", "Choose an existing coordinator session", "지정 해제 assign clear"],
] as const satisfies readonly (readonly [string, Section, string, string, string])[];
export type SettingId = typeof settings[number][0];

export function settingsIndex(mounted: ReadonlySet<SettingId>) {
  const items = settings.filter(([id]) => mounted.has(id));
  const menu = sections.flatMap(([section, ko, en], i) => {
    const first = items.find(item => item[1] === section);
    return first ? [{ section, ko, en, digit: String(i + 1), id: first[0] }] : [];
  });
  return { items, menu };
}

export function findSettings(index: ReturnType<typeof settingsIndex>, query: string) {
  const terms = query.toLowerCase().trim().split(/\s+/);
  return index.items.filter(([, section, ko, en, aliases]) => {
    const group = index.menu.find(entry => entry.section === section);
    const words = [ko, en, aliases, group?.ko, group?.en].join(" ").toLowerCase();
    return terms.every(term => words.includes(term));
  });
}

export function sectionInView(tops: readonly { section: Section; y: number }[], offset: number) {
  return tops.findLast(item => item.y <= offset + 2)?.section ?? tops[0]?.section;
}

export function navigationKey(event: Pick<KeyboardEvent, "key" | "defaultPrevented" | "altKey" | "metaKey" | "ctrlKey" | "isComposing" | "keyCode" | "repeat">, editing: boolean) {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.repeat ||
      event.isComposing || event.keyCode === 229 || editing) return;
  if (/^[1-6]$/.test(event.key) || event.key === "/") return event.key;
}
