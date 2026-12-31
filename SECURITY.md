# 보안

cloud-fs 는 드라이브 전체를 읽고 쓰는 토큰을 다룹니다. 취약점을 찾으면 공개 이슈를 만들지 말고 GitHub 의
[비공개 취약점 신고](https://github.com/proofer-tech/cloud-fs/security/advisories/new)로 알려 주세요.

설치한 사람이 챙길 것:

- Blob 스토어는 private 으로 만듭니다.
- `TOKEN_SECRET` 은 다른 서비스와 나눠 쓰지 않습니다. 새어 나갔으면 값을 바꾸고 구글과 마이크로소프트에서 앱 접근 권한을 끊습니다.
- 로그인 허용 목록을 좁게 둡니다.

Report vulnerabilities through GitHub private vulnerability reporting, not public issues.
