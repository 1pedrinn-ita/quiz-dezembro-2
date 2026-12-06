const test = require("node:test");
const assert = require("node:assert/strict");
const {
  API_URL,
  createPaymentHandlers,
  createPaymentStoreGetter,
  safeStorageErrorDetails,
  siteIDHeaderDiagnostics,
} = require("../netlify/lib/bunny-payment-core");
const { handler: cashinHandler } = require("../netlify/functions/bunny-cashin");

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
  apiReply = { id: "tx-123", pix: "pix-copy-string", value: 13.05, status: "PENDING", acquirer_used: "mock" },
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
      getStore: getStore || (async (_event, onGetStoreStart) => {
        events.push("getStore");
        if (typeof onGetStoreStart === "function") onGetStoreStart();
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

test("temporary cash-in diagnostic skips all payment operations", async () => {
  const logs = [];
  const originalInfo = console.info;
  console.info = (...args) => logs.push(args);

  try {
    const result = await cashinHandler({
      httpMethod: "POST",
      queryStringParameters: { "blobs-diagnostic": "1" },
      headers: { "x-nf-site-id": "test-site-id" },
      body: "not-json",
    });

    assert.equal(result.statusCode, 200);
    assert.deepEqual(JSON.parse(result.body), {
      diagnostic: "site-id-header",
      ...siteIDHeaderDiagnostics({ headers: { "x-nf-site-id": "test-site-id" } }),
      paymentOperationsSkipped: true,
    });
  } finally {
    console.info = originalInfo;
  }

  assert.deepEqual(logs, [[
    "[Bunny Pay] Temporary Blobs header diagnostic.",
    { siteIDHeaderPresent: true, siteIDLength: 12, siteIDState: "defined" },
  ]]);
});

test("Blobs diagnostic 2 calls only getStore and returns a safe result", async () => {
  const h = harness();
  const result = await h.handlers.createTransaction({
    httpMethod: "POST",
    queryStringParameters: { "blobs-diagnostic": "2" },
    headers: { "x-nf-site-id": "sensitive-test-site-id" },
    body: "not-json",
  });

  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), {
    getStoreStarted: true,
    storeReturned: true,
  });
  assert.deepEqual(h.events, ["getStore"]);
  assert.equal(h.store.writes, 0);
  assert.equal(h.requests.length, 0);
  assert.doesNotMatch(result.body, /sensitive-test-site-id|server-only-netlify-test-token/);
});

test("Blobs diagnostic 2 returns redacted error details if getStore fails", async () => {
  const token = "server-only-netlify-test-token";
  const h = harness(undefined, {
    getStore: async (_event, onGetStoreStart) => {
      onGetStoreStart();
      throw new Error(`Access denied for ${token} and sensitive-test-site-id`);
    },
  });
  const result = await h.handlers.createTransaction({
    httpMethod: "POST",
    queryStringParameters: { "blobs-diagnostic": "2" },
    headers: { "x-nf-site-id": "sensitive-test-site-id" },
    body: "not-json",
  });
  const body = JSON.parse(result.body);

  assert.equal(result.statusCode, 200);
  assert.equal(body.getStoreStarted, true);
  assert.equal(body.storeReturned, false);
  assert.equal(body.errorMessage, "Access denied for [REDACTED] and [REDACTED]");
  assert.ok(body.stack.split(/\r?\n/).length <= 4);
  assert.doesNotMatch(result.body, /sensitive-test-site-id|server-only-netlify-test-token/);
  assert.equal(h.requests.length, 0);
});

test("Blobs diagnostic 3 writes only a temporary diagnostic key", async () => {
  const h = harness();
  const result = await h.handlers.createTransaction({
    httpMethod: "POST",
    queryStringParameters: { "blobs-diagnostic": "3" },
    headers: { "x-nf-site-id": "sensitive-test-site-id" },
    body: "not-json",
  });
  const body = JSON.parse(result.body);
  const write = h.store.setCalls[0];

  assert.equal(result.statusCode, 200);
  assert.deepEqual(body, {
    setJSONStarted: true,
    setJSONSuccess: true,
    error: null,
  });
  assert.deepEqual(h.events, ["getStore", "store:set"]);
  assert.equal(h.requests.length, 0);
  assert.match(write.key, /^diagnostic-test-\d+-[0-9a-f-]{36}$/);
  assert.equal(write.data.diagnostic, "blobs-write-test");
  assert.equal(typeof write.data.timestamp, "number");
  assert.deepEqual(write.options, { onlyIfNew: true });
});

