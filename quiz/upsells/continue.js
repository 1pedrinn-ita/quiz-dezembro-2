(() => {
  const script = document.currentScript;
  const nextStep = script && script.dataset.next;
  if (nextStep !== "delivery" && nextStep !== "tracking") return;

  let order = null;
  for (const storageName of ["localStorage", "sessionStorage"]) {
    try {
      const raw = window[storageName].getItem("olympikus-pedido");
      if (raw) { order = JSON.parse(raw); break; }
    } catch {}
  }
  if (!order || order.status !== "paid" || !order.transactionId) return;

  const link = document.createElement("a");
  const query = new URLSearchParams({ order: order.transactionId });
  link.href = nextStep === "delivery"
    ? `/upsells/entrega-prioritaria/?${query}`
    : `/rastreio.html?${query}`;
  link.textContent = nextStep === "delivery"
    ? "Continuar sem este adicional"
    : "Ir para o rastreio";
  link.setAttribute("aria-label", link.textContent);
  Object.assign(link.style, {
    position: "fixed",
    zIndex: "9999",
    left: "50%",
    bottom: "84px",
    transform: "translateX(-50%)",
    maxWidth: "calc(100vw - 24px)",
    padding: "12px 18px",
    border: "1px solid #135b9e",
    borderRadius: "999px",
    background: "#fff",
    color: "#135b9e",
    boxShadow: "0 6px 24px #17324d26",
    font: "700 14px/1.2 system-ui, sans-serif",
    textAlign: "center",
    textDecoration: "none",
    whiteSpace: "nowrap",
  });
  document.body.appendChild(link);
})();
