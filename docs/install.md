# 설치 안내

자기 Vercel 계정에 cloud-fs 를 올리는 순서입니다. 아래의 `https://cfs.example.com` 은 모두 자기 주소로 바꿉니다.

준비물: Node 22, [Vercel CLI](https://vercel.com/docs/cli) 50.20 이상, Vercel 계정, 구글 계정.
원드라이브를 쓰려면 마이크로소프트 앱을 등록할 수 있는 계정도 필요합니다.

## 1. Vercel 프로젝트와 저장소

```sh
git clone https://github.com/proofer-tech/cloud-fs.git
cd cloud-fs
vercel link
vercel blob create-store cloud-fs --access private --environment production --yes
```

스토어는 **private** 이어야 합니다. 마운트 표와 암호화한 토큰이 들어갑니다.

쓸 주소를 정합니다. 자기 도메인을 붙이거나 Vercel 이 준 `<프로젝트>.vercel.app` 을 씁니다. 이 주소가 아래에서 쓰는
`PUBLIC_BASE_URL` 이고, 서버는 다른 주소로 온 요청을 421 로 거절합니다.

## 2. 구글 앱

[Google Cloud 콘솔](https://console.cloud.google.com/)에서 합니다.

1. 프로젝트를 만들고 **Google Drive API** 를 켭니다.
2. OAuth 동의 화면의 대상(Audience)을 고릅니다.

   | 상황 | 고를 것 | 알아 둘 것 |
   |---|---|---|
   | 구글 워크스페이스 조직 안에서만 쓴다 | 내부(Internal) | 조직 밖 계정은 로그인과 마운트를 할 수 없습니다 |
   | 개인 계정이나 조직 밖 계정도 쓴다 | 외부(External), 게시 상태는 프로덕션 | 심사를 받지 않으면 확인되지 않은 앱 경고가 뜨고 새 사용자는 통틀어 100명까지입니다 |

   외부 앱을 **테스트** 상태로 두면 드라이브 권한이 7일마다 끊겨 다시 마운트해야 합니다.
   자세한 규칙은 [구글의 앱 대상 안내](https://support.google.com/cloud/answer/15549945)에 있습니다.
3. 범위에 `openid`, `email`, `https://www.googleapis.com/auth/drive` 를 더합니다.
4. **웹 애플리케이션** OAuth 클라이언트를 만들고 리디렉션 URI 두 개를 등록합니다.
   - `https://cfs.example.com/oauth/google/callback` (로그인)
   - `https://cfs.example.com/mount/gdrive/callback` (드라이브 마운트)

여러 사람에게 서비스로 열려면 구글의
[제한된 범위 심사](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification)를
받아야 합니다. 이 안내는 자기 자신이나 자기 조직이 쓰는 경우를 다룹니다.

## 3. 마이크로소프트 앱 (원드라이브를 쓸 때만)

[Microsoft Entra 관리 센터](https://entra.microsoft.com)의 앱 등록에서 합니다.

1. 새로 등록합니다. 지원되는 계정 유형은 **모든 조직 디렉터리의 계정과 개인 Microsoft 계정**을 고릅니다.
2. 인증에서 **웹** 플랫폼을 더하고 리디렉션 URI 에 `https://cfs.example.com/mount/onedrive/callback` 을 넣습니다.
3. 클라이언트 비밀을 만들고 값을 바로 적어 둡니다. 화면을 떠나면 다시 볼 수 없고 24개월 안에 만료됩니다.

권한은 마운트할 때 요청합니다(`Files.ReadWrite.All`, `Sites.ReadWrite.All`, `offline_access`). 회사 계정은 조직 설정에
따라 관리자 승인이 필요할 수 있습니다.

## 4. 환경변수

```sh
vercel env add PUBLIC_BASE_URL production        # https://cfs.example.com
vercel env add GOOGLE_CLIENT_ID production
vercel env add GOOGLE_CLIENT_SECRET production
vercel env add MICROSOFT_CLIENT_ID production     # 원드라이브를 쓸 때만
vercel env add MICROSOFT_CLIENT_SECRET production # 원드라이브를 쓸 때만
openssl rand -base64 48 | vercel env add TOKEN_SECRET production
vercel env add ALLOWED_EMAILS production          # 쉼표로 구분한 로그인 허용 이메일
```

- `ALLOWED_EMAILS` 대신, 또는 함께 `ALLOWED_DOMAINS` 를 쓸 수 있습니다. 도메인은 그 도메인의 구글 워크스페이스 계정만 통과합니다.
- `ALLOWED_DOMAINS=*` 는 이메일이 확인된 **모든** 구글 계정을 받습니다. 남의 드라이브 토큰을 보관하게 되니 자기 서버에는 권하지 않습니다.
- `TOKEN_SECRET` 을 바꾸거나 잃어버리면 모든 로그인과 마운트를 다시 해야 합니다.
- Blob 값(`BLOB_STORE_ID` 또는 `BLOB_READ_WRITE_TOKEN`)은 1번에서 스토어를 프로젝트에 연결할 때 Vercel 이 넣습니다.

## 5. 배포와 확인

```sh
vercel deploy --prod
curl https://cfs.example.com/status
```

`"configured": true` 가 나오면 됩니다. 아니면 `problems` 에 빠진 설정이 나옵니다. `/status` 는 마이크로소프트 앱과 Blob
연결은 확인하지 않습니다.

## 6. 연결과 첫 마운트

1. Claude 앱에서 커스텀 커넥터로 `https://cfs.example.com/mcp` 를 추가하고 구글로 로그인합니다.
2. "내 구글 드라이브를 G: 에 마운트해 줘" 라고 하거나 `mount gdrive: G:` 를 실행하게 합니다.
3. 돌려받은 링크를 열어 드라이브 권한을 허용합니다. 링크는 15분 동안 유효합니다.

| 마운트할 것 | 명령 |
|---|---|
| 내 드라이브 | `mount gdrive: G:` |
| 공유 드라이브나 그 안의 폴더 | `mount "gdrive:드라이브 이름/폴더" G:` |
| 개인 원드라이브 | `mount onedrive: O:` |
| SharePoint 라이브러리 | `mount "onedrive:사이트/라이브러리" S:` |
| 읽기 전용으로 | `mount -o ro gdrive: G:` |

이름이 `_` 로 시작하는 폴더는 기본으로 숨깁니다. 보려면 `-o show_private` 를 붙입니다.

## 잘 안 될 때

| 증상 | 볼 곳 |
|---|---|
| `421 misdirected_request` | 연 주소와 `PUBLIC_BASE_URL` 이 다릅니다 |
| `redirect_uri_mismatch` | 2번이나 3번의 리디렉션 URI 가 `PUBLIC_BASE_URL` 과 다릅니다 |
| `This Google account is not allowed on this server` | `ALLOWED_EMAILS`, `ALLOWED_DOMAINS` 에 그 계정이 없습니다 |
| 일주일쯤 뒤 구글 드라이브가 끊긴다 | 구글 앱이 테스트 상태입니다 |
| `Microsoft OAuth client is not configured` | 마이크로소프트 환경변수 두 개가 없습니다 |

환경변수를 바꾸면 다시 배포해야 적용됩니다.
