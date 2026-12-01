import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config/env.js';

describe('config validation', () => {
  it('requires ADMIN_PASSWORD when the public admin panel is enabled', () => {
    expect(() => loadConfig({ NODE_ENV: 'test', ADMIN_ENABLED: 'true' })).toThrow(/ADMIN_PASSWORD/);
  });

  it('allows the public admin panel when a password is set', () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      ADMIN_ENABLED: 'true',
      ADMIN_PASSWORD: 'secret',
    });
    expect(config.ADMIN_ENABLED).toBe(true);
    expect(config.ADMIN_PORT).toBe(6101);
    expect(config.ADMIN_USERNAME).toBe('admin');
  });

  it('allows passwordless public mode when explicitly enabled', () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      ADMIN_ENABLED: 'true',
      ADMIN_PUBLIC_NO_LOGIN: 'true',
    });
    expect(config.ADMIN_PUBLIC_NO_LOGIN).toBe(true);
  });
});
