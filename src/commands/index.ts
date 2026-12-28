// 1단계 명령을 한데 등록한다.

import { CommandRegistry } from "../shell/registry.js";
import { registerExist } from "./exist.js";
import { registerFind } from "./find.js";
import { registerFolder } from "./folder.js";
import { registerHash } from "./hash.js";
import { registerList } from "./list.js";
import { registerLocation } from "./location.js";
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

export function createRegistry(): CommandRegistry {
  const registry = new CommandRegistry();
  registerBrowseCommands(registry);
  registerChangeCommands(registry);
  return registry;
}
