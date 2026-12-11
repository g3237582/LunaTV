import { getConfig } from '@/lib/config';
import { db } from '@/lib/db';
import {
  decodeLiveDocument,
  fetchLiveBytes,
  LIVE_EPG_FETCH_TIMEOUT_MS,
  LIVE_SOURCE_FETCH_TIMEOUT_MS,
  LiveFetchTimeoutError,
} from '@/lib/live-http';
import { parseLivePlaylist, parseTVBoxLiveGroups } from '@/lib/live-playlist';
import {
  fetchLiveSource,
  getLiveSource,
  LiveSource,
  syncTVBoxLiveSources,
} from '@/lib/tvbox-live.server';
import {
  buildLocalTVBoxLiveUrl,
  isTVBoxLiveProxyUrl,
  TVBOX_LIVE_SOURCE_PREFIX,
} from '@/lib/tvbox-live.shared';

const defaultUA = 'AptvPlayer/1.4.10';

export const DEFAULT_LIVE_REFRESH_INTERVAL_HOURS = 12;

let lastGlobalLiveRefreshTime = 0;

export function getLiveRefreshIntervalHours(
  refreshIntervalHours?: number
): number {
  const normalizedInterval = Number(refreshIntervalHours);

  if (!Number.isFinite(normalizedInterval) || normalizedInterval <= 0) {
    return DEFAULT_LIVE_REFRESH_INTERVAL_HOURS;
  }

  return Math.floor(normalizedInterval);
}

export function getLastGlobalLiveRefreshTime(): number {
  return lastGlobalLiveRefreshTime;
}

export function setLastGlobalLiveRefreshTime(timestamp: number): void {
  lastGlobalLiveRefreshTime = timestamp;
}

export interface LiveChannels {
  channelNumber: number;
  channels: {
    id: string;
    tvgId: string;
    name: string;
    logo: string;
    group: string;
    url: string;
  }[];
  epgUrl: string;
  epgs: {
    [key: string]: {
      start: string;
      end: string;
      title: string;
    }[];
  };
}

export type LiveRefreshOptions = {
  sourceTimeoutMs?: number;
  epgTimeoutMs?: number;
};

const cachedLiveChannels: { [key: string]: LiveChannels } = {};
const cachedLiveRevisions: { [key: string]: string } = {};
const liveRefreshInflight = new Map<string, Promise<number>>();

function liveSourceRevision(liveInfo: LiveSource): string {
  return JSON.stringify([
    liveInfo.url,
    liveInfo.ua,
    liveInfo.epg,
    liveInfo.tvbox,
  ]);
}

function liveRefreshInflightKey(liveInfo: LiveSource): string {
  return [
    liveInfo.key,
    liveInfo.url,
    liveInfo.ua || '',
    liveInfo.epg || '',
    JSON.stringify(liveInfo.tvbox || null),
  ].join('\0');
}

function destroyResponseBody(response: Response | undefined) {
  const body = (
    response as { body?: { destroy?: () => void; cancel?: () => Promise<void> } }
  )?.body;
  if (!body) return;
  if (typeof body.destroy === 'function') {
    body.destroy();
    return;
  }
  if (typeof body.cancel === 'function') {
    body.cancel().catch(() => undefined);
  }
}

function isAbortError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    'name' in error &&
    (error as { name?: string }).name === 'AbortError'
  );
}

export function deleteCachedLiveChannels(key: string) {
  delete cachedLiveChannels[key];
  delete cachedLiveRevisions[key];
}

export async function getCachedLiveChannels(
  key: string
): Promise<LiveChannels | null> {
  if (key.startsWith(TVBOX_LIVE_SOURCE_PREFIX)) {
    try {
      await syncTVBoxLiveSources();
    } catch {
      // 桥接暂时不可用时，仍返回这次进程里已经拉到的频道。
    }
  }

  let liveInfo: LiveSource | null = null;
  try {
    liveInfo = await getLiveSource(key);
  } catch {
    liveInfo = null;
  }
  if (!liveInfo) {
    return cachedLiveChannels[key] || null;
  }

  const revision = liveSourceRevision(liveInfo);
  if (!cachedLiveChannels[key] || cachedLiveRevisions[key] !== revision) {
    const channelNum = await refreshLiveChannels(liveInfo);
    if (channelNum === 0) {
      return null;
    }
    const config = await getConfig();
    const stored = config.LiveConfig?.find((live) => live.key === key);
    if (stored) {
      stored.channelNumber = channelNum;
      await db.saveAdminConfig(config);
    }
  }
  return cachedLiveChannels[key] || null;
}

export function refreshLiveChannels(
  liveInfo: LiveSource,
  options?: LiveRefreshOptions
): Promise<number> {
  const inflightKey = liveRefreshInflightKey(liveInfo);
  const existing = liveRefreshInflight.get(inflightKey);
  if (existing) {
    return existing;
  }

  const job = refreshLiveChannelsOnce(liveInfo, options).finally(() => {
    if (liveRefreshInflight.get(inflightKey) === job) {
      liveRefreshInflight.delete(inflightKey);
    }
  });
  liveRefreshInflight.set(inflightKey, job);
  return job;
}

