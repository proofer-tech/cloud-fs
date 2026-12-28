// 방언 파서가 만들고 실행기가 돌리는 구문 트리.

import type { PsExpression } from "./psexpr.js";

export type WordPart =
  | { kind: "text"; value: string; quoted: boolean }
  | { kind: "var"; name: string; quoted: boolean };

export type Word = WordPart[];

export type Redirect =
  | { kind: "file"; fd: 0 | 1 | 2; mode: "read" | "write" | "append"; target: Word }
  /** `2>&1` 은 fd 2, to 1 이다. */
  | { kind: "dup"; fd: 1 | 2; to: 1 | 2 };

export interface SimpleCommand {
  assignments: { name: string; value: Word }[];
  words: Word[];
  /** 앞 단어와 `,` 로 이어진 words 의 자리(PowerShell). */
  joined?: Set<number>;
  redirects: Redirect[];
  /** cmd 의 `for`. 있으면 words 와 redirects 는 비어 있다. */
  loop?: ForLoop;
  /** cmd 의 `( ... )`. 있으면 words 는 비어 있고 redirects 는 블록 전체에 건다. */
  block?: Script;
  /** cmd 의 `if`. words 는 `if` 와 조건까지다. */
  branch?: { then: Script; else?: Script };
  /** PowerShell 의 `( 명령 ) -replace ...`. source 의 출력을 `$_` 로 넣어 식을 계산한다. words 는 비어 있다. */
  expression?: { source: Script; evaluate: PsExpression };
}

export interface ForLoop {
  variable: string;
  kind: "files" | "dirs" | "range";
  /** `/r` 의 시작 폴더. `/r` 뒤에 폴더를 안 적었으면 `.` 이다. */
  recurse?: Word;
  set: Word[];
  body: Script;
}

export type Pipeline = SimpleCommand[];

export interface AndOr {
  first: Pipeline;
  rest: { op: "&&" | "||"; pipeline: Pipeline }[];
}

/** `;` 나 줄바꿈으로 나눈 목록. */
export type Script = AndOr[];

export class ShellSyntaxError extends Error {}
