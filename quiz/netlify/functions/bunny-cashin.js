const {
  createPaymentHandlers,
  createPaymentStoreGetter,
  siteIDHeaderDiagnostics,
} = require("../lib/bunny-payment-core");

const getPaymentStore = createPaymentStoreGetter({
  getStore: async (options, onGetStoreStart) => {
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
    if (typeof onGetStoreStart === "function") onGetStoreStart();
    return getStore(options);
  },
});

const handlers = createPaymentHandlers({ getStore: getPaymentStore });

exports.handler = async (event) => {
  const diagnosticRequested = event
    && event.httpMethod === "POST"
    && event.queryStringParameters
    && event.queryStringParameters["blobs-diagnostic"] === "1";

  if (diagnosticRequested) {
    const diagnostics = siteIDHeaderDiagnostics(event);
    console.info("[Bunny Pay] Temporary Blobs header diagnostic.", diagnostics);
    return {
      statusCode: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
      body: JSON.stringify({
        diagnostic: "site-id-header",
        ...diagnostics,
        paymentOperationsSkipped: true,
      }),
    };
  }

  return handlers.createTransaction(event);
};
