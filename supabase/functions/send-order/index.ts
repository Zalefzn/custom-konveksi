// Supabase Edge Function: kirim notifikasi pesanan ke WhatsApp via Fonnte.
//
// Dipanggil dari website setelah pesanan tersimpan: POST { order_id }.
// Dipanggil dari dashboard admin setelah status diubah: POST { order_id, type: "status" }
// (wajib token login admin) → WA pemberitahuan ke pembeli + salinan ke admin.
// Data pesanan dibaca ulang dari database (bukan dari body request), dan pesan
// hanya dikirim SEKALI per pesanan, jadi endpoint ini aman walau dipanggil berulang.
//
// Secrets (supabase secrets set ...):
//   FONNTE_TOKEN               token device Fonnte (wajib)
//   ADMIN_WA                   nomor WA admin penerima pesanan, mis. 6281234567890 (wajib)
//   SEND_CUSTOMER_CONFIRMATION "true" untuk kirim WA konfirmasi ke pembeli (default true)
//   FONNTE_ATTACHMENT          "true" bila paket Fonnte mendukung lampiran gambar (default false)
//   SITE_URL                   alamat website, untuk link lacak pesanan (default https://custom-konveksi.vercel.app)
//   PAYMENT_INFO               info rekening/pembayaran yang ikut di WA rincian harga, mis.
//                              "BCA 1234567890 a.n. RSCustom" (opsional, pakai \n untuk baris baru)
//
// Tipe request lain:
//   { order_id, type: "price" }  (admin) kirim rincian harga, DP & cara bayar ke pembeli
//   { order_id, type: "proof" }  (publik) beri tahu admin bahwa pembeli mengunggah bukti bayar

import { createClient } from "jsr:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_AGE_MS = 30 * 60 * 1000; // hanya pesanan yang dibuat <30 menit lalu

const env = (k: string) => Deno.env.get(k) ?? "";
const flag = (k: string, def: boolean) => {
  const v = env(k).toLowerCase();
  return v ? v === "true" || v === "1" : def;
};

const normalizePhone = (p: string) => {
  const d = p.replace(/\D/g, "");
  return d.startsWith("0") ? "62" + d.slice(1) : d;
};

const formatDate = (v: string | null) =>
  v
    ? new Date(`${v}T00:00:00`).toLocaleDateString("id-ID", {
        day: "numeric",
        month: "long",
        year: "numeric",
      })
    : "-";

const DESIGN_LABELS: Record<string, string> = {
  full: "Upload desain sendiri",
  galeri: "Pilih dari galeri",
  jasa: "Jasa desain",
};

// deno-lint-ignore no-explicit-any
type Order = Record<string, any>;

const orderCode = (o: Order) => "RS-" + String(o.id).slice(0, 8).toUpperCase();

const siteUrl = () => (env("SITE_URL") || "https://custom-konveksi.vercel.app").replace(/\/+$/, "");
const trackLink = (o: Order) => `${siteUrl()}/cek-pesanan.html?kode=${orderCode(o)}`;
const rupiah = (n: number | null | undefined) =>
  "Rp" + Math.round(Number(n) || 0).toLocaleString("id-ID");
const PAY_LABEL: Record<string, string> = { belum: "Belum bayar", dp: "DP", lunas: "Lunas" };

function detailLines(details: Record<string, unknown>) {
  return Object.entries(details || {})
    .map(([k, v]) => {
      const val = Array.isArray(v) ? v.join(", ") : String(v ?? "");
      return val ? `• ${k[0].toUpperCase()}${k.slice(1)}: ${val}` : "";
    })
    .filter(Boolean);
}

