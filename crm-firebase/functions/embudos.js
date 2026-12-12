// Embudos con nombre conocido (el id lo pone cada empresa; se reconocen por el nombre en settings/pipelines):
//   hoteles → "Línea Hotelera" · sitio → "Sitio web" · registro → "Registro en sitio web" · distribuidores → "Distribuidores"
const norm = s => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const KINDS = { hoteles: n => /hotel/.test(n), registro: n => /registro/.test(n), sitio: n => /(sitio|pagina) web/.test(n) && !/registro/.test(n), distribuidores: n => /distribu|mayorist/.test(n) };
const findPipe = (list, kind) => (list || []).find(p => p && p.id !== "ventas" && KINDS[kind](norm(p.name))) || null;
// ¿Es un hotel u hospedaje? (por el nombre de la empresa o lo que busca)
const HOTEL_RE = /\b(hotel(es|ero|era)?|hostal(es)?|apartahotel|aparta ?estudio|motel|glamping|airbnb|hospedaje|posada|resort|alojamiento|cabanas?|finca hotel|hosteria)\b/;
const isHotel = (...texts) => HOTEL_RE.test(norm(texts.join(" ")));
// Pasa un contacto al embudo indicado (a la etapa equivalente si existe, si no a la primera)
function movePatch(contact, pipe) {
  if (!pipe || (contact.pipeline || "ventas") === pipe.id) return {};
  const stage = (pipe.stages || []).includes(contact.stage) ? contact.stage : (pipe.stages || ["Nuevo"])[0];
  return { pipeline: pipe.id, stage, stageAt: Date.now() };
}
// Días con Dios (la comunidad del jefe) comparte el número de WhatsApp: la asesora de ventas no responde a sus miembros.
// Se reconoce por la etiqueta "Días con Dios" o por estar en un embudo con ese nombre.
const isComunidad = (contact, pipes) => {
  const c = contact || {}, re = /dias con dios/;
  if ((c.tags || []).some(t => re.test(norm(t)))) return true;
  const p = (pipes || []).find(x => x && x.id === c.pipeline);
  return !!(p && re.test(norm(p.name)));
};
// En modo Días con Dios (settings/asesora.mode = "dcd"), los contactos nuevos entran a la comunidad:
// etiqueta "Días con Dios" y, si existe, el embudo con ese nombre. Se guarda 1 minuto en memoria para no leer en cada mensaje.
let dcdCache = { at: 0, patch: null };
async function dcdNewPatch(db) {
  if (Date.now() - dcdCache.at < 60000) return dcdCache.patch;
  let patch = null;
  try {
    const [a, p] = await Promise.all([db.doc("settings/asesora").get(), db.doc("settings/pipelines").get()]);
    if (true) { // siempre Días con Dios
      const pipe = ((p.exists && p.get("list")) || []).find(x => x && /dias con dios/.test(norm(x.name)));
      patch = { tags: ["Días con Dios"], ...(pipe ? { pipeline: pipe.id, stage: (pipe.stages || ["Nuevo"])[0] } : {}) };
    }
  } catch (e) { console.error("modo días con dios", e.message); }
  dcdCache = { at: Date.now(), patch };
  return patch;
}
module.exports = { findPipe, isHotel, movePatch, norm, isComunidad, dcdNewPatch };
