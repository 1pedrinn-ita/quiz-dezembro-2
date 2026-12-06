const test = require("node:test");
const assert = require("node:assert/strict");
const { API_URL, createPaymentHandlers } = require("../netlify/lib/bunny-payment-core");

class MemoryStore {
  constructor(events = []) {
    this.values = new Map();
    this.version = 0;
    this.writes = 0;
    this.events = events;
  }

  async getWithMetadata(key) {
    const entry = this.values.get(key);
    return entry ? { data: structuredClone(entry.data), etag: entry.etag } : null;
  }

  async setJSON(key, data, options = {}) {
    this.events.push("store:set");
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
