// Only installed in the test MCP process. Keep Notion's client, decoder, vault and provider real.
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mock } from 'node:test';

const endpoint = new URL(process.env.PERCEPTION_TEST_ENDPOINT);
const send = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = new URL(input);
  if (url.origin === 'https://api.notion.com') {
    return send(new URL('/notion' + url.pathname + url.search, endpoint), options);
  }
  assert.equal(url.origin, endpoint.origin, 'unexpected outgoing HTTP request');
  return send(input, options);
};

const transportUrl = new URL('../dist/assets/safe-download.js', import.meta.url);
const transport = await import(transportUrl);
mock.module(transportUrl, {
  exports: {
    ...transport,
    async downloadAsset(input) {
      const url = new URL(input);
      assert.equal(url.origin, 'https://media.invalid');
      const res = await send(new URL('/media' + url.pathname, endpoint));
      assert.equal(res.status, 200);
      return {
        body: Readable.fromWeb(res.body),
        url: input,
        contentType: res.headers.get('content-type'),
      };
    },
  },
});

// Advance only the Notion request limiter clock. The test does not need real 3 req/s pauses.
const clientUrl = new URL('../dist/notion/api-client.js', import.meta.url);
const notion = await import(clientUrl);
mock.module(clientUrl, {
  exports: {
    ...notion,
    NotionApiClient: class extends notion.NotionApiClient {
      constructor(options) {
        let time = Date.now();
        super({
          ...options,
          now: () => time,
          sleep: async (ms) => {
            time += ms;
          },
        });
      }
    },
  },
});
