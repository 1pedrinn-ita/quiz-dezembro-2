const { createPaymentHandlers } = require("../lib/bunny-payment-core");

async function getPaymentStore(event) {
  const { connectLambda, getStore } = await import("@netlify/blobs");
  connectLambda(event);
  return getStore({ name: "bunny-payment-orders", consistency: "strong" });
}

const handlers = createPaymentHandlers({ getStore: getPaymentStore });

exports.handler = handlers.createTransaction;
