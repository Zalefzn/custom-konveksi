/* =========================================================
   Daftar harga & kalkulator estimasi (dipakai di Order Builder).
   Sumber: Price List Konfeksi Kaos (assets/image.png),
   berlaku mulai 1 Juni 2026. Harga final tetap ditentukan admin.
   Harga belum termasuk ongkos kirim.
   ========================================================= */
window.RS_PRICING = (() => {
  "use strict";

  // Harga per pcs berdasarkan jenis kaos & bahan.
  const PRICE = {
    // Kaos O-Neck lengan pendek: bahan combed + sablon plastisol (maks. A3 depan & belakang)
    "O-Neck": {
      "Combed 30s": 60000,
      "Combed 24s": 70000,
      "Combed 20s": 80000,
    },
    // Kaos Polo lengan pendek: bahan lacoste + bordir 1 titik (maks. A5)
    Polo: {
      "Lacoste Combed 30s": 85000,
      "Lacoste CVC 24s": 80000,
      "Lacoste CVC 20s": 85000,
    },
  };

  // Model kaos yang ada di daftar harga + biaya tambahan per pcs.
  const MODEL_EXTRA = {
    "Kaos Pendek": 0,
    "Kaos Lengan Panjang": 10000, // lengan panjang +Rp10.000/pcs
    "Tunik Lengan Panjang": 20000, // tunik lengan panjang +Rp20.000/pcs
  };

  // Ukuran dewasa 2XL ke atas: +Rp5.000 setiap kenaikan size.
  const SIZE_EXTRA = { XXL: 5000, XXXL: 10000 };

  // Ukuran anak (key ukuran diawali "Anak ", mis. "Anak M"): −Rp10.000/pcs.
  const KIDS_PREFIX = "Anak ";
  const KIDS_DISCOUNT = 10000;
  const isKids = (size) => String(size).startsWith(KIDS_PREFIX);

  // Minimal order untuk produksi kaos (dewasa + anak digabung).
  const MIN_ORDER = 24;

  const lineFor = (kerah) => (kerah === "Polo" ? "Polo" : "O-Neck");
  const bahanFor = (kerah) => Object.keys(PRICE[lineFor(kerah)]);
  const FROM = { Kaos: Math.min(...Object.values(PRICE["O-Neck"])) };

  const rupiah = (n) => "Rp" + Math.round(Number(n) || 0).toLocaleString("id-ID");

  /** Harga terendah per pcs sebuah model (untuk teks "Mulai Rp…"). */
  function fromPrice(model) {
    if (!(model in MODEL_EXTRA)) return null;
    return FROM.Kaos + MODEL_EXTRA[model];
  }

  /**
   * Hitung estimasi harga. Mengembalikan null bila produk/model belum ada di daftar harga.
   * @param {{product:string, model:string, details?:object, sizes:Record<string,number>}} o
   */
  function estimate(o) {
    if (o.product !== "Kaos" || !(o.model in MODEL_EXTRA)) return null;
    const qty = Object.values(o.sizes || {}).reduce((a, n) => a + (Number(n) || 0), 0);
    if (qty <= 0) return null;

    const d = o.details || {};
    const line = lineFor(d.kerah);
    const bahan = d.bahan in PRICE[line] ? d.bahan : bahanFor(d.kerah)[0];
    const base = PRICE[line][bahan];
    const modelExtra = MODEL_EXTRA[o.model];
    const unit = base + modelExtra;
    const entries = Object.entries(o.sizes || {}).map(([s, n]) => [s, Number(n) || 0]);
    const sizeExtra = entries.reduce((a, [s, n]) => a + (SIZE_EXTRA[s] || 0) * n, 0);
    const kidsQty = entries.reduce((a, [s, n]) => a + (isKids(s) ? n : 0), 0);
    const kidsDiscount = kidsQty * KIDS_DISCOUNT;
    const total = unit * qty + sizeExtra - kidsDiscount;

    return {
      line, bahan, base, modelExtra, unit, qty, sizeExtra, kidsQty, kidsDiscount, total,
      belowMin: qty < MIN_ORDER,
    };
  }

  return {
    PRICE, MODEL_EXTRA, SIZE_EXTRA, KIDS_PREFIX, KIDS_DISCOUNT, MIN_ORDER, FROM,
    bahanFor, fromPrice, isKids, rupiah, estimate,
  };
})();