test("Blobs diagnostic 3 returns redacted write errors without calling Bunny", async () => {
  const h = harness(undefined, {
    getStore: async () => ({
      setJSON: async () => {
        throw new Error("Write failed with server-only-netlify-test-token sensitive-test-site-id");
      },
    }),
  });
  const result = await h.handlers.createTransaction({
    httpMethod: "POST",
    queryStringParameters: { "blobs-diagnostic": "3" },
    headers: { "x-nf-site-id": "sensitive-test-site-id" },
    body: "not-json",
  });
  const body = JSON.parse(result.body);

  assert.equal(result.statusCode, 200);
  assert.equal(body.setJSONStarted, true);
  assert.equal(body.setJSONSuccess, false);
  assert.equal(
    body.error.message,
    "Write failed with [REDACTED] [REDACTED]",
  );
  assert.ok(body.error.stack.split(/\r?\n/).length <= 4);
  assert.doesNotMatch(result.body, /sensitive-test-site-id|server-only-netlify-test-token/);
  assert.equal(h.requests.length, 0);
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

test("cash-in sends Bunny Pay fields server-side and stores a pending order", async () => {
  const h = harness();
  const result = await h.handlers.createTransaction(post({
    nome: "Cliente Teste",
    cpf: "123.456.789-01",
    valor: 13.05,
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
  assert.equal(body.descricao, "Pedido via PIX");
  assert.match(body.postback, /^https:\/\//);
  assert.equal(JSON.parse(result.body).status, "PENDING");
  assert.equal(h.store.values.get("bunny-payment:tx-123").data.order_status, "waiting_payment");
  assert.equal(
    [...h.store.values.keys()].some((key) => key.startsWith("bunny-payment-attempt:")),
    false,
  );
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
    valor: 13.05,
    device: "web",
  }));

  assert.equal(result.statusCode, 503);
  assert.equal(h.requests.length, 0);
});

test("webhook requires the shared token and ignores non-paid events", async () => {
  const h = harness();
  const denied = await h.handlers.receiveWebhook(post({ event: "transaction.paid", transaction_id: "tx-123", status: "PAID", amount: 13.05 }, "wrong"));
  assert.equal(denied.statusCode, 401);

  const pending = await h.handlers.receiveWebhook(post({ event: "transaction.pending", transaction_id: "tx-123", status: "PENDING", amount: 13.05 }, h.token));
  assert.equal(pending.statusCode, 200);
  assert.equal(h.store.writes, 0);
});

test("paid webhook validates amount and updates the transaction once", async () => {
  const h = harness();
  await h.handlers.createTransaction(post({ nome: "Cliente Teste", cpf: "12345678901", valor: 13.05, device: "web" }));
  const paidEvent = { event: "transaction.paid", transaction_id: "tx-123", status: "PAID", amount: 13.05, acquirer: "mock" };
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
  await h.handlers.createTransaction(post({ nome: "Cliente Teste", cpf: "12345678901", valor: 13.05, device: "web" }));
  const result = await h.handlers.receiveWebhook(post({
    event: "transaction.paid", transaction_id: "tx-123", status: "PAID", amount: 1.00,
  }, h.token));

  assert.equal(result.statusCode, 200);
  assert.equal(h.store.values.get("bunny-payment:tx-123").data.status, "PENDING");
});

test("a paid webhook arriving before the cash-in record is reconciled", async () => {
  const h = harness();
  const event = { event: "transaction.paid", transaction_id: "tx-123", status: "PAID", amount: 13.05, acquirer: "mock" };
  const webhook = await h.handlers.receiveWebhook(post(event, h.token));
  assert.equal(webhook.statusCode, 200);

  const created = await h.handlers.createTransaction(post({ nome: "Cliente Teste", cpf: "12345678901", valor: 13.05, device: "web" }));
  assert.equal(created.statusCode, 200);
  assert.equal(h.store.values.get("bunny-payment:tx-123").data.order_status, "paid");
  assert.equal(h.store.values.has("bunny-webhook:tx-123"), false);
});
