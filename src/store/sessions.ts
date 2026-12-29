// MCP 세션 상태(sessions/<sub>/<sid>.json)와 순서 큐. 서버리스라 메모리 큐가 공유되지 않으므로
// 같은 블롭에 순번표와 임대를 두고 ifMatch 로 바꾼다. 위치를 바꾸거나 쓰는 호출만 줄을 선다.

import type { CfsPath } from "../vfs/path.js";
import { readJson, segment, sleep, updateJson, type BlobStore } from "./blob.js";

export interface SessionState {
  /** 없으면 개인 워크스페이스. */
  workspace?: string;
  /** 없으면 가상 루트 `/`. */
  cwd?: CfsPath;
  dirStack: CfsPath[];
  /** cmd 의 드라이브별 현재 위치. */
  driveCwd?: Record<string, string[]>;
}

interface Queue {
  /** 다음에 나눠 줄 순번. */
  next: number;
  /** 지금 차례인 순번. next 와 같으면 비어 있다. */
  serving: number;
  /** 지금 차례의 임대가 끝나는 시각(ms). 지나면 다음 순번으로 넘긴다. */
  leaseUntil: number;
}

interface Session {
  state: SessionState;
  queue: Queue;
}

export interface SessionOptions {
  /** 임대 길이. 일하는 동안에는 이 시간의 1/3마다 늘린다. */
  leaseMs?: number;
  /** 차례를 기다리는 상한. */
  waitMs?: number;
  /** 차례를 다시 확인하는 가장 긴 간격. */
  pollMs?: number;
  now?: () => number;
}

export interface Exclusive<R> {
  result: R;
  /** 임대를 잃어 다음 순번으로 넘어갔으면 false 이고 state 는 저장되지 않는다. */
  committed: boolean;
}

export class SessionBusy extends Error {
  constructor() {
    super("another call in this session is still running");
    this.name = "SessionBusy";
  }
}

const fresh = (): Session => ({ state: { dirStack: [] }, queue: { next: 0, serving: 0, leaseUntil: 0 } });

export class SessionStore {
  private readonly leaseMs: number;
  private readonly waitMs: number;
  private readonly pollMs: number;
  private readonly now: () => number;

  constructor(
    private readonly blobs: BlobStore,
    options: SessionOptions = {},
  ) {
    this.leaseMs = options.leaseMs ?? 15_000;
    this.waitMs = options.waitMs ?? 60_000;
    this.pollMs = options.pollMs ?? 1_000;
    this.now = options.now ?? Date.now;
  }

  /** 위치를 바꾸지도 쓰지도 않는 호출은 줄을 서지 않고 읽는다. */
  async read(sub: string, sid: string): Promise<SessionState> {
    return ((await readJson<Session>(this.blobs, path(sub, sid))) ?? fresh()).state;
  }

  /**
   * 이 세션에서 마운트 원본마다 context-protocol 워크스페이스인지 판정한 결과.
   * 위치 상태와 따로 두어 줄을 서지 않고 더한다.
   */
  workspaceMarks(sub: string, sid: string) {
    const blob = `sessions/${segment(sub)}/${segment(sid)}.workspaces.json`;
    return {
      read: async () => (await readJson<Record<string, boolean>>(this.blobs, blob)) ?? {},
      add: (marks: Record<string, boolean>) =>
        updateJson<Record<string, boolean>, void>(this.blobs, blob, (current) => ({ value: { ...current, ...marks }, result: undefined })),
    };
  }

  /**
   * 차례를 기다려 work 를 하나만 돌린다. work 가 돌려준 state 를 저장하면서 차례를 넘긴다.
   * work 가 던지면 state 는 그대로 두고 차례만 넘긴다.
   */
  async exclusive<R>(
    sub: string,
    sid: string,
    work: (state: SessionState) => Promise<{ result: R; state?: SessionState }>,
  ): Promise<Exclusive<R>> {
    const blob = path(sub, sid);
    const { ticket, state } = await this.acquire(blob);

    let renewing: Promise<unknown> = Promise.resolve();
    const heartbeat = setInterval(() => {
      // 늘리기에 실패하면 임대가 끝날 수 있고, 그 결과는 release 의 committed 로 알 수 있다.
      renewing = this.renew(blob, ticket).catch((error) => console.error(error));
    }, this.leaseMs / 3);

    let outcome: { result: R; state?: SessionState };
    try {
      outcome = await work(state);
    } catch (error) {
      clearInterval(heartbeat);
      await renewing;
      await this.release(blob, ticket);
      throw error;
    }
    clearInterval(heartbeat);
    await renewing;
    return { result: outcome.result, committed: await this.release(blob, ticket, outcome.state) };
  }

  private async acquire(blob: string): Promise<{ ticket: number; state: SessionState }> {
    const deadline = this.now() + this.waitMs;
    let ticket: number | undefined;
    for (let wait = Math.min(50, this.pollMs); ; wait = Math.min(wait * 2, this.pollMs)) {
      const turn = await updateJson<Session, { ticket: number; state?: SessionState }>(this.blobs, blob, (current) => {
        const session = current ?? fresh();
        const queue = session.queue;
        const now = this.now();
        let changed = false;
        let mine = ticket;

        // 앞 차례의 임대가 끝나지 않고 시간이 지났으면 하나 넘긴다.
        if (queue.serving !== mine && queue.serving < queue.next && queue.leaseUntil <= now) {
          queue.serving++;
          queue.leaseUntil = now + this.leaseMs;
          changed = true;
        }
        // 처음이거나, 늦게 확인해 내 차례가 이미 지나갔으면 순번을 새로 받는다.
        if (mine === undefined || mine < queue.serving) {
          if (queue.serving === queue.next) queue.leaseUntil = now + this.leaseMs;
          mine = queue.next++;
          changed = true;
        }
        if (mine !== queue.serving) return { value: changed ? session : undefined, result: { ticket: mine } };

        queue.leaseUntil = now + this.leaseMs;
        return { value: session, result: { ticket: mine, state: session.state } };
      });
      ticket = turn.ticket;
      if (turn.state) return { ticket, state: turn.state };
      // 포기한 순번은 차례가 왔을 때 임대가 끝나지 않아 넘어간다.
      if (this.now() >= deadline) throw new SessionBusy();
      await sleep(wait);
    }
  }

  private renew(blob: string, ticket: number): Promise<void> {
    return updateJson<Session, void>(this.blobs, blob, (session) => {
      if (!session || session.queue.serving !== ticket) return { result: undefined };
      session.queue.leaseUntil = this.now() + this.leaseMs;
      return { value: session, result: undefined };
    });
  }

  private release(blob: string, ticket: number, state?: SessionState): Promise<boolean> {
    return updateJson<Session, boolean>(this.blobs, blob, (session) => {
      if (!session || session.queue.serving !== ticket) return { result: false };
      if (state) session.state = state;
      session.queue.serving++;
      session.queue.leaseUntil = session.queue.serving < session.queue.next ? this.now() + this.leaseMs : 0;
      return { value: session, result: true };
    });
  }
}

const path = (sub: string, sid: string) => `sessions/${segment(sub)}/${segment(sid)}.json`;
