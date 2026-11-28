/* =========================================================
   Cek Pesanan (cek-pesanan.html)
   - cari pesanan via RPC `track_order` (kode + nomor WA)
   - status & pembayaran diperbarui realtime (broadcast "order-<id>")
   - unggah bukti transfer, kirim ulasan setelah pesanan selesai
   ========================================================= */
(() => {
  "use strict";

  const form = document.getElementById("trackForm");
  if (!form) return;

  const $ = (id) => document.getElementById(id);
  const codeInput = $("trackCode");
  const phoneInput = $("trackPhone");
  const btn = $("trackBtn");
  const errEl = $("trackError");
  const result = $("trackResult");

  const cfg = window.RS_SUPABASE;
  const sb =
    window.supabase && cfg && !/ISI_/.test(cfg.url + cfg.key)
      ? window.supabase.createClient(cfg.url, cfg.key)
      : null;

  const STEPS = [
    ["baru", "Diterima", "fa-inbox"],
    ["dikonfirmasi", "Dikonfirmasi", "fa-circle-check"],
    ["diproses", "Diproduksi", "fa-scissors"],
    ["dikirim", "Dikirim", "fa-truck-fast"],
    ["selesai", "Selesai", "fa-flag-checkered"],
  ];
  const PAY_LABEL = { belum: "Belum bayar", dp: "DP diterima", lunas: "Lunas" };
  const MAX_FILE = 5 * 1024 * 1024;

  const rupiah = (n) => "Rp" + Math.round(Number(n) || 0).toLocaleString("id-ID");
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
    );
  const fmtDate = (v) =>
    v ? new Date(`${v}T00:00:00`).toLocaleDateString("id-ID", { dateStyle: "long" }) : "-";
  const fmtTime = (v) =>
    v ? new Date(v).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" }) : "-";
  const normCode = (v) => {
    const hex = v.replace(/[^0-9a-f]/gi, "").slice(0, 8).toUpperCase();
    return hex ? "RS-" + hex : "";
  };
  const validPhone = (v) => /^(\+?62|0)8\d{7,12}$/.test(v.replace(/[\s-]/g, ""));

  let current = null; // { code, phone, order }
  let channel = null;
  let rating = 0;

  /* ---------- Prefill dari URL / pesanan terakhir ---------- */

  const params = new URLSearchParams(location.search);
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem("rs-last-order") || "null");
  } catch (err) {
    saved = null;
  }
  codeInput.value = normCode(params.get("kode") || "") || (saved && saved.code) || "";
  if (saved && (!params.get("kode") || normCode(params.get("kode")) === saved.code)) {
    phoneInput.value = saved.phone || "";
  }
  (codeInput.value ? phoneInput : codeInput).focus({ preventScroll: true });
  if (codeInput.value && validPhone(phoneInput.value)) lookup();

  /* ---------- Cari pesanan ---------- */

  function setError(el, msg) {
    el.innerHTML = msg ? `<i class="fas fa-circle-exclamation"></i> ${esc(msg)}` : "";
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    lookup();
  });

  async function lookup() {
    const code = normCode(codeInput.value);
    const phone = phoneInput.value.replace(/[\s-]/g, "");
    codeInput.value = code;
    if (code.length !== 11) return setError(errEl, "Kode pesanan tidak valid (contoh: RS-1A2B3C4D).");
    if (!validPhone(phone)) return setError(errEl, "Nomor WhatsApp tidak valid (contoh: 081234567890).");
    if (!sb) return setError(errEl, "Sistem belum dikonfigurasi. Silakan hubungi admin via WhatsApp.");
    setError(errEl, "");

    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Mencari…';
    const { data, error } = await sb.rpc("track_order", { p_code: code, p_phone: phone });
    btn.disabled = false;
    btn.innerHTML = '<i class="fas fa-magnifying-glass"></i> Cek Pesanan';

    if (error) {
      console.error("[RSCustom] track_order:", error);
      return setError(errEl, "Gagal memuat pesanan. Periksa koneksi lalu coba lagi.");
    }
    if (!data) {
      result.hidden = true;
      return setError(errEl, "Pesanan tidak ditemukan. Pastikan kode dan nomor WhatsApp sesuai saat memesan.");
    }

    const isNew = !current || current.order.id !== data.id;
    current = { code, phone, order: data };
    try {
      localStorage.setItem("rs-last-order", JSON.stringify({ code, phone }));
    } catch (err) {
      /* abaikan */
    }
    const url = new URL(location.href);
    url.searchParams.set("kode", code);
    history.replaceState(null, "", url);

    render(data);
    if (isNew) {
      subscribe(data.id);
      result.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  async function refresh() {
    if (!current) return;
    const { data } = await sb.rpc("track_order", { p_code: current.code, p_phone: current.phone });
    if (data) {
      current.order = data;
      render(data);
    }
  }

  function subscribe(id) {
    if (channel) sb.removeChannel(channel);
    const live = $("tLive");
    channel = sb
      .channel(`order-${id}`)
      .on("broadcast", { event: "status" }, () => refresh())
      .subscribe((s) => {
        const on = s === "SUBSCRIBED";
        live.classList.toggle("is-on", on);
        live.title = on ? "Terhubung realtime: halaman diperbarui otomatis" : "Menghubungkan…";
      });
  }

  /* ---------- Render ---------- */

  function render(o) {
    result.hidden = false;
    $("tCode").textContent = o.code;
    $("tTitle").textContent = `${o.product}${o.model ? " · " + o.model : ""}`;
    const sizes = Object.entries(o.sizes || {})
      .filter(([, n]) => n > 0)
      .map(([s, n]) => `${s}×${n}`)
      .join(", ");
    $("tMeta").innerHTML =
      `${o.total_qty} pcs${sizes ? ` (${esc(sizes)})` : ""} · ${esc(o.color_name || "-")}<br>` +
      `Dipesan ${fmtTime(o.created_at)} · Dibutuhkan ${fmtDate(o.needed_date)}`;

    const prev = $("tPreview");
    if (/^https:\/\//.test(o.preview_url || "")) {
      prev.src = o.preview_url;
      prev.hidden = false;
    } else prev.hidden = true;

    // langkah status
    const cancelled = o.status === "dibatalkan";
    const idx = STEPS.findIndex(([k]) => k === o.status);
    $("tSteps").innerHTML = STEPS.map(
      ([, label, icon], i) =>
        `<li class="${!cancelled && i < idx ? "is-done" : ""} ${!cancelled && i === idx ? "is-current" : ""}">
          <span class="track-step-dot"><i class="fas ${icon}"></i></span><span>${label}</span></li>`
    ).join("");
    $("tSteps").classList.toggle("is-cancelled", cancelled);
    $("tCancel").hidden = !cancelled;

    renderPayment(o);
    renderProof(o);
    renderReview(o);
  }

  function renderPayment(o) {
    const body = $("tPaymentBody");
    if (o.price_total == null) {
      body.innerHTML =
        `<p class="track-muted">Harga final sedang dihitung admin dan akan dikirim lewat WhatsApp.</p>` +
        (o.estimate_total
          ? `<div class="pay-row"><span>Estimasi dari website</span><strong>${rupiah(o.estimate_total)}</strong></div>`
          : "");
      return;
    }
    const total = Number(o.price_total) || 0;
    const paid = Number(o.paid_amount) || 0;
    const pct = total ? Math.min(100, Math.round((paid / total) * 100)) : 0;
    body.innerHTML = `
      <div class="pay-status is-${esc(o.payment_status)}">${PAY_LABEL[o.payment_status] || esc(o.payment_status)}</div>
      <div class="pay-row"><span>Total harga</span><strong>${rupiah(total)}</strong></div>
      ${o.dp_amount ? `<div class="pay-row"><span>DP yang diminta</span><strong>${rupiah(o.dp_amount)}</strong></div>` : ""}
      <div class="pay-row"><span>Sudah dibayar</span><strong>${rupiah(paid)}</strong></div>
      <div class="pay-bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pct}%"></span></div>
      <div class="pay-row is-total"><span>Sisa pembayaran</span><strong>${rupiah(Math.max(0, total - paid))}</strong></div>`;
  }

  function renderProof(o) {
    const box = $("tProof");
    const canUpload = o.price_total != null && o.status !== "dibatalkan" && o.payment_status !== "lunas";
    const hasProof = /^https:\/\//.test(o.payment_proof_url || "");
    box.hidden = !canUpload && !hasProof;
    if (box.hidden) return;

    $("tProofInfo").textContent = hasProof
      ? `Bukti terakhir diunggah ${fmtTime(o.proof_uploaded_at)}. Admin akan memverifikasi pembayaranmu.`
      : "Sudah transfer? Unggah bukti pembayaran agar admin bisa segera memverifikasi.";
    const link = $("tProofLink");
    link.hidden = !hasProof;
    if (hasProof) {
      link.href = o.payment_proof_url;
      link.querySelector("img").src = o.payment_proof_url;
    }
    box.querySelector(".track-upload").hidden = !canUpload;
    $("tProofBtnText").textContent = hasProof ? "Unggah Bukti Lain" : "Unggah Bukti Transfer";
  }

  $("tProofInput").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    const err = $("tProofError");
    if (!file || !current) return;
    if (!/^image\/(png|jpeg)$/.test(file.type)) return setError(err, "File harus berformat PNG atau JPG.");
    if (file.size > MAX_FILE) return setError(err, "Ukuran file maksimal 5 MB.");
    setError(err, "");

    const label = $("tProofBtnText");
    const prevText = label.textContent;
    label.textContent = "Mengunggah…";
    try {
      const id = current.order.id;
      const path = `${id}/bukti-${Date.now()}.${file.type === "image/png" ? "png" : "jpg"}`;
      const { error: upErr } = await sb.storage
        .from("order-designs")
        .upload(path, file, { contentType: file.type, upsert: false });
      if (upErr) throw upErr;
      const url = sb.storage.from("order-designs").getPublicUrl(path).data.publicUrl;
      const { error: rpcErr } = await sb.rpc("submit_payment_proof", {
        p_code: current.code,
        p_phone: current.phone,
        p_url: url,
      });
      if (rpcErr) throw rpcErr;
      // beri tahu admin via WA (kegagalan di sini tidak membatalkan unggahan)
      sb.functions.invoke("send-order", { body: { order_id: id, type: "proof" } }).catch(() => {});
      await refresh();
    } catch (ex) {
      console.error("[RSCustom] Upload bukti gagal:", ex);
      setError(err, "Gagal mengunggah bukti. Coba lagi atau kirim lewat WhatsApp admin.");
      label.textContent = prevText;
    }
  });

  /* ---------- Ulasan ---------- */

  const rateBtns = [...document.querySelectorAll("[data-rate]")];
  const paintRating = (n) =>
    rateBtns.forEach((b) => {
      const on = Number(b.dataset.rate) <= n;
      b.classList.toggle("is-on", on);
      b.setAttribute("aria-checked", String(Number(b.dataset.rate) === n));
    });
  rateBtns.forEach((b) => {
    b.setAttribute("role", "radio");
    b.addEventListener("click", () => {
      rating = Number(b.dataset.rate);
      paintRating(rating);
    });
    b.addEventListener("mouseenter", () => paintRating(Number(b.dataset.rate)));
    b.addEventListener("mouseleave", () => paintRating(rating));
  });

  function renderReview(o) {
    const box = $("tReview");
    box.hidden = o.status !== "selesai";
    if (box.hidden) return;
    $("reviewForm").hidden = o.has_review;
    $("rvThanks").hidden = !o.has_review;
    const name = $("rvName");
    if (!name.value) {
      const parts = String(o.customer_name || "").trim().split(/\s+/);
      name.value = parts.length > 1 ? `${parts[0]} ${parts[1][0].toUpperCase()}.` : parts[0] || "";
    }
  }

  $("reviewForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("rvError");
    const comment = $("rvComment").value.trim();
    const name = $("rvName").value.trim();
    if (!rating) return setError(err, "Pilih jumlah bintang terlebih dahulu.");
    if (name.length < 2) return setError(err, "Nama minimal 2 karakter.");
    if (comment.length < 10) return setError(err, "Ulasan minimal 10 karakter.");
    setError(err, "");

    const b = $("rvBtn");
    b.disabled = true;
    const { error } = await sb.rpc("submit_review", {
      p_code: current.code,
      p_phone: current.phone,
      p_name: name,
      p_role: $("rvRole").value.trim(),
      p_rating: rating,
      p_comment: comment,
    });
    b.disabled = false;
    if (error) {
      console.error("[RSCustom] submit_review:", error);
      return setError(err, error.message || "Gagal mengirim ulasan, coba lagi.");
    }
    current.order.has_review = true;
    renderReview(current.order);
  });
})();
