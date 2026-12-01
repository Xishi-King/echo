import { z } from 'zod';

export interface LifeImage {
  bytes: Buffer;
  mime: 'image/png' | 'image/jpeg';
  source: string;
}

const commonsResponse = z.object({
  query: z
    .object({
      pages: z.array(
        z.object({
          imageinfo: z
            .array(
              z.object({
                thumburl: z.string().optional(),
                url: z.string(),
                descriptionurl: z.string(),
                extmetadata: z.object({
                  LicenseShortName: z.object({ value: z.string() }).optional(),
                }),
              }),
            )
            .optional(),
        }),
      ),
    })
    .optional(),
});
const MAX_BYTES = 3 * 1024 * 1024;
const userAgent = 'EchoClassBot/1.0 (public-domain image lookup; uses MediaWiki API)';

/** Searches only Commons files declared public domain or CC0. The model cannot supply a download URL. */
export async function findLifeImage(
  query: string,
  fetchImpl = fetch,
): Promise<LifeImage | undefined> {
  if (!/^[\p{L}\p{N} ,'-]{2,100}$/u.test(query)) return;
  const search = new URL('https://commons.wikimedia.org/w/api.php');
  search.search = new URLSearchParams({
    action: 'query',
    generator: 'search',
    gsrsearch: query + ' filetype:bitmap',
    gsrnamespace: '6',
    gsrlimit: '10',
    prop: 'imageinfo',
    iiprop: 'url|extmetadata',
    iiurlwidth: '640',
    format: 'json',
    formatversion: '2',
  }).toString();
  const signal = AbortSignal.timeout(10_000);
  const response = await fetchImpl(search, {
    signal,
    redirect: 'error',
    headers: { 'user-agent': userAgent },
  });
  if (!response.ok) return;
  const { query: found } = commonsResponse.parse(await response.json());
  const files = found?.pages.flatMap((page) => page.imageinfo ?? []) ?? [];
  for (const file of files) {
    if (!/^(?:CC0|Public domain|PD mark)$/iu.test(file.extmetadata.LicenseShortName?.value ?? ''))
      continue;
    const source = new URL(file.descriptionurl);
    if (
      source.origin !== 'https://commons.wikimedia.org' ||
      !source.pathname.startsWith('/wiki/File:')
    )
      continue;
    const download = new URL(file.thumburl ?? file.url);
    if (
      !['https://upload.wikimedia.org', 'https://thumb.wikimedia.org'].includes(download.origin) ||
      !download.pathname.startsWith('/wikipedia/commons/') ||
      !/\.(?:jpe?g|png)$/iu.test(download.pathname)
    )
      continue;
    const asset = await fetchImpl(download, {
      signal,
      redirect: 'error',
      headers: { 'user-agent': userAgent },
    });
    if (!asset.ok || !asset.body) continue;
    const reader = asset.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_BYTES) {
          await reader.cancel();
          break;
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    if (size > MAX_BYTES) continue;
    const bytes = Buffer.concat(chunks);
    const mime = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      ? 'image/png'
      : bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
        ? 'image/jpeg'
        : undefined;
    if (mime) return { bytes, mime, source: source.href };
  }
}
