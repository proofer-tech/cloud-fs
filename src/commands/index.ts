// 1단계 명령을 한데 등록한다.

import { CommandRegistry } from "../shell/registry.js";
import { registerCfs } from "./cfs.js";
import { registerExist } from "./exist.js";
import { registerFilter } from "./filter.js";
import { registerFind } from "./find.js";
import { registerFolder } from "./folder.js";
import { registerHash } from "./hash.js";
import { registerList } from "./list.js";
import { registerLocation } from "./location.js";
import { registerMount } from "./mount.js";
import { registerObject } from "./object.js";
import { registerPermission } from "./permission.js";
import { registerRead } from "./read.js";
import { registerRemove } from "./remove.js";
import { registerSearch } from "./search.js";
import { registerTransfer } from "./transfer.js";
import { registerWrite } from "./write.js";

/** 위치, 탐색, 읽기 명령(`명령어-목록` 1, 2절). */
export function registerBrowseCommands(registry: CommandRegistry): void {
  registerLocation(registry);
  registerExist(registry);
  registerList(registry);
  registerFind(registry);
  registerRead(registry);
  registerSearch(registry);
  registerHash(registry);
}

/** 쓰기, 폴더, 복사, 이동, 삭제 명령(`명령어-목록` 4, 5, 6절). */
export function registerChangeCommands(registry: CommandRegistry): void {
  registerWrite(registry);
  registerFolder(registry);
  registerTransfer(registry);
  registerRemove(registry);
}

/** 텍스트 필터, 객체 필터, 제자리 수정 명령(`명령어-목록` 3, 4절). */
export function registerFilterCommands(registry: CommandRegistry): void {
  registerFilter(registry);
  registerObject(registry);
}

/** 마운트, 권한 보기, cfs 확장과 기본 연산(`명령어-목록` 8, 10, 12절). */
export function registerDriveCommands(registry: CommandRegistry): void {
  registerMount(registry);
  registerPermission(registry);
  registerCfs(registry);
}

export function createRegistry(): CommandRegistry {
  const registry = new CommandRegistry();
  registerBrowseCommands(registry);
  registerChangeCommands(registry);
  registerFilterCommands(registry);
  registerDriveCommands(registry);
  return registry;
}
