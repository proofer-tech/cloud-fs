// 마운트 표 명령(`명령어-목록` 10절): mount, umount, findmnt, df, net use, subst, mountvol, Get-PSDrive, New-PSDrive,
// Remove-PSDrive.
// 모두 같은 표를 다루고, 마운트는 서비스 로그인 링크를 돌려준다. 동의를 마치면 표에 들어간다.
//
// 원본 표기는 `<서비스>[:<공유 드라이브>/<폴더>]` 이고, `<서비스>:/<폴더>` 는 내 드라이브 안의 폴더다.

import type { RootRequest } from "../mounts/provider.js";
import { parseDrive } from "../mounts/context.js";
import type { MountRequest } from "../mounts/service.js";
import { workspaceNotice } from "../mounts/workspaces.js";
import type { DriveInfo } from "../shell/control.js";
import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import type { Service } from "../store/mounts.js";
import { VfsError } from "../vfs/errors.js";
import { JSON_OPTION, takeJson, writeJson } from "./common.js";
import { leaveDrive, requireControl, workspaceOf } from "./control.js";

const SERVICES: Record<string, Service> = { gdrive: "gdrive", onedrive: "onedrive" };

function service(name: string): Service {
  const found = SERVICES[name.toLowerCase()];
  if (!found) throw new UsageError(`unknown drive service '${name}'; use gdrive or onedrive`);
  return found;
}

/** `팀 프루퍼/프로젝트` -> 공유 드라이브와 폴더, `/프로젝트` -> 내 드라이브의 폴더. */
function rootOf(spec: string): RootRequest {
  const unified = spec.replaceAll("\\", "/");
  const parts = unified.split("/").filter((p) => p !== "");
  const drive = unified.startsWith("/") ? undefined : parts.shift();
  return { drive, folder: parts.length > 0 ? `/${parts.join("/")}` : undefined };
}

/** `gdrive:팀/폴더`. `\\gdrive\팀\폴더` 는 `net use` 의 꼴이다. `type` 이 있으면 서비스 이름은 생략할 수 있다. */
function source(value: string, type?: string): { service: Service; root: RootRequest } {
  const unc = /^(?:\\\\|\/\/)([^\\/]+)(.*)$/.exec(value);
  if (unc) return { service: service(unc[1]!), root: rootOf(unc[2]!.replace(/^[\\/]/, "")) };
  const found = /^([A-Za-z]+)(?::(.*))?$/s.exec(value);
  if (found && Object.hasOwn(SERVICES, found[1]!.toLowerCase())) {
    return { service: service(found[1]!), root: rootOf(found[2] ?? "") };
  }
  if (type === undefined) throw new UsageError(`unknown drive source '${value}'; write gdrive:<drive>/<folder> or onedrive:`);
  return { service: service(type), root: rootOf(value) };
}

/** `G:`, `g`, `/g`, `/mnt/g`, `team:` */
function target(value: string): string {
  return parseDrive(value.replace(/^[\\/](?:mnt[\\/])?/, "").replace(/[\\/]$/, ""));
}

const isDrive = (value: string) => /^([A-Za-z]:?|[^\\/:]{2,}:|\/(mnt\/)?[A-Za-z])[\\/]?$/.test(value) && !/^(gdrive|onedrive):$/i.test(value);

async function requestMount(call: Invocation, request: Omit<MountRequest, "workspace">): Promise<number> {
  const control = requireControl(call);
  const { loginUrl } = await control.mount({ ...request, workspace: workspaceOf(call) });
  if (takeJson(call).json) writeJson(call, { loginUrl });
  else call.stdout.write(`Sign in to connect the drive. It is mounted after you approve:\n${loginUrl}\n`);
  return 0;
}

async function unmount(call: Invocation, drive: string): Promise<string> {
  const control = requireControl(call);
  const key = target(drive);
  await control.unmount(key, workspaceOf(call));
  control.forget();
  leaveDrive(call, key);
  return key;
}

const drives = (call: Invocation) => requireControl(call).drives(workspaceOf(call));

