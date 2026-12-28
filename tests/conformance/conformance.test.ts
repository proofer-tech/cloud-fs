// 실제 bash, cmd, PowerShell 과 cloud-fs 를 비교한다.
// `npm run test:conformance` 로 돌린다. CFS_CONFORMANCE_SHELLS(`posix,cmd,powershell`)에 적은 셸은
// 없으면 실패하고, 비워 두면 이 기계에서 비교할 수 있는 셸만 돌린다.
// posix 는 GNU 도구가 기준이라 리눅스에서만 돈다.

import assert from "node:assert/strict";
import { test } from "node:test";

import { createRegistry } from "../../src/commands/index.js";
import type { Dialect } from "../../src/vfs/errors.js";
import { CMD } from "./cmd.js";
import { compare, findPwsh, shellVersion, type Scenario } from "./harness.js";
import { POSIX } from "./posix.js";
import { POWERSHELL } from "./powershell.js";

const SUITES: Record<Dialect, Scenario[]> = { posix: POSIX, cmd: CMD, powershell: POWERSHELL };

/** 실제 셸과 나란히 비교하지 않는 명령. 이유를 적는다. */
const NOT_COMPARED: Record<Dialect, Record<string, string>> = {
  posix: {
    cfs: "cloud-fs 확장이라 원래 셸에 없다",
    mount: "B: cloud-fs 마운트 표를 다룬다(drive-commands.test.ts)",
    umount: "B: cloud-fs 마운트 표를 다룬다",
    findmnt: "B: cloud-fs 마운트 표를 보인다",
    df: "B: cloud-fs 마운트 표를 보인다",
    mountvol: "윈도우 명령. posix 에는 없다",
    net: "윈도우 명령. posix 에는 없다",
    subst: "윈도우 명령. posix 에는 없다",
    icacls: "윈도우 명령. cmd 에서 비교한다",
    cacls: "윈도우 명령. cmd 에서 비교한다",
    vdir: "B: 소유자, 그룹, 시각 열이 드라이브 값이라 같을 수 없다(ls -l 과 같은 구현)",
    locate: "B: 색인 대신 드라이브를 찾는다. 실제 locate 는 시스템 색인이 대상이다",
    whereis: "B: 시스템의 실행 파일 경로를 찾는 명령이라 드라이브 안에는 대상이 없다",
  },
  cmd: {
    cfs: "cloud-fs 확장이라 원래 셸에 없다",
    net: "B: cloud-fs 마운트 표를 다룬다. 실제 net use 는 러너의 네트워크를 바꾼다",
    subst: "B: cloud-fs 마운트 표를 다룬다",
    mountvol: "B: cloud-fs 마운트 표를 보인다",
  },
  powershell: {
    cfs: "cloud-fs 확장이라 원래 셸에 없다",
    net: "cmd 와 같은 구현이다",
    subst: "cmd 와 같은 구현이다",
    mountvol: "cmd 와 같은 구현이다",
    icacls: "cmd 에서 비교한다",
    cacls: "cmd 에서 비교한다",
    "get-psdrive": "B: cloud-fs 마운트 표를 보인다",
    "new-psdrive": "B: 서비스 로그인을 거쳐 마운트한다",
    "remove-psdrive": "B: cloud-fs 마운트 표를 다룬다",
    "set-lastwritetime": "cloud-fs 가 `(Get-Item f).LastWriteTime = ...` 를 옮겨 부르는 이름이다",
  },
};

test("등록한 명령은 모두 비교하거나 비교하지 않는 이유가 있다", () => {
  const registry = createRegistry();
  for (const dialect of Object.keys(SUITES) as Dialect[]) {
    const words = new Set(
      // `echo(` 는 괄호까지가 이름이라 괄호에서 끊지 않은 낱말도 함께 본다.
      SUITES[dialect].flatMap((s) => [...s.command.split(/[\s;|&<>(){}]+/), ...s.command.split(/[\s;|&<>]+/)]).map((w) => (dialect === "posix" ? w : w.toLowerCase())),
    );
    const missing = registry.names(dialect).filter((name) => !words.has(name) && !(name in NOT_COMPARED[dialect]));
    assert.deepEqual(missing, [], dialect);
  }
});

const forced = (process.env.CFS_CONFORMANCE_SHELLS ?? "").split(",").filter(Boolean);
const AVAILABLE: Record<Dialect, () => boolean> = {
  posix: () => process.platform === "linux",
  cmd: () => process.platform === "win32",
  powershell: () => (process.platform === "linux" || process.platform === "win32") && findPwsh(),
};

for (const [dialect, scenarios] of Object.entries(SUITES) as [Dialect, Scenario[]][]) {
  const enabled = forced.length > 0 ? forced.includes(dialect) : AVAILABLE[dialect]();
  test(`${dialect} 비교`, { skip: !enabled && "이 기계에서는 비교하지 않는다" }, async (t) => {
    t.diagnostic(shellVersion(dialect));
    for (const scenario of scenarios) {
      await t.test(scenario.command, { todo: scenario.todo }, async () => {
        const { real, cfs } = await compare(dialect, scenario);
        if (scenario.differs) return scenario.differs.check(real, cfs);
        const seen = ({ stdout, code, tree }: typeof real) => ({ stdout, code, tree });
        assert.deepEqual(seen(cfs), seen(real), `실제 stderr: ${real.stderr}\ncloud-fs stderr: ${cfs.stderr}`);
      });
    }
  });
}
