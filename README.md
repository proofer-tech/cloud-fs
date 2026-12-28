# cloud-fs

Cloud FileSystem MCP. 구글 드라이브, 원드라이브를 파일시스템과 같은 인터페이스로 다루는 원격 MCP 서버.

기획 정본은 팀 프루퍼 워크스페이스 `프로젝트/cloud-fs/` 다.

## 시험

- `npm test`: 단위 시험
- `npm run test:conformance`: 1단계 명령을 실제 bash, PowerShell(리눅스), cmd, PowerShell(윈도우)과 비교한다.
  GitHub Actions 의 `conformance` 워크플로가 두 러너에서 돌린다. 비교 방법과 등급 B 의 차이는 `tests/conformance/` 에 있다.