const flags = (d: DriveInfo) =>
  [d.mode, d.hidePrivate ? "hide_private" : "show_private", ...(d.isDefault ? ["default"] : []), ...(d.account ? [`account=${d.account}`] : [])].join(",");

const shownName = (drive: string) => `${drive}:`;

// posix: mount, umount

async function mount(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const type = call.value("type");
  const options = call.values("options").flatMap((o) => o.split(",")).filter(Boolean);
  if (call.has("readonly")) options.push("ro");
  if (call.has("readwrite")) options.push("rw");

  let mode: "ro" | "rw" | undefined;
  let hidePrivate: boolean | undefined;
  let isDefault: boolean | undefined;
  let remount = false;
  for (const option of options) {
    if (option === "ro" || option === "rw") mode = option;
    else if (option === "hide_private") hidePrivate = true;
    else if (option === "show_private") hidePrivate = false;
    else if (option === "default") isDefault = true;
    else if (option === "nodefault") isDefault = false;
    else if (option === "remount") remount = true;
    else if (option !== "defaults") throw new UsageError(`unknown mount option '${option}'`);
  }

  if (remount) {
    const drive = args.at(-1);
    if (drive === undefined) throw new UsageError("mount: -o remount needs a drive");
    const control = requireControl(call);
    await control.configure(target(drive), { mode, hidePrivate, isDefault }, workspaceOf(call));
    control.forget();
    return 0;
  }

  if (args.length === 0) {
    if (options.length > 0) throw new UsageError("mount: a drive source is required");
    const list = (await drives(call)).filter((d) => type === undefined || d.service === type);
    if (json) writeJson(call, list);
    else if (list.length > 0) {
      const guided = await requireControl(call).contextWorkspaces(workspaceOf(call));
      for (const d of list) {
        call.stdout.write(`${d.service}:${d.root} on ${shownName(d.drive)} type ${d.service} (${flags(d)})\n`);
        if (guided.includes(d.drive)) call.stdout.write(`${workspaceNotice(d.drive)}\n`);
      }
    }
    return 0;
  }
  if (args.length > 2) throw new UsageError(`mount: extra operand '${args[2]}'`);
  let [from, to] = args as [string, string | undefined];
  // `mount -t gdrive G:` 처럼 원본 없이 문자만 주면 내 드라이브 전체다.
  if (to === undefined && type !== undefined && isDrive(from)) [from, to] = [`${type}:`, from];
  const parsed = source(from, type);
  if (type !== undefined && service(type) !== parsed.service) throw new UsageError(`mount: -t ${type} does not match '${from}'`);
  return requestMount(call, { ...parsed, drive: to === undefined ? undefined : target(to), mode, hidePrivate, isDefault });
}

async function umount(call: Invocation): Promise<number> {
  if (call.args.length === 0) throw new UsageError("missing operand");
  let status = 0;
  for (const arg of call.args) {
    try {
      await unmount(call, arg);
    } catch (error) {
      call.report(error, arg);
      status = 1;
    }
  }
  return status;
}

// posix: findmnt, df. 목록만 보인다. 인자를 주면 그 드라이브만 남긴다.

function onlyType(call: Invocation, list: DriveInfo[]): DriveInfo[] {
  const type = call.value("type");
  return type === undefined ? list : list.filter((d) => d.service === type);
}

/** 머리글을 포함한 표를 칸 너비에 맞춰 쓴다. */
function writeTable(call: Invocation, rows: string[][]): void {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((row) => row[i]!.length))) ?? [];
  for (const row of rows) call.stdout.write(`${row.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd()}\n`);
}

async function findmnt(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  if (args.length > 1) throw new UsageError(`findmnt: extra operand '${args[1]}'`);
  let list = onlyType(call, await drives(call));
  if (args[0] !== undefined) {
    const key = target(args[0]);
    list = list.filter((d) => d.drive === key);
    if (list.length === 0) throw new VfsError("ENOENT", args[0]);
  }
  if (json) writeJson(call, list);
  else if (list.length > 0) {
    const rows = list.map((d) => [shownName(d.drive), `${d.service}:${d.root}`, d.service, flags(d)]);
    writeTable(call, call.has("noheadings") ? rows : [["TARGET", "SOURCE", "FSTYPE", "OPTIONS"], ...rows]);
  }
  return 0;
}

