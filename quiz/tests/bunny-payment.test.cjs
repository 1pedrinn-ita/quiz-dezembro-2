const test = require("node:test");
const assert = require("node:assert/strict");
const {
  API_URL,
  createPaymentHandlers,
  createPaymentStoreGetter,
  safeStorageErrorDetails,
  siteIDHeaderDiagnostics,
} = require("../netlify/lib/bunny-payment-core");
const DEFAULT_MAIN_OFFER = "main-gratis-none";
const DEFAULT_MAIN_VALUE = 97.9;

class MemoryStore {
  constructor(events = []) {
    this.values = new Map();
    this.version = 0;
    this.writes = 0;
    this.events = events;
    this.setCalls = [];
  }

  async getWithMetadata(key) {
    const entry = this.values.get(key);
    return entry ? { data: structuredClone(entry.data), etag: entry.etag } : null;
  }

  async setJSON(key, data, options = {}) {
    this.events.push("store:set");
    this.setCalls.push({ key, data: structuredClone(data), options: { ...options } });
    const current = this.values.get(key);
    if (options.onlyIfNew && current) return { modified: false, etag: current.etag };
    if (options.onlyIfMatch && (!current || options.onlyIfMatch !== current.etag)) {
      return { modified: false, etag: current && current.etag };
    }
    const etag = `"${++this.version}"`;
    this.values.set(key, { data: structuredClone(data), etag });
    this.writes += 1;
    return { modified: true, etag };
  }

  async delete(key) {
    this.events.push("store:delete");
    this.values.delete(key);
  }
}

function harness(
  apiReply = { id: "tx-123", pix: "pix-copy-string", value: DEFAULT_MAIN_VALUE, status: "PENDING", acquirer_used: "mock" },
  { getStore } = {},
) {
  const events = [];
  const store = new MemoryStore(events);
  const token = "test-webhook-token-0123456789-abcdef";
  const env = {
    BUNNY_API_KEY: "server-only-test-key",
    BUNNY_WEBHOOK_TOKEN: token,
    BUNNY_POSTBACK_URL: `https://shop.example/.netlify/functions/bunny-webhook?token=${token}`,
    NETLIFY_BLOBS_API_TOKEN: "server-only-netlify-test-token",
  };
  const requests = [];
  const fetchImpl = async (url, options) => {
    events.push("bunny");
    requests.push({ url, options });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(apiReply),
    };
  };
  return {
    store,
    token,
    requests,
    events,
    handlers: createPaymentHandlers({
      getStore: getStore || (async () => {
        events.push("getStore");
        return store;
      }),
      fetchImpl,
      env,
    }),
  };
}

function post(body, token) {
  return {
    httpMethod: "POST",
    body: JSON.stringify(body),
    queryStringParameters: token ? { token } : {},
  };
}

test("payment store uses Netlify Blobs API credentials with strong consistency", async () => {
  const options = [];
  const expectedStore = {};
  const getPaymentStore = createPaymentStoreGetter({
    getStore: (storeOptions) => {
      options.push(storeOptions);
      return expectedStore;
    },
    env: { NETLIFY_BLOBS_API_TOKEN: "test-netlify-api-token" },
  });

  const store = await getPaymentStore({ headers: { "x-nf-site-id": "test-site-id" } });

  assert.equal(store, expectedStore);
  assert.deepEqual(options, [{
    name: "bunny-payment-orders",
    siteID: "test-site-id",
    token: "test-netlify-api-token",
    consistency: "strong",
  }]);
});

test("payment store rejects missing API credentials", async () => {
  let getStoreCalled = false;
  const getPaymentStore = createPaymentStoreGetter({
    getStore: () => {
      getStoreCalled = true;
      return {};
    },
    env: {},
  });

  await assert.rejects(
    getPaymentStore({ headers: { "x-nf-site-id": "test-site-id" } }),
    { name: "MissingNetlifyBlobsApiTokenError" },
  );
  assert.equal(getStoreCalled, false);
});

