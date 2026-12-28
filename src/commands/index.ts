// 1단계 명령을 한데 등록한다.

import { CommandRegistry } from "../shell/registry.js";
import { registerExist } from "./exist.js";
import { registerFind } from "./find.js";
import { registerHash } from "./hash.js";
import { registerList } from "./list.js";
import { registerLocation } from "./location.js";
import { registerRead } from "./read.js";
import { registerSearch } from "./search.js";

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

export function createRegistry(): CommandRegistry {
  const registry = new CommandRegistry();
  registerBrowseCommands(registry);
  return registry;
}
