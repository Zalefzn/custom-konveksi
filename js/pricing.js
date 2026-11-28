/* =========================================================
   Daftar harga & kalkulator estimasi (dipakai di Order Builder).
   SEMUA ANGKA DI SINI ADALAH CONTOH — sesuaikan dengan harga asli.
   Harga final tetap ditentukan admin di dashboard.
   ========================================================= */
window.RS_PRICING = (() => {
  "use strict";

  // Harga dasar per pcs (Rupiah), sudah termasuk sablon 1 sisi standar.
  const BASE = {
    "Kaos Pendek": 65000,
    "Kaos Lengan Panjang": 75000,
    "Kaos Reglan": 75000,
    "Kaos Oversize": 85000,
    Bomber: 185000,
    "Jaket Hoodie": 165000,
    Windbreaker: 175000,
    Sweater: 140000,
    Snapback: 55000,
    Trucker: 50000,
    "Topi Polos": 40000,
    "Jersey Bola": 95000,
    "Jersey Basket": 90000,
    "Jersey eSports": 110000,
    "Jersey Custom": 100000,
  };

  // Harga awal per produk (untuk teks "mulai dari").
  const FROM = { Kaos: 65000, Jaket: 140000, Topi: 40000, Jersey: 90000 };

  // Tambahan biaya per pcs untuk ukuran besar.
  const SIZE_EXTRA = { XXL: 5000, XXXL: 10000 };

  // Tambahan biaya per pcs untuk opsi "Tambahan".
  const ADDON = {
    "Saku dada": 5000,
    "Label leher custom": 3000,
    Hangtag: 2000,
    "Nama & nomor punggung": 10000,
    "Logo sponsor": 7500,
    "Saku samping": 10000,
    "Saku dalam": 8000,
    "Label custom": 3000,
    "Bordir samping": 10000,
    "Label dalam": 3000,
  };

  // Teknik logo topi (per pcs).
  const LOGO_EXTRA = { Bordir: 8000, Patch: 10000 };

  // Biaya sekali bayar untuk jasa desain.
  const DESIGN_FEE = { jasa: 150000 };

  // Diskon grosir berdasarkan total pcs (urut dari yang terbesar).
  const TIERS = [
    { min: 100, discount: 0.15 },
    { min: 50, discount: 0.1 },
    { min: 24, discount: 0.05 },
  ];

  const rupiah = (n) => "Rp" + Math.round(Number(n) || 0).toLocaleString("id-ID");

  /**
   * Hitung estimasi harga.
   * @param {{model:string, details?:object, designType?:string, sizes:Record<string,number>}} o
   * @returns {null | {unit:number, subtotal:number, addonPerPcs:number, sizeExtra:number,
   *   discountRate:number, discount:number, designFee:number, total:number, qty:number, nextTier:null|{min:number,discount:number}}}
   */
  function estimate(o) {
    const base = BASE[o.model];
    const qty = Object.values(o.sizes || {}).reduce((a, n) => a + (Number(n) || 0), 0);
    if (!base || qty <= 0) return null;

    const d = o.details || {};
    const addonPerPcs =
      (Array.isArray(d.tambahan) ? d.tambahan : []).reduce((a, t) => a + (ADDON[t] || 0), 0) +
      (LOGO_EXTRA[d.logo] || 0);
    const sizeExtra = Object.entries(o.sizes || {}).reduce(
      (a, [s, n]) => a + (SIZE_EXTRA[s] || 0) * (Number(n) || 0),
      0
    );
    const unit = base + addonPerPcs;
    const subtotal = unit * qty + sizeExtra;
    const tier = TIERS.find((t) => qty >= t.min);
    const discountRate = tier ? tier.discount : 0;
    const discount = Math.round(subtotal * discountRate);
    const designFee = DESIGN_FEE[o.designType] || 0;
    const total = Math.round((subtotal - discount + designFee) / 500) * 500;
    const nextTier = [...TIERS].reverse().find((t) => qty < t.min) || null;

    return { unit, subtotal, addonPerPcs, sizeExtra, discountRate, discount, designFee, total, qty, nextTier };
  }

  return { BASE, FROM, SIZE_EXTRA, ADDON, TIERS, DESIGN_FEE, rupiah, estimate };
})();
