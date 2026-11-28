/* =========================================================
   Dashboard admin: pesanan (realtime), harga & pembayaran,
   catatan internal, statistik, pencarian, ekspor CSV,
   galeri hasil karya, dan moderasi testimoni.
   Realtime memakai Supabase Realtime (WebSocket): setiap INSERT/UPDATE
   di tabel `orders` langsung muncul tanpa refresh.
   ========================================================= */
(() => {
  "use strict";

  const cfg = window.RS_SUPABASE;
  if (!window.supabase || !cfg || /ISI_/.test(cfg.url + cfg.key)) {
    document.getElementById("configError").hidden = false;
    return;
  }
  // Link undangan / reset password dari email membawa "type=invite|recovery" di URL.
  // Dibaca sebelum supabase-js membersihkan URL.
  const authLinkType = (/[#&?]type=(invite|recovery)\b/.exec(location.hash + location.search) || [])[1] || null;
  let needsPassword = Boolean(authLinkType);

  const sb = window.supabase.createClient(cfg.url, cfg.key);

  const STATUSES = [
    ["baru", "Baru"],
    ["dikonfirmasi", "Dikonfirmasi"],
    ["diproses", "Diproses"],
    ["dikirim", "Dikirim"],
    ["selesai", "Selesai"],
    ["dibatalkan", "Dibatalkan"],
  ];
  const PAY_LABEL = { belum: "Belum bayar", dp: "DP", lunas: "Lunas" };
  const DESIGN_LABELS = { full: "Upload sendiri", galeri: "Galeri", jasa: "Jasa desain" };

  const $ = (id) => document.getElementById(id);
  const loginView = $("loginView");
  const appView = $("appView");
  const listEl = $("orderList");
  const tabsEl = $("statusTabs");
  const liveBadge = $("liveBadge");
  const searchInput = $("searchInput");
  const payFilterEl = $("payFilter");
  const baseTitle = document.title;

  const orders = new Map(); // id -> order
  const drafts = new Map(); // "id:field" -> nilai input yang belum disimpan
  let filter = "semua";
  let channel = null;
  let unseen = 0;

  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
    );
  const safeUrl = (u) => (/^https:\/\//.test(u || "") ? esc(u) : "");
  const code = (o) => "RS-" + o.id.slice(0, 8).toUpperCase();
  const rupiah = (n) => "Rp" + Math.round(Number(n) || 0).toLocaleString("id-ID");
  const fmtTime = (v) =>
    new Date(v).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" });
  const fmtDate = (v) =>
    v ? new Date(`${v}T00:00:00`).toLocaleDateString("id-ID", { dateStyle: "long" }) : "-";
  const waLink = (p) => {
    const d = String(p || "").replace(/\D/g, "");
    return "https://wa.me/" + (d.startsWith("0") ? "62" + d.slice(1) : d);
  };
  const statusLabel = (s) => (STATUSES.find(([k]) => k === s) || [s, s])[1];
  const hasNewProof = (o) =>
    Boolean(o.proof_uploaded_at) && o.payment_status !== "lunas";

  let toastTimer = null;
  function toast(msg, isError = false) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.toggle("is-error", isError);
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 3500);
  }

  /* =======================================================
     Tampilan (Pesanan / Galeri / Testimoni)
     ======================================================= */

  const VIEWS = { orders: $("ordersView"), gallery: $("galleryView"), reviews: $("reviewsView") };
  let view = "orders";

  $("viewTabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-view]");
    if (!b) return;
    view = b.dataset.view;
    $("viewTabs").querySelectorAll("[data-view]").forEach((x) => x.classList.toggle("is-active", x === b));
    Object.entries(VIEWS).forEach(([k, el]) => (el.hidden = k !== view));
    if (view === "gallery") loadGallery();
    if (view === "reviews") loadReviews();
  });

  /* =======================================================
     Pesanan: render
     ======================================================= */

  function matchesSearch(o, q) {
    if (!q) return true;
    const digits = q.replace(/\D/g, "");
    const hay = [code(o), o.customer_name, o.customer_email, o.product, o.model, o.address, o.color_name]
      .join(" ")
      .toLowerCase();
    if (hay.includes(q)) return true;
    if (digits.length >= 4) {
      const phone = String(o.customer_phone || "").replace(/\D/g, "").replace(/^62/, "0");
      return phone.includes(digits.replace(/^62/, "0"));
    }
    return false;
  }

  function filteredOrders({ ignoreStatus = false } = {}) {
    const q = searchInput.value.trim().toLowerCase();
    const pay = payFilterEl.value;
    return [...orders.values()]
      .filter((o) => ignoreStatus || filter === "semua" || o.status === filter)
      .filter((o) => !pay || (pay === "bukti" ? hasNewProof(o) : o.payment_status === pay))
      .filter((o) => matchesSearch(o, q))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  function renderTabs() {
    const all = filteredOrders({ ignoreStatus: true });
    const count = (s) => all.filter((o) => o.status === s).length;
    tabsEl.innerHTML = [["semua", "Semua", all.length], ...STATUSES.map(([k, l]) => [k, l, count(k)])]
      .map(
        ([k, l, n]) =>
          `<button type="button" data-filter="${k}" class="${k === filter ? "is-active" : ""}">${l} <b>${n}</b></button>`
      )
      .join("");
  }

  function renderStats() {
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
    const all = [...orders.values()];
    const month = all.filter((o) => o.created_at >= monthStart && o.status !== "dibatalkan");
    const active = all.filter((o) => !["selesai", "dibatalkan"].includes(o.status));
    const omzet = month.reduce((a, o) => a + (Number(o.price_total) || 0), 0);
    const outstanding = all
      .filter((o) => o.status !== "dibatalkan" && o.price_total != null)
      .reduce((a, o) => a + Math.max(0, (Number(o.price_total) || 0) - (Number(o.paid_amount) || 0)), 0);
    const pcs = month.reduce((a, o) => a + (Number(o.total_qty) || 0), 0);

    const byProduct = {};
    month.forEach((o) => (byProduct[o.product] = (byProduct[o.product] || 0) + (Number(o.total_qty) || 0)));
    const top = Object.entries(byProduct).sort((a, b) => b[1] - a[1]).slice(0, 3);
    const maxTop = top[0] ? top[0][1] : 1;
    const monthName = now.toLocaleDateString("id-ID", { month: "long" });

    const tile = (tone, icon, label, value, sub = "") =>
      `<div class="stat-tile tone-${tone}"><span class="stat-icon"><i class="fas ${icon}"></i></span><div><span class="stat-label">${label}</span><strong>${value}</strong>${sub ? `<small>${sub}</small>` : ""}</div></div>`;

    const newCount = all.filter((o) => o.status === "baru").length;
    const proofCount = all.filter(hasNewProof).length;
    renderWelcome(newCount, proofCount, active.length);

    $("statsGrid").innerHTML =
      tile("navy", "fa-receipt", `Pesanan ${monthName}`, month.length, `${pcs.toLocaleString("id-ID")} pcs`) +
      tile("sky", "fa-gears", "Pesanan aktif", active.length, `${newCount} menunggu konfirmasi`) +
      tile("green", "fa-sack-dollar", `Omzet ${monthName}`, rupiah(omzet), "dari harga yang sudah ditetapkan") +
      tile("amber", "fa-hourglass-half", "Belum terbayar", rupiah(outstanding), `${proofCount} bukti bayar perlu dicek`) +
      `<div class="stat-tile stat-top"><span class="stat-label">Produk terlaris ${monthName}</span>${
        top.length
          ? top
              .map(
                ([p, n]) =>
                  `<div class="top-row"><span>${esc(p)}</span><span class="top-bar"><i style="width:${Math.max(6, (n / maxTop) * 100)}%"></i></span><b>${n} pcs</b></div>`
              )
              .join("")
          : '<small>Belum ada data bulan ini.</small>'
      }</div>`;
  }

  let adminName = "Admin";

  function renderWelcome(newCount, proofCount, activeCount) {
    const h = new Date().getHours();
    const greet = h < 11 ? "Selamat pagi" : h < 15 ? "Selamat siang" : h < 18 ? "Selamat sore" : "Selamat malam";
    $("welcomeDate").textContent = new Date().toLocaleDateString("id-ID", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    $("welcomeTitle").textContent = `${greet}, ${adminName} 👋`;
    const parts = [];
    if (newCount) parts.push(`<b>${newCount}</b> pesanan baru menunggu konfirmasi`);
    if (proofCount) parts.push(`<b>${proofCount}</b> bukti bayar perlu dicek`);
    $("welcomeText").innerHTML = parts.length
      ? `Hari ini ada ${parts.join(" dan ")}. Total ${activeCount} pesanan sedang berjalan.`
      : orders.size
        ? `Semua pesanan baru sudah ditangani. ${activeCount} pesanan sedang berjalan.`
        : "Belum ada pesanan. Pesanan baru akan muncul di sini secara otomatis.";
  }

  function waBadge(o) {
    if (o.wa_error) return `<span class="order-wa is-error"><i class="fas fa-triangle-exclamation"></i> WA gagal: ${esc(o.wa_error)}</span>`;
    if (o.status !== "baru") {
      return o.wa_status_notified === o.status
        ? `<span class="order-wa"><i class="fab fa-whatsapp"></i> Status "${statusLabel(o.status)}" terkirim ke pembeli</span>`
        : `<span class="order-wa is-pending"><i class="fas fa-clock"></i> Status "${statusLabel(o.status)}" belum terkirim ke WA pembeli</span>`;
    }
    if (o.wa_admin_sent_at) return `<span class="order-wa"><i class="fab fa-whatsapp"></i> Notifikasi WA terkirim</span>`;
    return `<span class="order-wa is-pending"><i class="fas fa-clock"></i> Menunggu notifikasi WA</span>`;
  }

  function payBadge(o) {
    if (o.price_total == null) {
      return `<span class="pay-badge is-none"><i class="fas fa-tag"></i> Harga belum ditetapkan${o.estimate_total ? ` · estimasi ${rupiah(o.estimate_total)}` : ""}</span>`;
    }
    const sisa = Math.max(0, (Number(o.price_total) || 0) - (Number(o.paid_amount) || 0));
    return (
      `<span class="pay-badge is-${esc(o.payment_status)}"><i class="fas fa-wallet"></i> ${PAY_LABEL[o.payment_status] || ""} · ${rupiah(o.price_total)}${sisa ? ` · sisa ${rupiah(sisa)}` : ""}</span>` +
      (hasNewProof(o) ? ` <span class="pay-badge is-proof"><i class="fas fa-receipt"></i> Bukti bayar masuk</span>` : "")
    );
  }

  const fieldVal = (o, field) => {
    const key = `${o.id}:${field}`;
    return drafts.has(key) ? drafts.get(key) : o[field] ?? "";
  };

  function paymentHtml(o) {
    const proof = safeUrl(o.payment_proof_url);
    return `
      <section class="order-pay">
        <h4><i class="fas fa-wallet"></i> Harga &amp; Pembayaran</h4>
        ${o.estimate_total ? `<p class="order-hint">Estimasi dari website: <b>${rupiah(o.estimate_total)}</b></p>` : ""}
        <div class="pay-fields">
          <label>Total harga (Rp)<input type="number" min="0" step="500" class="input" data-field="price_total" value="${esc(fieldVal(o, "price_total"))}" placeholder="0" /></label>
          <label>DP diminta (Rp)<input type="number" min="0" step="500" class="input" data-field="dp_amount" value="${esc(fieldVal(o, "dp_amount"))}" placeholder="0" /></label>
          <label>Sudah dibayar (Rp)<input type="number" min="0" step="500" class="input" data-field="paid_amount" value="${esc(fieldVal(o, "paid_amount"))}" placeholder="0" /></label>
        </div>
        <div class="pay-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-action="dp50">DP 50%</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="lunas">Tandai lunas</button>
          <button type="button" class="btn btn-outline btn-sm" data-action="save-pay"><i class="fas fa-floppy-disk"></i> Simpan</button>
          <button type="button" class="btn btn-primary btn-sm" data-action="send-pay"><i class="fab fa-whatsapp"></i> Simpan &amp; kirim rincian ke WA</button>
        </div>
        ${o.price_sent_at ? `<p class="order-hint"><i class="fas fa-check"></i> Rincian harga terakhir dikirim ${fmtTime(o.price_sent_at)}</p>` : ""}
        ${
          proof
            ? `<div class="order-proof"><a href="${proof}" target="_blank" rel="noopener"><img src="${proof}" alt="Bukti bayar" loading="lazy" /></a><span>Bukti bayar diunggah ${fmtTime(o.proof_uploaded_at)}</span></div>`
            : ""
        }
      </section>
      <section class="order-note">
        <h4><i class="fas fa-note-sticky"></i> Catatan internal <small>(tidak terlihat pembeli)</small></h4>
        <textarea class="input" rows="2" maxlength="2000" data-field="admin_note" placeholder="Mis. bahan sudah dipesan, tunggu revisi desain…">${esc(fieldVal(o, "admin_note"))}</textarea>
        <button type="button" class="btn btn-ghost btn-sm" data-action="save-note"><i class="fas fa-floppy-disk"></i> Simpan catatan</button>
      </section>`;
  }

  function cardHtml(o) {
    const sizes = Object.entries(o.sizes || {})
      .filter(([, n]) => n > 0)
      .map(([s, n]) => `${s}×${n}`)
      .join(", ");
    const details = Object.entries(o.details || {}).map(([k, v]) => [
      k[0].toUpperCase() + k.slice(1),
      Array.isArray(v) ? v.join(", ") : v,
    ]);
    const L = o.label;
    const rows = [
      ["Warna", `${o.color_name || "-"} (${o.color_hex || "-"})`],
      ...details,
      ...(L ? [["Label leher", `${L.type} · "${(L.brand || "BRAND KAMU").toUpperCase()}" · ${L.bgName}/${L.fgName}`]] : []),
      ["Desain", (DESIGN_LABELS[o.design_type] || "-") + (o.gallery_choice ? ` · ${o.gallery_choice}` : "")],
      ...(o.brief ? [["Brief", o.brief]] : []),
      ["Ukuran", sizes || "-"],
      ...(o.note ? [["Catatan pembeli", o.note]] : []),
      ["WhatsApp", o.customer_phone],
      ["Email", o.customer_email],
      ["Alamat", o.address],
    ];
    const files = [o.preview_url, ...(o.design_urls || []), o.label_logo_url].filter((u) => safeUrl(u));
    const preview = safeUrl(o.preview_url);

    return `
      ${preview ? `<img class="order-thumb" src="${preview}" alt="Preview ${code(o)}" loading="lazy" />` : `<div class="order-thumb order-thumb-empty"><i class="fas fa-shirt"></i></div>`}
      <div class="order-info">
        <div class="order-head"><strong>${code(o)}</strong><time datetime="${esc(o.created_at)}">${fmtTime(o.created_at)}</time></div>
        <p class="order-title">${esc(o.product)}${o.model ? " · " + esc(o.model) : ""} — ${o.total_qty} pcs</p>
        <p class="order-meta"><i class="fas fa-user"></i> ${esc(o.customer_name)} · <a href="${waLink(o.customer_phone)}" target="_blank" rel="noopener"><i class="fab fa-whatsapp"></i> Chat</a> · <i class="fas fa-calendar"></i> ${fmtDate(o.needed_date)}</p>
        <div class="order-badges">${payBadge(o)}</div>
        ${o.admin_note ? `<p class="order-note-preview"><i class="fas fa-note-sticky"></i> ${esc(o.admin_note)}</p>` : ""}
        ${waBadge(o)}
      </div>
      <div class="order-side">
        <select class="status-select is-${o.status}" data-id="${o.id}" aria-label="Status ${code(o)}">
          ${STATUSES.map(([k, l]) => `<option value="${k}" ${k === o.status ? "selected" : ""}>${l}</option>`).join("")}
        </select>
      </div>
      <details>
        <summary>Detail, harga &amp; catatan</summary>
        <div class="order-body">
          <div>
            <dl class="order-detail">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>
            ${files.length ? `<div class="order-files">${files.map((u) => `<a href="${safeUrl(u)}" target="_blank" rel="noopener"><img src="${safeUrl(u)}" alt="File desain" loading="lazy" /></a>`).join("")}</div>` : ""}
          </div>
          <div>${paymentHtml(o)}</div>
        </div>
      </details>`;
  }

  function render(highlightId) {
    renderTabs();
    renderStats();
    const list = filteredOrders();

    // pertahankan <details> yang sedang terbuka & fokus input
    const open = new Set([...listEl.querySelectorAll("details[open]")].map((d) => d.closest(".order-card").dataset.id));
    const active = document.activeElement;
    const focusKey =
      active && active.dataset && active.dataset.field && active.closest(".order-card")
        ? [active.closest(".order-card").dataset.id, active.dataset.field, active.selectionStart]
        : null;

    listEl.replaceChildren(
      ...list.map((o) => {
        const card = document.createElement("article");
        card.className = "order-card" + (o.id === highlightId ? " is-new" : "");
        card.dataset.id = o.id;
        card.dataset.status = o.status;
        card.innerHTML = cardHtml(o);
        if (open.has(o.id)) card.querySelector("details").open = true;
        return card;
      })
    );
    if (focusKey) {
      const el = listEl.querySelector(`.order-card[data-id="${focusKey[0]}"] [data-field="${focusKey[1]}"]`);
      if (el) {
        el.focus({ preventScroll: true });
        try {
          if (focusKey[2] != null) el.setSelectionRange(focusKey[2], focusKey[2]);
        } catch (err) {
          /* input number tidak mendukung selection */
        }
      }
    }
    $("emptyState").hidden = list.length > 0;
    $("emptyState").textContent = orders.size ? "Tidak ada pesanan yang cocok dengan filter." : "Belum ada pesanan.";
  }

  /* =======================================================
     Pesanan: data & realtime
     ======================================================= */

  async function loadOrders() {
    const { data, error } = await sb
      .from("orders")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(1000);
    if (error) {
      console.error(error);
      return;
    }
    orders.clear();
    data.forEach((o) => orders.set(o.id, o));
    render();
  }

  function setLive(on, text) {
    liveBadge.classList.toggle("is-on", on);
    liveBadge.querySelector("span").textContent = text;
  }

  function beep() {
    try {
      const ac = new AudioContext();
      const o = ac.createOscillator();
      const g = ac.createGain();
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.15, ac.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + 0.4);
      o.connect(g).connect(ac.destination);
      o.start();
      o.stop(ac.currentTime + 0.4);
    } catch (err) {
      /* browser memblokir audio sebelum ada interaksi */
    }
  }

  function subscribe() {
    channel = sb
      .channel("admin-orders")
      .on("postgres_changes", { event: "*", schema: "public", table: "orders" }, ({ eventType, new: row, old }) => {
        if (eventType === "DELETE") {
          if (old?.id && orders.delete(old.id)) render();
          return;
        }
        if (!row?.id) return;
        const prev = orders.get(row.id);
        orders.set(row.id, row);
        if (eventType === "INSERT") {
          beep();
          if (document.hidden) {
            unseen++;
            document.title = `(${unseen}) Pesanan baru · ${baseTitle}`;
          }
          render(row.id);
        } else {
          if (prev && row.proof_uploaded_at && row.proof_uploaded_at !== prev.proof_uploaded_at) {
            beep();
            toast(`Bukti bayar baru untuk ${code(row)}`);
          }
          render();
        }
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "reviews" }, () => {
        loadReviewCount();
        if (view === "reviews") loadReviews();
      })
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          setLive(true, "Realtime aktif");
          loadOrders(); // sinkron ulang setelah (re)connect agar tidak ada yang terlewat
          loadReviewCount();
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          setLive(false, "Terputus, menyambung ulang…");
        }
      });
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      unseen = 0;
      document.title = baseTitle;
    }
  });

  tabsEl.addEventListener("click", (e) => {
    const b = e.target.closest("[data-filter]");
    if (!b) return;
    filter = b.dataset.filter;
    render();
  });

  let searchTimer = null;
  searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => render(), 150);
  });
  payFilterEl.addEventListener("change", () => render());

  /* ---------- Ubah status ---------- */

  listEl.addEventListener("change", async (e) => {
    const sel = e.target.closest(".status-select");
    if (!sel) return;
    const o = orders.get(sel.dataset.id);
    const prev = o.status;
    sel.disabled = true;
    const { error } = await sb.from("orders").update({ status: sel.value }).eq("id", o.id);
    sel.disabled = false;
    if (error) {
      sel.value = prev;
      toast("Gagal mengubah status: " + error.message, true);
      return;
    }
    // kirim WA status ke pembeli + salinan ke admin (hasilnya masuk lewat realtime)
    const { error: fnError } = await sb.functions.invoke("send-order", {
      body: { order_id: o.id, type: "status" },
    });
    if (fnError) console.warn("[RSCustom] Notifikasi status gagal:", fnError);
  });

  /* ---------- Harga, pembayaran & catatan ---------- */

  listEl.addEventListener("input", (e) => {
    const f = e.target.dataset.field;
    const card = e.target.closest(".order-card");
    if (f && card) drafts.set(`${card.dataset.id}:${f}`, e.target.value);
  });

  const toInt = (v) => {
    const n = Math.round(Number(String(v).replace(/[^\d]/g, "")));
    return Number.isFinite(n) && String(v).trim() !== "" ? n : null;
  };

  function clearDrafts(id, fields) {
    fields.forEach((f) => drafts.delete(`${id}:${f}`));
  }

  listEl.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const card = btn.closest(".order-card");
    const o = orders.get(card.dataset.id);
    const input = (f) => card.querySelector(`[data-field="${f}"]`);
    const action = btn.dataset.action;

    if (action === "dp50" || action === "lunas") {
      const total = toInt(input("price_total").value);
      if (!total) return toast("Isi total harga terlebih dahulu.", true);
      if (action === "dp50") {
        input("dp_amount").value = Math.round(total / 2 / 500) * 500;
        drafts.set(`${o.id}:dp_amount`, input("dp_amount").value);
      } else {
        input("paid_amount").value = total;
        drafts.set(`${o.id}:paid_amount`, String(total));
      }
      return;
    }

    if (action === "save-note") {
      const note = input("admin_note").value.trim();
      btn.disabled = true;
      const { error } = await sb.from("orders").update({ admin_note: note || null }).eq("id", o.id);
      btn.disabled = false;
      if (error) return toast("Gagal menyimpan catatan: " + error.message, true);
      clearDrafts(o.id, ["admin_note"]);
      toast("Catatan disimpan.");
      return;
    }

    if (action === "save-pay" || action === "send-pay") {
      const total = toInt(input("price_total").value);
      const dp = toInt(input("dp_amount").value);
      const paid = toInt(input("paid_amount").value) || 0;
      if (total == null) return toast("Isi total harga terlebih dahulu.", true);
      if (dp != null && dp > total) return toast("DP tidak boleh melebihi total harga.", true);
      if (paid > total) return toast("Jumlah dibayar melebihi total harga.", true);
      const payment_status = paid >= total && total > 0 ? "lunas" : paid > 0 ? "dp" : "belum";

      btn.disabled = true;
      const { error } = await sb
        .from("orders")
        .update({ price_total: total, dp_amount: dp, paid_amount: paid, payment_status })
        .eq("id", o.id);
      if (error) {
        btn.disabled = false;
        return toast("Gagal menyimpan harga: " + error.message, true);
      }
      clearDrafts(o.id, ["price_total", "dp_amount", "paid_amount"]);

      if (action === "send-pay") {
        const { error: fnError } = await sb.functions.invoke("send-order", {
          body: { order_id: o.id, type: "price" },
        });
        btn.disabled = false;
        if (fnError) {
          console.warn("[RSCustom] Kirim rincian harga gagal:", fnError);
          return toast("Harga tersimpan, tetapi WA gagal terkirim.", true);
        }
        toast("Harga tersimpan & rincian terkirim ke WA pembeli.");
      } else {
        btn.disabled = false;
        toast("Harga & pembayaran disimpan.");
      }
    }
  });

  /* ---------- Ekspor CSV (bisa dibuka di Excel) ---------- */

  $("exportBtn").addEventListener("click", () => {
    const list = filteredOrders();
    if (!list.length) return toast("Tidak ada pesanan untuk diekspor.", true);
    const head = [
      "Kode", "Tanggal", "Status", "Produk", "Model", "Warna", "Ukuran", "Total pcs", "Dibutuhkan",
      "Nama", "WhatsApp", "Email", "Alamat", "Estimasi", "Harga", "DP", "Dibayar", "Sisa",
      "Status bayar", "Catatan pembeli", "Catatan admin",
    ];
    const rows = list.map((o) => {
      const sizes = Object.entries(o.sizes || {}).filter(([, n]) => n > 0).map(([s, n]) => `${s}x${n}`).join(" ");
      const sisa = o.price_total != null ? Math.max(0, o.price_total - (o.paid_amount || 0)) : "";
      return [
        code(o), new Date(o.created_at).toLocaleString("id-ID"), statusLabel(o.status), o.product, o.model,
        o.color_name, sizes, o.total_qty, o.needed_date || "", o.customer_name, o.customer_phone,
        o.customer_email, o.address, o.estimate_total ?? "", o.price_total ?? "", o.dp_amount ?? "",
        o.paid_amount ?? 0, sisa, PAY_LABEL[o.payment_status] || "", o.note || "", o.admin_note || "",
      ];
    });
    const cell = (v) => {
      const s = String(v ?? "");
      // cegah formula injection di Excel
      const safe = /^[=+\-@]/.test(s) ? "'" + s : s;
      return /[";\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    // pemisah ";" agar langsung rapi di Excel berbahasa Indonesia
    const csv = "﻿" + [head, ...rows].map((r) => r.map(cell).join(";")).join("\r\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    a.download = `pesanan-rscustom-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  /* =======================================================
     Galeri hasil karya
     ======================================================= */

  const galleryForm = $("galleryForm");
  const galleryFile = $("galleryFile");
  const galleryPreview = $("galleryPreview");
  let galleryItems = [];

  galleryFile.addEventListener("change", () => {
    const f = galleryFile.files[0];
    if (galleryPreview.src) URL.revokeObjectURL(galleryPreview.src);
    galleryPreview.hidden = !f;
    $("galleryDropText").hidden = Boolean(f);
    if (f) galleryPreview.src = URL.createObjectURL(f);
  });

  async function loadGallery() {
    const { data, error } = await sb
      .from("portfolio")
      .select("*")
      .order("sort", { ascending: true })
      .order("created_at", { ascending: false });
    if (error) {
      console.error(error);
      return toast("Gagal memuat galeri: " + error.message, true);
    }
    galleryItems = data;
    renderGallery();
  }

  function renderGallery() {
    $("galleryEmpty").hidden = galleryItems.length > 0;
    $("galleryList").innerHTML = galleryItems
      .map(
        (g) => `
        <article class="gallery-admin-card ${g.published ? "" : "is-hidden"}" data-id="${g.id}">
          <img src="${safeUrl(g.image_url)}" alt="${esc(g.title)}" loading="lazy" />
          <div class="gallery-admin-info">
            <strong>${esc(g.title)}</strong>
            <span>${esc(g.category)}${g.published ? "" : " · disembunyikan"}</span>
          </div>
          <div class="gallery-admin-actions">
            <button type="button" class="btn btn-ghost btn-sm" data-g="toggle">${g.published ? '<i class="fas fa-eye-slash"></i> Sembunyikan' : '<i class="fas fa-eye"></i> Tampilkan'}</button>
            <button type="button" class="btn btn-ghost btn-sm is-danger" data-g="delete" aria-label="Hapus"><i class="fas fa-trash"></i></button>
          </div>
        </article>`
      )
      .join("");
  }

  galleryForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("galleryError");
    err.textContent = "";
    const file = galleryFile.files[0];
    const title = $("galleryTitle").value.trim();
    if (!file) return (err.textContent = "Pilih foto terlebih dahulu.");
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return (err.textContent = "Format harus PNG, JPG, atau WebP.");
    if (file.size > 5 * 1024 * 1024) return (err.textContent = "Ukuran foto maksimal 5 MB.");
    if (title.length < 2) return (err.textContent = "Isi judul foto.");

    const btn = $("galleryBtn");
    btn.disabled = true;
    try {
      const ext = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }[file.type];
      const path = `${crypto.randomUUID()}.${ext}`;
      const { error: upErr } = await sb.storage.from("portfolio").upload(path, file, { contentType: file.type });
      if (upErr) throw upErr;
      const url = sb.storage.from("portfolio").getPublicUrl(path).data.publicUrl;
      const minSort = galleryItems.reduce((m, g) => Math.min(m, g.sort), 0);
      const { error: insErr } = await sb.from("portfolio").insert({
        title,
        category: $("galleryCategory").value,
        image_url: url,
        sort: minSort - 1, // foto baru tampil paling depan
      });
      if (insErr) throw insErr;
      galleryForm.reset();
      galleryFile.dispatchEvent(new Event("change"));
      toast("Foto ditambahkan ke galeri.");
      loadGallery();
    } catch (ex) {
      err.textContent = "Gagal mengunggah: " + (ex.message || ex);
    } finally {
      btn.disabled = false;
    }
  });

  $("galleryList").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-g]");
    if (!b) return;
    const id = b.closest("[data-id]").dataset.id;
    const g = galleryItems.find((x) => x.id === id);
    if (!g) return;
    b.disabled = true;
    if (b.dataset.g === "toggle") {
      const { error } = await sb.from("portfolio").update({ published: !g.published }).eq("id", id);
      if (error) toast("Gagal: " + error.message, true);
    } else {
      if (!confirm(`Hapus "${g.title}" dari galeri? Foto akan dihapus permanen.`)) {
        b.disabled = false;
        return;
      }
      const { error } = await sb.from("portfolio").delete().eq("id", id);
      if (error) toast("Gagal menghapus: " + error.message, true);
      const path = g.image_url.split("/object/public/portfolio/")[1];
      if (!error && path) await sb.storage.from("portfolio").remove([decodeURIComponent(path)]);
    }
    loadGallery();
  });

  /* =======================================================
     Testimoni
     ======================================================= */

  let reviewFilter = "pending";
  let reviews = [];

  async function loadReviewCount() {
    const { count } = await sb.from("reviews").select("id", { count: "exact", head: true }).eq("approved", false);
    const el = $("pendingReviews");
    el.hidden = !count;
    el.textContent = count || "";
  }

  async function loadReviews() {
    const { data, error } = await sb
      .from("reviews")
      .select("*, orders(product, model, customer_name)")
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) {
      console.error(error);
      return toast("Gagal memuat testimoni: " + error.message, true);
    }
    reviews = data;
    renderReviews();
  }

  function renderReviews() {
    const list = reviews.filter((r) =>
      reviewFilter === "all" ? true : reviewFilter === "approved" ? r.approved : !r.approved
    );
    $("reviewsEmpty").hidden = list.length > 0;
    $("reviewList").innerHTML = list
      .map(
        (r) => `
        <article class="review-admin-card ${r.approved ? "is-approved" : ""}" data-id="${r.id}">
          <div class="review-admin-head">
            <span class="review-stars" aria-label="${r.rating} dari 5 bintang">${'<i class="fas fa-star"></i>'.repeat(r.rating)}${'<i class="far fa-star"></i>'.repeat(5 - r.rating)}</span>
            <time>${fmtTime(r.created_at)}</time>
          </div>
          <blockquote>${esc(r.comment)}</blockquote>
          <p class="review-admin-author"><b>${esc(r.name)}</b>${r.role ? ` · ${esc(r.role)}` : ""}<br><small>Pesanan: RS-${esc(r.order_id.slice(0, 8).toUpperCase())}${r.orders ? ` · ${esc(r.orders.product)}${r.orders.model ? " · " + esc(r.orders.model) : ""} · ${esc(r.orders.customer_name)}` : ""}</small></p>
          <div class="gallery-admin-actions">
            <button type="button" class="btn ${r.approved ? "btn-ghost" : "btn-primary"} btn-sm" data-r="toggle">${r.approved ? '<i class="fas fa-eye-slash"></i> Sembunyikan' : '<i class="fas fa-check"></i> Setujui & tampilkan'}</button>
            <button type="button" class="btn btn-ghost btn-sm is-danger" data-r="delete" aria-label="Hapus"><i class="fas fa-trash"></i></button>
          </div>
        </article>`
      )
      .join("");
  }

  $("reviewTabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-rf]");
    if (!b) return;
    reviewFilter = b.dataset.rf;
    $("reviewTabs").querySelectorAll("[data-rf]").forEach((x) => x.classList.toggle("is-active", x === b));
    renderReviews();
  });

  $("reviewList").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-r]");
    if (!b) return;
    const id = b.closest("[data-id]").dataset.id;
    const r = reviews.find((x) => x.id === id);
    if (!r) return;
    b.disabled = true;
    let error;
    if (b.dataset.r === "toggle") {
      ({ error } = await sb.from("reviews").update({ approved: !r.approved }).eq("id", id));
    } else {
      if (!confirm(`Hapus testimoni dari ${r.name}? Tindakan ini tidak bisa dibatalkan.`)) {
        b.disabled = false;
        return;
      }
      ({ error } = await sb.from("reviews").delete().eq("id", id));
    }
    if (error) toast("Gagal: " + error.message, true);
    loadReviews();
    loadReviewCount();
  });

  /* =======================================================
     Auth
     ======================================================= */

  async function showApp(session) {
    // sesudah klik link undangan / reset: wajib buat password dulu
    $("loginForm").hidden = needsPassword && Boolean(session);
    $("setPassForm").hidden = !(needsPassword && session);
    if (needsPassword && session) {
      $("setPassTitle").textContent = authLinkType === "recovery" ? "Buat password baru" : "Buat password admin";
      document.body.classList.add("is-login");
      loginView.hidden = false;
      appView.hidden = true;
      return;
    }

    const loggedIn = Boolean(session);
    if (loggedIn) {
      const email = session.user?.email || "";
      const nick = email.split("@")[0].replace(/[._-]+/g, " ").trim();
      adminName = nick ? nick.replace(/\b\w/g, (c) => c.toUpperCase()) : "Admin";
    }
    document.body.classList.toggle("is-login", !loggedIn);
    loginView.hidden = loggedIn;
    appView.hidden = !loggedIn;
    if (loggedIn && !channel) {
      subscribe();
    } else if (!loggedIn && channel) {
      await sb.removeChannel(channel);
      channel = null;
      orders.clear();
      drafts.clear();
    }
  }

  $("togglePass").addEventListener("click", () => {
    const input = $("loginPass");
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    $("togglePass").innerHTML = `<i class="fas ${show ? "fa-eye-slash" : "fa-eye"}"></i>`;
    $("togglePass").setAttribute("aria-label", show ? "Sembunyikan password" : "Tampilkan password");
  });

  $("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("loginError");
    const btn = $("loginBtn");
    err.textContent = "";
    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Memeriksa…';
    const { error } = await sb.auth.signInWithPassword({
      email: $("loginEmail").value.trim(),
      password: $("loginPass").value,
    });
    btn.disabled = false;
    btn.innerHTML = 'Masuk <i class="fas fa-arrow-right"></i>';
    if (error) err.textContent = "Email atau password salah.";
  });

  $("forgotBtn").addEventListener("click", async () => {
    const err = $("loginError");
    const email = $("loginEmail").value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      err.textContent = "Isi email admin terlebih dahulu, lalu klik Lupa password.";
      $("loginEmail").focus();
      return;
    }
    const { error } = await sb.auth.resetPasswordForEmail(email, {
      redirectTo: location.origin + location.pathname,
    });
    err.textContent = "";
    if (error) err.textContent = "Gagal mengirim email reset: " + error.message;
    else toast("Link reset password dikirim ke email (cek juga folder spam).");
  });

  $("setPassForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("setPassError");
    const p1 = $("newPass").value;
    const p2 = $("newPass2").value;
    err.textContent = "";
    if (p1.length < 8) return (err.textContent = "Password minimal 8 karakter.");
    if (p1 !== p2) return (err.textContent = "Kedua password tidak sama.");
    const btn = $("setPassBtn");
    btn.disabled = true;
    const { error } = await sb.auth.updateUser({ password: p1 });
    btn.disabled = false;
    if (error) return (err.textContent = "Gagal menyimpan password: " + error.message);
    needsPassword = false;
    $("setPassForm").reset();
    toast("Password tersimpan. Selamat datang!");
    const { data } = await sb.auth.getSession();
    showApp(data.session);
  });

  // tombol pintas di banner sambutan
  document.querySelectorAll("[data-quick]").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.dataset.quick === "baru") {
        filter = "baru";
        payFilterEl.value = "";
      } else {
        filter = "semua";
        payFilterEl.value = "bukti";
      }
      render();
      tabsEl.scrollIntoView({ behavior: "smooth", block: "start" });
    })
  );

  $("logoutBtn").addEventListener("click", () => sb.auth.signOut());

  sb.auth.onAuthStateChange((event, session) => {
    if (event === "PASSWORD_RECOVERY") needsPassword = true;
    // jalankan di luar callback agar tidak deadlock dengan auth lock supabase-js
    setTimeout(() => showApp(session), 0);
  });
})();
