// `shell: auto` 판정(`스펙/인터페이스.md`). 첫 토큰이 `Verb-Noun` 이면 powershell,
// cmd 명령의 `/옵션` 이나 `%VAR%` 가 있으면 cmd, 그 밖과 애매한 것은 posix 다.

import type { Dialect } from "../vfs/errors.js";

const CMDLET =
  /^[\s(]*(Add|Clear|Compare|Compress|ConvertFrom|ConvertTo|Copy|Expand|Export|ForEach|Format|Get|Group|Import|Invoke|Join|Measure|Move|New|Out|Pop|Push|Read|Remove|Rename|Resolve|Select|Set|Sort|Split|Start|Stop|Tee|Test|Where|Write)-[A-Za-z]+(?=$|[\s;|>)])/i;

const FOR_LOOP = /^\s*for\s+(?:\/[dlrf]\s+(?:(?:"[^"]*"|[^\s%"]+)\s+)?)*%%?[A-Za-z]\s+in\s*\(/i;

/**
 * cmd 명령마다 있는 스위치 글자. posix 의 `/g` 는 G 드라이브 경로라서, 그 명령에 없는 글자는
 * 스위치로 보지 않는다.
 */
const SWITCHES: Record<string, string> = {
  attrib: "sdl",
  copy: "abdvnyzl",
  del: "pfsqa",
  erase: "pfsqa",
  dir: "abcdlnopqrstwx4",
  fc: "abclntuw",
  findstr: "abcdefgilmnoprsvx",
  icacls: "tclq",
  more: "ecps",
  move: "y",
  rd: "sq",
  ren: "",
  robocopy: "se",
  rmdir: "sq",
  tree: "fa",
  where: "rqft",
  xcopy: "abcdefghiklmnopqrstuvwxyz",
};

/** `/s`, `/a:d`, `/s/q` */
const isSwitches = (token: string, letters: string) =>
  /^(\/-?[A-Za-z?](:[^/]*)?)+$/.test(token) &&
  [...token.matchAll(/\/-?([A-Za-z?])/g)].every((m) => m[1] === "?" || letters.includes(m[1]!.toLowerCase()));

export function detectDialect(source: string): Dialect {
  if (CMDLET.test(source)) return "powershell";
  if (FOR_LOOP.test(source)) return "cmd";
  // 작은따옴표 안은 posix 의 서식 문자열일 수 있다(`date '+%H%M'`).
  const bare = source.replace(/"[^"]*"|'[^']*'/g, (quoted) => (quoted.startsWith("'") ? "''" : quoted));
  if (/%[A-Za-z_][A-Za-z0-9_()]*%/.test(bare)) return "cmd";

  for (const command of bare.replace(/"[^"]*"/g, '""').split(/[&|;\n]+/)) {
    const [head = "", ...args] = command.trim().split(/\s+/);
    // `dir/s` 처럼 붙여 적은 꼴.
    const glued = /^([A-Za-z]+)(\/.*)$/.exec(head);
    const name = (glued?.[1] ?? head).toLowerCase();
    if (glued) args.unshift(glued[2]!);
    // `cd /d` 만으로는 D 드라이브로 가는 posix 명령이다.
    if (name === "cd" || name === "chdir") {
      if (args.length > 1 && args[0]!.toLowerCase() === "/d") return "cmd";
    } else if (name === "find") {
      // `find /c /v "" f` 는 cmd, `find /c -name x` 는 posix 다.
      if (args.some((a) => isSwitches(a, "vcni")) && args.includes('""')) return "cmd";
    } else if (Object.hasOwn(SWITCHES, name) && args.some((a) => isSwitches(a, SWITCHES[name]!))) {
      return "cmd";
    }
  }
  return "posix";
}
