import type { Page } from "playwright";

/**
 * Evaluate `fn` in the page's MAIN execution world (`{ isolatedContext: false }` under
 * Patchright 1.66+). Used whenever join/leave logic touches MAIN-world globals (`window.APP`,
 * `window.performLeaveAction`, `__tinaJitsiMembersOnlySeen`, live `<audio>.srcObject`).
 * Standard Playwright and test doubles safely ignore the 3rd options argument.
 */
export function evaluateMainWorld<R, Arg = undefined>(
  page: Page,
  fn: ((arg: Arg) => R | Promise<R>) | string,
  arg?: Arg,
): Promise<R> {
  return (page.evaluate as any)(fn, arg, { isolatedContext: false });
}
