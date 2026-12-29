# cloud-fs

Cloud FileSystem MCP. 구글 드라이브, 원드라이브를 파일시스템과 같은 인터페이스로 다루는 원격 MCP 서버.

기획 정본은 팀 프루퍼 워크스페이스 `프로젝트/cloud-fs/` 다.

## 시험

- `npm test`: 단위 시험
- `npm run test:conformance`: 1단계 명령을 실제 bash, PowerShell(리눅스), cmd, PowerShell(윈도우)과 비교한다.
  GitHub Actions 의 `conformance` 워크플로가 두 러너에서 돌린다. 비교 방법과 등급 B 의 차이는 `tests/conformance/` 에 있다.

## 배포

Vercel `proofer` 팀의 `cloud-fs` 프로젝트이고 운영 주소는 https://cloud-fs.proofer.tech 다. 환경변수 이름은 `.env.example` 에 있다.

git 으로 추적하는 파일만 내보낸 사본에서 배포한다. dira 워크트리에서 바로 배포하면 `.dira` 심링크(`../..`)까지 올라가
빌드 서버가 디스크 전체를 훑다가 메모리 부족으로 죽는다.

```sh
d=$(mktemp -d) && git archive HEAD | tar x -C "$d"
vercel link --yes --project cloud-fs --scope proofer --cwd "$d"
vercel deploy --prod --yes --scope proofer --cwd "$d"
```
