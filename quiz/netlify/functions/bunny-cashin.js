const { createPaymentHandlers } = require("../lib/bunny-payment-core");

async function getPaymentStore() {
  const { getStore } = await import("@netlify/blobs");
  return getStore({ name: "bunny-payment-orders", consistency: "strong" });
}

const handlers = createPaymentHandlers({ getStore: getPaymentStore });

exports.handler = handlers.createTransaction;
