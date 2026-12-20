/** Air-gapped no-op stub replacing `@openuidev/devtools` via Next.js webpack + turbopack alias.
 *  Guarantees zero runtime `cdn.jsdelivr.net` imports in dev, staging, or air-gapped VPC builds. */
export function OpenUIDevtools(): null {
  return null;
}

export function attachLibrary(): void {
  /* no-op */
}

export default OpenUIDevtools;
