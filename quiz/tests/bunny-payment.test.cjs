const test = require("node:test");
const assert = require("node:assert/strict");
const {
  API_URL,
  createPaymentHandlers,
  createPaymentStoreGetter,
  safeStorageErrorDetails,
  siteIDHeaderDiagnostics,
} = require("../netlify/lib/bunny-payment-core");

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
  store.values.set("bunny-payment:tx-parent", {
    data: {
      transaction_id: "tx-parent",
      order_id: "00000000-0000-4000-8000-000000000001",
      status: "PAID",
      order_status: "paid",
      value: 97.9,
    },
    etag: '"seed-parent"',
  });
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
  const isUpsell = typeof body.upsell === "string" && body.upsell !== "unknown";
  return {
    httpMethod: "POST",
    body: JSON.stringify({
      orderId: "00000000-0000-4000-8000-000000000001",
      ...(isUpsell ? { parentTransactionId: "tx-parent" } : {}),
      ...body,
    }),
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
  const idempotencyRecord = [...h.store.values.values()].find((entry) => entry.data.offer_key === "main:main-expresso-bump1-bump2");
  assert.equal(idempotencyRecord.data.status, "COMPLETED");
});

test("cash-in returns the same PIX for a repeated order and offer without calling Bunny twice", async () => {
  const h = harness({ id: "tx-idempotent", pix: "pix-once", value: 13.05, status: "PENDING" });
  const body = {
    orderId: "00000000-0000-4000-8000-000000000002",
    nome: "Cliente Teste",
    cpf: "12345678901",
    upsell: "delivery",
    device: "web",
  };
  h.store.values.set("bunny-payment:tx-parent-idempotent", {
    data: {
      transaction_id: "tx-parent-idempotent",
      order_id: body.orderId,
      status: "PAID",
      order_status: "paid",
      value: 97.9,
    },
    etag: '"seed-idempotent-parent"',
  });
  body.parentTransactionId = "tx-parent-idempotent";

  const first = await h.handlers.createTransaction(post(body));
  const repeated = await h.handlers.createTransaction(post(body));

  assert.equal(first.statusCode, 200);
  assert.equal(repeated.statusCode, 200);
  assert.deepEqual(JSON.parse(repeated.body), JSON.parse(first.body));
  assert.equal(h.requests.length, 1);
});

test("main checkout uses the same idempotency guard for a repeated order", async () => {
  const h = harness({ id: "tx-main-idempotent", pix: "pix-main-once", value: 97.9, status: "PENDING" });
  const body = {
    orderId: "00000000-0000-4000-8000-000000000005",
    nome: "Cliente Teste",
    cpf: "12345678901",
    offerId: "main-gratis-none",
    device: "web",
  };

  const first = await h.handlers.createTransaction(post(body));
  const repeated = await h.handlers.createTransaction(post(body));

  assert.equal(first.statusCode, 200);
  assert.equal(repeated.statusCode, 200);
  assert.deepEqual(JSON.parse(repeated.body), JSON.parse(first.body));
  assert.equal(h.requests.length, 1);
});

test("cash-in recovers a Bunny transaction already created before payment persistence", async () => {
  const h = harness();
  const orderId = "00000000-0000-4000-8000-000000000003";
  const idempotencyId = require("node:crypto")
    .createHash("sha256")
    .update(`${orderId}:upsell:delivery`)
    .digest("hex");
  h.store.values.set(`bunny-payment-attempt:${idempotencyId}`, {
    data: {
      order_id: orderId,
      offer_key: "upsell:delivery",
      status: "TRANSACTION_CREATED",
      created_at: "2026-01-01T00:00:00.000Z",
      response: {
        id: "tx-recovery",
        pix: "pix-recovered",
        value: 13.05,
        status: "PENDING",
        acquirer_used: "mock",
      },
    },
    etag: '"seed-recovery"',
  });
  h.store.values.set("bunny-payment:tx-parent-recovery", {
    data: {
      transaction_id: "tx-parent-recovery",
      order_id: orderId,
      status: "PAID",
      order_status: "paid",
      value: 97.9,
    },
    etag: '"seed-recovery-parent"',
  });

  const result = await h.handlers.createTransaction(post({
    orderId,
    parentTransactionId: "tx-parent-recovery",
    nome: "Cliente Teste",
    cpf: "12345678901",
    upsell: "delivery",
  }));

  assert.equal(result.statusCode, 200);
  assert.equal(JSON.parse(result.body).id, "tx-recovery");
  assert.equal(h.requests.length, 0);
  assert.equal(h.store.values.get("bunny-payment:tx-recovery").data.order_id, orderId);
  assert.equal(h.store.values.get(`bunny-payment-attempt:${idempotencyId}`).data.status, "COMPLETED");
});

test("cash-in blocks a second in-flight request for the same order and offer", async () => {
  const h = harness({ id: "tx-inflight", pix: "pix-once", value: 13.05, status: "PENDING" });
  const body = {
    orderId: "00000000-0000-4000-8000-000000000004",
    nome: "Cliente Teste",
    cpf: "12345678901",
    upsell: "delivery",
    device: "web",
  };
  h.store.values.set("bunny-payment:tx-parent-inflight", {
    data: {
      transaction_id: "tx-parent-inflight",
      order_id: body.orderId,
      status: "PAID",
      order_status: "paid",
      value: 97.9,
    },
    etag: '"seed-inflight-parent"',
  });
  body.parentTransactionId = "tx-parent-inflight";
  const attemptKey = `bunny-payment-attempt:${require("node:crypto")
    .createHash("sha256")
    .update(`${body.orderId}:upsell:delivery`)
    .digest("hex")}`;
  await h.store.setJSON(attemptKey, { status: "CREATING" }, { onlyIfNew: true });

  const result = await h.handlers.createTransaction(post(body));

  assert.equal(result.statusCode, 409);
  assert.equal(h.requests.length, 0);
});

