const { createPaymentHandlers, createPaymentStoreGetter } = require("../lib/bunny-payment-core");

const getPaymentStore = createPaymentStoreGetter({
  getStore: async (options) => {
    const { getStore } = await import("@netlify/blobs");
    return getStore(options);
  },
});

const handlers = createPaymentHandlers({ getStore: getPaymentStore });

exports.handler = handlers.createTransaction;
