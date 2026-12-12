// Foto de perfil del número de WhatsApp (API de Meta): ver la actual y cambiarla desde el CRM.
// Meta pide subir la imagen con la carga reanudable de la app (/{app}/uploads) y luego pasar el "handle" al perfil del número.
module.exports = ({ GRAPH, fetchImpl = fetch }) => {
  const errOf = (j, r) => (j.error && (j.error.error_user_msg || j.error.message)) || "Meta respondió " + r.status;
  async function call(url, opts = {}) {
    const r = await fetchImpl(url, opts);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(errOf(j, r));
    return j;
  }
  const auth = token => ({ Authorization: "Bearer " + token });
  // Foto actual (enlace temporal de Meta) y datos públicos del perfil
  async function ver({ token, phoneId }) {
    const j = await call(`${GRAPH}/${phoneId}/whatsapp_business_profile?fields=profile_picture_url,about,description,address,email,websites,vertical`, { headers: auth(token) });
    const p = (j.data || [])[0] || {};
    return { foto: p.profile_picture_url || "", about: p.about || "", description: p.description || "", address: p.address || "", email: p.email || "",
      websites: p.websites || [], vertical: p.vertical || "" };
  }
  // Datos del perfil del negocio (lo que la gente ve al tocar el nombre en WhatsApp)
  const VERTICALS = ["UNDEFINED", "OTHER", "AUTO", "BEAUTY", "APPAREL", "EDU", "ENTERTAIN", "EVENT_PLAN", "FINANCE", "GROCERY", "GOVT", "HOTEL", "HEALTH", "NONPROFIT", "PROF_SERVICES", "RETAIL", "TRAVEL", "RESTAURANT", "ALCOHOL", "ONLINE_GAMBLING", "PHYSICAL_GAMBLING", "OTC_DRUGS"];
  async function guardar({ token, phoneId, datos = {} }) {
    const s = (v, n) => String(v || "").trim().slice(0, n);
    const body = { messaging_product: "whatsapp", about: s(datos.about, 139), description: s(datos.description, 512), address: s(datos.address, 256), email: s(datos.email, 128),
      websites: (Array.isArray(datos.websites) ? datos.websites : []).map(w => s(w, 256)).filter(w => /^https?:\/\/\S+$/.test(w)).slice(0, 2) };
    if (body.email && !/^\S+@\S+\.\S+$/.test(body.email)) throw new Error("El correo no es válido.");
    if (!body.about) delete body.about; // Meta no acepta el "Info" vacío
    if (VERTICALS.includes(datos.vertical)) body.vertical = datos.vertical;
    await call(`${GRAPH}/${phoneId}/whatsapp_business_profile`, { method: "POST", headers: { ...auth(token), "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return ver({ token, phoneId });
  }
  async function cambiar({ token, phoneId, buf, mime }) {
    if (!/^image\/(jpeg|png)$/.test(mime)) throw new Error("La foto debe ser JPG o PNG.");
    if (!buf || !buf.length || buf.length > 5 * 1024 * 1024) throw new Error("La foto debe pesar menos de 5 MB.");
    const app = await call(`${GRAPH}/app`, { headers: auth(token) }); // la app de Meta dueña del token
    if (!app.id) throw new Error("No se pudo saber cuál es la app de Meta del token.");
    const up = await call(`${GRAPH}/${app.id}/uploads?file_name=perfil.${mime === "image/png" ? "png" : "jpg"}&file_length=${buf.length}&file_type=${encodeURIComponent(mime)}`,
      { method: "POST", headers: auth(token) });
    const sent = await call(`${GRAPH}/${up.id}`, { method: "POST", headers: { Authorization: "OAuth " + token, file_offset: "0", "Content-Type": "application/octet-stream" }, body: buf });
    if (!sent.h) throw new Error("Meta no devolvió la imagen subida.");
    await call(`${GRAPH}/${phoneId}/whatsapp_business_profile`, { method: "POST", headers: { ...auth(token), "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", profile_picture_handle: sent.h }) });
    return ver({ token, phoneId }).catch(() => ({ foto: "" }));
  }
  return { ver, cambiar, guardar };
};
