export const TEST_BA_URL = 'http://ba.test';

export function testConfig<T extends { dataDir: string }>(overrides: T) {
  return { port: 3100, publicUrl: 'http://localhost:3100', baUrl: TEST_BA_URL, ...overrides };
}
