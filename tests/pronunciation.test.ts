import { describe, expect, it } from 'vitest';

import {
  extractEnglishWord,
  FreeDictionaryPronunciation,
  isPronunciationQuestion,
  MockPronunciation,
} from '../src/search/pronunciation.js';

describe('pronunciation helpers', () => {
  it('extracts the most likely English word from a Chinese question', () => {
    expect(extractEnglishWord('procrastination怎么读？')).toBe('procrastination');
    expect(extractEnglishWord('怎么读这句话')).toBeUndefined();
    expect(['What', 'does', 'this', 'word', 'mean']).toContain(
      extractEnglishWord('What does this word mean?'),
    );
  });

  it('detects pronunciation questions and ignores casual chat', () => {
    expect(isPronunciationQuestion('procrastination怎么读？')).toBe(true);
    expect(isPronunciationQuestion('这个词的音标是什么')).toBe(true);
    expect(isPronunciationQuestion('连读和弱读怎么练')).toBe(true);
    expect(isPronunciationQuestion('今天天气怎么样')).toBe(false);
  });
});

describe('MockPronunciation', () => {
  it('returns a canned result and records lookups', async () => {
    const provider = new MockPronunciation({
      word: 'procrastination',
      phonetic: '/proʊˌkræstɪˈneɪʃən/',
    });
    const result = await provider.lookup('procrastination');
    expect(result?.phonetic).toBe('/proʊˌkræstɪˈneɪʃən/');
    expect(provider.lookups).toEqual(['procrastination']);
  });
});

describe('FreeDictionaryPronunciation', () => {
  it('requests the dictionary API and maps US phonetics', async () => {
    const requestedUrls: string[] = [];
    const provider = new FreeDictionaryPronunciation(async (url) => {
      requestedUrls.push(url);
      return new Response(
        JSON.stringify([
          {
            word: 'procrastination',
            phonetic: '/proʊˌkræstɪˈneɪʃən/',
            phonetics: [
              {
                text: '/proʊˌkræstɪˈneɪʃən/',
                audio:
                  'https://api.dictionaryapi.dev/media/pronunciations/en/procrastination-us.mp3',
              },
            ],
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const result = await provider.lookup('Procrastination');
    expect(requestedUrls[0]).toContain(
      'https://api.dictionaryapi.dev/api/v2/entries/en/procrastination',
    );
    expect(result?.word).toBe('procrastination');
    expect(result?.phonetic).toBe('/proʊˌkræstɪˈneɪʃən/');
    expect(result?.usAudioUrl).toContain('procrastination-us.mp3');
  });

  it('returns undefined when the word is not found', async () => {
    const provider = new FreeDictionaryPronunciation(async () => {
      return new Response(JSON.stringify({ title: 'No Definitions Found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    });
    expect(await provider.lookup('zzznotaword')).toBeUndefined();
  });
});
