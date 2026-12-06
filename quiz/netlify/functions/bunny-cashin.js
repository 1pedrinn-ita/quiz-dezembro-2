const {
  createPaymentHandlers,
  createPaymentStoreGetter,
} = require("../lib/bunny-payment-core");

const getPaymentStore = createPaymentStoreGetter({
  getStore: async (options) => {
    console.info("[Bunny Pay] Blobs SDK import started.", {
      stage: "import @netlify/blobs",
      connectLambdaExecuted: false,
      storeName: options.name,
      mode: "api",
    });
    const { getStore } = await import("@netlify/blobs");
    console.info("[Bunny Pay] Blobs API getStore started.", {
      stage: "getStore",
      connectLambdaExecuted: false,
      storeName: options.name,
      mode: "api",
    });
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
