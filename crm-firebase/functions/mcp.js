// Servidor MCP del CRM (Model Context Protocol, transporte HTTP "streamable", sin estado).
// Vive en /api/v1/mcp y usa la misma clave de la API (Authorization: Bearer TU_CLAVE).
// Solo ve lo de Días con Dios: los contactos y productos de Casa Dorada quedan ocultos, igual que en el CRM.
const PROTOCOL = "2025-06-18";
const norm = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
const C_EDIT = ["name", "phone", "email", "city", "segment", "stage", "owner", "tags", "nextDate", "nextAction", "obs", "source"];
const DCD_XLS = ["Iglesia", "Plan enviado"];
const isDcdTag = c => (c.tags || []).some(t => /dias con dios/.test(norm(t)));
// Misma regla que el CRM (inScope): miembros de la comunidad o etiquetados antes del modo
const inScope = c => !!c.dcdReplied || !!c.dcdExcel || !!c.autoPlanAt || (c.tags || []).includes("Plan pendiente") || norm(c.segment) === "dias con dios"
  || DCD_XLS.some(k => c.extra && c.extra[k] != null && c.extra[k] !== "") || (isDcdTag(c) && !c.dcdSince);
const LABELS = { Ganado: "Terminó el plan", Perdido: "No continuó" };

