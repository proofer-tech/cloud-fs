// 마운트와 cfs 명령이 함께 쓰는 것.

import type { Control } from "../shell/control.js";
import type { Invocation } from "../shell/registry.js";
import { VfsError } from "../vfs/errors.js";
import { PERSONAL_WORKSPACE } from "../store/teams.js";
import { VIRTUAL_ROOT } from "../vfs/path.js";

export function requireControl(call: Invocation): Control {
  if (!call.control) throw new VfsError("ENOTSUP", "/", { detail: "mounts and teams cannot be managed here" });
  return call.control;
}

export const workspaceOf = (call: Invocation) => call.state.workspace ?? PERSONAL_WORKSPACE;

/** 지운 드라이브에 서 있었으면 가상 루트로 나간다. */
export function leaveDrive(call: Invocation, drive: string): void {
  call.state.driveCwd.delete(drive);
  if (call.state.cwd.drive === drive && (call.state.cwd.workspace ?? workspaceOf(call)) === workspaceOf(call)) {
    call.state.cwd = VIRTUAL_ROOT;
  }
}
