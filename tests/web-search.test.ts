import { describe, expect, it } from 'vitest';

import { DuckDuckGoWebSearch, parseDuckDuckGoHtml } from '../src/search/web-search.js';

const sampleHtml = `
<div class="result results_links">
  <a rel="nofollow" class="result__a" href="https://example.com/phonetics">How to pronounce &quot;procrastination&quot;</a>
  <a class="result__snippet" href="https://example.com/phonetics">The US phonetic transcription is /proʊˌkræstɪˈneɪʃən/.</a>
</div>
<div class="result results_links">
  <a rel="nofollow" class="result__a" href="//example.com/second">Second result</a>
  <a class="result__snippet" href="//example.com/second">Snippet two.</a>
</div>
`;

describe('DuckDuckGo web search', () => {
  it('parses titles, links and snippets from the HTML page', () => {
    const results = parseDuckDuckGoHtml(sampleHtml);

    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      title: 'How to pronounce "procrastination"',
      url: 'https://example.com/phonetics',
      snippet: 'The US phonetic transcription is /proʊˌkræstɪˈneɪʃən/.',
    });
    expect(results[1]?.url).toBe('https://example.com/second');
  });

  it('searches without an API key and returns empty on failure', async () => {
    const provider = new DuckDuckGoWebSearch({
      maxResults: 5,
      timeoutMs: 5000,
      fetchImpl: async (url) => {
        expect(url).toContain('html.duckduckgo.com/html/?q=');
        return new Response(sampleHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      },
    });

    expect(await provider.search('procrastination 音标')).toHaveLength(2);

    const failing = new DuckDuckGoWebSearch({
      maxResults: 5,
      timeoutMs: 5000,
      fetchImpl: async () => new Response('blocked', { status: 403 }),
    });
    expect(await failing.search('anything')).toEqual([]);
  });
});
