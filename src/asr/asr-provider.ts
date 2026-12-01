export interface AsrInput {
  audioFilePath: string;
  mockText?: string;
}

export interface AsrWordTiming {
  word?: string;
  startTimeMs?: number;
  endTimeMs?: number;
}

export interface AsrOutput {
  text: string;
  provider: string;
  confidence?: number;
  requestId?: string;
  audioDurationMs?: number;
  wordTimings?: AsrWordTiming[];
}

export interface AsrProvider {
  transcribe(input: AsrInput): Promise<AsrOutput>;
}
