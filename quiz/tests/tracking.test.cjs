const test = require("node:test");
const assert = require("node:assert/strict");
const { createTrackingHandlers } = require("../netlify/lib/tracking-core");

class MemoryStore {
  constructor() {
    this.values = new Map();
    this.version = 0;
  }

  async getWithMetadata(key) {
    const entry = this.values.get(key);
    return entry ? { data: structuredClone(entry.data), etag: entry.etag } : null;
  }

  async setJSON(key, data, options = {}) {
    const current = this.values.get(key);
    if (options.onlyIfNew && current) return { modified: false, etag: current.etag };
    const etag = `"${++this.version}"`;
    this.values.set(key, { data: structuredClone(data), etag });
    return { modified: true, etag };
  }

  async delete(key) {
    this.values.delete(key);
  }
}

const transactionId = "bunny-transaction-123";
const orderId = "00000000-0000-4000-8000-000000000001";

function harness(payment = {
  transaction_id: transactionId,
  order_id: orderId,
  status: "PAID",
  order_status: "paid",
}) {
  const store = new MemoryStore();
  store.values.set(`bunny-payment:${transactionId}`, {
    data: structuredClone(payment),
    etag: '"seed"',
  });
  return {
    store,
    handlers: createTrackingHandlers({ getStore: async () => store }),
  };
}

function post(payload) {
  return {
    httpMethod: "POST",
    body: JSON.stringify(payload),
  };
}

test("registration creates one random code for a paid order and persists only its CEP", async () => {
  const { store, handlers } = harness();
  const event = post({
    transaction_id: transactionId,
    order_id: orderId,
    cep: "07096-240",
  });

  const first = await handlers.register(event);
  const body = JSON.parse(first.body);
  assert.equal(first.statusCode, 200);
  assert.match(body.tracking_code, /^[A-HJ-NP-Z2-9]{12}$/);
  assert.equal(body.cep, "07096240");
  assert.equal(body.status, "preparing");

  const second = await handlers.register(event);
  assert.deepEqual(JSON.parse(second.body), body);
  assert.equal([...store.values.keys()].filter((key) => key.startsWith("bunny-tracking-order:")).length, 1);
  assert.equal([...store.values.keys()].filter((key) => key.startsWith("bunny-tracking-code:")).length, 1);
  assert.equal(JSON.stringify([...store.values.values()]).includes("rua"), false);
});

test("registration does not expose or create tracking data before payment confirmation", async () => {
  const { store, handlers } = harness({
    transaction_id: transactionId,
    order_id: orderId,
    status: "PENDING",
    order_status: "waiting_payment",
  });

  const response = await handlers.register(post({
    transaction_id: transactionId,
    order_id: orderId,
    cep: "07096240",
  }));

  assert.equal(response.statusCode, 409);
  assert.equal([...store.values.keys()].some((key) => key.startsWith("bunny-tracking-")), false);
});

test("registration rejects a different order id", async () => {
  const { handlers } = harness();
  const response = await handlers.register(post({
    transaction_id: transactionId,
    order_id: "00000000-0000-4000-8000-000000000002",
    cep: "07096240",
  }));

  assert.equal(response.statusCode, 403);
});

test("lookup by code returns only public tracking fields for a paid order", async () => {
  const { store, handlers } = harness();
  const registered = await handlers.register(post({
    transaction_id: transactionId,
    order_id: orderId,
    cep: "07096240",
  }));
  const { tracking_code: code } = JSON.parse(registered.body);

  const result = await handlers.lookup({
    httpMethod: "GET",
    queryStringParameters: { code },
  });

  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), {
    tracking_code: code,
    cep: "07096240",
    status: "preparing",
  });
  assert.equal(JSON.parse(result.body).order_id, undefined);
  assert.equal(store.values.get(`bunny-tracking-order:${transactionId}`).data.cep, "07096240");
});

test("lookup returns not found for an unknown or malformed code", async () => {
  const { handlers } = harness();
  const missing = await handlers.lookup({
    httpMethod: "GET",
    queryStringParameters: { code: "AAAAAAAAAAAA" },
  });
  const invalid = await handlers.lookup({
    httpMethod: "GET",
    queryStringParameters: { code: "not-a-code" },
  });

  assert.equal(missing.statusCode, 404);
  assert.equal(invalid.statusCode, 400);
});

test("registration permits missing CEP without inventing a destination", async () => {
  const { handlers } = harness();
  const response = await handlers.register(post({
    transaction_id: transactionId,
    order_id: orderId,
  }));

  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).cep, null);
});
