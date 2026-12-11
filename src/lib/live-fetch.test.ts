/**
 * @jest-environment node
 *
 * 直播源列表和节目单的出站请求必须有超时，并且在成功、失败、超时后都关掉连接。
 * 播放代理用的 fetchLive 不在这里加截止时间，长连接分片不能被截断。
 */
import http from 'http';
import { Socket } from 'net';
import { NextRequest } from 'next/server';
import zlib from 'zlib';

import { getCachedLiveChannels, refreshLiveChannels } from '@/lib/live';
import {
  fetchLive,
  LIVE_EPG_FETCH_TIMEOUT_MS,
  LIVE_SOURCE_FETCH_TIMEOUT_MS,
} from '@/lib/live-http';

import { GET as downloadEpg } from '@/app/api/live/epg/download/route';

const SHORT_TIMEOUT_MS = 300;

const M3U = [
  '#EXTM3U',
  '#EXTINF:-1 tvg-id="CCTV1" tvg-name="CCTV1" group-title="央视",CCTV1',
  'http://example.com/cctv1.m3u8',
].join('\n');

const EPG_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<tv>',
  '<channel id="1"><display-name>CCTV1</display-name></channel>',
  '<programme channel="1" start="20261211000000 +0800" stop="20261211010000 +0800"><title lang="zh">新闻</title></programme>',
  '<programme channel="OTHER" start="20261211000000 +0800" stop="20261211010000 +0800"><title>忽略</title></programme>',
  '</tv>',
].join('\n');

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('连接在超时时间内没有关闭');
    }
    await delay(20);
  }
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
    });
  });
}