async function refreshLiveChannelsOnce(
  liveInfo: LiveSource,
  options?: LiveRefreshOptions
): Promise<number> {
  if (cachedLiveChannels[liveInfo.key]) {
    delete cachedLiveChannels[liveInfo.key];
  }
  const ua = liveInfo.ua || defaultUA;
  const sourceTimeoutMs =
    options?.sourceTimeoutMs ?? LIVE_SOURCE_FETCH_TIMEOUT_MS;
  const epgTimeoutMs = options?.epgTimeoutMs ?? LIVE_EPG_FETCH_TIMEOUT_MS;
  const result = await loadLivePlaylist(liveInfo, ua, sourceTimeoutMs);
  if (liveInfo.tvbox) {
    for (const channel of result.channels) {
      if (isTVBoxLiveProxyUrl(channel.url)) {
        channel.url = buildLocalTVBoxLiveUrl(liveInfo.key, channel.url);
      }
      if (channel.logo && isTVBoxLiveProxyUrl(channel.logo)) {
        channel.logo = buildLocalTVBoxLiveUrl(liveInfo.key, channel.logo);
      }
    }
  }
  const epgUrl = liveInfo.epg || result.tvgUrl;
  const tvgIds = result.channels
    .map((channel) => channel.tvgId)
    .filter((tvgId) => tvgId);
  const epgs = await parseEpg(epgUrl, ua, tvgIds, epgTimeoutMs);
  cachedLiveChannels[liveInfo.key] = {
    channelNumber: result.channels.length,
    channels: result.channels,
    epgUrl: epgUrl,
    epgs: epgs,
  };
  cachedLiveRevisions[liveInfo.key] = liveSourceRevision(liveInfo);
  return result.channels.length;
}

async function loadLivePlaylist(
  liveInfo: LiveSource,
  ua: string,
  timeoutMs: number
) {
  if (liveInfo.tvbox?.channels && !liveInfo.url) {
    return parseTVBoxLiveGroups(
      liveInfo.key,
      liveInfo.tvbox.channels,
      liveInfo.tvbox.configUrl
    );
  }

  const baseUrl = liveInfo.tvbox?.configUrl || liveInfo.url;
  if (liveInfo.tvbox && liveInfo.url && isTVBoxLiveProxyUrl(liveInfo.url)) {
    return loadTVBoxProxyPlaylist(liveInfo, ua, timeoutMs, baseUrl);
  }

  const response = await fetchLiveBytes(liveInfo.url, ua, timeoutMs);
  if (!response.ok) {
    const mitigated = response.headers.get('cf-mitigated');
    throw new Error(
      `直播源请求失败: HTTP ${response.status}${
        mitigated ? ' (Cloudflare challenge)' : ''
      }, ua=${ua}`
    );
  }
  const data = await decodeLiveDocument(response.body);
  return parseLivePlaylist(liveInfo.key, data, response.url || baseUrl);
}

/**
 * TVBox 桥接列表不能走 fetchLiveBytes（鉴权在桥接里）。
 * 仍然给整次读取设截止时间，并在失败或超时时拆掉响应体，避免连接挂住。
 */