test("payment store logs site ID header state and length without its value", async () => {
  const logs = [];
  const originalInfo = console.info;
  console.info = (...args) => logs.push(args);

  const getPaymentStore = createPaymentStoreGetter({
    getStore: () => ({}),
    env: { NETLIFY_BLOBS_API_TOKEN: "test-netlify-api-token" },
  });

  try {
    await getPaymentStore({ headers: { "x-nf-site-id": "test-site-id" } });
    await assert.rejects(getPaymentStore({ headers: {} }), {
      name: "MissingNetlifySiteIdError",
    });
  } finally {
    console.info = originalInfo;
  }

  const headerLogs = logs
    .filter(([message]) => message === "[Bunny Pay] Netlify site ID header status.")
    .map(([, details]) => details);

  assert.deepEqual(headerLogs, [
    { siteIDHeaderPresent: true, siteIDLength: 12, siteIDState: "defined" },
    { siteIDHeaderPresent: false, siteIDLength: 0, siteIDState: "empty" },
  ]);
  assert.doesNotMatch(JSON.stringify(headerLogs), /test-site-id/);
});

test("storage error diagnostics redact credentials and limit stack output", () => {
  const secret = "test-netlify-api-token";
  const details = safeStorageErrorDetails(
    new Error(`Request failed with Bearer ${secret}`),
    { NETLIFY_BLOBS_API_TOKEN: secret },
  );

  assert.equal(details.errorName, "Error");
  assert.equal(details.errorMessage, "Request failed with Bearer [REDACTED]");
  assert.doesNotMatch(details.errorStack, new RegExp(secret));
  assert.ok(details.errorStack.split(/\r?\n/).length <= 4);
});

test("cash-in maps the main offer identifier to its server price", async () => {
  const h = harness({
    id: "tx-main",
    pix: "pix-copy-string",
    value: 156.15,
    status: "PENDING",
    acquirer_used: "mock",
  });
  const result = await h.handlers.createTransaction(post({
    nome: "Cliente Teste",
    cpf: "123.456.789-01",
    offerId: "main-expresso-bump1-bump2",
    device: "ios",
  }));

  assert.equal(result.statusCode, 200);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.events.slice(0, 3), ["getStore", "store:set", "bunny"]);
  const attempt = h.store.setCalls[0];
  assert.match(attempt.key, /^bunny-payment-attempt:/);
  assert.equal(attempt.data.status, "CREATING");
  assert.deepEqual(attempt.options, { onlyIfNew: true });
  assert.equal(h.requests[0].url, API_URL);
  assert.equal(h.requests[0].options.headers.Apikey, "server-only-test-key");
  const body = JSON.parse(h.requests[0].options.body);
  assert.equal(body.cpf, "12345678901");
  assert.equal(body.device, "ios");
  assert.equal(body.valor, 156.15);
  assert.equal(body.descricao, "Pedido principal");
  assert.match(body.postback, /^https:\/\//);
  assert.equal(JSON.parse(result.body).status, "PENDING");
  assert.equal(h.store.values.get("bunny-payment:tx-main").data.value, 156.15);
  assert.equal(h.store.values.get("bunny-payment:tx-main").data.order_status, "waiting_payment");
  assert.equal(
    [...h.store.values.keys()].some((key) => key.startsWith("bunny-payment-attempt:")),
    false,
  );
});

test("cash-in rejects client prices and unknown main offers", async (t) => {
  for (const body of [
    { offerId: DEFAULT_MAIN_OFFER, valor: 0.01 },
    { offerId: "main-invalid" },
    { offerId: "toString" },
    { valor: DEFAULT_MAIN_VALUE },
  ]) {
    await t.test(JSON.stringify(body), async () => {
      const h = harness();
      const result = await h.handlers.createTransaction(post({
        nome: "Cliente Teste",
        cpf: "12345678901",
        ...body,
      }));

      assert.equal(result.statusCode, 400);
      assert.equal(h.requests.length, 0);
    });
  }
});

