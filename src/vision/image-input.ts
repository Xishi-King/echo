import { open, type FileHandle } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { AppError } from '../utils/errors.js';

export interface ImageSource {
  file?: string;
  url?: string;
  question?: string;
}

function mimeFor(bytes: Buffer): string {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
    return 'image/webp';
  throw new AppError('VISION_ERROR', '图片内容不是受支持的PNG、JPEG、GIF或WebP');
}

export function allowedQqImageUrl(source: string): URL {
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw new AppError('VISION_ERROR', '图片下载地址无效');
  }
  const hosts = [
    'qpic.cn',
    'qlogo.cn',
    'gtimg.cn',
    'gtimg.com',
    'idqqimg.com',
    'qq.com',
    'qq.com.cn',
  ];
  const validHost = hosts.some(
    (host) => url.hostname === host || url.hostname.endsWith('.' + host),
  );
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port ||
    !validHost
  )
    throw new AppError('VISION_ERROR', '图片地址不是受支持的QQ图片来源');
  return url;
}

/** Download only QQ media, never arbitrary links or local network URLs. Upload validated bytes, not expiring rkey links. */
export async function imageDataUrl(
  image: ImageSource,
  maxBytes: number,
  timeoutMs: number,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<string> {
  let bytes: Buffer;
  const source =
    image.file && !/^https?:/iu.test(image.file) ? image.file : image.url || image.file;
  if (!source) throw new AppError('VISION_ERROR', '没有可读取的图片');
  if (source.startsWith('data:')) {
    const match = source.match(
      /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/iu,
    );
    if (!match || match[1]!.length > Math.ceil(maxBytes / 3) * 4)
      throw new AppError('VISION_ERROR', '内联图片无效或过大');
    bytes = Buffer.from(match[1]!, 'base64');
  } else if (/^https?:/iu.test(source)) {
    let url = allowedQqImageUrl(source);
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response | undefined;
    for (let redirects = 0; redirects <= 3; redirects++) {
      response = await fetchImpl(url.href, { signal, redirect: 'manual' });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || redirects === 3) throw new AppError('VISION_ERROR', '图片下载重定向无效');
      url = allowedQqImageUrl(new URL(location, url).href);
    }
    if (!response?.ok || !response.body) throw new AppError('VISION_ERROR', 'QQ图片下载失败');
    if (Number(response.headers.get('content-length') ?? 0) > maxBytes) {
      await response.body.cancel();
      throw new AppError('VISION_ERROR', '图片过大，无法识别');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        total += part.value.byteLength;
        if (total > maxBytes) throw new AppError('VISION_ERROR', '图片过大，无法识别');
        chunks.push(part.value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    bytes = Buffer.concat(chunks);
  } else {
    let handle: FileHandle | undefined;
    try {
      handle = await open(source.startsWith('file:') ? fileURLToPath(source) : source, 'r');
      const info = await handle.stat();
      if (!info.isFile() || info.size <= 0 || info.size > maxBytes)
        throw new AppError('VISION_ERROR', '图片文件为空或过大');
      const buffer = Buffer.alloc(Math.min(info.size + 1, maxBytes + 1));
      let total = 0;
      while (total < buffer.length) {
        const result = await handle.read(buffer, total, buffer.length - total, total);
        if (!result.bytesRead) break;
        total += result.bytesRead;
      }
      bytes = buffer.subarray(0, total);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && image.url && image.url !== source)
        return imageDataUrl({ url: image.url }, maxBytes, timeoutMs, fetchImpl);
      throw error;
    } finally {
      await handle?.close();
    }
  }
  if (!bytes.length || bytes.length > maxBytes)
    throw new AppError('VISION_ERROR', '图片为空或超过大小保护范围');
  return `data:${mimeFor(bytes)};base64,${bytes.toString('base64')}`;
}