async function loadTVBoxProxyPlaylist(
  liveInfo: LiveSource,
  ua: string,
  timeoutMs: number,
  baseUrl: string
) {
  const controller = new AbortController();
  let timedOut = false;
  let response: Response | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    destroyResponseBody(response);
  }, timeoutMs);

  try {
    response = await fetchLiveSource(liveInfo, liveInfo.url, {
      signal: controller.signal,
    });
    if (!response.ok) {
      const mitigated = response.headers.get('cf-mitigated');
      destroyResponseBody(response);
      throw new Error(
        `直播源请求失败: HTTP ${response.status}${
          mitigated ? ' (Cloudflare challenge)' : ''
        }, ua=${ua}`
      );
    }
    const data = await response.text();
    return parseLivePlaylist(
      liveInfo.key,
      data,
      response.url || baseUrl || liveInfo.url
    );
  } catch (error) {
    destroyResponseBody(response);
    if (timedOut || isAbortError(error)) {
      throw new LiveFetchTimeoutError(liveInfo.url, timeoutMs);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function parseEpg(
  epgUrl: string,
  ua: string,
  tvgIds: string[],
  timeoutMs: number
): Promise<{
  [key: string]: {
    start: string;
    end: string;
    title: string;
  }[];
}> {
  if (!epgUrl) {
    return {};
  }

  const tvgs = new Set(tvgIds);

  try {
    const response = await fetchLiveBytes(epgUrl, ua, timeoutMs);
    if (!response.ok) {
      return {};
    }

    const text = await decodeLiveDocument(response.body);
    return parseEpgLines(text.split('\n'), tvgs);
  } catch {
    // 节目单失败时保留频道列表，连接已在 fetchLiveBytes 里释放
    return {};
  }
}

function parseEpgLines(
  lines: string[],
  tvgs: Set<string>
): {
  [key: string]: {
    start: string;
    end: string;
    title: string;
  }[];
} {
  const result: {
    [key: string]: { start: string; end: string; title: string }[];
  } = {};
  const channelIdMap: { [key: string]: string } = {};
  let currentChannelId = '';
  let currentTvgId = '';
  let currentProgram: { start: string; end: string; title: string } | null =
    null;
  let shouldSkipCurrentProgram = false;

  for (const line of lines) {
    const trimmedLine = line.trim();
    if (!trimmedLine) continue;

    if (trimmedLine.startsWith('<channel id=')) {
      const channelIdMatch = trimmedLine.match(/id="([^"]*)"/);
      currentChannelId = channelIdMatch ? channelIdMatch[1] : '';
    }
    if (trimmedLine.includes('<display-name') && currentChannelId) {
      const displayNameMatch = trimmedLine.match(
        /<display-name(?:\s+[^>]*)?>(.*?)<\/display-name>/
      );
      if (displayNameMatch) {
        channelIdMap[currentChannelId] = displayNameMatch[1];
        currentChannelId = '';
      }
    }
    if (trimmedLine.includes('<programme')) {
      const channelIdMatch = trimmedLine.match(/channel="([^"]*)"/);
      const channelId = channelIdMatch ? channelIdMatch[1] : '';
      currentTvgId = channelIdMap[channelId] || channelId;

      const startMatch = trimmedLine.match(/start="([^"]*)"/);
      const start = startMatch ? startMatch[1] : '';
      const endMatch = trimmedLine.match(/stop="([^"]*)"/);
      const end = endMatch ? endMatch[1] : '';

      if (currentTvgId && start && end) {
        currentProgram = { start, end, title: '' };
        shouldSkipCurrentProgram = !tvgs.has(currentTvgId);
      }
    }
    if (
      trimmedLine.includes('<title') &&
      currentProgram &&
      !shouldSkipCurrentProgram
    ) {
      const titleMatch = trimmedLine.match(
        /<title(?:\s+[^>]*)?>(.*?)<\/title>/
      );
      if (titleMatch && currentProgram) {
        currentProgram.title = titleMatch[1];
        if (!result[currentTvgId]) {
          result[currentTvgId] = [];
        }
        result[currentTvgId].push({ ...currentProgram });
        currentProgram = null;
      }
    }
  }

  return result;
}

export function resolveUrl(baseUrl: string, relativePath: string) {
  try {
    if (
      relativePath.startsWith('http://') ||
      relativePath.startsWith('https://')
    ) {
      return relativePath;
    }

    if (relativePath.startsWith('//')) {
      const baseUrlObj = new URL(baseUrl);
      return `${baseUrlObj.protocol}${relativePath}`;
    }

    const baseUrlObj = new URL(baseUrl);
    const resolvedUrl = new URL(relativePath, baseUrlObj);
    return resolvedUrl.href;
  } catch (error) {
    return fallbackUrlResolve(baseUrl, relativePath);
  }
}

function fallbackUrlResolve(baseUrl: string, relativePath: string) {
  let base = baseUrl;
  if (!base.endsWith('/')) {
    base = base.substring(0, base.lastIndexOf('/') + 1);
  }

  if (relativePath.startsWith('/')) {
    const urlObj = new URL(base);
    return `${urlObj.protocol}//${urlObj.host}${relativePath}`;
  } else if (relativePath.startsWith('../')) {
    const segments = base.split('/').filter((s) => s);
    const relativeSegments = relativePath.split('/').filter((s) => s);

    for (const segment of relativeSegments) {
      if (segment === '..') {
        segments.pop();
      } else if (segment !== '.') {
        segments.push(segment);
      }
    }

    const urlObj = new URL(base);
    return `${urlObj.protocol}//${urlObj.host}/${segments.join('/')}`;
  } else {
    const cleanRelative = relativePath.startsWith('./')
      ? relativePath.slice(2)
      : relativePath;
    return base + cleanRelative;
  }
}

export function getBaseUrl(m3u8Url: string) {
  try {
    const url = new URL(m3u8Url);
    if (url.pathname.endsWith('.m3u8')) {
      url.pathname = url.pathname.substring(
        0,
        url.pathname.lastIndexOf('/') + 1
      );
    } else if (!url.pathname.endsWith('/')) {
      url.pathname += '/';
    }
    return url.protocol + '//' + url.host + url.pathname;
  } catch (error) {
    return m3u8Url.endsWith('/') ? m3u8Url : m3u8Url + '/';
  }
}
