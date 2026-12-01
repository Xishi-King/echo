import { readFileSync } from 'node:fs';

const metadata: unknown = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
if (
  !metadata ||
  typeof metadata !== 'object' ||
  !('version' in metadata) ||
  typeof metadata.version !== 'string' ||
  !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(metadata.version)
)
  throw Error('Echo 软件版本号无效');
export const ECHO_VERSION = metadata.version;