function adminMessage(o: Order) {
  const sizes = Object.entries(o.sizes || {})
    .filter(([, n]) => Number(n) > 0)
    .map(([s, n]) => `${s} × ${n}`)
    .join(", ");

  let design = DESIGN_LABELS[o.design_type] || "-";
  if (o.design_type === "full") design += ` (${o.design_urls.length} file)`;
  if (o.design_type === "galeri" && o.gallery_choice) design += ` · ${o.gallery_choice}`;

  const L = o.label;
  const label = L
    ? `${L.type} · "${(L.brand || "BRAND KAMU").toUpperCase()}"` +
      (L.type === "Woven" ? ` · ${L.bgName}/${L.fgName}` : ` · teks ${L.fgName}`)
    : null;

  const lines = [
    `🧾 *PESANAN BARU ${orderCode(o)}*`,
    "",
    "*Produk*",
    `• ${o.product}${o.model ? " · " + o.model : ""}`,
    `• Warna: ${o.color_name || "-"} (${o.color_hex || "-"})`,
    ...detailLines(o.details),
    ...(label ? [`• Label leher: ${label}`] : []),
    `• Desain: ${design}`,
    ...(o.brief ? [`• Brief: ${o.brief}`] : []),
    "",
    "*Jumlah*",
    `• Ukuran: ${sizes || "-"}`,
    `• Total: *${o.total_qty} pcs*`,
    ...(o.estimate_total ? [`• Estimasi harga web: ${rupiah(o.estimate_total)}`] : []),
    `• Dibutuhkan: ${formatDate(o.needed_date)}`,
    ...(o.note ? [`• Catatan: ${o.note}`] : []),
    "",
    "*Pemesan*",
    `• Nama: ${o.customer_name}`,
    `• WA: wa.me/${normalizePhone(o.customer_phone)}`,
    `• Email: ${o.customer_email}`,
    `• Alamat: ${o.address}`,
  ];

  const files = [
    ...(o.preview_url ? [`• Preview: ${o.preview_url}`] : []),
    ...o.design_urls.map((u: string, i: number) => `• File desain ${i + 1}: ${u}`),
    ...(o.label_logo_url ? [`• Logo label: ${o.label_logo_url}`] : []),
  ];
  if (files.length) lines.push("", "*File*", ...files);

  return lines.join("\n");
}

function customerMessage(o: Order) {
  return [
    `Halo ${o.customer_name} 👋`,
    "",
    `Pesanan kamu *${orderCode(o)}* sudah kami terima:`,
    `• ${o.product}${o.model ? " · " + o.model : ""} — ${o.total_qty} pcs`,
    `• Dibutuhkan: ${formatDate(o.needed_date)}`,
    ...(o.estimate_total ? [`• Estimasi harga: ${rupiah(o.estimate_total)} (harga final dari admin)`] : []),
    "",
    "Admin RSCustom akan segera menghubungi kamu untuk konfirmasi harga & detail pesanan.",
    "",
    `Pantau status pesanan kapan saja di:\n${trackLink(o)}`,
    "",
    "Terima kasih! 🙏",
  ].join("\n");
}