describe('live source and EPG fetches', () => {
  const servers: http.Server[] = [];
  const sockets: Socket[] = [];

  function trackSockets(server: http.Server) {
    const open = new Set<Socket>();
    server.on('connection', (socket) => {
      sockets.push(socket);
      open.add(socket);
      socket.on('close', () => open.delete(socket));
    });
    return open;
  }

  afterEach(async () => {
    for (const socket of sockets.splice(0)) {
      socket.destroy();
    }
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          })
      )
    );
  });

  it('aborts a live source that never responds and closes the socket', async () => {
    const server = http.createServer((_req, res) => {
      // 故意不写响应，用来模拟上游一直挂起。
      void res;
    });
    servers.push(server);
    const open = trackSockets(server);
    const port = await listen(server);

    await expect(
      refreshLiveChannels(
        {
          key: 'hung-source',
          name: 'hung',
          url: `http://127.0.0.1:${port}/live.txt`,
          from: 'custom',
        },
        { sourceTimeoutMs: SHORT_TIMEOUT_MS, epgTimeoutMs: SHORT_TIMEOUT_MS }
      )
    ).rejects.toThrow(/超时/);

    await waitUntil(() => open.size === 0);
    expect(open.size).toBe(0);
  }, 2000);

  it('closes a stalled EPG body instead of leaving the connection open', async () => {
    const playlist = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/mpegurl' });
      res.end(M3U);
    });
    const epg = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.write(EPG_XML.slice(0, 40));
    });
    servers.push(playlist, epg);
    const playlistOpen = trackSockets(playlist);
    const epgOpen = trackSockets(epg);
    const playlistPort = await listen(playlist);
    const epgPort = await listen(epg);

    const count = await refreshLiveChannels(
      {
        key: 'stalled-epg',
        name: 'stalled',
        url: `http://127.0.0.1:${playlistPort}/live.m3u`,
        epg: `http://127.0.0.1:${epgPort}/epg.xml`,
        from: 'custom',
      },
      { sourceTimeoutMs: SHORT_TIMEOUT_MS, epgTimeoutMs: SHORT_TIMEOUT_MS }
    );

    expect(count).toBe(1);
    await waitUntil(() => playlistOpen.size === 0 && epgOpen.size === 0);
    expect(playlistOpen.size).toBe(0);
    expect(epgOpen.size).toBe(0);
  }, 2000);

  it('does not accumulate sockets when the same stalled EPG is refreshed again', async () => {
    let playlistHits = 0;
    const playlist = http.createServer((_req, res) => {
      playlistHits += 1;
      res.writeHead(200, { 'Content-Type': 'audio/mpegurl' });
      res.end(M3U);
    });
    const epg = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.write('<tv>');
    });
    servers.push(playlist, epg);
    const epgOpen = trackSockets(epg);
    const playlistPort = await listen(playlist);
    const epgPort = await listen(epg);
    const liveInfo = {
      key: 'repeat-epg',
      name: 'repeat',
      url: `http://127.0.0.1:${playlistPort}/live.m3u`,
      epg: `http://127.0.0.1:${epgPort}/epg.xml`,
      from: 'custom' as const,
    };
    const options = {
      sourceTimeoutMs: SHORT_TIMEOUT_MS,
      epgTimeoutMs: SHORT_TIMEOUT_MS,
    };

    await refreshLiveChannels(liveInfo, options);
    await refreshLiveChannels(liveInfo, options);
    await refreshLiveChannels(liveInfo, options);

    expect(playlistHits).toBe(3);
    await waitUntil(() => epgOpen.size === 0);
    expect(epgOpen.size).toBe(0);
  }, 3000);

  it('shares one in-flight fetch when the same source is refreshed concurrently', async () => {
    let playlistHits = 0;
    const playlist = http.createServer((_req, res) => {
      playlistHits += 1;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'audio/mpegurl' });
        res.end(M3U);
      }, 80);
    });
    servers.push(playlist);
    const open = trackSockets(playlist);
    const port = await listen(playlist);
    const liveInfo = {
      key: 'concurrent-source',
      name: 'concurrent',
      url: `http://127.0.0.1:${port}/live.m3u`,
      from: 'custom' as const,
    };

    const [first, second] = await Promise.all([
      refreshLiveChannels(liveInfo, {
        sourceTimeoutMs: 2000,
        epgTimeoutMs: 2000,
      }),
      refreshLiveChannels(liveInfo, {
        sourceTimeoutMs: 2000,
        epgTimeoutMs: 2000,
      }),
    ]);

    expect(first).toBe(1);
    expect(second).toBe(1);
    expect(playlistHits).toBe(1);
    await waitUntil(() => open.size === 0);
    expect(open.size).toBe(0);
  });

  it('still parses a playlist and plain EPG, then closes both connections', async () => {
    const playlist = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/mpegurl' });
      res.end(M3U);
    });
    const epg = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(EPG_XML);
    });
    servers.push(playlist, epg);
    const playlistOpen = trackSockets(playlist);
    const epgOpen = trackSockets(epg);
    const playlistPort = await listen(playlist);
    const epgPort = await listen(epg);

    const count = await refreshLiveChannels({
      key: 'plain-epg',
      name: 'plain',
      url: `http://127.0.0.1:${playlistPort}/live.m3u`,
      epg: `http://127.0.0.1:${epgPort}/epg.xml`,
      from: 'custom',
    });
    const cached = await getCachedLiveChannels('plain-epg');

    expect(count).toBe(1);
    expect(cached?.channels[0]?.name).toBe('CCTV1');
    expect(cached?.epgs.CCTV1?.[0]?.title).toBe('新闻');
    expect(cached?.epgs.OTHER).toBeUndefined();
    await waitUntil(() => playlistOpen.size === 0 && epgOpen.size === 0);
  });

  it('parses a gzip EPG payload and closes the connection', async () => {
    const playlist = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/mpegurl' });
      res.end(M3U);
    });
    const gzipBody = zlib.gzipSync(Buffer.from(EPG_XML));
    const epg = http.createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Length': String(gzipBody.length),
      });
      res.end(gzipBody);
    });
    servers.push(playlist, epg);
    const epgOpen = trackSockets(epg);
    const playlistPort = await listen(playlist);
    const epgPort = await listen(epg);

    await refreshLiveChannels({
      key: 'gzip-epg',
      name: 'gzip',
      url: `http://127.0.0.1:${playlistPort}/live.m3u`,
      epg: `http://127.0.0.1:${epgPort}/epg.xml.gz`,
      from: 'custom',
    });
    const cached = await getCachedLiveChannels('gzip-epg');

    expect(cached?.epgs.CCTV1?.[0]?.title).toBe('新闻');
    await waitUntil(() => epgOpen.size === 0);
    expect(epgOpen.size).toBe(0);
  });

  it('parses EPG that node-fetch already decompressed from content-encoding', async () => {
    const playlist = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/mpegurl' });
      res.end(M3U);
    });
    const gzipBody = zlib.gzipSync(Buffer.from(EPG_XML));
    const epg = http.createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/xml',
        'Content-Encoding': 'gzip',
      });
      res.end(gzipBody);
    });
    servers.push(playlist, epg);
    const epgOpen = trackSockets(epg);
    const playlistPort = await listen(playlist);
    const epgPort = await listen(epg);

    await refreshLiveChannels({
      key: 'decoded-gzip-epg',
      name: 'decoded-gzip',
      url: `http://127.0.0.1:${playlistPort}/live.m3u`,
      epg: `http://127.0.0.1:${epgPort}/epg.xml.gz`,
      from: 'custom',
    });
    const cached = await getCachedLiveChannels('decoded-gzip-epg');

    expect(cached?.epgs.CCTV1?.[0]?.title).toBe('新闻');
    await waitUntil(() => epgOpen.size === 0);
  });

  it('releases the socket when a live source returns an unfinished error response', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.write('upstream failed');
    });
    servers.push(server);
    const open = trackSockets(server);
    const port = await listen(server);

    await expect(
      refreshLiveChannels(
        {
          key: 'error-source',
          name: 'error',
          url: `http://127.0.0.1:${port}/live.txt`,
          from: 'custom',
        },
        { sourceTimeoutMs: SHORT_TIMEOUT_MS, epgTimeoutMs: SHORT_TIMEOUT_MS }
      )
    ).rejects.toThrow(/HTTP 500/);

    await waitUntil(() => open.size === 0);
    expect(open.size).toBe(0);
  }, 2000);

  it('uses a 180s playlist deadline and a 120s EPG deadline', () => {
    expect(LIVE_SOURCE_FETCH_TIMEOUT_MS).toBe(180_000);
    expect(LIVE_EPG_FETCH_TIMEOUT_MS).toBe(120_000);
  });

  it('downloads a finished EPG through the download route and closes the socket', async () => {
    const epg = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(EPG_XML);
    });
    servers.push(epg);
    const open = trackSockets(epg);
    const port = await listen(epg);
    const url = `http://127.0.0.1:${port}/epg.xml`;

    const response = await downloadEpg(
      new NextRequest(
        `http://localhost/api/live/epg/download?url=${encodeURIComponent(url)}`
      )
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<title lang="zh">新闻</title>');
    await waitUntil(() => open.size === 0);
    expect(open.size).toBe(0);
  });

  it('does not impose a short deadline on playback fetchLive', async () => {
    const server = http.createServer((_req, res) => {
      // 故意不写响应，用来模拟上游一直挂起。
      void res;
    });
    servers.push(server);
    const open = trackSockets(server);
    const port = await listen(server);
    const controller = new AbortController();
    const pending = fetchLive(
      `http://127.0.0.1:${port}/segment.ts`,
      'AptvPlayer/1.4.10',
      { signal: controller.signal }
    );
    pending.catch(() => undefined);

    await delay(200);

    expect(open.size).toBe(1);
    controller.abort();
    await waitUntil(() => open.size === 0);
  });
});
