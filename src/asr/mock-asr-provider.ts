import type { AsrInput, AsrOutput, AsrProvider } from './asr-provider.js';

export class MockAsrProvider implements AsrProvider {
  public callCount = 0;

  public constructor(
    private readonly defaultText: string,
    private readonly shouldFail = false,
  ) {}

  public async transcribe(input: AsrInput): Promise<AsrOutput> {
    this.callCount += 1;
    if (this.shouldFail) throw new Error('Mock ASR failure');
    return {
      text: input.mockText?.trim() || this.defaultText,
      provider: 'mock',
      confidence: 1,
      audioDurationMs: 1000,
    };
  }
}
