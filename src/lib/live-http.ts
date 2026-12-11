import { Readable } from 'node:stream';

import { isCloudflareEnvironment } from '@/lib/bangumi.server';
import { safeFetch } from '@/lib/safe-http';

/**
 * 容器里用 node-fetch 拉 1–3 MB 的频道列表要几十秒到两分多钟，
 * 30 秒会把还能下完的列表截断。180 秒盖住已测到的最慢成功下载（约 134 秒），
 * 停滞的连接仍会在截止时间后关掉。
 */
export const LIVE_SOURCE_FETCH_TIMEOUT_MS = 180_000;

/**
 * 节目单保持 120 秒。线上报出的超时都是频道列表的 30 秒，
 * 没有节目单超过 120 秒的测量。
 * node-fetch 收到响应头后会清掉请求超时，所以这个截止时间必须覆盖读 body。
 */
export const LIVE_EPG_FETCH_TIMEOUT_MS = 120_000;

export class LiveFetchTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(url: string, timeoutMs: number) {
    super(`直播源请求超时 (${timeoutMs}ms): ${url}`);
    this.name = 'LiveFetchTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export interface LiveFetchBody {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  url: string;
  body: Buffer;
}

/**
 * 直播源（频道列表 / EPG / m3u8 / TS 分片）统一请求入口。
 *
 * 部分直播源部署在 Cloudflare WAF 之后，会按 TLS 指纹、User-Agent 和连接
 * 是否复用来综合判定：
 * - Node 原生 fetch（undici）即使带上 okhttp 等播放器 UA 也会被 challenge；
 * - node-fetch（底层 node:https）配合播放器 UA 可以正常通过；
 * - 建连后复用的 keep-alive 连接可能已被打上 challenge 标记，后续请求会持续 403，
 *   因此这里强制每次新建连接。
 * Cloudflare Workers 运行时没有 node:https，仍使用原生 fetch。
 *
 * 这里故意不加截止时间：m3u8 / TS 分片是播放长连接，超时会把正在播的流截断。
 * 频道列表和节目单走 fetchLiveBytes。
 */
export function fetchLive(
  url: string,
  ua: string,
  init?: RequestInit
): Promise<Response> {
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, key) => {
    headers[key] = value;
  });
  headers['User-Agent'] = ua;

  const requestInit: RequestInit = { ...init, headers };

  if (isCloudflareEnvironment()) {
    return fetch(url, requestInit);
  }

  return safeFetch(url, requestInit, undefined, { forceNonKeepAlive: true });
}

/**
 * 把响应体统一转成 Web ReadableStream。
 * node-fetch 返回的是 Node.js Readable，不能直接交给 Response 或 getReader()。
 */
export function toWebStream(body: unknown): ReadableStream<Uint8Array> | null {
  if (!body) {
    return null;
  }
  if (typeof (body as ReadableStream<Uint8Array>).getReader === 'function') {
    return body as ReadableStream<Uint8Array>;
  }
  return Readable.toWeb(body as Readable) as ReadableStream<Uint8Array>;
}

type NodeFetchBody = Readable & {
  destroyed?: boolean;
  readableEnded?: boolean;
};

function isAbortError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    'name' in error &&
    (error as { name?: string }).name === 'AbortError'
  );
}

function responseBody(
  response: Response | undefined
): NodeFetchBody | undefined {
  return (response as { body?: NodeFetchBody } | undefined)?.body;
}

/**
 * 结束或放弃响应体，让 TCP 连接关掉。
 * node-fetch 的 body 超时只 reject，不会销毁 socket；未读完的 body 会一直占着连接。
 */
function releaseResponse(response: Response | undefined) {
  const body = responseBody(response);
  if (!body || body.destroyed || body.readableEnded) {
    const cancel = (
      body as unknown as { cancel?: () => Promise<void> } | undefined
    )?.cancel;
    if (typeof cancel === 'function') {
      cancel().catch(() => undefined);
    }
    return;
  }

  if (typeof body.on === 'function') {
    body.on('error', () => undefined);
  }
  if (typeof body.destroy === 'function') {
    body.destroy();
    return;
  }

  const cancel = (body as unknown as { cancel?: () => Promise<void> }).cancel;
  if (typeof cancel === 'function') {
    cancel.call(body).catch(() => undefined);
  }
}

async function readBody(
  response: Response,
  signal: AbortSignal
): Promise<Buffer> {
  const onAbort = () => {
    releaseResponse(response);
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    const withBuffer = response as Response & {
      buffer?: () => Promise<Buffer>;
    };
    if (typeof withBuffer.buffer === 'function') {
      return Buffer.from(await withBuffer.buffer());
    }
    return Buffer.from(await response.arrayBuffer());
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * 拉取直播源列表或节目单，读完（或失败、超时）后释放连接。
 * 播放代理不要用这个函数。
 */
export async function fetchLiveBytes(
  url: string,
  ua: string,
  timeoutMs: number
): Promise<LiveFetchBody> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('直播请求必须设置有限超时');
  }

  const controller = new AbortController();
  let timedOut = false;
  let response: Response | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    response = await fetchLive(url, ua, { signal: controller.signal });
    if (!response.ok) {
      releaseResponse(response);
      controller.abort();
      return {
        ok: false,
        status: response.status,
        headers: response.headers,
        url: response.url || url,
        body: Buffer.alloc(0),
      };
    }

    const body = await readBody(response, controller.signal);
    return {
      ok: true,
      status: response.status,
      headers: response.headers,
      url: response.url || url,
      body,
    };
  } catch (error) {
    releaseResponse(response);
    if (timedOut || isAbortError(error)) {
      throw new LiveFetchTimeoutError(url, timeoutMs);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** gzip 魔数才解压。node-fetch 已按 content-encoding 解压过的正文直接当文本。 */
export async function decodeLiveDocument(body: Buffer): Promise<string> {
  if (body.length >= 2 && body[0] === 0x1f && body[1] === 0x8b) {
    const zlib = await import('zlib');
    return zlib.gunzipSync(body).toString('utf-8');
  }
  return body.toString('utf-8');
}