test("cash-in requires a paid main order before creating an upsell PIX", async () => {
  const h = harness();
  const result = await h.handlers.createTransaction(post({
    nome: "Cliente Teste",
    cpf: "12345678901",
    upsell: "delivery",
    parentTransactionId: "unknown-parent",
  }));

  assert.equal(result.statusCode, 403);
  assert.equal(h.requests.length, 0);
});

test("cash-in uses fixed server prices for upsells", async (t) => {
  for (const [upsell, value, description] of [
    ["nf", 24.15, "Upsell NF"],
    ["delivery", 13.05, "Upsell entrega prioritária"],
  ]) {
    await t.test(upsell, async () => {
      const h = harness({
        id: `tx-${upsell}`,
        pix: "pix-copy-string",
        value,
        status: "PENDING",
        acquirer_used: "mock",
      });
      const result = await h.handlers.createTransaction(post({
        nome: "Cliente Teste",
        cpf: "12345678901",
        upsell,
        device: "web",
      }));

      assert.equal(result.statusCode, 200);
      assert.equal(JSON.parse(result.body).value, value);
      assert.equal(h.store.values.get(`bunny-payment:tx-${upsell}`).data.value, value);
      assert.equal(JSON.parse(h.requests[0].options.body).valor, value);
      assert.equal(JSON.parse(h.requests[0].options.body).descricao, description);
    });
  }
});

test("cash-in rejects unknown upsell types without calling Bunny", async () => {
  const h = harness();
  const result = await h.handlers.createTransaction(post({
    nome: "Cliente Teste",
    cpf: "12345678901",
    upsell: "unknown",
    valor: 13.05,
  }));

  assert.equal(result.statusCode, 400);
  assert.equal(h.requests.length, 0);
});

test("cash-in rejects client-supplied prices and unknown main offers", async (t) => {
  for (const body of [
    { offerId: "main-gratis-none", valor: 0.01 },
    { offerId: "main-invalid" },
    { offerId: "toString" },
    { valor: 97.9 },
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
    offerId: "main-gratis-none",
  }));

  assert.equal(result.statusCode, 502);
  assert.equal(h.store.values.has("bunny-payment:tx-123"), false);
  const attemptKey = [...h.store.values.keys()].find((key) => key.startsWith("bunny-payment-attempt:"));
  assert.equal(
    h.store.values.get(attemptKey).data.status,
    "INVALID_RESPONSE",
  );
});

test("payment status is read from the webhook-updated Blobs record", async () => {
  const h = harness();
  await h.handlers.createTransaction(post({
    nome: "Cliente Teste",
    cpf: "12345678901",
    upsell: "delivery",
    device: "web",
  }));

  const pending = await h.handlers.getTransactionStatus({
    httpMethod: "GET",
    queryStringParameters: { transaction_id: "tx-123" },
  });
  assert.equal(pending.statusCode, 200);
  assert.equal(JSON.parse(pending.body).status, "PENDING");
  assert.equal(typeof JSON.parse(pending.body).order_id, "string");

  await h.handlers.receiveWebhook(post({
    event: "transaction.paid",
    transaction_id: "tx-123",
    status: "PAID",
    amount: 13.05,
  }, h.token));

  const paid = await h.handlers.getTransactionStatus({
    httpMethod: "GET",
    queryStringParameters: { transaction_id: "tx-123" },
  });
  assert.equal(paid.statusCode, 200);
  assert.equal(JSON.parse(paid.body).status, "PAID");
  assert.equal(JSON.parse(paid.body).order_status, "paid");
  assert.equal(typeof JSON.parse(paid.body).order_id, "string");
});

test("payment status requires a valid transaction identifier", async () => {
  const h = harness();
  const missing = await h.handlers.getTransactionStatus({
    httpMethod: "GET",
    queryStringParameters: {},
  });
  const notFound = await h.handlers.getTransactionStatus({
    httpMethod: "GET",
    queryStringParameters: { transaction_id: "unknown" },
  });

  assert.equal(missing.statusCode, 400);
  assert.equal(notFound.statusCode, 404);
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
    offerId: "main-gratis-none",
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
  await h.handlers.createTransaction(post({ nome: "Cliente Teste", cpf: "12345678901", upsell: "delivery", device: "web" }));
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
  await h.handlers.createTransaction(post({ nome: "Cliente Teste", cpf: "12345678901", upsell: "delivery", device: "web" }));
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

  const created = await h.handlers.createTransaction(post({ nome: "Cliente Teste", cpf: "12345678901", upsell: "delivery", device: "web" }));
  assert.equal(created.statusCode, 200);
  assert.equal(h.store.values.get("bunny-payment:tx-123").data.order_status, "paid");
  assert.equal(h.store.values.has("bunny-webhook:tx-123"), false);
});
