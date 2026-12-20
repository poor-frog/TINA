/** Neutralize `@openuidev/react-lang` dev-mode auto-mount BEFORE importing `@openuidev/react-lang`.
 *  Without this guard, `@openuidev/react-lang` mounts `@openuidev/devtools` in NODE_ENV=development,
 *  which executes `import("https://cdn.jsdelivr.net/npm/@openuidev/devtools@0/...")` from a public CDN. */
const AUTO_MOUNT_KEY = Symbol.for("openui.devtools.autoMount");
const g = globalThis as Record<PropertyKey, unknown>;
if (!g[AUTO_MOUNT_KEY]) {
  g[AUTO_MOUNT_KEY] = true;
}