test("cash-in rejects a Bunny response whose amount differs from the server offer", async () => {
  const h = harness();
  const result = await h.handlers.createTransaction(post({
    nome: "Cliente Teste",
    cpf: "12345678901",
    offerId: "main-expresso-none",
  }));

  assert.equal(result.statusCode, 502);
  assert.equal(h.store.values.has("bunny-payment:tx-123"), false);
  const attemptKey = [...h.store.values.keys()].find((key) => key.startsWith("bunny-payment-attempt:"));
  assert.equal(h.store.values.get(attemptKey).data.status, "INVALID_RESPONSE");
});

test("cash-in does not call Bunny if the storage preflight fails", async () => {
  const h = harness(undefined, {
    getStore: async () => {
      throw new Error("MissingBlobsEnvironmentError");
    },
  });
  const result = await h.handlers.createTransaction(post({
    nome: "Cliente Teste",
    cpf: "12345678901",
    offerId: DEFAULT_MAIN_OFFER,
    device: "web",
  }));

  assert.equal(result.statusCode, 503);
  assert.equal(h.requests.length, 0);
});

test("webhook requires the shared token and ignores non-paid events", async () => {
  const h = harness();
  const denied = await h.handlers.receiveWebhook(post({ event: "transaction.paid", transaction_id: "tx-123", status: "PAID", amount: DEFAULT_MAIN_VALUE }, "wrong"));
  assert.equal(denied.statusCode, 401);

  const pending = await h.handlers.receiveWebhook(post({ event: "transaction.pending", transaction_id: "tx-123", status: "PENDING", amount: DEFAULT_MAIN_VALUE }, h.token));
  assert.equal(pending.statusCode, 200);
  assert.equal(h.store.writes, 0);
});

test("paid webhook validates amount and updates the transaction once", async () => {
  const h = harness();
  await h.handlers.createTransaction(post({ nome: "Cliente Teste", cpf: "12345678901", offerId: DEFAULT_MAIN_OFFER, device: "web" }));
  const paidEvent = { event: "transaction.paid", transaction_id: "tx-123", status: "PAID", amount: DEFAULT_MAIN_VALUE, acquirer: "mock" };
  const before = h.store.writes;

  const first = await h.handlers.receiveWebhook(post(paidEvent, h.token));
  const second = await h.handlers.receiveWebhook(post(paidEvent, h.token));

  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(h.store.values.get("bunny-payment:tx-123").data.order_status, "paid");
  assert.equal(h.store.writes, before + 1);
});

test("amount mismatch is never recorded as paid", async () => {
  const h = harness();
  await h.handlers.createTransaction(post({ nome: "Cliente Teste", cpf: "12345678901", offerId: DEFAULT_MAIN_OFFER, device: "web" }));
  const result = await h.handlers.receiveWebhook(post({
    event: "transaction.paid", transaction_id: "tx-123", status: "PAID", amount: 1.00,
  }, h.token));

  assert.equal(result.statusCode, 200);
  assert.equal(h.store.values.get("bunny-payment:tx-123").data.status, "PENDING");
});

test("a paid webhook arriving before the cash-in record is reconciled", async () => {
  const h = harness();
  const event = { event: "transaction.paid", transaction_id: "tx-123", status: "PAID", amount: DEFAULT_MAIN_VALUE, acquirer: "mock" };
  const webhook = await h.handlers.receiveWebhook(post(event, h.token));
  assert.equal(webhook.statusCode, 200);

  const created = await h.handlers.createTransaction(post({ nome: "Cliente Teste", cpf: "12345678901", offerId: DEFAULT_MAIN_OFFER, device: "web" }));
  assert.equal(created.statusCode, 200);
  assert.equal(h.store.values.get("bunny-payment:tx-123").data.order_status, "paid");
  assert.equal(h.store.values.has("bunny-webhook:tx-123"), false);
});