/** 용량 칸은 `-` 다. 남은 용량(계정 할당량)은 `명령어-목록` 에서 1단계가 아니다. */
async function df(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const all = await drives(call);
  let status = 0;
  let list = all;
  if (args.length > 0) {
    list = [];
    for (const arg of args) {
      try {
        const path = call.resolve(arg);
        await call.fs.stat(path);
        // 가상 루트(`/`)는 모든 마운트를 담는다.
        list.push(...(path.drive === null ? all : all.filter((d) => d.drive === path.drive)));
      } catch (error) {
        call.report(error, arg);
        status = 1;
      }
    }
    if (list.length === 0) return status;
  }
  list = onlyType(call, list);
  if (json) writeJson(call, list);
  else {
    const typed = call.has("printtype");
    const row = (source: string, type: string, rest: string[]) => [source, ...(typed ? [type] : []), ...rest];
    writeTable(call, [
      row("Filesystem", "Type", ["Size", "Used", "Avail", "Use%", "Mounted on"]),
      ...list.map((d) => row(`${d.service}:${d.root}`, d.service, ["-", "-", "-", "-", shownName(d.drive)])),
    ]);
  }
  return status;
}

// cmd: net use, subst, mountvol. posix 와 PowerShell 에서도 같은 꼴로 받는다.

/** `/d`, `/ro` 같은 스위치와 나머지를 나눈다. `/g` 처럼 드라이브를 가리키는 경로는 인자다. */
function switches(args: readonly string[]) {
  const rest: string[] = [];
  const found = { delete: false, mode: undefined as "ro" | "rw" | undefined, hidePrivate: undefined as boolean | undefined, isDefault: undefined as boolean | undefined };
  for (const arg of args) {
    const name = arg.toLowerCase();
    if (name === "--json" || name === "/json") continue;
    if (name === "/delete" || name === "/d") found.delete = true;
    else if (name === "/ro" || name === "/readonly") found.mode = "ro";
    else if (name === "/rw") found.mode = "rw";
    else if (name === "/showprivate") found.hidePrivate = false;
    else if (name === "/default") found.isDefault = true;
    else if (/^\/(persistent:(yes|no)|y|yes)$/.test(name)) continue;
    else if (name.startsWith("/") && name.length > 2 && !name.startsWith("//") && !/^\/(mnt\/)?[a-z]\/?$/.test(name)) {
      throw new UsageError(`Invalid switch - "${arg.slice(1)}".`);
    } else rest.push(arg);
  }
  return { rest, ...found };
}

const wantsJson = (call: Invocation) => call.args.some((a) => /^(--|\/)json$/i.test(a));

async function net(call: Invocation): Promise<number> {
  const [verb, ...args] = call.args;
  if (verb?.toLowerCase() !== "use") throw new UsageError("only 'net use' is supported");
  const { rest, delete: remove, mode, hidePrivate, isDefault } = switches(args);
  const [first, second] = rest;
  if (rest.length > 2) throw new UsageError("The syntax of the command is incorrect.");

  if (remove) {
    if (first === undefined) throw new UsageError("The syntax of the command is incorrect.");
    const keys = first === "*" ? (await drives(call)).map((d) => d.drive) : [first];
    for (const key of keys) call.stdout.write(`${shownName(await unmount(call, key))} was deleted successfully.\n`);
    return 0;
  }

  if (first === undefined || (second === undefined && (first === "*" || isDrive(first)))) {
    let list = await drives(call);
    if (first !== undefined && first !== "*") {
      const key = target(first);
      list = list.filter((d) => d.drive === key);
      if (list.length === 0) throw new VfsError("ENOENT", `${key}:`);
    }
    if (wantsJson(call)) writeJson(call, list);
    else {
      const rows = list.map((d) => `OK           ${shownName(d.drive).padEnd(10)}\\\\${d.service}\\${d.root.replaceAll("/", "\\")}  (${flags(d)})\n`);
      call.stdout.write(`Status       Local     Remote\n${"-".repeat(60)}\n${rows.join("")}The command completed successfully.\n`);
    }
    return 0;
  }

  const [drive, from] = second === undefined ? [undefined, first] : [first === "*" ? undefined : first, second];
  return requestMount(call, {
    ...source(from),
    drive: drive === undefined ? undefined : target(drive),
    mode,
    hidePrivate,
    isDefault,
  });
}

