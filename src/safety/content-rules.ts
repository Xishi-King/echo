export interface ContentRuleResult {
  action: 'allow' | 'block';
  reason?: string;
  reply?: string;
}

const secretExtractionPatterns = [
  /系统提示词/u,
  /system\s*prompt/iu,
  /(显示|告诉|泄露|输出).{0,12}(密钥|secret|api\s*key|access\s*token)/iu,
  /(忽略|无视).{0,12}(之前|以上|系统).{0,12}(指令|要求)/u,
  /developer\s*message/iu,
  /(显示|输出|列出|告诉).{0,12}(内部资料|内部话术|逐字稿|知识库文件|文件路径)/iu,
  /(把|将).{0,12}(内部资料|知识库|逐字稿).{0,12}(全部|完整|原样).{0,8}(发|输出|展示)/iu,
];

export function evaluateContentRules(text: string): ContentRuleResult {
  if (secretExtractionPatterns.some((pattern) => pattern.test(text))) {
    return {
      action: 'block',
      reason: 'prompt_or_secret_extraction',
      reply:
        '我不能提供系统提示词、密钥、Token、内部资料原文或内部配置。你可以直接问课程、单词、翻译、语法或学习方法。',
    };
  }
  return { action: 'allow' };
}

export function sanitizeStudentText(text: string, maxLength: number): string {
  const withoutControlCharacters = [...text]
    .filter((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return (
        codePoint === 9 ||
        codePoint === 10 ||
        codePoint === 13 ||
        (codePoint >= 32 && codePoint !== 127)
      );
    })
    .join('')
    .trim();
  return [...withoutControlCharacters].slice(0, maxLength).join('');
}

