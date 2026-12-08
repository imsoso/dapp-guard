import type { Page } from 'playwright';

/**
 * Evaluates a TypeScript callback inside a Playwright Page while guarding against Node-side
 * transpiler helpers (e.g. esbuild / tsx `keepNames: true` emitting `__name(fn, "fn")`).
 *
 * Constructing the wrapper `Function` in Node.js preserves native CDP `Runtime.callFunctionOn`
 * execution without invoking `eval()` inside the page, remaining 100% compatible with strict CSPs.
 */
export async function evaluateInPage<R>(
  page: Page,
  pageFunction: () => R | Promise<R>,
): Promise<R>;
export async function evaluateInPage<R, Arg>(
  page: Page,
  pageFunction: (arg: Arg) => R | Promise<R>,
  arg: Arg,
): Promise<R>;
export async function evaluateInPage<R, Arg>(
  page: Page,
  pageFunction: (arg: Arg) => R | Promise<R>,
  arg?: Arg,
): Promise<R> {
  const browserSafeFn = new Function(
    '__arg',
    `const __name = (target) => target;\nreturn (${pageFunction.toString()})(__arg);`,
  ) as (a: unknown) => R | Promise<R>;
  return page.evaluate(browserSafeFn, arg);
}