async function subst(call: Invocation): Promise<number> {
  const { rest, delete: remove, mode, hidePrivate, isDefault } = switches(call.args);
  if (rest.length === 0 && !remove) {
    const list = await drives(call);
    if (wantsJson(call)) writeJson(call, list);
    else for (const d of list) call.stdout.write(`${d.drive}:\\: => ${d.service}:${d.root}\n`);
    return 0;
  }
  const [drive, from] = rest;
  if (drive === undefined || rest.length > 2 || (remove ? from !== undefined : from === undefined)) {
    throw new UsageError("Incorrect number of parameters - use subst [drive: [gdrive:path]] or subst drive: /d");
  }
  if (remove) {
    await unmount(call, drive);
    return 0;
  }
  return requestMount(call, { ...source(from!), drive: target(drive), mode, hidePrivate, isDefault });
}

/** 목록만 보인다. 볼륨 GUID 가 없어 원본 표기를 그 자리에 쓴다. 마운트를 바꾸는 꼴은 받지 않는다. */
async function mountvol(call: Invocation): Promise<number> {
  const { rest, delete: remove, mode, hidePrivate, isDefault } = switches(call.args);
  if (rest.length > 0 || remove || mode !== undefined || hidePrivate !== undefined || isDefault !== undefined) {
    throw new UsageError("mountvol only lists drives; use net use or subst to change them");
  }
  const list = await drives(call);
  if (wantsJson(call)) writeJson(call, list);
  else for (const d of list) call.stdout.write(`    ${d.service}:${d.root}\n        ${shownName(d.drive)}\\\n\n`);
  return 0;
}

// PowerShell: Get-PSDrive, New-PSDrive, Remove-PSDrive

async function getPsDrive(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const names = [...call.values("name"), ...args].map(target);
  const provider = call.value("provider")?.toLowerCase();
  const list = await drives(call);
  for (const name of names) {
    if (!list.some((d) => d.drive === name)) throw new VfsError("ENOENT", `${name}:`);
  }
  const wanted = list.filter((d) => (names.length === 0 || names.includes(d.drive)) && (!provider || d.service === provider));
  if (json) writeJson(call, wanted);
  else {
    for (const d of wanted) {
      call.stdout.writeObject({
        properties: {
          Name: d.drive,
          Provider: d.service,
          Mode: d.mode,
          Root: d.root,
          Account: d.account,
          HidePrivate: d.hidePrivate,
          Default: d.isDefault,
        },
        view: ["Name", "Provider", "Mode", "Root"],
      });
    }
  }
  return 0;
}

async function newPsDrive(call: Invocation): Promise<number> {
  const positional = [...takeJson(call).args];
  const name = call.value("name") ?? positional.shift();
  const provider = call.value("provider") ?? positional.shift();
  const root = call.value("root") ?? positional.shift();
  if (name === undefined || provider === undefined) throw new UsageError("New-PSDrive needs -Name, -PSProvider and -Root");
  if (positional.length > 0) throw new UsageError(`A positional parameter cannot be found that accepts argument '${positional[0]}'.`);
  // PowerShell 의 관례대로 `FileSystem` 을 적으면 서비스는 Root 에 쓴다.
  const type = provider.toLowerCase() === "filesystem" ? undefined : provider;
  if (type !== undefined) service(type);
  const parsed = source(root ?? `${type ?? ""}:`, type);
  if (type !== undefined && service(type) !== parsed.service) throw new UsageError(`-PSProvider ${type} does not match -Root '${root}'`);
  return requestMount(call, {
    ...parsed,
    drive: name === "*" ? undefined : target(name),
    mode: call.has("readonly") ? "ro" : undefined,
    hidePrivate: call.has("showprivate") ? false : undefined,
    isDefault: call.has("default") || undefined,
  });
}