async function fonnteSend(target: string, message: string, fileUrl?: string) {
  const body = new FormData();
  body.set("target", target);
  body.set("message", message);
  body.set("countryCode", "62");
  if (fileUrl) body.set("url", fileUrl);

  const res = await fetch("https://api.fonnte.com/send", {
    method: "POST",
    headers: { Authorization: env("FONNTE_TOKEN") },
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.status !== true) {
    throw new Error(`Fonnte: ${data.reason || data.detail || res.status}`);
  }
  return data;
}

/* ---------- Notifikasi perubahan status (dipicu admin) ---------- */

const STATUS_LABEL: Record<string, string> = {
  baru: "Baru",
  dikonfirmasi: "Dikonfirmasi",
  diproses: "Diproses",
  dikirim: "Dikirim",
  selesai: "Selesai",
  dibatalkan: "Dibatalkan",
};

const STATUS_BODY: Record<string, string> = {
  dikonfirmasi:
    "sudah *dikonfirmasi* oleh admin ✅\nTim kami akan segera menyiapkan produksi. Detail harga & pembayaran akan dikirim admin melalui chat ini.",
  diproses: "sedang *diproduksi* 🧵\nKami akan mengabari kamu lagi saat pesanan dikirim.",
  dikirim: "sudah *dikirim* 🚚\nMohon ditunggu, pesanan sedang dalam perjalanan ke alamat kamu.",
  selesai: "sudah *selesai* 🎉\nTerima kasih sudah memesan di RSCustom. Ditunggu pesanan berikutnya!",
  dibatalkan:
    "*dibatalkan* ❌\nBila ada pertanyaan, silakan balas pesan ini untuk menghubungi admin.",
};

function statusCustomerMessage(o: Order) {
  const lines = [
    `Halo ${o.customer_name} 👋`,
    "",
    `Pesanan kamu *${orderCode(o)}* (${o.product}${o.model ? " · " + o.model : ""} — ${o.total_qty} pcs) ${STATUS_BODY[o.status]}`,
    "",
  ];
  if (o.status === "selesai") {
    lines.push(`Boleh minta waktunya sebentar untuk memberi ulasan? ⭐\n${trackLink(o)}`);
  } else {
    lines.push(`Cek status pesanan: ${trackLink(o)}`);
  }
  return lines.join("\n");
}

function priceCustomerMessage(o: Order) {
  const total = Number(o.price_total) || 0;
  const paid = Number(o.paid_amount) || 0;
  const lines = [
    `Halo ${o.customer_name} 👋`,
    "",
    `Berikut rincian harga pesanan *${orderCode(o)}*:`,
    `• ${o.product}${o.model ? " · " + o.model : ""} — ${o.total_qty} pcs`,
    `• Total harga: *${rupiah(total)}*`,
    ...(o.dp_amount ? [`• DP: ${rupiah(o.dp_amount)}`] : []),
    ...(paid ? [`• Sudah dibayar: ${rupiah(paid)}`] : []),
    `• Sisa pembayaran: *${rupiah(Math.max(0, total - paid))}*`,
    `• Status pembayaran: ${PAY_LABEL[o.payment_status] || o.payment_status}`,
  ];
  const info = env("PAYMENT_INFO").replace(/\\n/g, "\n").trim();
  if (info && o.payment_status !== "lunas") lines.push("", "*Cara pembayaran*", info);
  lines.push(
    "",
    o.payment_status === "lunas"
      ? "Pembayaran sudah lunas, terima kasih! 🙏"
      : `Setelah transfer, unggah bukti pembayaran di:\n${trackLink(o)}`,
  );
  return lines.join("\n");
}

function statusAdminMessage(o: Order, customerOk: boolean) {
  return [
    `📣 *UPDATE ${orderCode(o)}* → ${STATUS_LABEL[o.status] || o.status}`,
    `• Pembeli: ${o.customer_name} (wa.me/${normalizePhone(o.customer_phone)})`,
    customerOk
      ? "• Notifikasi status sudah terkirim ke pembeli ✅"
      : "• ⚠️ Notifikasi ke pembeli GAGAL terkirim, mohon hubungi manual",
  ].join("\n");
}

// Kembalikan Response error bila pemanggil bukan admin yang login, null bila admin.
// deno-lint-ignore no-explicit-any
async function requireAdmin(db: any, req: Request): Promise<Response | null> {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: userData } = await db.auth.getUser(token);
  const userId = userData?.user?.id;
  if (!userId) return json({ error: "Harus login sebagai admin" }, 401);
  const { data: admin } = await db.from("admins").select("user_id").eq("user_id", userId).maybeSingle();
  if (!admin) return json({ error: "Bukan admin" }, 403);
  return null;
}

/* ---------- Rincian harga & pembayaran (dipicu admin) ---------- */

