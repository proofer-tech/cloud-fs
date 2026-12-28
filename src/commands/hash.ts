// 해시: md5sum, sha1sum, sha256sum, cksum, certutil -hashfile, Get-FileHash.
// 서비스가 같은 알고리즘의 해시를 주면 내용을 받지 않는다.

import { createHash } from "node:crypto";

import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import { formatPath, type CfsPath } from "../vfs/path.js";
import {
  JSON_OPTION,
  missingOperand,
  operands,
  PATH_OPTIONS,
  pathArgs,
  pipedPaths,
  takeJson,
  textLines,
  writeJson,
} from "./common.js";

const hex = (algorithm: string, data: Uint8Array) => createHash(algorithm).update(data).digest("hex");

async function digest(call: Invocation, path: CfsPath, algorithm: string): Promise<string> {
  const stat = await call.fs.stat(path);
  if (stat.hash?.algorithm === algorithm) return stat.hash.value.toLowerCase();
  return hex(algorithm, await call.fs.read(path));
}

async function check(call: Invocation, algorithm: string, lists: string[]): Promise<number> {
  let bad = 0;
  let total = 0;
  const inputs = lists.length > 0 ? lists : ["-"];
  for (const list of inputs) {
    const data = list === "-" ? call.stdin.read() : await call.fs.read(call.resolve(list));
    for (const line of textLines(data)) {
      const parsed = /^([0-9a-fA-F]+) [ *](.+)$/.exec(line);
      if (!parsed) continue;
      total++;
      const [, expected, name] = parsed;
      let result = "FAILED";
      try {
        if ((await digest(call, call.resolve(name!), algorithm)) === expected!.toLowerCase()) result = "OK";
      } catch (error) {
        call.report(error, name);
        result = "FAILED open or read";
      }
      if (result !== "OK") bad++;
      call.stdout.write(`${name}: ${result}\n`);
    }
  }
  if (total === 0) throw new UsageError("no properly formatted checksum lines found");
  if (bad > 0) call.stderr.write(`${call.name}: WARNING: ${bad} computed checksum(s) did NOT match\n`);
  return bad > 0 ? 1 : 0;
}

async function sum(call: Invocation, algorithm: string): Promise<number> {
  const { json, args } = takeJson(call);
  const names = await operands(call, args);
  if (call.has("check")) return check(call, algorithm, names);
  const found: unknown[] = [];
  let status = 0;
  for (const name of names.length > 0 ? names : ["-"]) {
    try {
      const value = name === "-" ? hex(algorithm, call.stdin.read()) : await digest(call, call.resolve(name), algorithm);
      found.push({ path: name, algorithm, hash: value });
      if (!json) call.stdout.write(`${value}  ${name}\n`);
    } catch (error) {
      call.report(error, name);
      status = 1;
    }
  }
  if (json) writeJson(call, found);
  return status;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, i) => {
  let crc = i << 24;
  for (let bit = 0; bit < 8; bit++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  return crc >>> 0;
});

/** POSIX cksum: 내용 뒤에 길이를 붙여 CRC 를 낸다. */
function cksumValue(data: Uint8Array): number {
  let crc = 0;
  const step = (byte: number) => (crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]!) >>> 0);
  for (const byte of data) step(byte);
  for (let length = data.length; length > 0; length = Math.floor(length / 256)) step(length & 0xff);
  return ~crc >>> 0;
}

async function cksum(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const found: unknown[] = [];
  let status = 0;
  for (const name of args.length > 0 ? args : ["-"]) {
    try {
      const data = name === "-" ? call.stdin.read() : await call.fs.read(call.resolve(name));
      const crc = cksumValue(data);
      found.push({ path: name, crc, size: data.length });
      if (!json) call.stdout.write(`${crc} ${data.length}${args.length > 0 ? ` ${name}` : ""}\n`);
    } catch (error) {
      call.report(error, name);
      status = 1;
    }
  }
  if (json) writeJson(call, found);
  return status;
}

const ALGORITHMS = ["md5", "sha1", "sha256", "sha384", "sha512"];

function algorithmName(value: string): string {
  const name = value.toLowerCase();
  if (!ALGORITHMS.includes(name)) throw new UsageError(`unsupported hash algorithm: ${value}`);
  return name;
}

async function certutil(call: Invocation): Promise<number> {
  const [verb, file, algorithm = "SHA1", ...rest] = call.args;
  if (verb?.toLowerCase() !== "-hashfile" || file === undefined || rest.length > 0) {
    throw new UsageError("CertUtil: only -hashfile FILE [MD5|SHA1|SHA256|SHA384|SHA512] is supported");
  }
  const value = await digest(call, call.resolve(file), algorithmName(algorithm));
  call.stdout.write(`${algorithm.toUpperCase()} hash of ${file}:\n${value}\nCertUtil: -hashfile command completed successfully.\n`);
  return 0;
}

async function fileHash(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const names = pipedPaths(call) ?? (await pathArgs(call, args));
  if (names.length === 0) missingOperand();
  const algorithm = algorithmName(call.value("algorithm") ?? "SHA256");
  const found: Record<string, string>[] = [];
  let status = 0;
  for (const name of names) {
    try {
      const path = call.resolve(name);
      const value = await digest(call, path, algorithm);
      found.push({ Algorithm: algorithm.toUpperCase(), Hash: value.toUpperCase(), Path: formatPath(path, "powershell") });
    } catch (error) {
      call.report(error, name);
      status = 1;
    }
  }
  if (json) writeJson(call, found);
  else for (const properties of found) call.stdout.writeObject({ properties });
  return status;
}

export function registerHash(registry: CommandRegistry): void {
  for (const algorithm of ["md5", "sha1", "sha256"]) {
    registry.register({
      names: { posix: [`${algorithm}sum`] },
      options: [
        { key: "check", posix: ["-c", "--check"] },
        { key: "binary", posix: ["-b", "--binary"] },
        { key: "text", posix: ["-t", "--text"] },
        JSON_OPTION,
      ],
      run: (call) => sum(call, algorithm),
    });
  }
  registry.register({ names: { posix: ["cksum"] }, options: [JSON_OPTION], run: cksum });
  registry.register({ names: { cmd: ["certutil"] }, raw: true, run: certutil });
  registry.register({
    names: { powershell: ["Get-FileHash"] },
    options: [...PATH_OPTIONS, { key: "algorithm", powershell: ["-Algorithm"], value: true }, JSON_OPTION],
    run: fileHash,
  });
}
