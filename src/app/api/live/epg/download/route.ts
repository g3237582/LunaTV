/* eslint-disable no-console */
import { NextRequest, NextResponse } from 'next/server';

import {
  decodeLiveDocument,
  fetchLiveBytes,
  LIVE_EPG_FETCH_TIMEOUT_MS,
} from '@/lib/live-http';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const epgUrl = searchParams.get('url');

    if (!epgUrl) {
      return NextResponse.json({ error: '缺少EPG URL参数' }, { status: 400 });
    }

    console.log('[EPG Download] Fetching:', epgUrl);

    const response = await fetchLiveBytes(
      epgUrl,
      'Mozilla/5.0',
      LIVE_EPG_FETCH_TIMEOUT_MS
    );

    if (!response.ok) {
      return NextResponse.json({ error: 'EPG文件下载失败' }, { status: 500 });
    }

    const isGzip =
      response.body.length >= 2 &&
      response.body[0] === 0x1f &&
      response.body[1] === 0x8b;
    if (isGzip) {
      console.log('[EPG Download] Decompressing gzip...');
      console.log(
        '[EPG Download] Compressed size:',
        response.body.length,
        'bytes'
      );
    }
    const decompressedText = await decodeLiveDocument(response.body);
    if (isGzip) {
      console.log(
        '[EPG Download] Decompressed size:',
        decompressedText.length,
        'bytes'
      );
    }

    return new NextResponse(decompressedText, {
      headers: {
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Disposition': 'attachment; filename="epg.xml"',
      },
    });
  } catch (error) {
    console.error('[EPG Download] Error:', error);
    return NextResponse.json({ error: '下载EPG文件失败' }, { status: 500 });
  }
}