// deno-lint-ignore no-explicit-any
async function handlePrice(db: any, req: Request, orderId: string) {
  const denied = await requireAdmin(db, req);
  if (denied) return denied;

  const { data: order, error } = await db.from("orders").select("*").eq("id", orderId).maybeSingle();
  if (error) return json({ error: error.message }, 500);
  if (!order) return json({ error: "Pesanan tidak ditemukan" }, 404);
  if (order.price_total == null) return json({ error: "Isi total harga terlebih dahulu" }, 400);

  try {
    await fonnteSend(normalizePhone(order.customer_phone), priceCustomerMessage(order));
  } catch (e) {
    const msg = `harga: ${(e as Error).message}`;
    await db.from("orders").update({ wa_error: msg }).eq("id", orderId);
    return json({ ok: false, errors: [msg] }, 502);
  }
  await db
    .from("orders")
    .update({ price_sent_at: new Date().toISOString(), wa_error: null })
    .eq("id", orderId);
  return json({ ok: true });
}

/* ---------- Bukti pembayaran diunggah pembeli ---------- */

// deno-lint-ignore no-explicit-any
async function handleProof(db: any, orderId: string) {
  const { data: current, error: readErr } = await db
    .from("orders")
    .select("proof_uploaded_at, proof_notified_at")
    .eq("id", orderId)
    .maybeSingle();
  if (readErr) return json({ error: readErr.message }, 500);
  if (!current?.proof_uploaded_at) return json({ ok: true, skipped: true });
  if (
    current.proof_notified_at &&
    new Date(current.proof_notified_at) >= new Date(current.proof_uploaded_at)
  ) {
    return json({ ok: true, skipped: true });
  }

  // Klaim atomik: tiap unggahan bukti hanya diberitahukan sekali
  let q = db
    .from("orders")
    .update({ proof_notified_at: new Date().toISOString() })
    .eq("id", orderId)
    .eq("proof_uploaded_at", current.proof_uploaded_at);
  q = current.proof_notified_at
    ? q.eq("proof_notified_at", current.proof_notified_at)
    : q.is("proof_notified_at", null);
  const { data: order, error } = await q.select().maybeSingle();
  if (error) return json({ error: error.message }, 500);
  if (!order) return json({ ok: true, skipped: true });

  const message = [
    `💸 *BUKTI BAYAR ${orderCode(order)}*`,
    `• Pembeli: ${order.customer_name} (wa.me/${normalizePhone(order.customer_phone)})`,
    `• Total harga: ${rupiah(order.price_total)} · DP: ${rupiah(order.dp_amount)}`,
    `• Tercatat dibayar: ${rupiah(order.paid_amount)}`,
    `• Bukti: ${order.payment_proof_url}`,
    "",
    "Cek mutasi rekening lalu perbarui jumlah dibayar di dashboard admin.",
  ].join("\n");

  const attach = flag("FONNTE_ATTACHMENT", false) ? order.payment_proof_url : undefined;
  try {
    await fonnteSend(env("ADMIN_WA"), message, attach);
  } catch (e) {
    try {
      if (!attach) throw e;
      await fonnteSend(env("ADMIN_WA"), message);
    } catch (e2) {
      // gagal → kembalikan penanda agar bisa dicoba lagi
      await db.from("orders").update({ proof_notified_at: current.proof_notified_at }).eq("id", orderId);
      return json({ ok: false, errors: [`bukti: ${(e2 as Error).message}`] }, 502);
    }
  }
  return json({ ok: true });
}