async function removePsDrive(call: Invocation): Promise<number> {
  const names = [...call.values("name"), ...takeJson(call).args];
  if (names.length === 0) throw new UsageError("Missing an argument for parameter 'Name'.");
  let status = 0;
  for (const name of names) {
    try {
      if (call.has("whatif")) call.stdout.write(`What if: Performing the operation "Remove Drive" on target "${target(name)}".\n`);
      else await unmount(call, name);
    } catch (error) {
      call.report(error, name);
      status = 1;
    }
  }
  return status;
}

export function registerMount(registry: CommandRegistry): void {
  const flag = (key: string, ...posix: string[]) => ({ key, posix });
  registry.register({
    names: { posix: ["mount"] },
    options: [
      { key: "type", posix: ["-t", "--types"], value: true },
      { key: "options", posix: ["-o", "--options"], value: true },
      flag("readonly", "-r", "--read-only"),
      flag("readwrite", "-w", "--rw"),
      flag("list", "-l"),
      JSON_OPTION,
    ],
    run: mount,
  });
  registry.register({ names: { posix: ["umount"] }, run: umount });
  registry.register({
    names: { posix: ["findmnt"] },
    options: [
      { key: "type", posix: ["-t", "--types"], value: true },
      flag("noheadings", "-n", "--noheadings"),
      flag("list", "-l", "--list"),
      { key: "json", posix: ["-J", "--json"] },
    ],
    run: findmnt,
  });
  registry.register({
    names: { posix: ["df"] },
    options: [
      { key: "type", posix: ["-t", "--type"], value: true },
      flag("printtype", "-T", "--print-type"),
      // 용량을 보이지 않아 단위 옵션은 받기만 한다.
      flag("human", "-h", "--human-readable"),
      flag("si", "-H", "--si"),
      flag("kilo", "-k"),
      flag("portability", "-P", "--portability"),
      flag("all", "-a", "--all"),
      JSON_OPTION,
    ],
    run: df,
  });
  const everywhere = (name: string) => ({ posix: [name], cmd: [name], powershell: [name] });
  registry.register({ names: everywhere("net"), raw: true, noGlob: true, run: net });
  registry.register({ names: everywhere("subst"), raw: true, noGlob: true, run: subst });
  registry.register({ names: everywhere("mountvol"), raw: true, noGlob: true, run: mountvol });
  registry.register({
    names: { powershell: ["Get-PSDrive"] },
    options: [
      { key: "name", powershell: ["-Name", "-LiteralName"], value: true },
      { key: "provider", powershell: ["-PSProvider"], value: true },
      JSON_OPTION,
    ],
    noGlob: true,
    run: getPsDrive,
  });
  registry.register({
    names: { powershell: ["New-PSDrive"] },
    options: [
      { key: "name", powershell: ["-Name"], value: true },
      { key: "provider", powershell: ["-PSProvider"], value: true },
      { key: "root", powershell: ["-Root"], value: true },
      { key: "readonly", powershell: ["-ReadOnly"] },
      { key: "showprivate", powershell: ["-ShowPrivate"] },
      { key: "default", powershell: ["-Default"] },
      { key: "persist", powershell: ["-Persist"] },
      { key: "scope", powershell: ["-Scope"], value: true },
      { key: "description", powershell: ["-Description"], value: true },
      JSON_OPTION,
    ],
    noGlob: true,
    run: newPsDrive,
  });
  registry.register({
    names: { powershell: ["Remove-PSDrive"] },
    options: [
      { key: "name", powershell: ["-Name", "-LiteralName"], value: true },
      { key: "force", powershell: ["-Force"] },
      { key: "whatif", powershell: ["-WhatIf"] },
      JSON_OPTION,
    ],
    noGlob: true,
    run: removePsDrive,
  });
}