module.exports = function mcp({ db, phoneId, send, sendTemplate }) {
  const rid = () => Math.random().toString(36).slice(2, 10);
  const now = () => Date.now();
  const iso = t => t ? new Date(t).toISOString() : null;
  const pick = (o, ks) => Object.fromEntries(ks.filter(k => o[k] !== undefined && o[k] !== "").map(k => [k, o[k]]));
  const out = (id, c) => ({ id, ...pick(c, C_EDIT), canal: c.lastChannel || (c.phone ? "whatsapp" : ""), embudo: c.pipeline || "", sinLeer: c.unread || 0,
    ultimoMensajeDeLaPersona: iso(c.lastInboundAt), creado: iso(c.createdAt), datosExcel: c.extra || undefined });
  const fail = msg => { const e = new Error(msg); e.user = true; throw e; };

  async function allContacts() { return (await db.collection("contacts").get()).docs.map(d => ({ id: d.id, ...d.data() })).filter(inScope); }
  async function getContact(id) {
    const s = await db.doc("contacts/" + String(id || "")).get();
    if (!s.exists || !inScope(s.data())) fail("No existe ese contacto (usa buscar_contactos para encontrar el id).");
    return { ref: db.doc("contacts/" + id), c: s.data() };
  }
  async function pipes() { return (((await db.doc("settings/pipelines").get()).data() || {}).list || []).filter(p => p && /dias con dios/.test(norm(p.name))); }
  const note = (ref, text, extra = {}, by = "MCP") => ref.collection("messages").add({ dir: "note", text: String(text).slice(0, 2000), ts: now(), by: "api", byName: by, ...extra });

  const S = (props, req = []) => ({ type: "object", properties: props, required: req, additionalProperties: false });
  const str = d => ({ type: "string", description: d }), num = d => ({ type: "number", description: d }), bool = d => ({ type: "boolean", description: d });
  const ID = str("Id del contacto (ej. wa_573001112233). Lo da buscar_contactos.");

  const TOOLS = [
    { name: "resumen", description: "Resumen del CRM de Días con Dios: personas por etapa, chats sin leer, tareas vencidas y de hoy.", inputSchema: S({}),
      readOnly: true, run: async () => {
        const cs = await allContacts(), today = new Date().toISOString().slice(0, 10);
        const porEtapa = {}; cs.forEach(c => { const k = LABELS[c.stage] || c.stage || "Nuevo"; porEtapa[k] = (porEtapa[k] || 0) + 1; });
        const tasks = cs.flatMap(c => (c.tasks || []).filter(t => !t.done));
        return { personas: cs.length, porEtapa, chatsSinLeer: cs.filter(c => c.unread > 0).length,
          tareasPendientes: tasks.length, tareasVencidas: tasks.filter(t => t.due && t.due.slice(0, 10) < today).length, tareasDeHoy: tasks.filter(t => t.due && t.due.slice(0, 10) === today).length };
      } },
    { name: "buscar_contactos", description: "Busca personas de la comunidad por nombre, celular, etiqueta o etapa. Sin filtros devuelve las más recientes.",
      inputSchema: S({ texto: str("Nombre, celular o palabra a buscar"), etapa: str("Etapa exacta (ej. Nuevo, Plan enviado, Leyendo, En pausa, Ganado, Perdido)"), etiqueta: str("Etiqueta"), sin_leer: bool("Solo chats con mensajes sin leer"), limite: num("Máximo de resultados (por defecto 20, máx. 100)") }),
      readOnly: true, run: async a => {
        const q = norm(a.texto), d = String(a.texto || "").replace(/\D/g, "");
        let xs = (await allContacts()).filter(c => (!a.etapa || norm(c.stage) === norm(a.etapa)) && (!a.etiqueta || (c.tags || []).some(t => norm(t) === norm(a.etiqueta))) && (!a.sin_leer || c.unread > 0)
          && (!q || norm([c.name, c.email, c.city, (c.tags || []).join(" "), c.obs].join(" ")).includes(q) || (d.length >= 4 && String(c.phone || "").replace(/\D/g, "").includes(d))));
        xs.sort((x, y) => (y.lastInboundAt || y.updatedAt || 0) - (x.lastInboundAt || x.updatedAt || 0));
        const lim = Math.min(100, Number(a.limite) || 20);
        return { total: xs.length, contactos: xs.slice(0, lim).map(c => out(c.id, c)) };
      } },
    { name: "ver_contacto", description: "Ficha completa de una persona: datos, etapa, tareas y si se le puede escribir ahora (ventana de 24 h).", inputSchema: S({ id: ID }, ["id"]),
      readOnly: true, run: async a => {
        const { c } = await getContact(a.id);
        return { ...out(a.id, c), tareas: (c.tasks || []), ventanaAbierta: now() - (c.lastInboundAt || 0) < 864e5 };
      } },
    { name: "leer_conversacion", description: "Últimos mensajes con la persona (entrantes y salientes; opcionalmente las notas internas).",
      inputSchema: S({ id: ID, limite: num("Cuántos mensajes (por defecto 30, máx. 100)"), con_notas: bool("Incluir notas internas") }, ["id"]),
      readOnly: true, run: async a => {
        const { ref } = await getContact(a.id);
        const snap = await ref.collection("messages").orderBy("ts", "desc").limit(Math.min(100, Number(a.limite) || 30)).get();
        return { mensajes: snap.docs.map(d => d.data()).filter(m => m.dir === "in" || m.dir === "out" || (a.con_notas && m.dir === "note")).reverse()
          .map(m => ({ de: m.dir === "in" ? "persona" : m.dir === "note" ? "nota interna · " + (m.byName || "") : (m.byName || "CRM"), texto: m.text || "", tipo: m.type || "text", fecha: iso(m.ts) })) };
      } },
    { name: "enviar_mensaje", description: "Envía un mensaje a la persona por su WhatsApp o Instagram. Solo funciona si escribió en las últimas 24 h; si no, usa enviar_plantilla. Pausa a la asistente Sofía en ese chat.",
      inputSchema: S({ id: ID, texto: str("Mensaje a enviar"), firma: str("Nombre con el que queda registrado en el CRM (por defecto «Agente MCP»)"), pausar_asistente: bool("Pausar a Sofía en este chat (por defecto sí)") }, ["id", "texto"]),
      run: async a => {
        await getContact(a.id);
        if (!String(a.texto || "").trim()) fail("Falta el texto.");
        const r = await send({ contactId: a.id, text: String(a.texto).slice(0, 4000), byName: a.firma || "Agente MCP", pauseAssistant: a.pausar_asistente });
        if (r.error) fail(r.error);
        return { enviado: true, canal: r.channel };
      } },
    { name: "enviar_plantilla", description: "Envía una plantilla de WhatsApp aprobada por Meta (sirve aunque la ventana de 24 h esté cerrada).",
      inputSchema: S({ id: ID, nombre: str("Nombre exacto de la plantilla en Meta"), idioma: str("Código de idioma (por defecto es)"), parametros: { type: "array", items: { type: "string" }, description: "Valores para {{1}}, {{2}}… en orden" }, texto: str("Texto que se guarda en el CRM como referencia") }, ["id", "nombre"]),
      run: async a => {
        const { ref, c } = await getContact(a.id);
        await sendTemplate({ cref: ref, contact: c, text: a.texto || "", template: { name: a.nombre, lang: a.idioma || "es", params: a.parametros || [] }, byName: "Agente MCP" });
        return { enviado: true };
      } },
    { name: "guardar_contacto", description: "Crea una persona nueva o actualiza sus datos. Si das el celular y ya existe, la actualiza.",
      inputSchema: S({ id: str("Id si ya existe (opcional)"), nombre: str("Nombre"), celular: str("Celular con indicativo (ej. 573001112233)"), correo: str("Correo"), ciudad: str("Ciudad"), etiquetas: { type: "array", items: { type: "string" } }, observaciones: str("Observaciones"), responsable: str("Nombre de quien la atiende") }),
      run: async a => {
        const data = pick({ name: a.nombre, email: a.correo && String(a.correo).trim().toLowerCase(), city: a.ciudad, tags: a.etiquetas, obs: a.observaciones, owner: a.responsable }, ["name", "email", "city", "tags", "obs", "owner"]);
        if (a.celular) data.phone = "+" + phoneId(a.celular);
        let id = a.id || (data.phone ? "wa_" + phoneId(data.phone) : "");
        const ref = id ? db.doc("contacts/" + id) : db.collection("contacts").doc(); id = ref.id;
        const ex = await ref.get();
        if (ex.exists && !inScope(ex.data())) fail("Ese número pertenece a un contacto que no es de Días con Dios.");
        if (!ex.exists && !data.name && !data.phone) fail("Para crear una persona da al menos nombre o celular.");
        const patch = { ...data, updatedAt: now(), updatedBy: "MCP" };
        if (!ex.exists) Object.assign(patch, { stage: "Nuevo", type: "Prospecto", segment: "Días con Dios", source: "MCP", createdAt: now(), stageAt: now(), unread: 0, owner: data.owner || "",
          tags: [...new Set([...(data.tags || []), "Días con Dios"])], pipeline: ((await pipes())[0] || {}).id || "" });
        await ref.set(patch, { merge: true });
        return { id, creado: !ex.exists };
      } },
    { name: "agregar_nota", description: "Deja una nota interna en el historial de la persona (no se le envía).", inputSchema: S({ id: ID, texto: str("Nota") }, ["id", "texto"]),
      run: async a => { const { ref } = await getContact(a.id); await note(ref, a.texto); return { ok: true }; } },
    { name: "ver_embudo", description: "Etapas del embudo de Días con Dios y cuántas personas hay en cada una.", inputSchema: S({}),
      readOnly: true, run: async () => {
        const ps = await pipes(), cs = await allContacts();
        return { embudos: ps.map(p => ({ id: p.id, nombre: p.name, etapas: (p.stages || []).map(s => ({ etapa: s, se_muestra_como: LABELS[s] || s, personas: cs.filter(c => (c.pipeline || "") === p.id && (c.stage || "Nuevo") === s).length })) })) };
      } },
    { name: "mover_etapa", description: "Cambia la etapa de una persona en el embudo (ej. Plan enviado, Leyendo, En pausa, Ganado = terminó el plan, Perdido = no continuó).",
      inputSchema: S({ id: ID, etapa: str("Etapa nueva, tal como aparece en ver_embudo") }, ["id", "etapa"]),
      run: async a => {
        const { ref, c } = await getContact(a.id), ps = await pipes();
        const p = ps.find(x => x.id === c.pipeline) || ps[0];
        const st = p && (p.stages || []).find(s => norm(s) === norm(a.etapa) || norm(LABELS[s]) === norm(a.etapa));
        if (!st) fail("Esa etapa no existe. Etapas: " + ((p && p.stages) || []).join(", "));
        if (st === c.stage && c.pipeline === p.id) return { ok: true, sinCambios: true };
        await ref.set({ pipeline: p.id, stage: st, stageAt: now(), updatedAt: now(), updatedBy: "MCP" }, { merge: true });
        await note(ref, `🔀 Etapa: ${LABELS[c.stage] || c.stage || "Nuevo"} → ${LABELS[st] || st}`, { kind: "stage" });
        return { ok: true, etapa: st };
      } },
    { name: "listar_tareas", description: "Tareas pendientes de la comunidad (por defecto todas las no hechas), ordenadas por fecha.",
      inputSchema: S({ responsable: str("Solo las de esta persona"), incluir_hechas: bool("Incluir también las hechas") }),
      readOnly: true, run: async a => {
        const xs = (await allContacts()).flatMap(c => (c.tasks || []).map(t => ({ ...t, contactoId: c.id, contacto: c.name || c.phone || "" })))
          .filter(t => (a.incluir_hechas || !t.done) && (!a.responsable || norm(t.owner) === norm(a.responsable)));
        xs.sort((x, y) => String(x.due || "9").localeCompare(String(y.due || "9")));
        return { tareas: xs };
      } },
    { name: "crear_tarea", description: "Crea una tarea para una persona (ej. «Llamarla el viernes»).",
      inputSchema: S({ id: ID, texto: str("Qué hay que hacer"), vence: str("Fecha y hora AAAA-MM-DDTHH:MM (opcional)"), responsable: str("Quién la hace (opcional)") }, ["id", "texto"]),
      run: async a => {
        const { ref, c } = await getContact(a.id);
        const t = { id: rid(), text: String(a.texto).slice(0, 300), due: a.vence || "", owner: a.responsable || c.owner || "", done: false, createdAt: now(), by: "MCP" };
        await ref.set({ tasks: [...(c.tasks || []), t], updatedAt: now(), updatedBy: "MCP" }, { merge: true });
        await note(ref, `📌 Tarea: ${t.text}${t.due ? " · " + t.due.replace("T", " ") : ""}${t.owner ? " · " + t.owner : ""}`, { kind: "task" });
        return { ok: true, tarea: t };
      } },
    { name: "completar_tarea", description: "Marca una tarea como hecha.", inputSchema: S({ id: ID, tarea_id: str("Id de la tarea (de listar_tareas o ver_contacto)") }, ["id", "tarea_id"]),
      run: async a => {
        const { ref, c } = await getContact(a.id), t = (c.tasks || []).find(x => x.id === a.tarea_id);
        if (!t) fail("Esa tarea no existe.");
        await ref.set({ tasks: c.tasks.map(x => x.id === t.id ? { ...x, done: true, doneAt: now(), doneBy: "MCP" } : x), updatedAt: now(), updatedBy: "MCP" }, { merge: true });
        await note(ref, "✅ Tarea hecha: " + t.text, { kind: "task" });
        return { ok: true };
      } },
    { name: "ver_productos", description: "Productos de la tienda de Días con Dios.", inputSchema: S({}),
      readOnly: true, run: async () => ({ productos: (await db.collection("products").get()).docs.map(d => ({ id: d.id, ...d.data() })).filter(p => p.dcd === true && p.active !== false)
        .map(p => pick(p, ["id", "name", "category", "desc", "priceRetail", "link", "photo"])) }) },
    { name: "ver_campanas", description: "Campañas y difusiones creadas en el CRM con su estado.", inputSchema: S({}),
      readOnly: true, run: async () => ({ campanas: (await db.collection("campaigns").get()).docs.map(d => ({ id: d.id, ...d.data() }))
        .filter(x => x.dcd || x.dcdPlan || /dias con dios|bienvenida|plan/.test(norm(x.name)) || (x.filter || {}).dcdExcel)
        .map(x => ({ id: x.id, nombre: x.name, estado: x.status, enviados: x.sent || 0, total: x.total || 0, creada: iso(x.createdAt) })) }) },
  ];
  const byName = Object.fromEntries(TOOLS.map(t => [t.name, t]));

  const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
  const err = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
  async function one(m) {
    if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return err(m && m.id != null ? m.id : null, -32600, "Solicitud inválida");
    const isNote = m.id === undefined;
    if (isNote) return null; // notificaciones (initialized, cancelled…): nada que responder
    const p = m.params || {};
    if (m.method === "initialize") return ok(m.id, { protocolVersion: p.protocolVersion || PROTOCOL, capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "crm-dias-con-dios", title: "CRM Días con Dios", version: "1.0.0" },
      instructions: "CRM de la comunidad Días con Dios (plan de lectura bíblica). Busca a la persona con buscar_contactos antes de usar su id. Para escribirle, la persona debe haber escrito en las últimas 24 h; si no, usa enviar_plantilla. Escribe con calidez y en español." });
    if (m.method === "ping") return ok(m.id, {});
    if (m.method === "tools/list") return ok(m.id, { tools: TOOLS.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: !!t.readOnly, destructiveHint: false } })) });
    if (m.method === "tools/call") {
      const t = byName[p.name];
      if (!t) return err(m.id, -32602, "Herramienta desconocida: " + p.name);
      try {
        const r = await t.run(p.arguments || {});
        return ok(m.id, { content: [{ type: "text", text: JSON.stringify(r, null, 1) }], structuredContent: r, isError: false });
      } catch (e) {
        if (!e.user) console.error("mcp", p.name, e);
        return ok(m.id, { content: [{ type: "text", text: e.user ? e.message : "Error: " + e.message }], isError: true });
      }
    }
    if (m.method === "resources/list") return ok(m.id, { resources: [] });
    if (m.method === "prompts/list") return ok(m.id, { prompts: [] });
    return err(m.id, -32601, "Método no soportado: " + m.method);
  }

  async function handle(req, res) {
    if (req.method === "GET") return res.status(405).set("Allow", "POST").json({ error: "Este servidor MCP solo usa POST." });
    if (req.method === "DELETE") return res.sendStatus(204);
    if (req.method !== "POST") return res.sendStatus(405);
    const body = req.body;
    if (Array.isArray(body)) {
      const rs = (await Promise.all(body.map(one))).filter(Boolean);
      return rs.length ? res.json(rs) : res.sendStatus(202);
    }
    const r = await one(body);
    return r ? res.json(r) : res.sendStatus(202);
  }
  return { handle, TOOLS, inScope };
};
