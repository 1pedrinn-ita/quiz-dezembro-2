const { createPaymentStoreGetter } = require("../lib/horizon-payment-core");
const { createTrackingHandlers } = require("../lib/tracking-core");

const getPaymentStore = createPaymentStoreGetter({
  getStore: async (options) => {
    const { getStore } = await import("@netlify/blobs");
    return getStore(options);
  },
});

const handlers = createTrackingHandlers({ getStore: getPaymentStore });

exports.handler = async (event) => {
  if (event.httpMethod === "GET") return handlers.lookup(event);
  if (event.httpMethod === "POST") return handlers.register(event);
  return {
    statusCode: 405,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
    body: JSON.stringify({ error: "Método não permitido." }),
  };
};
