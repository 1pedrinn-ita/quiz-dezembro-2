(() => {
  if (window.openReceiptUpload) return;

  const endpoint = "/.netlify/functions/desvia-receipt";
  const maxBytes = 3 * 1024 * 1024;
  const accepted = ["image/png", "image/jpeg", "image/webp", "application/pdf"];
  let dialog = null;
  let activeTransactionId = "";
  let sending = false;

  function build() {
    const styles = document.createElement("style");
    styles.textContent = `
      #receipt-dialog { width:min(92vw,420px); max-width:420px; padding:0; border:0; border-radius:20px; color:#182230; background:#fff; box-shadow:0 24px 80px #0007; }
      #receipt-dialog::backdrop { background:#101820b8; backdrop-filter:blur(3px); }
      #receipt-dialog .rc-shell { padding:22px; font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
      #receipt-dialog .rc-head { display:flex; align-items:center; justify-content:space-between; gap:12px; }
      #receipt-dialog h2 { margin:0; font-size:20px; font-weight:800; color:#182230; letter-spacing:0; text-transform:none; }
      #receipt-dialog button { font:inherit; cursor:pointer; }
      #receipt-dialog .rc-close { border:0; background:transparent; color:#455366; font-size:26px; line-height:1; }
      #receipt-dialog .rc-text { margin:10px 0 16px; color:#455366; font-size:14px; }
      #receipt-dialog .rc-file { display:block; width:100%; padding:14px; border:2px dashed #cbd5df; border-radius:12px; background:#f6f9fc; color:#182230; font-size:14px; box-sizing:border-box; }
      #receipt-dialog .rc-send { width:100%; min-height:48px; margin-top:14px; border:0; border-radius:10px; background:#155b98; color:#fff; font-weight:800; }
      #receipt-dialog .rc-send:disabled { opacity:.6; cursor:wait; }
      #receipt-dialog .rc-status { margin:14px 0 0; padding:12px; border-radius:10px; font-size:14px; background:#fff4d8; color:#503b0b; }
      #receipt-dialog .rc-status[data-tone=ok] { background:#e5f6eb; color:#185c31; }
      #receipt-dialog .rc-status[data-tone=error] { background:#fdecec; color:#8a1c1c; }
      #receipt-dialog [hidden] { display:none !important; }
    `;
    document.head.appendChild(styles);

    dialog = document.createElement("dialog");
    dialog.id = "receipt-dialog";
    dialog.setAttribute("aria-labelledby", "receipt-title");
    dialog.innerHTML = `
      <form class="rc-shell" method="dialog">
        <div class="rc-head"><h2 id="receipt-title">Enviar comprovante</h2><button class="rc-close" type="button" aria-label="Fechar">×</button></div>
        <p class="rc-text">Já pagou e a tela não avançou? Envie o comprovante do PIX (print, foto ou PDF) para conferirmos o seu pagamento.</p>
        <input class="rc-file" type="file" accept="image/png,image/jpeg,image/webp,application/pdf" aria-label="Arquivo do comprovante">
        <button class="rc-send" type="submit">Enviar comprovante</button>
        <p class="rc-status" role="status" aria-live="polite" hidden></p>
      </form>
    `;
    document.body.appendChild(dialog);

    dialog.querySelector(".rc-close").addEventListener("click", () => dialog.close());
    dialog.querySelector("form").addEventListener("submit", (event) => {
      event.preventDefault();
      send();
    });
  }

  function setStatus(text, tone) {
    const node = dialog.querySelector(".rc-status");
    node.textContent = text;
    node.dataset.tone = tone || "";
    node.hidden = !text;
  }

  function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  async function send() {
    if (sending) return;
    const input = dialog.querySelector(".rc-file");
    const button = dialog.querySelector(".rc-send");
    const file = input.files && input.files[0];
    if (!file) return setStatus("Escolha o arquivo do comprovante.", "error");
    if (!accepted.includes(file.type)) return setStatus("Envie uma imagem (PNG, JPG ou WEBP) ou um PDF.", "error");
    if (file.size > maxBytes) return setStatus("O arquivo é muito grande. Envie um arquivo de até 3 MB.", "error");

    sending = true;
    button.disabled = true;
    setStatus("Enviando e conferindo o comprovante...", "");
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 20000);
    try {
      const fileBase64 = await readAsDataUrl(file);
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ transaction_id: activeTransactionId, file_base64: fileBase64, file_name: file.name }),
        signal: controller.signal,
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        setStatus(result.error || "Não foi possível enviar o comprovante agora. Tente novamente.", "error");
      } else if (result.paid) {
        setStatus("Pagamento confirmado! Você será redirecionado em instantes.", "ok");
        input.value = "";
      } else if (result.accepted) {
        setStatus("Comprovante recebido! Estamos confirmando o seu pagamento. Esta tela avança sozinha assim que a confirmação chegar.", "ok");
        input.value = "";
      } else {
        setStatus(result.error || "Não conseguimos validar este comprovante. Confira se é o comprovante deste PIX e envie novamente.", "error");
      }
    } catch {
      setStatus("Não foi possível enviar o comprovante agora. Verifique sua conexão e tente novamente.", "error");
    } finally {
      window.clearTimeout(timeout);
      sending = false;
      button.disabled = false;
    }
  }

  window.openReceiptUpload = (transactionId) => {
    if (typeof transactionId !== "string" || !transactionId) return;
    if (!dialog) build();
    if (activeTransactionId !== transactionId) {
      dialog.querySelector(".rc-file").value = "";
      setStatus("", "");
    }
    activeTransactionId = transactionId;
    if (!dialog.open) dialog.showModal();
  };
})();
