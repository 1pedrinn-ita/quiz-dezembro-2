const { createPaymentHandlers, createPaymentStoreGetter } = require("../lib/horizon-payment-core");

const getPaymentStore = createPaymentStoreGetter({
  getStore: async (options) => {
    const { getStore } = await import("@netlify/blobs");
    return getStore(options);
  },
});

const handlers = createPaymentHandlers({ getStore: getPaymentStore });

exports.handler = async (event) => {
  if (event.httpMethod === "GET") {
    return handlers.getTransactionStatus(event);
  }
  return handlers.createTransaction(event);
};
