# Plan: 작업 중 요청을 받는 실행기 판정 수정

Spec: [spec.md](spec.md)
승인: 2026-12-01 유지관리자(세션)
상태: 승인

1. 작업 요청 RPC에 프로필과 차단 상태를 재현하는 시험 추가.
2. 기존 실행기 정보 판독을 `canReceiveBoardInput`에 적용.
3. `npm run typecheck`, `npm test`, `npm run package:zip`과 ZIP 무결성 검사 실행. 실행 중인 보드에서 로컬 변경을 적용하고 확인.
