// bash 와 GNU 도구에 비교하는 시나리오.

import assert from "node:assert/strict";

import { sortLines, type Scenario } from "./harness.js";

const same = (command: string, extra: Partial<Scenario> = {}): Scenario => ({ command, ...extra });
// tree 는 세로줄 뒤에 줄바꿈 없는 공백(U+00A0)을 넣는다. cloud-fs 는 보통 공백이다.
const plainSpaces = (text: string) => text.replaceAll("\u00a0", " ");
const unordered = (command: string) => same(command, { normalize: sortLines });

export const POSIX: Scenario[] = [
  // 위치와 탐색
  same("pwd"),
  same("cd sub; pwd; cd ..; pwd; cd nope"),
  same("ls"),
  same("ls -a sub"),
  same("ls -1 -d sub"),
  same("ls -R sub empty"),
  same("ls nope"),
  same("dir -1 sub"),
  same("tree sub", { normalize: plainSpaces }),
  unordered("find . -type f"),
  unordered("find . -name '*.txt' -o -name '*.md'"),
  same("find sub -name b.md -exec cat {} \\;"),
  unordered("find . -type f -exec grep -q alpha {} \\; -print"),
  unordered("find . -type f -mmin -5 -newer a.txt -o -type f -newermt '1 day ago'"),
  same("find sub -name b.md -execdir cat {} \\;"),
  same("find . -name a.txt -print -quit"),
  same("stat -c '%n %s %F' a.txt; stat -c '%n %F' sub"),
  same("tree empty; tree .", { normalize: plainSpaces }),
  same("realpath sub/../a.txt"),
  same("readlink -f a.txt"),
  same("basename sub/b.md .md; dirname sub/b.md"),
  same("test -e a.txt && test -d sub && [ -f a.txt ] && [ ! -e nope ] && echo ok"),
  same("test -e nope"),
  // 읽기
  same("cat a.txt 한글.txt"),
  same("cat -n a.txt"),
  same("cat nope"),
  same("tac a.txt"),
  same("head -n 2 a.txt; head -c 3 a.txt"),
  same("tail -n 2 a.txt; tail -n +2 a.txt"),
  same("wc a.txt num.txt"),
  same("wc -l < a.txt"),
  same("grep -n a a.txt"),
  same("grep -c beta a.txt sub/b.md"),
  same("grep -ri beta sub a.txt"),
  same("grep -q nothing a.txt"),
  same("egrep '^(al|ga)' a.txt; fgrep 'a' a.txt"),
  same("md5sum a.txt; sha1sum a.txt; sha256sum a.txt; cksum a.txt"),
  same("sha384sum a.txt; sha512sum a.txt"),
  // 텍스트 필터
  same("sort num.txt; sort -rn num.txt; sort -u num.txt"),
  same("sort -t: -k2,2n k.txt"),
  same("sort num.txt | uniq -c"),
  same("cut -d: -f2 k.txt"),
  same("tr a-z A-Z < a.txt"),
  same("cat num.txt | xargs echo"),
  same("printf 'a.txt\\nnum.txt\\n' | xargs wc -l"),
  same("sort num.txt | tee out.txt"),
  same("echo more | tee -a a.txt"),
  // 쓰기
  same("touch new.txt a.txt"),
  same("echo hi > new.txt; echo there >> new.txt; printf '%s|%d\\n' x 3 > p.txt"),
  same("sed -i 's/a/A/g' a.txt"),
  same("sed -n '2p' a.txt"),
  same("patch a.txt", { stdin: "--- a.txt\n+++ a.txt\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n" }),
  // 폴더, 복사, 이동, 이름 바꾸기, 삭제
  same("mkdir d1; mkdir -p d2/d3"),
  same("mkdir sub"),
  same("rmdir empty"),
  same("rmdir sub"),
  same("cp a.txt copy.txt; cp -r sub sub2; cp a.txt empty"),
  same("cp sub nope"),
  same("install -m 644 a.txt inst.txt"),
  same("mv a.txt moved.txt; mv num.txt sub"),
  same("rename .txt .log a.txt num.txt", { real: "rename.ul .txt .log a.txt num.txt" }),
  same("rm a.txt; rm -r sub; rm -f nope; unlink num.txt"),
  same("rm sub"),
  same("rm nope"),

  // 등급 B
  same("stat -c %s sub", {
    differs: {
      why: "드라이브의 폴더에는 크기가 없어 0 이다",
      check: (real, cfs) => {
        assert.ok(Number(real.stdout) > 0);
        assert.equal(cfs.stdout, "0\n");
      },
    },
  }),
  same("shred a.txt", {
    differs: {
      why: "shred 는 영구 삭제를 하지 않는다. 내용을 덮어쓰지 않고 휴지통으로 보낸다",
      check: (real, cfs) => {
        assert.notEqual(real.tree["a.txt"], undefined);
        assert.notEqual(real.tree["a.txt"], "alpha\nbeta\ngamma\n");
        assert.equal(cfs.tree["a.txt"], undefined);
        assert.deepEqual([real.code, cfs.code], [0, 0]);
      },
    },
  }),
  same("rm a.txt; cfs trash ls", {
    real: "rm a.txt",
    differs: {
      why: "rm 은 휴지통으로 보낸다. 지운 파일을 cfs trash ls 로 볼 수 있다",
      check: (real, cfs) => {
        assert.deepEqual(cfs.tree, real.tree);
        assert.match(cfs.stdout, /a\.txt/);
      },
    },
  }),
  same("touch -d '2020-01-02 03:04:05' a.txt; touch -a -d '2001-01-01' a.txt; stat -c %y a.txt", {
    differs: {
      why: "시각 지정은 수정 시각만 바꾼다. 출력 꼴의 소수 자리와 시간대는 드라이브 값을 따른다",
      check: (real, cfs) => {
        assert.match(real.stdout, /^2020-01-02 03:04:05/);
        assert.match(cfs.stdout, /^2020-01-02 03:04:05/);
      },
    },
  }),
  same("stat -c %A a.txt; getfacl a.txt", {
    differs: {
      why: "권한은 읽기 전용 여부만 비트로 보인다. 소유자와 그룹 이름도 드라이브에는 없다",
      check: (real, cfs) => {
        assert.match(real.stdout, /^-rw-/);
        assert.match(cfs.stdout, /^-rw-r--r--\n/);
        assert.match(cfs.stdout, /user::rw-/);
      },
    },
  }),
];
