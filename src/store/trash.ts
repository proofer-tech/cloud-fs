// cloud-fs 로 지운 항목의 기록. Graph 에는 휴지통 목록이 없어서 `cfs trash ls` 는 이 기록을 보여 준다.
// 드라이브마다 블롭 하나라서 같은 드라이브에 붙은 팀원은 같은 기록을 본다. 보이는 범위는 어댑터가 루트로 거른다.

import { readJson, updateJson, type BlobStore } from "./blob.js";

export interface TrashRecord {
  id: string;
  /** 지우기 전의 이름. */
  name: string;
  /** 지우기 전에 있던 폴더. */
  parentId: string;
  /** 드라이브 루트부터의 경로(`/a/b.txt`). */
  drivePath: string;
  trashedAt: string;
  folder?: boolean;
  /** 폴더를 통째로 지울 때 함께 지운 항목끼리 같다. */
  batch?: string;
}

/** 회사용 휴지통의 보관 기간. 개인 계정은 더 짧아서, 먼저 비워진 것은 복원할 때 ENOENT 가 된다. */
const RETENTION_MS = 93 * 24 * 60 * 60 * 1000;
const LIMIT = 5000;

const blobPath = (driveId: string) => `trash/onedrive/${Buffer.from(driveId).toString("base64url")}.json`;

const kept = (records: TrashRecord[]) => records.filter((r) => Date.parse(r.trashedAt) > Date.now() - RETENTION_MS);

export class TrashStore {
  constructor(private readonly blobs: BlobStore) {}

  async list(driveId: string): Promise<TrashRecord[]> {
    return kept((await readJson<TrashRecord[]>(this.blobs, blobPath(driveId))) ?? []);
  }

  async add(driveId: string, record: TrashRecord): Promise<void> {
    await this.update(driveId, (records) => [...records.filter((r) => r.id !== record.id), record].slice(-LIMIT));
  }

  async remove(driveId: string, id: string): Promise<void> {
    await this.update(driveId, (records) => records.filter((r) => r.id !== id));
  }

  private update(driveId: string, change: (records: TrashRecord[]) => TrashRecord[]): Promise<void> {
    return updateJson<TrashRecord[], void>(this.blobs, blobPath(driveId), (current) => ({
      value: change(kept(current ?? [])),
      result: undefined,
    }));
  }
}
