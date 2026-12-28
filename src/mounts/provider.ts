// 서비스 제공자. 마운트 흐름은 이 인터페이스만 알고, 서비스를 더할 때는 구현 하나를 끼운다.

import type { MountRoot, Service } from "../store/mounts.js";

/** 사용자가 mount 때 고른 루트. 둘 다 비우면 내 드라이브 전체다. */
export interface RootRequest {
  /** 공유 드라이브나 문서 라이브러리의 이름이나 id. */
  drive?: string;
  /** 그 저장 단위 안의 폴더 경로(`/a/b`). */
  folder?: string;
}

export interface Consent {
  /** 동의한 서비스 계정. */
  email: string;
  refreshToken: string;
}

export interface Tokens {
  accessToken: string;
  /** 초. */
  expiresIn: number;
  /** 갱신 때마다 새 갱신 토큰을 주는 서비스만 넣는다. */
  refreshToken?: string;
}

export interface ServiceProvider {
  readonly service: Service;
  /** 문자를 주지 않았을 때 빈 문자를 찾기 시작하는 곳. */
  readonly defaultDrive: string;
  /** 드라이브 권한을 받는 동의 화면 주소. */
  authorizeUrl(options: { state: string; redirectUri: string; loginHint?: string }): string;
  /** 동의 결과 코드를 갱신 토큰으로 바꾼다. */
  exchange(code: string, redirectUri: string): Promise<Consent>;
  /** 갱신 토큰이 만료됐거나 취소됐으면 undefined. */
  refresh(refreshToken: string): Promise<Tokens | undefined>;
  /** 고른 루트를 id 로 바꾼다. 내 드라이브도 그 계정의 폴더 id 를 남겨야 팀원이 같은 곳을 본다. */
  resolveRoot(accessToken: string, request: RootRequest): Promise<MountRoot>;
  /** 이 계정이 루트를 볼 수 있는가. */
  canAccess(accessToken: string, root: MountRoot): Promise<boolean>;
}

export type Providers = Partial<Record<Service, ServiceProvider>>;
