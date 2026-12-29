// Vercel Blob 비공개 스토어. Vercel 함수에서는 OIDC 와 BLOB_STORE_ID 로, 그 밖에서는
// BLOB_READ_WRITE_TOKEN 으로 붙는다(SDK 가 환경변수를 읽는다).

import { BlobPreconditionFailedError, get, put } from "@vercel/blob";
import { PreconditionFailed, type BlobStore, type Stored } from "./blob.js";

export interface BlobSdk {
  get: typeof get;
  put: typeof put;
}

export class VercelBlobStore implements BlobStore {
  constructor(private readonly sdk: BlobSdk = { get, put }) {}

  async get(path: string): Promise<Stored | null> {
    // 덮어쓴 블롭은 캐시 때문에 옛값이 보일 수 있어 항상 원본에서 읽는다.
    const found = await this.sdk.get(path, { access: "private", useCache: false });
    if (!found) return null;
    if (found.statusCode !== 200) throw new Error(`unexpected blob status ${found.statusCode}: ${path}`);
    // ifMatch 는 강한 ETag 만 받으므로 약한 표시(W/)를 뗀다.
    return { text: await new Response(found.stream).text(), etag: found.blob.etag.replace(/^W\//, "") };
  }

  async put(path: string, text: string, ifMatch: string | null): Promise<void> {
    try {
      await this.sdk.put(path, text, {
        access: "private",
        contentType: "application/json",
        addRandomSuffix: false,
        cacheControlMaxAge: 60,
        ...(ifMatch === null ? { allowOverwrite: false } : { allowOverwrite: true, ifMatch }),
      });
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError) throw new PreconditionFailed(path);
      // "이미 있다"와 "ifMatch 를 줬는데 블롭이 없다"는 전용 에러 타입이 없어서, 실제로 있는지 보고 판정한다.
      const exists = (await this.get(path)) !== null;
      if (exists === (ifMatch === null)) throw new PreconditionFailed(path);
      throw error;
    }
  }
}
