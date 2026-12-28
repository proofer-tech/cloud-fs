// Stateless sealed tokens. Every OAuth artifact this server hands out (client_id,
// Google state, authorization code, access token, refresh token) is an AES-256-GCM
// sealed JSON blob, so sign-in needs nothing stored server side. A separate key is derived per token type, so one kind of
// token can never be replayed as another.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

export type TokenType = 'client' | 'gstate' | 'code' | 'at' | 'rt' | 'session' | 'drive' | 'mstate' | 'mpending';

function rootSecret(): string {
  // No fallback to another secret: cloud-fs keys must stay independent.
  const s = process.env.TOKEN_SECRET;
  if (!s) throw new Error('TOKEN_SECRET must be set');
  return s;
}

const keyCache = new Map<string, Buffer>();
function keyFor(typ: TokenType): Buffer {
  const root = rootSecret();
  const cacheKey = `${typ}:${createHash('sha256').update(root).digest('hex')}`;
  let k = keyCache.get(cacheKey);
  if (!k) {
    k = Buffer.from(hkdfSync('sha256', root, 'proofer-cloud-fs/v1', `token:${typ}`, 32));
    keyCache.set(cacheKey, k);
  }
  return k;
}

export function seal(typ: TokenType, payload: Record<string, unknown>): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(typ), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, body, tag]).toString('base64url');
}

export function unseal<T = Record<string, unknown>>(typ: TokenType, token: string | undefined | null): T | null {
  if (!token || token.length < 40 || token.length > (typ === 'drive' ? 32768 : 8192)) return null;
  try {
    const raw = Buffer.from(token, 'base64url');
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(raw.length - 16);
    const body = raw.subarray(12, raw.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', keyFor(typ), iv);
    decipher.setAuthTag(tag);
    const out = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    return JSON.parse(out) as T;
  } catch {
    return null;
  }
}

export function pkceS256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export const nowSec = () => Math.floor(Date.now() / 1000);
