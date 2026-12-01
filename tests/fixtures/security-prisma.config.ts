// CLI compatibility fixture: the caller MUST point DATABASE_URL at a synthetic database.
import path from 'node:path';
import { defineConfig, env } from 'prisma/config';
export default defineConfig({
  schema: path.resolve(import.meta.dirname, '../../prisma/schema.prisma'),
  datasource: { url: env('DATABASE_URL') },
});
