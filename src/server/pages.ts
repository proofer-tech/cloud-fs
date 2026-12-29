// Public pages for people: the landing page and the terms and privacy pages.
// The terms texts live in quiry (workspace proofer, site cloud-fs) and are embedded, so a new
// version published there shows here without a deploy. The same quiry script adds the inquiry widget.

const QUIRY_WORKSPACE = 'proofer';
const QUIRY_SITE = 'cloud-fs';
export const TERMS_ITEM = '2a5dd58e-8a42-4177-b6f0-4d2dce657bd4';
export const PRIVACY_ITEM = '951ae002-4c58-48a4-8309-d1be9eaa0476';

const termUrl = (item: string) => `https://term.quiry.me/${QUIRY_WORKSPACE}/${item}`;

const css = `
:root{--fg:#0b1020;--muted:#5b6172;--line:#e6e8ee;--bg:#fff;--soft:#f6f7fa;--accent:#2f5bea}
*{box-sizing:border-box}
body{margin:0;font-family:Pretendard,-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Noto Sans KR",sans-serif;color:var(--fg);background:var(--bg);line-height:1.65;-webkit-font-smoothing:antialiased}
a{color:var(--accent)}
.wrap{max-width:880px;margin:0 auto;padding:0 24px}
header{border-bottom:1px solid var(--line)}
header .wrap{display:flex;align-items:center;justify-content:space-between;height:60px}
.logo{font-weight:700;font-size:18px;color:var(--fg);text-decoration:none;letter-spacing:-.01em}
nav a{color:var(--muted);text-decoration:none;margin-left:20px;font-size:14px}
nav a:hover{color:var(--fg)}
.hero{padding:72px 0 40px}
.hero h1{font-size:40px;line-height:1.25;letter-spacing:-.02em;margin:0 0 16px}
.hero p{font-size:18px;color:var(--muted);margin:0;max-width:640px}
section{padding:28px 0}
h2{font-size:22px;letter-spacing:-.01em;margin:0 0 12px}
pre{background:var(--soft);border:1px solid var(--line);border-radius:10px;padding:14px 16px;overflow:auto;font-size:14px;margin:12px 0}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px}
.card{border:1px solid var(--line);border-radius:12px;padding:18px 20px}
.card h3{margin:0 0 6px;font-size:16px}
.card p{margin:0;color:var(--muted);font-size:15px}
ul{padding-left:20px;margin:8px 0}
li{margin:4px 0}
footer{border-top:1px solid var(--line);margin-top:48px;padding:28px 0 48px;color:var(--muted);font-size:13px}
footer a{color:var(--muted);margin-right:16px}
.doc{padding:40px 0 0}
.doc h1{font-size:28px;margin:0 0 8px;letter-spacing:-.01em}
.doc .note{color:var(--muted);font-size:14px;margin:0 0 20px}
@media(max-width:600px){.hero{padding:48px 0 24px}.hero h1{font-size:30px}nav a{margin-left:14px}}
`;

