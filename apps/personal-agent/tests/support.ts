/** Values shared by the tests that drive a real `Store`/`Engine`.
 *
 * `baUrl` is part of every config literal now because the endpoint decides both
 * where BA requests go and which data directory the store lives in. The tests
 * talk to a stand-in server, so they all agree on one address instead of each
 * spelling out their own.
 */
export const TEST_BA_URL = 'http://ba.test';

/** Build a config literal for `Engine`/`BladeRuntime`, with the endpoint filled in. */
export function testConfig<T extends { dataDir: string }>(overrides: T) {
  return { port: 3100, publicUrl: 'http://localhost:3100', baUrl: TEST_BA_URL, ...overrides };
}
