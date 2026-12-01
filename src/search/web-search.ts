export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchProvider {
  search(query: string): Promise<WebSearchResult[]>;
}

export interface TavilyWebSearchOptions {
  apiKey: string;
  maxResults: number;
  timeoutMs: number;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
}

interface TavilyResponse {
  results?: Array<{
    title?: string;
    url?: string;
    content?: string;
  }>;
  error?: string;
}

/**
 * Tavily 网页搜索：https://tavily.com
 * 免费额度适合教学场景；返回标题、链接和摘要，不返回整页正文。
 */
export class TavilyWebSearch implements WebSearchProvider {
  private readonly fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;

  public constructor(private readonly options: TavilyWebSearchOptions) {
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  }

  public async search(query: string): Promise<WebSearchResult[]> {
    const response = await this.fetchImpl('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        api_key: this.options.apiKey,
        query,
        max_results: this.options.maxResults,
        search_depth: 'basic',
      }),
      signal: AbortSignal.timeout(this.options.timeoutMs),
    });

    if (!response.ok) {
      throw new Error(`网页搜索返回 HTTP ${response.status}`);
    }
    const parsed = (await response.json()) as TavilyResponse;
    if (!Array.isArray(parsed.results)) {
      throw new Error(parsed.error ?? '网页搜索返回格式无效');
    }
    return parsed.results
      .map((result) => ({
        title: result.title?.trim() ?? '未命名结果',
        url: result.url?.trim() ?? '',
        snippet: (result.content ?? '').trim().slice(0, 500),
      }))
      .filter((result) => result.url && result.snippet);
  }
}

export class MockWebSearch implements WebSearchProvider {
  public readonly queries: string[] = [];

  public constructor(
    private readonly results: WebSearchResult[] = [
      {
        title: 'Forvo pronunciation',
        url: 'https://forvo.com',
        snippet: '标准美式音标示例与真人发音示范。',
      },
    ],
  ) {}

  public async search(query: string): Promise<WebSearchResult[]> {
    this.queries.push(query);
    return this.results;
  }
}

export interface DuckDuckGoWebSearchOptions {
  maxResults: number;
  timeoutMs: number;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<[^>]*>/gu, ' ')
    .replace(/&amp;/gu, '&')
    .replace(/&quot;/gu, '"')
    .replace(/&#x27;|&#39;/gu, "'")
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&nbsp;/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * 解析 DuckDuckGo 网页版搜索结果（无需 API Key）。
 * 只提取标题、链接和摘要；解析失败时返回空数组，不会抛错。
 */
export function parseDuckDuckGoHtml(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const titlePattern = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/giu;
  const snippetPattern = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/giu;
  const titles = [...html.matchAll(titlePattern)];
  const snippets = [...html.matchAll(snippetPattern)];

  for (let index = 0; index < titles.length; index += 1) {
    const title = stripHtmlTags(titles[index]?.[2] ?? '');
    let url = titles[index]?.[1] ?? '';
    if (url.startsWith('//')) url = `https:${url}`;
    const snippet = stripHtmlTags(snippets[index]?.[1] ?? '');
    if (title && url) {
      results.push({ title, url, snippet: snippet.slice(0, 500) });
    }
  }
  return results;
}

/**
 * DuckDuckGo 网页搜索（https://html.duckduckgo.com/html/，无需 Key）。
 * 免费、无额度限制，适合作为 Tavily 未配置时的兜底。
 */
export class DuckDuckGoWebSearch implements WebSearchProvider {
  private readonly fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;

  public constructor(private readonly options: DuckDuckGoWebSearchOptions) {
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  }

  public async search(query: string): Promise<WebSearchResult[]> {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const response = await this.fetchImpl(url, {
      headers: {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(this.options.timeoutMs),
    });
    if (!response.ok) return [];
    const html = await response.text();
    return parseDuckDuckGoHtml(html).slice(0, this.options.maxResults);
  }
}

const PRONUNCIATION_PATTERN =
  /(?:怎么读|怎么发音|如何读|如何发音|发音|音标|重音|读不准|发不好|不会读|读成|口音|语调|连读|弱读|省读|略读|音变)/iu;

/**
 * 发音/音变类问题自动补充搜索词，提高标准音标与语流说明的命中率。
 */
export function buildWebSearchQuery(text: string): string {
  const cleaned = text.trim().slice(0, 160);
  if (PRONUNCIATION_PATTERN.test(cleaned)) {
    return `${cleaned} 标准音标 发音 音变 连读 弱读 省读`;
  }
  return cleaned;
}
