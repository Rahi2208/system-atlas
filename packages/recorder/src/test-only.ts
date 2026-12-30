// TEST ONLY. Not re-exported by `index.ts` (a test in m33b-fixpass.test.ts checks that): the package surface has no `launchGuardedBrowser`
// and no way to switch the CDP hop layer off. Tests import this file directly.
import { launchGuarded, launchGuardedBrowser } from './browser.ts';
import type { GuardedBrowser, LaunchOpts } from './browser.ts';

export { launchGuardedBrowser };
export type { LaunchOpts };

/** T-2: launch with the CDP hop layer OFF, so a test sees the route allowlist alone. */
export function launchWithoutCdpHops(opts: LaunchOpts): Promise<GuardedBrowser> {
  return launchGuarded(opts, false);
}
