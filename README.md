# cloud-fs

구글 드라이브와 원드라이브를 파일시스템 명령으로 읽고 쓰는 원격 MCP 서버입니다. 자기 Vercel 계정에 설치해 씁니다.

> **English:** cloud-fs is a self-hosted remote MCP server. It mounts Google Drive, OneDrive and SharePoint on drive
> letters (`G:`, `O:`) and lets AI tools use them with POSIX, Windows cmd and PowerShell commands. You deploy it to your
> own Vercel account with your own Google and Microsoft apps, so drive tokens stay on your server. The documentation is in Korean.

```sh
mount gdrive: G:                      # 내 드라이브를 G: 에 붙인다. 로그인 링크를 돌려준다
ls -l G:/문서
grep -rn "계약" G:/문서 | head
Get-ChildItem G:\문서 | Where-Object Length -gt 1MB
cp G:/문서/보고서.docx O:/백업/
```

## 할 수 있는 것

- 구글 드라이브(공유 드라이브 포함), 원드라이브 개인과 회사 계정, SharePoint 를 드라이브 문자나 이름에 마운트합니다.
- `exec` 도구 하나로 bash, cmd, PowerShell 문법을 받습니다. JSON 으로 주고받는 `fs_*` 도구도 있습니다.
- PDF, Word, Excel, PowerPoint, 구글 문서에서 글을 꺼냅니다.
- 팀을 만들어 같은 마운트를 함께 씁니다. 파일은 팀원 각자의 계정 권한으로 엽니다.

## 지키는 선

- 삭제는 드라이브의 휴지통으로만 보냅니다. 영구 삭제하지 않습니다.
- 공유 설정과 권한은 바꾸지 않습니다.
- 명령은 서버 안의 해석기가 처리합니다. 외부 셸이나 프로세스를 띄우지 않습니다.
- 드라이브 갱신 토큰은 설치한 사람의 비밀키로 암호화해 설치한 사람의 저장소에 둡니다.

## 설치

[설치 안내](docs/install.md)를 따라 구글 앱, Vercel 프로젝트, 비공개 Blob 스토어를 만듭니다. 원드라이브를 쓸 때만
마이크로소프트 앱을 더 만듭니다. 환경변수 목록은 [.env.example](.env.example)에 있습니다.

설치한 뒤 Claude 앱에서는 커스텀 커넥터로 `https://<내 주소>/mcp` 를 추가합니다. Claude Code 에서는 이렇게 붙입니다.

```sh
claude mcp add --transport http cloud-fs https://<내 주소>/mcp
```

로그인할 수 있는 사람은 `ALLOWED_EMAILS`, `ALLOWED_DOMAINS` 와 팀 명단으로 정합니다.

## 알아 둘 한계

- 파일을 읽고 쓸 때는 내용 전체가 서버를 거칩니다. 같은 드라이브 안의 복사와 이동은 거치지 않습니다.
- 명령 하나는 240초에 멈춥니다. 수천 개 파일을 한꺼번에 고치는 일에는 드라이브의 동기화 앱이 맞습니다.
- 구글 문서, 시트, 슬라이드는 읽기만 됩니다.
- 저장소 구현은 Vercel Blob 하나입니다. 다른 곳에 올리려면 `src/store/blob.ts` 의 `BlobStore` 를 구현해야 합니다.

## 개발

```sh
npm ci
npm test
npm run typecheck
npm run test:conformance   # 실제 bash, cmd, PowerShell 과 결과를 비교한다
```

비교 시험은 GitHub Actions 의 리눅스와 윈도우 러너에서 돕니다. 어떤 셸과 비교할지는 `CFS_CONFORMANCE_SHELLS` 로 정합니다.

취약점은 공개 이슈로 올리지 말고 [SECURITY.md](SECURITY.md)의 방법으로 알려 주세요.

## 라이선스

cloud-fs 의 코드는 [Apache License 2.0](LICENSE)입니다.

`sort`, `uniq`, `cut`, `tr`, `sed`, `patch` 는 GNU 프로그램을 WebAssembly 로 빌드한 npm 패키지
(`@ai-ecoverse/wasm-coreutils`, `@ai-ecoverse/wasm-sed`, `@ai-ecoverse/wasm-patch`)로 돌립니다. 이 셋은
**GPL-3.0-or-later** 이고, 저장소에는 들어 있지 않으며 `npm ci` 때 설치됩니다. 자기 서버에 설치해 쓰는 데는 GPL 의
소스 공개 의무가 생기지 않습니다. 컨테이너 이미지나 납품본처럼 이 패키지까지 묶어 다른 사람에게 줄 때는 묶음 전체에
GPL-3.0 조건이 붙는다고 보고 준비하세요. 이 설명은 법률 자문이 아닙니다.
