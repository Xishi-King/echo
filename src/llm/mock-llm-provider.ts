import type { LlmInput, LlmOutput, LlmProvider } from './llm-provider.js';

export class MockLlmProvider implements LlmProvider {
  public callCount = 0;
  public readonly inputs: LlmInput[] = [];

  public constructor(
    private readonly fixedReply?: string,
    private readonly shouldFail = false,
  ) {}

  public async generateReply(input: LlmInput): Promise<LlmOutput> {
    this.callCount += 1;
    this.inputs.push(input);
    if (this.shouldFail) throw new Error('Mock LLM failure');

    if (this.fixedReply) {
      return { text: this.fixedReply, provider: 'mock', model: 'mock-llm' };
    }

    const primary = input.knowledgeChunks[0];
    const asksForExample = /造句|例句|举例|example|use .+ in (?:a )?sentence/i.test(
      input.studentQuestion,
    );
    const courseExample = primary?.content
      .match(/(?:^|\n)\s*Example:\s*[“"]?(.+?)[”"]?\s*(?:\n|$)/i)?.[1]
      ?.trim()
      .replace(/[”"]$/, '');

    if (primary && asksForExample && courseExample) {
      return {
        text: `可以，例如：\n${courseExample}\n这里的 “procrastinate on + 事情” 表示“拖延做某事”。`,
        provider: 'mock',
        model: 'mock-llm',
      };
    }

    const text = primary
      ? `根据 ${primary.metadata.level}「${primary.metadata.lesson}」${primary.metadata.section}：${primary.content}`
      : '这个问题需要助教进一步确认。';
    return { text, provider: 'mock', model: 'mock-llm' };
  }
}
