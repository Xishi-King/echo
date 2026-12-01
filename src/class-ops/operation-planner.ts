import { z } from 'zod';
import type { LlmProvider } from '../llm/llm-provider.js';
import {
  operationPlanSchema,
  type ConfirmedOperations,
  type OperationRecord,
} from './confirmed-operations.js';

export const operationInterpretationSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('inspect'), groupId: z.string() }).strict(),
  z.object({ mode: z.literal('plan'), plan: operationPlanSchema }).strict(),
]);
export const operationInstructions = `你是Echo的业务理解器。只能使用真实上下文，不猜学生或班级。
只查询名单/在读状态时使用只读查询能力，不创建修改。停用/排除/不统计表示set_active=false，绝非删除。APP标准对应minutes/recordings/validRate。
一句话多个操作按顺序保留。修改先准备预览，不能假称已写入。改名单再出图时先set_active再report；report默认status=all，格式按用户要求text/image。
operation_plan本身没有发送动作；需要发消息时使用现有独立发送预览，不能把修改确认当成发送同意。跟进只更新用户明确改变的参数；“这两人”沿用最近明确的两名学生。
达标线修改不额外添加用户未要求的报表。仅修改名单时不添加报表。`;

/** Framework-independent NL adapter. It reuses the existing provider and coordinator. */
export class OperationPlanner {
  private readonly history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  private turn = 0;
  public readonly trajectory: string[] = [];
  public constructor(
    private readonly provider: LlmProvider,
    private readonly operations: ConfirmedOperations,
    private readonly actor: string,
    private readonly requestId: string,
    private readonly context: { today: string; yesterday: string; homeGroup: string },
  ) {}
  public async submit(text: string): Promise<OperationRecord | undefined> {
    this.history.push({ role: 'user', content: text });
    this.turn++;
    const result = await this.provider.generateReply({
      studentQuestion: text,
      sourceType: 'private_text',
      knowledgeChunks: [],
      hasHighRelevance: true,
      conversationHistory: [],
      jsonOutput: true,
      systemPromptOverride:
        operationInstructions +
        '\n只输出符合以下schema的JSON：' +
        JSON.stringify(z.toJSONSchema(operationInterpretationSchema)),
      userPromptOverride: JSON.stringify({
        ...this.context,
        classes: this.operations.context(this.actor),
        messages: this.history,
      }),
    });
    const parsed = operationInterpretationSchema.parse(
      JSON.parse(result.text.trim().replace(/^```(?:json)?\s*|\s*```$/gu, '')),
    );
    if (parsed.mode === 'inspect') {
      this.trajectory.push('inspect_class');
      const classes = this.operations.context(this.actor) as Array<{ groupId: string }>;
      const found = classes.find((g) => g.groupId === parsed.groupId);
      if (!found) throw Error('班级不存在');
      this.history.push({ role: 'assistant', content: JSON.stringify(found) });
      return undefined;
    }
    this.trajectory.push('prepare_operation');
    const record = this.operations.prepare(
      parsed.plan,
      this.actor,
      this.requestId + ':' + this.turn,
    );
    this.history.push({
      role: 'assistant',
      content: JSON.stringify({ status: record.status, preview: record.plan }),
    });
    return record;
  }
}
