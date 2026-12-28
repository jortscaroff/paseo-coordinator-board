# 모델 후보 편집 검증 순서

상태: 초안 (포크의 참고 구현)

1. `shared/dispatch.ts`, `shared/operations.ts`, `server/operations.ts`에서 빈 목록을 상속과 구분하고 요청한 경우에만 실행기 정보를 갱신한다. `bun test test/operations.test.ts test/dispatch.test.ts`로 기존 초기화와 배정 경로를 확인한다.
2. 편집기에서 순서 이동, 제거, 복원과 검색을 연결한다. `bun test test/routing-editor.test.ts test/candidate-order.test.ts test/route-options.test.ts test/model-version-search.test.ts`로 편집과 검색을 확인한다.
3. Paseo 렌더러에서 예시 데이터로 넓은 화면과 좁은 화면을 확인한다. 끌기 취소 뒤 제어가 풀리고 잘못 저장되지 않는지, 마지막 후보를 뺀 뒤 되돌릴 수 있는지 확인한다.
4. `npm ci`, `npm run typecheck`, `npm test`, `npm run package:zip`과 `unzip -tq`로 검증한다. 설치 ZIP에는 제안 문서를 넣지 않는다.
