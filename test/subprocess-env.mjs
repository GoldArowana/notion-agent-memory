/** Keep platform settings but isolate test servers from the operator's accounts, providers and caches. */
export function fixtureEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(KB_|NOTION_|NODE_OPTIONS$)/i.test(key)),
  );
}