function layout(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="cloud-fs 는 AI 도구가 구글 드라이브와 원드라이브를 파일 시스템 명령으로 읽고 쓰게 해 주는 MCP 서버입니다.">
<style>${css}</style>
</head>
<body>
<header><div class="wrap"><a class="logo" href="/">cloud-fs</a><nav><a href="/#connect">연결하기</a><a href="/terms">이용약관</a><a href="/privacy">개인정보 처리방침</a></nav></div></header>
<main class="wrap">
${body}
</main>
<footer><div class="wrap">
<p><a href="/terms">이용약관</a><a href="/privacy">개인정보 처리방침</a></p>
<p>프루퍼 주식회사 · 대표 임한솔 · 사업자등록번호 337-81-03650 · 서울특별시 강남구 강남대로112길 47, 2층 421A<br>문의는 오른쪽 아래 문의 버튼으로 남겨 주세요.</p>
</div></footer>
<script src="https://quiry.me/core.js" data-workspace="${QUIRY_WORKSPACE}" data-modules="chat,term" data-widget="${QUIRY_SITE}" async></script>
</body>
</html>`;
}

export function landingPage(origin: string): string {
  return layout(
    'cloud file-system (cloud-fs) - AI 도구를 위한 클라우드 파일 시스템',
    `
<div class="hero">
<h1>AI 도구가 내 클라우드 드라이브를<br>파일 시스템처럼 씁니다</h1>
<p>cloud file-system(cloud-fs)은 MCP 서버입니다. Claude 같은 AI 도구에 연결하면 구글 드라이브와 원드라이브를 드라이브 문자로 붙이고, ls, cat, cp, mv, dir, Get-ChildItem 같은 익숙한 명령으로 읽고 씁니다.</p>
</div>

<section id="connect">
<h2>연결하기</h2>
<p>MCP 서버 주소는 <code>${origin}/mcp</code> 입니다. Claude 앱에서는 커스텀 커넥터로 추가하고 이름을 cloud file-system (cloud-fs) 로 둡니다. Claude Code 에서는 이렇게 붙입니다.</p>
<pre><code>claude mcp add --transport http cloud-fs ${origin}/mcp</code></pre>
<p>처음 쓸 때 Google 계정으로 로그인합니다. 드라이브는 로그인한 뒤 따로 연결하며, 그때 그 드라이브의 권한을 한 번 더 허용합니다.</p>
</section>

<section>
<h2>할 수 있는 것</h2>
<div class="grid">
<div class="card"><h3>드라이브 문자로 마운트</h3><p>구글 드라이브, 공유 드라이브, 원드라이브 개인과 회사 계정을 G: 같은 드라이브 문자나 이름에 붙입니다.</p></div>
<div class="card"><h3>세 가지 셸 문법</h3><p>bash 같은 POSIX 명령, Windows cmd, PowerShell 을 알아서 구분해 실행합니다.</p></div>
<div class="card"><h3>문서 내용 읽기</h3><p>PDF, Word, Excel, PowerPoint, 구글 문서의 글을 꺼내 AI 도구에 넘깁니다.</p></div>
<div class="card"><h3>워크스페이스 구분</h3><p>개인과 팀 워크스페이스마다 드라이브 문자를 따로 둡니다. 팀이 함께 쓰는 마운트도 만들 수 있습니다.</p></div>
</div>
</section>

<section>
<h2>지키는 선</h2>
<ul>
<li>삭제는 드라이브의 휴지통으로만 보냅니다. 파일을 영구 삭제하지 않습니다.</li>
<li>공유 설정과 권한은 바꾸지 않습니다.</li>
<li>같은 파일을 동시에 고치면 덮어쓰지 않고 "이름 (1)" 같은 복사본으로 남긴 뒤 알립니다.</li>
<li>파일 내용은 명령을 처리하는 동안만 서버를 거쳐 가고 따로 저장하지 않습니다. 드라이브 접근 토큰은 암호화해 보관합니다.</li>
<li>Google 사용자 데이터는 <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API 서비스 사용자 데이터 정책</a>의 제한적 사용 요건을 따릅니다. 자세한 내용은 <a href="/privacy">개인정보 처리방침</a>에 있습니다.</li>
</ul>
</section>
`,
  );
}

function termPage(title: string, item: string): string {
  return layout(
    `${title} - cloud-fs`,
    `
<div class="doc">
<h1>${title}</h1>
<p class="note">전문은 아래에 있습니다. 보이지 않으면 <a href="${termUrl(item)}">${termUrl(item)}</a> 에서 볼 수 있습니다.</p>
<div data-quiry-term="${item}" data-mode="embed"></div>
<noscript><p><a href="${termUrl(item)}">${title} 전문 보기</a></p></noscript>
</div>
`,
  );
}

export const termsPage = () => termPage('이용약관', TERMS_ITEM);
export const privacyPage = () => termPage('개인정보 처리방침', PRIVACY_ITEM);
