// PowerShell 파이프라인을 흐르는 객체(2026-12-23 확정). 파일이나 화면에 닿을 때만 글자가 된다.

import type { Stat } from "../vfs/ops.js";
import { formatPath, type CfsPath } from "../vfs/path.js";

export interface PsObject {
  properties: Record<string, unknown>;
  /** 화면에 보일 속성. 없으면 전부다(`Select-Object` 결과). */
  view?: string[];
  /** 있으면 표 대신 이 줄로 보인다(`Select-String` 결과). */
  text?: string;
  /** 속성이 아니라 값 하나인 객체(`Select-Object -ExpandProperty Length` 의 숫자). text 도 함께 둔다. */
  value?: unknown;
}

/** PowerShell 처럼 속성 이름은 대소문자를 가리지 않는다. */
export function propertyName(object: PsObject, name: string): string | undefined {
  const lower = name.toLowerCase();
  return Object.keys(object.properties).find((key) => key.toLowerCase() === lower);
}

export function getProperty(object: PsObject, name: string): unknown {
  const key = propertyName(object, name);
  return key === undefined ? undefined : object.properties[key];
}

/** 파일이나 폴더 하나. `FullName` 을 경로로 다시 읽을 수 있다. */
export function statObject(stat: Stat, path: CfsPath): PsObject {
  const container = stat.kind === "dir";
  const dot = container ? -1 : stat.name.lastIndexOf(".");
  return {
    properties: {
      Name: stat.name,
      FullName: formatPath(path, "powershell"),
      BaseName: dot > 0 ? stat.name.slice(0, dot) : stat.name,
      Extension: dot > 0 ? stat.name.slice(dot) : "",
      Length: stat.size,
      LastWriteTime: new Date(stat.mtime),
      CreationTime: new Date(stat.ctime),
      Mode: `${container ? "d-" : stat.kind === "symlink" ? "l-" : "-a"}${stat.readOnly ? "r" : "-"}---`,
      PSIsContainer: container,
      IsReadOnly: stat.readOnly,
      Kind: stat.kind,
      Version: stat.version,
      Id: stat.id,
      Hash: stat.hash?.value,
      WebUrl: stat.webUrl,
    },
    view: ["Mode", "LastWriteTime", "Length", "Name"],
  };
}

export function formatValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString().slice(0, 16).replace("T", " ");
  if (typeof value === "boolean") return value ? "True" : "False";
  return String(value);
}

const columnsOf = (object: PsObject) => object.view ?? Object.keys(object.properties);

/** 속성이 넷 이하면 표, 더 많으면 `이름 : 값` 목록이다. 열이 같은 객체끼리 묶는다. */
export function formatObjects(objects: readonly PsObject[]): string {
  let out = "";
  for (let start = 0, end = 0; start < objects.length; start = end) {
    const line = objects[start]!.text;
    if (line !== undefined) {
      out += `${line}\n`;
      end = start + 1;
      continue;
    }
    const columns = columnsOf(objects[start]!);
    const same = columns.join("\0");
    while (end < objects.length && objects[end]!.text === undefined && columnsOf(objects[end]!).join("\0") === same) end++;
    const group = objects.slice(start, end);
    out += columns.length > 4 ? list(group, columns) : table(group, columns);
  }
  return out;
}

function table(objects: PsObject[], columns: string[]): string {
  const rows = objects.map((o) => columns.map((c) => formatValue(getProperty(o, c))));
  const right = columns.map((c) => objects.every((o) => ["number", "undefined"].includes(typeof getProperty(o, c))));
  const widths = columns.map((c, i) => rows.reduce((w, row) => Math.max(w, row[i]!.length), c.length));
  const line = (cells: string[]) =>
    cells.map((cell, i) => (right[i] ? cell.padStart(widths[i]!) : cell.padEnd(widths[i]!))).join(" ").trimEnd() + "\n";
  return line(columns) + line(columns.map((c) => "-".repeat(c.length))) + rows.map(line).join("");
}

function list(objects: PsObject[], columns: string[]): string {
  const width = Math.max(...columns.map((c) => c.length));
  return objects
    .map((o) => columns.map((c) => `${c.padEnd(width)} : ${formatValue(getProperty(o, c))}`.trimEnd() + "\n").join(""))
    .join("\n");
}
