// Each CLI subprocess receives an isolated Notion endpoint and test clock.
import assert from 'node:assert/strict';
const origin = new URL(process.env.BOOTSTRAP_FIXTURE_ORIGIN);
const fetch = globalThis.fetch;
const now = Date.now;
let simulatedNetworkTime = 0;
Date.now = () => now() + simulatedNetworkTime;
globalThis.fetch = (input, options) => {
  const url = new URL(input instanceof Request ? input.url : input);
  assert.equal(
    url.origin,
    'https://api.notion.com',
    'unexpected network access in bootstrap fixture',
  );
  // Move the 3 req/s admission clock past one slot on each real HTTP request.
  simulatedNetworkTime += 400;
  return fetch(new URL(url.pathname + url.search, origin), options);
};
