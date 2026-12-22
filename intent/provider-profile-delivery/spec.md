# Spec: 프로필의 실행기 구현을 기준으로 작업 중 전송 허용

Intent: [intent.md](intent.md)
승인: 2026-12-01 유지관리자(세션)
상태: 승인

작업 중 전송을 허용하는 경로는 세션의 이어받기 정보에서 Codex와 Claude Code 구현을 인식한다. 이어받기 정보가 없으면 세션이 보고한 실행기 ID를 사용한다. 허용하지 않는 실행기의 활성 턴은 계속 차단한다. 이 변경은 세션의 수신 조건에 적용된다.

| 요구 | 확인 |
| --- | --- |
| 작업 중인 Codex와 Claude Code 프로필에 원문과 메시지 ID를 전달 | `test/operations.test.ts` 작업 요청 RPC |
| 권한 대기 또는 오류, 지원하지 않는 실행기, 작업 중 다이제스트 차단 | `test/operations.test.ts`, `test/decision-actions.test.ts` |