// deno-lint-ignore no-explicit-any
async function handleStatus(db: any, req: Request, orderId: string) {
  // hanya admin yang login yang boleh memicu notifikasi status
  const denied = await requireAdmin(db, req);
  if (denied) return denied;

  const { data: current, error: readErr } = await db
    .from("orders")
    .select("status")
    .eq("id", orderId)
    .maybeSingle();
  if (readErr) return json({ error: readErr.message }, 500);
  if (!current) return json({ error: "Pesanan tidak ditemukan" }, 404);
  if (!STATUS_BODY[current.status]) return json({ ok: true, skipped: true });

  // Klaim atomik: status yang sama hanya dikirim sekali
  const { data: order, error } = await db
    .from("orders")
    .update({ wa_status_notified: current.status })
    .eq("id", orderId)
    .eq("status", current.status)
    .or(`wa_status_notified.is.null,wa_status_notified.neq.${current.status}`)
    .select()
    .maybeSingle();
  if (error) return json({ error: error.message }, 500);
  if (!order) return json({ ok: true, skipped: true });

  const errors: string[] = [];
  let customerOk = true;
  try {
    await fonnteSend(normalizePhone(order.customer_phone), statusCustomerMessage(order));
  } catch (e) {
    customerOk = false;
    errors.push(`pembeli: ${(e as Error).message}`);
  }
  try {
    await fonnteSend(env("ADMIN_WA"), statusAdminMessage(order, customerOk));
  } catch (e) {
    errors.push(`admin: ${(e as Error).message}`);
  }

  await db
    .from("orders")
    .update({
      wa_error: errors.length ? `status ${order.status}: ${errors.join(" | ")}` : null,
      // gagal ke pembeli → boleh dicoba lagi dengan memilih status yang sama
      ...(customerOk ? {} : { wa_status_notified: null }),
    })
    .eq("id", orderId);

  return json({ ok: errors.length === 0, errors }, errors.length ? 502 : 200);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  if (!env("FONNTE_TOKEN") || !env("ADMIN_WA")) {
    return json({ error: "FONNTE_TOKEN / ADMIN_WA belum diset" }, 500);
  }

  const { order_id, type } = await req.json().catch(() => ({}));
  if (typeof order_id !== "string" || !UUID_RE.test(order_id)) {
    return json({ error: "order_id tidak valid" }, 400);
  }

  const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY") || env("SERVICE_KEY");
  if (!serviceKey) return json({ error: "Service key tidak tersedia" }, 500);

  const db = createClient(env("SUPABASE_URL"), serviceKey, {
    auth: { persistSession: false },
  });

  if (type === "status") return handleStatus(db, req, order_id);
  if (type === "price") return handlePrice(db, req, order_id);
  if (type === "proof") return handleProof(db, order_id);

  // Klaim pesanan secara atomik: hanya request pertama yang lolos.
  const since = new Date(Date.now() - MAX_AGE_MS).toISOString();
  const { data: order, error } = await db
    .from("orders")
    .update({ wa_admin_sent_at: new Date().toISOString() })
    .eq("id", order_id)
    .is("wa_admin_sent_at", null)
    .gte("created_at", since)
    .select()
    .maybeSingle();

  if (error) return json({ error: error.message }, 500);
  if (!order) return json({ ok: true, skipped: true }); // sudah terkirim / tidak ditemukan

  const errors: string[] = [];
  const attach = flag("FONNTE_ATTACHMENT", false) ? order.preview_url : undefined;

  try {
    await fonnteSend(env("ADMIN_WA"), adminMessage(order), attach);
  } catch (e) {
    // bila lampiran gagal, coba lagi tanpa lampiran (link gambar sudah ada di pesan)
    if (attach) {
      try {
        await fonnteSend(env("ADMIN_WA"), adminMessage(order));
      } catch (e2) {
        errors.push(`admin: ${(e2 as Error).message}`);
      }
    } else {
      errors.push(`admin: ${(e as Error).message}`);
    }
  }

  const patch: Record<string, unknown> = {};
  if (errors.length) patch.wa_admin_sent_at = null; // biar bisa dikirim ulang

  if (flag("SEND_CUSTOMER_CONFIRMATION", true) && !order.wa_customer_sent_at) {
    try {
      await fonnteSend(normalizePhone(order.customer_phone), customerMessage(order));
      patch.wa_customer_sent_at = new Date().toISOString();
    } catch (e) {
      errors.push(`pembeli: ${(e as Error).message}`);
    }
  }

  patch.wa_error = errors.length ? errors.join(" | ") : null;
  await db.from("orders").update(patch).eq("id", order_id);

  return json({ ok: errors.length === 0, errors }, errors.length ? 502 : 200);
});
