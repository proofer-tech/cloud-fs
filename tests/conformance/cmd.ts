// cmd.exe 에 비교하는 시나리오. 윈도우 러너에서만 돈다.

import assert from "node:assert/strict";

import { sortLines, type Scenario } from "./harness.js";

const same = (command: string, extra: Partial<Scenario> = {}): Scenario => ({ command, ...extra });
/** 종료 값과 파일 트리만 본다. 진행 안내 문구는 윈도우 언어 설정과 판에 따라 다르다. */
const effect = (command: string): Scenario => ({ command, normalize: () => "" });

export const CMD: Scenario[] = [
  // 위치와 탐색
  same("cd"),
  same("chdir sub && cd"),
  same("cd sub && cd .. && cd"),
  same("cd nope"),
  same("dir /b", { normalize: sortLines }),
  same("dir /s /b *.txt", { normalize: sortLines }),
  same("where /r sub b.md"),
  same('forfiles /p sub /m *.md /c "cmd /c echo @file"'),
  same('forfiles /p sub /c "cmd /c echo @fname @ext @isdir"'),
  same("if exist a.txt echo yes"),
  same("for %I in (a.txt sub\\b.md) do @echo %~nxI %~nI %~xI"),
  same("for %I in (sub\\*) do @echo %~nxI %~zI"),
  same('for %I in ("x y.txt" z) do @echo %I %~I'),
  same("for /d %I in (*) do @echo %I"),
  same("for /l %I in (1,1,3) do @echo %I"),
  same("if not exist nope (echo no) else (echo yes)"),
  same("if exist nope (echo no) else (echo yes)"),
  same("if exist a.txt (cd sub && cd) else echo none"),
  same("(echo one& echo two)>out.txt && type out.txt"),
  // 실제 cmd 는 파이프에 넣은 블록을 다시 조립해 돌려 echo 줄 끝에 공백이 붙는다.
  same("(echo one& echo two) | sort /r", { normalize: (out) => out.replace(/ +$/gm, "") }),
  same("if exist nope echo a & echo b"),
  same("if exist nope (echo a) else if exist a.txt (echo b) else (echo c)"),
  same("for %I in (a b) do @(if %I==a (echo first) else (echo %I))"),
  // 읽기
  same("type a.txt"),
  same("type 한글.txt"),
  same("type nope"),
  same("more +1 a.txt"),
  same('find /c /v "" a.txt'),
  same('find "beta" a.txt'),
  same("findstr /n a a.txt"),
  same("findstr /i BETA a.txt sub\\b.md"),
  same("findstr nothing a.txt"),
  same("certutil -hashfile a.txt SHA256"),
  same("sort num.txt"),
  same("type num.txt | sort /r"),
  // 쓰기
  same("echo hello"),
  same("echo hi>new.txt&& echo there>>new.txt"),
  same("echo hi>new.txt && echo there>>new.txt"),
  same("echo a   b"),
  same("echo a >f.txt b& type f.txt"),
  same("echo hi 2>nul"),
  same("(echo a ) & echo b  & echo c"),
  same("echo x | findstr x"),
  same("if 1==1 echo a   b"),
  same("for %I in (1 2) do @echo %I  z"),
  same("echo. >dot.txt& echo. a>>dot.txt"),
  same("echo.>blank.txt"),
  same("echo(>blank2.txt"),
  same("type nul > z.txt"),
  // 폴더, 복사, 이동, 삭제
  same("mkdir d1\\d2 && md d3"),
  same("mkdir sub"),
  same("rmdir empty && rd /s /q sub"),
  same("rmdir sub"),
  effect("copy a.txt copy.txt"),
  effect("xcopy sub sub2 /e /i /y"),
  effect("robocopy sub sub3 /e"),
  effect("move a.txt moved.txt && move num.txt sub"),
  same("ren a.txt renamed.txt && rename k.txt k.log"),
  same("del a.txt && erase num.txt"),
  same("del nope"),

  // 등급 B
  same("dir nope", {
    differs: {
      why: "볼륨 머리글이 없어 stdout 이 비어 있다. 종료 값과 에러 문구는 같다",
      check: (real, cfs) => {
        assert.deepEqual([cfs.code, cfs.stderr], [real.code, real.stderr.replaceAll("\r\n", "\n")]);
      },
    },
  }),
  same("chdir", { real: "cd" }),
  same("tree /a /f sub", {
    differs: {
      why: "볼륨 일련 번호 같은 머리글은 드라이브에 없다. 항목은 같다",
      check: (real, cfs) => {
        for (const name of ["b.md", "c.txt"]) {
          assert.ok(real.stdout.includes(name), real.stdout);
          assert.ok(cfs.stdout.includes(name), cfs.stdout);
        }
      },
    },
  }),
  same("dir sub", {
    differs: {
      why: "볼륨 이름, 일련 번호, 남은 용량이 없고 시각은 드라이브 값이다. 항목은 같다",
      check: (real, cfs) => {
        for (const name of ["b.md", "c.txt"]) {
          assert.ok(real.stdout.includes(name), real.stdout);
          assert.ok(cfs.stdout.includes(name), cfs.stdout);
        }
      },
    },
  }),
  same("icacls a.txt && cacls a.txt", {
    differs: {
      why: "권한은 읽기 전용 여부만 보인다. 윈도우 계정과 ACL 은 드라이브에 없다",
      check: (real, cfs) => assert.deepEqual([real.code, cfs.code], [0, 0]),
    },
  }),
];
