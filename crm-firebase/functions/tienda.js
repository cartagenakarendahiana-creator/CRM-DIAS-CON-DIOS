// Tienda de Días con Dios: fotos de productos, página pública, costos de WhatsApp y catálogo de WhatsApp (Meta Commerce).
// - Fotos: se guardan en el bucket {proyecto}-media bajo productos/ y se ven en /api/foto/{archivo} (públicas: son publicidad).
// - Página pública: /api/tienda entrega los productos activos (sin datos internos) para tienda.html y para el catálogo.
// - Costos: lo que Meta cobra por los mensajes (pricing_analytics de la cuenta de WhatsApp), por día y tipo.
// - Catálogo: crea/conecta un catálogo de Meta a la cuenta de WhatsApp y sube los productos (items_batch).
const crypto = require("crypto");

const PUBLIC_BASE = "https://diascondios.web.app";
const MAX_FOTO = 4 * 1024 * 1024;

module.exports = function tienda({ db, admin, bucketName, GRAPH, fetchFn = (...a) => fetch(...a) }) {
  const bucket = () => admin.storage().bucket(bucketName);

  async function graph(method, path, token, body) {
    const r = await fetchFn(`${GRAPH}/${path}`, {
      method, headers: { Authorization: "Bearer " + token, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error((j.error && (j.error.error_user_msg || j.error.message)) || "Meta respondió " + r.status);
    return j;
  }

  // Foto de producto: JPEG/PNG/WebP de hasta 4 MB (la app ya la reduce a 1080 px)
  async function guardarFoto(b64, mime) {
    const buf = Buffer.from(String(b64 || ""), "base64");
    if (!buf.length) throw new Error("No llegó la foto.");
    if (buf.length > MAX_FOTO) throw new Error("La foto pesa más de 4 MB.");
    const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[mime];
    if (!ext) throw new Error("La foto debe ser JPG, PNG o WebP.");
    const name = `${Date.now().toString(36)}-${crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12)}.${ext}`;
    await bucket().file("productos/" + name).save(buf, { resumable: false, contentType: mime, metadata: { cacheControl: "public, max-age=31536000, immutable" } });
    return { url: `${PUBLIC_BASE}/api/foto/${name}` };
  }

  // Archivo para enviar por chat (PDF, Word, Excel, foto…): WhatsApp lo descarga de un enlace https.
  // El enlace lleva 24 caracteres al azar, así que solo lo conoce quien lo recibe.
  const ARCH_MIME = { pdf: "application/pdf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ppt: "application/vnd.ms-powerpoint",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", txt: "text/plain", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png" };
  async function guardarArchivo(b64, nombre) {
    const buf = Buffer.from(String(b64 || ""), "base64");
    if (!buf.length) throw new Error("No llegó el archivo.");
    if (buf.length > 7 * 1024 * 1024) throw new Error("El archivo pesa más de 7 MB.");
    const base = String(nombre || "archivo").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\w.\- ]+/g, "").trim().replace(/\s+/g, "-").slice(-80) || "archivo";
    const ext = (base.match(/\.([a-z0-9]+)$/i) || [])[1];
    const mime = ext && ARCH_MIME[ext.toLowerCase()];
    if (!mime) throw new Error("Ese tipo de archivo no se puede enviar. Usa PDF, Word, Excel, PowerPoint, texto o foto.");
    const key = crypto.randomBytes(12).toString("hex");
    await bucket().file(`archivos/${key}/${base}`).save(buf, { resumable: false, contentType: mime, metadata: { cacheControl: "private, max-age=86400" } });
    return { url: `${PUBLIC_BASE}/api/archivo/${key}/${encodeURIComponent(base)}`, filename: base, imagen: mime.startsWith("image/") };
  }

  async function servirFoto(req, res) {
    const am = String(req.path || "").match(/\/archivo\/([a-f0-9]{24})\/([^/]+)$/);
    if (am) {
      const f = bucket().file(`archivos/${am[1]}/${decodeURIComponent(am[2])}`);
      const [ok] = await f.exists();
      if (!ok) return res.sendStatus(404);
      const [meta] = await f.getMetadata();
      res.set("Content-Type", meta.contentType || "application/octet-stream");
      res.set("Cache-Control", "private, max-age=86400");
      res.set("X-Robots-Tag", "noindex");
      return f.createReadStream().on("error", () => res.end()).pipe(res);
    }
    const name = String(req.path || "").split("/").pop();
    if (!/^[a-z0-9]+-[a-f0-9]{12}\.(jpg|png|webp)$/.test(name)) return res.sendStatus(404);
    const f = bucket().file("productos/" + name);
    const [ok] = await f.exists();
    if (!ok) return res.sendStatus(404);
    const [meta] = await f.getMetadata();
    res.set("Content-Type", meta.contentType || "image/jpeg");
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    f.createReadStream().on("error", () => res.end()).pipe(res);
  }

  // Lo que se muestra al público (página de la tienda y catálogo de WhatsApp)
  const publico = p => ({ id: p.id, name: p.name || "", price: Math.round(Number(p.priceRetail) || 0), desc: p.desc || "",
    image: p.image || "", category: p.category || "", available: p.available !== false });
  async function activos() {
    const snap = await db.collection("products").get();
    return snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(p => p.active !== false && p.dcd === true && p.name)
      .sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || String(a.name).localeCompare(String(b.name)));
  }
  async function listaPublica() { return (await activos()).map(publico); }

  // Costos de WhatsApp entre dos fechas (ms). Devuelve { moneda, total, dias: [{ dia, costo, mensajes, porTipo }] }
  async function costos({ token, waba, desde, hasta }) {
    const start = Math.floor(desde / 1000), end = Math.floor(hasta / 1000);
    const f = `pricing_analytics.start(${start}).end(${end}).granularity(DAILY).dimensions(["PRICING_CATEGORY","PRICING_TYPE"])`;
    const [j, w] = await Promise.all([graph("GET", `${waba}?fields=${encodeURIComponent(f)}`, token), graph("GET", `${waba}?fields=currency`, token).catch(() => ({}))]);
    const pts = (((j.pricing_analytics || {}).data || [])[0] || {}).data_points || [];
    const byDay = {}, porTipo = {};
    const add = (o, cat, costo, vol, gratis) => { const t = o[cat] || (o[cat] = { costo: 0, mensajes: 0, gratis: 0 }); t.costo += costo; t.mensajes += vol; t.gratis += gratis; };
    for (const p of pts) {
      const dia = new Date((p.start || 0) * 1000 - 5 * 3600 * 1000).toISOString().slice(0, 10); // día en Colombia
      const d = byDay[dia] || (byDay[dia] = { dia, costo: 0, mensajes: 0, gratis: 0, porTipo: {} });
      const cat = String(p.pricing_category || "OTRO").toLowerCase(), costo = Number(p.cost) || 0, vol = Number(p.volume) || 0;
      const gratis = /^FREE/i.test(String(p.pricing_type || "")) ? vol : 0; // FREE_CUSTOMER_SERVICE / FREE_ENTRY_POINT: no se cobran
      d.costo += costo; d.mensajes += vol; d.gratis += gratis;
      add(d.porTipo, cat, costo, vol, gratis); add(porTipo, cat, costo, vol, gratis);
    }
    const dias = Object.values(byDay).sort((a, b) => b.dia.localeCompare(a.dia));
    const sum = k => dias.reduce((s, d) => s + d[k], 0);
    return { moneda: w.currency || "COP", total: sum("costo"), mensajes: sum("mensajes"), gratis: sum("gratis"), porTipo, dias };
  }

  // Catálogo de WhatsApp: si no hay uno, se crea en el portfolio dueño de la cuenta y se conecta al número
  async function conectarCatalogo({ token, waba, phoneId, catalogId: dado }) {
    const cfg = (await db.doc("settings/tienda").get()).data() || {};
    let catalogId = dado || cfg.catalogId; // dado: un catálogo que ya creaste en el Administrador de ventas de Meta
    if (!catalogId) {
      const ob = await graph("GET", `${waba}?fields=owner_business_info`, token);
      const biz = ob.owner_business_info && ob.owner_business_info.id;
      if (!biz) throw new Error("No se encontró el portfolio comercial de la cuenta de WhatsApp.");
      const c = await graph("POST", `${biz}/owned_product_catalogs`, token, { name: "Tienda Días con Dios", vertical: "commerce" });
      catalogId = c.id;
    }
    await graph("POST", `${waba}/product_catalogs`, token, { catalog_id: catalogId });
    if (phoneId) await graph("POST", `${phoneId}/whatsapp_commerce_settings?is_catalog_visible=true&is_cart_enabled=true`, token);
    await db.doc("settings/tienda").set({ catalogId, conectadoAt: Date.now(), error: admin.firestore.FieldValue.delete() }, { merge: true });
    return { catalogId };
  }

  // Sube/actualiza todos los productos y quita del catálogo los que se borraron o desactivaron
  async function sincronizar({ token }) {
    const cfg = (await db.doc("settings/tienda").get()).data() || {};
    if (!cfg.catalogId) throw new Error("Primero conecta el catálogo de WhatsApp.");
    const snap = await db.collection("products").get();
    const all = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(p => p.dcd === true);
    const vivos = all.filter(p => p.active !== false && p.name && p.image && Number(p.priceRetail) > 0);
    const subidos = new Set(cfg.enCatalogo || []);
    const requests = vivos.map(p => ({ method: "UPDATE", data: {
      id: p.id, title: String(p.name).slice(0, 150), description: String(p.desc || p.name).slice(0, 5000),
      availability: p.available === false ? "out of stock" : "in stock", condition: "new",
      price: `${Math.round(Number(p.priceRetail))} COP`, link: `${PUBLIC_BASE}/tienda.html#${p.id}`, image_link: p.image, brand: "Días con Dios",
    } }));
    const vivosIds = new Set(vivos.map(p => p.id));
    for (const id of subidos) if (!vivosIds.has(id)) requests.push({ method: "DELETE", data: { id } });
    for (let i = 0; i < requests.length; i += 100)
      await graph("POST", `${cfg.catalogId}/items_batch`, token, { item_type: "PRODUCT_ITEM", allow_upsert: true, requests: requests.slice(i, i + 100) });
    await db.doc("settings/tienda").set({ enCatalogo: [...vivosIds], sincronizadoAt: Date.now(), subidos: vivos.length, sinFotoOPrecio: all.filter(p => p.active !== false && !vivosIds.has(p.id)).length }, { merge: true });
    return { subidos: vivos.length, quitados: requests.filter(r => r.method === "DELETE").length, omitidos: all.filter(p => p.active !== false && !vivosIds.has(p.id)).length };
  }

  return { guardarFoto, guardarArchivo, servirFoto, listaPublica, costos, conectarCatalogo, sincronizar, publico };
};
