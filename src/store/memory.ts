import { PreconditionFailed, type BlobStore, type Stored } from "./blob.js";

export class MemoryBlobStore implements BlobStore {
  readonly blobs = new Map<string, Stored>();
  private version = 0;

  async get(path: string): Promise<Stored | null> {
    const stored = this.blobs.get(path);
    return stored ? { ...stored } : null;
  }

  async put(path: string, text: string, ifMatch: string | null): Promise<void> {
    if ((this.blobs.get(path)?.etag ?? null) !== ifMatch) throw new PreconditionFailed(path);
    this.blobs.set(path, { text, etag: `"${++this.version}"` });
  }
}
