/* Autokan: camada de dados do site sobre a API do próprio site (/api, server/api.mjs).
 *
 * O site foi escrito para um banco de documentos, com claude.use("db"),
 * claude.use("user") e claude.use("assets"). Este arquivo oferece essa mesma
 * interface (a mesma do antigo supabase-adapter.js) e traduz cada chamada para a API.
 *
 * Login: o servidor guarda a sessão em cookies que o navegador não lê. O cookie ak_logado
 * diz que vale perguntar quem está logado; visitante não pergunta nada. Os dados da conta
 * ficam em localStorage "autokan_conta", para o topo das outras páginas mostrar na hora.
 */
(() => {
  const REFRESH_MS = 60000; // curtidas e comentários de outras pessoas aparecem sem recarregar
  const SNAPSHOT_METADATA = { fromCache: false };
  const CONTA = "autokan_conta";
  const IMAGE_KINDS = { photos: true, logos: true };
  const IMAGE_WIDTHS = { "car-photos": 900, "brand-logos": 160 };
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // ---------- utilidades

  const ls = { get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }, set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) {} } };
  const logado = () => /(?:^|;\s*)ak_logado=1/.test(document.cookie);

  // o site reconhece a falta de permissão pelo código "permission_denied"
  async function api(caminho, { metodo = "GET", corpo, cabecalhos, bruto } = {}) {
    const opcoes = { method: metodo, credentials: "same-origin", headers: { ...(cabecalhos || {}) } };
    if (bruto) opcoes.body = bruto;
    else if (corpo !== undefined) { opcoes.headers["Content-Type"] = "application/json"; opcoes.body = JSON.stringify(corpo); }
    const r = await fetch("/api/" + caminho, opcoes);
    if (r.status === 204) return null;
    const dados = await r.json().catch(() => null);
    if (!r.ok) throw Object.assign(new Error((dados && dados.message) || "Não deu para concluir agora."), { code: (dados && dados.code) || "http_" + r.status });
    return dados;
  }
  const docOf = (id, data) => ({ id, exists: data != null, data: () => data });
  const snapshotOf = (docs) => ({ docs, empty: docs.length === 0, metadata: SNAPSHOT_METADATA });
  const brandSlug = (name) => name.normalize("NFKD").replace(/[^\w]/g, "").toLowerCase();
  function randomAssetId() {
    return [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  // ---------- sessão

  let currentUser = null;
  let settingsPromise = null;
  let linkResult = null;
  let recoveryToken = null;
  // o admin lê sempre do banco (vê na hora o que acabou de gravar); o visitante lê a cópia guardada no cache
  const ler = (nome) => api("ler/" + nome + (currentUser && currentUser.isAdmin ? "?fresco=1" : ""));
  const lerDoc = (col, id) => api("doc/" + col + "/" + encodeURIComponent(id) + (currentUser && currentUser.isAdmin ? "?fresco=1" : ""));

  function lembrarConta(u) {
    currentUser = u || null;
    ls.set(CONTA, u ? JSON.stringify({ id: u.id, email: u.email, name: u.name, avatar: u.avatar, isAdmin: !!u.isAdmin }) : null);
  }

  // links que voltam ao site com dados no endereço (#...): confirmação de cadastro, senha nova e a volta do Google
  function lerEndereco() {
    const h = new URLSearchParams(location.hash.slice(1));
    const limpa = () => history.replaceState(null, "", location.pathname + location.search);
    if (h.get("confirmation_token")) { const t = h.get("confirmation_token"); limpa(); return { tipo: "confirmacao", token: t }; }
    if (h.get("recovery_token")) { const t = h.get("recovery_token"); limpa(); return { tipo: "recuperacao", token: t }; }
    if (h.get("access_token") && h.get("token_type")) { const a = h.get("access_token"), r = h.get("refresh_token") || ""; limpa(); return { tipo: "google", access_token: a, refresh_token: r }; }
    if (h.get("error") || h.get("error_description")) { limpa(); return { tipo: "erro" }; }
    return null;
  }

  const ready = (async () => {
    const link = lerEndereco();
    if (link && link.tipo === "confirmacao") {
      try { lembrarConta((await api("conta/token", { metodo: "POST", corpo: { tipo: "confirmacao", token: link.token } })).user); linkResult = "email"; }
      catch (e) { linkResult = "erro"; }
    } else if (link && link.tipo === "recuperacao") {
      recoveryToken = link.token; linkResult = "recovery";
    } else if (link && link.tipo === "google") {
      try { lembrarConta((await api("conta/google", { metodo: "POST", corpo: { access_token: link.access_token, refresh_token: link.refresh_token } })).user); }
      catch (e) { linkResult = "erro"; }
      // se o Google voltou para outra página (a inicial), leva de volta para onde a pessoa estava
      const volta = ls.get("autokan_voltar"); ls.set("autokan_voltar", null);
      if (volta && currentUser && /^\/(?!\/)[\w\-./?=&%#]*$/.test(volta) && volta !== location.pathname + location.search) { location.replace(volta); return; }
    } else if (link && link.tipo === "erro") linkResult = "erro";
    if (!currentUser && logado()) {
      try { lembrarConta((await api("eu")).user); } catch (e) { currentUser = null; }
    } else if (!currentUser && !logado()) lembrarConta(null);
    // as visitas do dono não entram nos números: este navegador para de contar (vale mesmo depois de sair da conta)
    if (currentUser && currentUser.isAdmin) { ls.set("autokan_sem_rastreio", "1"); if (window.giroTrackOff !== true) window.giroTrack = function () {}; }
  })().catch(() => {});

  const userApi = {
    id: async () => (currentUser ? currentUser.id : null),
    canEdit: () => !!(currentUser && currentUser.isAdmin),
    async profiles(ids) {
      const valid = ids.filter((id) => UUID.test(id));
      if (!valid.length) return {};
      const nomes = await api("ler/perfis");
      return Object.fromEntries(valid.filter((id) => id in nomes).map((id) => [id, { name: nomes[id] }]));
    },
  };

  window.giroAuth = {
    ready,
    // resultado do link do e-mail, se a pessoa chegou por um: "email" (cadastro confirmado), "recovery" (criar senha nova) ou "erro"
    linkResult: () => linkResult,
    current: () => (currentUser ? { email: currentUser.email, isAdmin: !!currentUser.isAdmin, name: currentUser.name || "", avatar: currentUser.avatar || "" } : null),
    // só para o admin: quantas pessoas estão no site agora (o dono não entra na conta); null para os outros
    async online() {
      await ready;
      if (!currentUser || !currentUser.isAdmin) return null;
      const rows = await api("rpc/admin_online", { metodo: "POST", corpo: {} });
      return Array.isArray(rows) ? rows.length : 0;
    },
    // o que está ligado no login do Netlify (ex.: Google), para o site não oferecer o que não funciona
    authSettings() {
      if (!settingsPromise) settingsPromise = fetch("/.netlify/identity/settings").then((r) => (r.ok ? r.json() : null)).catch(() => null);
      return settingsPromise;
    },
    async signIn(email, password) {
      lembrarConta((await api("conta/entrar", { metodo: "POST", corpo: { email, senha: password } })).user);
    },
    // termos: versão dos Termos de uso aceita no cadastro (fica na conta, com a data)
    async signUp(name, email, password, termos) {
      const r = await api("conta/cadastrar", { metodo: "POST", corpo: { nome: name, email, senha: password, termos } });
      if (r.user) lembrarConta(r.user);
      return { needsConfirmation: !!r.needsConfirmation };
    },
    // entrar ou cadastrar com Google: sai do site e volta para a página inicial já logado
    async signInWithGoogle(voltar) {
      if (voltar) ls.set("autokan_voltar", voltar);
      location.assign("/.netlify/identity/authorize?provider=google");
    },
    // "Esqueci a senha": manda o link para criar uma senha nova (a resposta é a mesma se o e-mail não tiver conta)
    async recover(email) { await api("conta/recuperar", { metodo: "POST", corpo: { email } }); },
    // senha nova pelo link do e-mail (linkResult() === "recovery"); a pessoa já fica logada
    async newPassword(password) {
      if (!recoveryToken) throw Object.assign(new Error("Link vencido."), { code: "link_expirado" });
      lembrarConta((await api("conta/token", { metodo: "POST", corpo: { tipo: "recuperacao", token: recoveryToken, senha: password } })).user);
      recoveryToken = null;
    },
    // grava na conta o aceite dos Termos de uso (cadastro pelo Google, que não passa pelo formulário)
    async aceitarTermos(versao) {
      if (!currentUser || !versao || currentUser.termos === versao) return;
      await api("conta/termos", { metodo: "POST", corpo: { versao } });
      currentUser.termos = versao;
    },
    // para o rastreamento: a conta acabou de ser criada?
    createdRecently: (ms) => !!(currentUser && currentUser.createdAt && Date.now() - new Date(currentUser.createdAt).getTime() < (ms || 120000)),
    async signOut() {
      await api("conta/sair", { metodo: "POST", corpo: {} });
      lembrarConta(null);
    },
  };

  // ---------- imagens

  // o site identifica cada imagem por um id de 32 caracteres, guardado em media.legacy_asset_id
  const assetsById = new Map();
  const pendingUploads = new Map();
  let imagesLoading = null;

  window.blobUrl = (assetId) => {
    const asset = assetsById.get(assetId);
    return asset ? asset.url : "";
  };

  const original = (asset) => `/imagens/${asset.bucket}/${asset.storage_path.split("/").map(encodeURIComponent).join("/")}`;
  // o arquivo original (para reenquadrar sem perder resolução) e, se ele falhar, a cópia cheia do CDN
  window.originalUrls = (assetId) => {
    const asset = assetsById.get(assetId);
    if (!asset) return [];
    const o = original(asset);
    return ["localhost", "127.0.0.1"].includes(location.hostname) ? [o] : [o, `/.netlify/images?url=${encodeURIComponent(o)}&fm=png`];
  };

  // as fotos originais têm cerca de 1 MB; no ar, o CDN de imagens do Netlify entrega versões reduzidas
  function imageUrl(asset) {
    const o = original(asset);
    if (["localhost", "127.0.0.1"].includes(location.hostname) || asset.storage_path.endsWith(".svg")) return o;
    return `/.netlify/images?url=${encodeURIComponent(o)}&w=${IMAGE_WIDTHS[asset.bucket]}&q=75`;
  }

  function loadImages() {
    if (imagesLoading) return imagesLoading;
    imagesLoading = Promise.all([ler("imagens"), ler("marcas")]).then(([media, brands]) => {
      assetsById.clear();
      media.forEach((item) => assetsById.set(item.legacy_asset_id, { ...item, url: imageUrl(item) }));
      return {
        media,
        slugByBrandId: new Map(brands.map((brand) => [brand.id, brandSlug(brand.name)])),
      };
    });
    imagesLoading.catch(() => { imagesLoading = null; });
    return imagesLoading;
  }

  const imageData = (item) => ({ asset: item.legacy_asset_id, at: Date.parse(item.uploaded_at) || 0, ai: item.ai_generated });

  async function readPhotos() {
    const { media } = await loadImages();
    return media.filter((item) => item.kind === "model_photo").map((item) => docOf(item.owner_id, imageData(item)));
  }

  async function readLogos() {
    const { media, slugByBrandId } = await loadImages();
    return media.filter((item) => item.kind === "brand_logo" && slugByBrandId.has(item.owner_id))
      .map((item) => docOf(slugByBrandId.get(item.owner_id), imageData(item)));
  }

  // o arquivo só sobe aqui, quando já se sabe de que carro ou marca ele é
  async function saveImage(collectionName, docId, data) {
    const file = pendingUploads.get(data.asset);
    if (!file) throw new Error("Arquivo da imagem não encontrado.");
    const q = new URLSearchParams({ colecao: collectionName, id: docId, asset: data.asset, ai: data.ai === true ? "1" : "0", at: String(data.at || Date.now()) });
    await api("imagem?" + q, { metodo: "POST", bruto: file, cabecalhos: { "Content-Type": file.type || "application/octet-stream" } });
    pendingUploads.delete(data.asset);
  }

  const assetsApi = {
    async upload(file) {
      const id = randomAssetId();
      pendingUploads.set(id, file);
      return { id };
    },
    async delete(assetId) {
      if (!assetsById.has(assetId)) return;
      await api("gravar", { metodo: "POST", corpo: { colecao: "assets", acao: "apagar", id: assetId } });
      assetsById.delete(assetId);
    },
  };

  // ---------- curtidas (as suas são lidas uma vez; depois valem as que você marca aqui)

  let myVotes = null;

  async function readVotes() {
    const [todos, mine] = await Promise.all([
      api("ler/votos"),
      myVotes ? [...myVotes] : currentUser ? api("conta/votos") : [],
    ]);
    myVotes = new Set(mine);
    return { counts: todos.counts || {}, people: Number(todos.people) || 0, mine: [...myVotes], metadata: SNAPSHOT_METADATA };
  }

  async function saveVotes(myId, cars) {
    await api("gravar", { metodo: "POST", corpo: { colecao: "votes", acao: "set", id: myId, dados: { cars } } });
    myVotes = new Set(cars);
  }

  // ---------- Minha garagem (privada: cada pessoa vê, salva e tira só os próprios carros)

  const notSignedIn = () => Object.assign(new Error("Entre na sua conta."), { code: "not_signed_in" });
  window.giroGarage = {
    async list() {
      await ready;
      if (!currentUser) return [];
      return api("conta/garagem");
    },
    async add(versionId) {
      await ready;
      if (!currentUser) throw notSignedIn();
      await api("conta/garagem", { metodo: "POST", corpo: { acao: "add", versao: versionId } });
    },
    async remove(versionId) {
      await ready;
      if (!currentUser) throw notSignedIn();
      await api("conta/garagem", { metodo: "POST", corpo: { acao: "remove", versao: versionId } });
    },
  };

  // ---------- aviso por e-mail quando baixa o preço de um carro salvo (sem escolha gravada = ligado)
  window.giroAvisos = {
    async get() {
      await ready;
      if (!currentUser) return { enabled: false };
      return api("conta/avisos");
    },
    async set(enabled) {
      await ready;
      if (!currentUser) throw notSignedIn();
      await api("conta/avisos", { metodo: "POST", corpo: { enabled: !!enabled } });
    },
    // só admin: manda um e-mail de exemplo (valores fictícios) para a própria conta, para conferir o visual
    async exemplo() {
      await ready;
      if (!currentUser) throw notSignedIn();
      try { return await api("admin/avisos-exemplo", { metodo: "POST", corpo: {} }); }
      catch (e) { throw Object.assign(new Error(e.message || "Não deu para enviar."), { code: "avisos_" + e.code }); }
    },
  };

  // ---------- comentários

  // o site guarda os comentários por pessoa e regrava a lista inteira a cada mudança
  const commentRowIds = new Map(); // id criado no navegador -> id da linha no banco

  async function readComments() {
    const rows = await api("ler/comentarios" + (currentUser && currentUser.isAdmin ? "?fresco=1" : ""));
    const itemsByUser = new Map();
    rows.forEach((row) => {
      const uid = row.user_id || row.legacy_user_id || "removido";
      if (!itemsByUser.has(uid)) itemsByUser.set(uid, []);
      itemsByUser.get(uid).push({ id: row.id, mid: row.model_id, ...(row.version_id ? { vid: row.version_id } : {}), text: row.body, ts: row.created_at });
    });
    return [...itemsByUser].map(([uid, items]) => docOf(uid, { items }));
  }

  async function saveComments(uid, items) {
    const resolved = items.map((item) => ({ ...item, id: commentRowIds.get(item.id) || item.id }));
    const r = await api("gravar", { metodo: "POST", corpo: { colecao: "comments", acao: "set", id: uid, dados: { items: resolved } } });
    Object.entries((r && r.ids) || {}).forEach(([browserId, rowId]) => commentRowIds.set(browserId, rowId));
  }

  // ---------- catálogo, notícias e alertas

  function catalogDocs(rows) {
    const byBrand = new Map();
    rows.forEach((row) => {
      if (!byBrand.has(row.brand_id)) byBrand.set(row.brand_id, { brand: row.brand, brand_id: row.brand_id, rows: [] });
      byBrand.get(row.brand_id).rows.push(row.catalog_row);
    });
    return [...byBrand.values()].map((doc) => docOf(doc.brand_id, doc));
  }

  function itemsByModel(rows, toItem) {
    const byModel = new Map();
    rows.forEach((row) => {
      if (!byModel.has(row.model_id)) byModel.set(row.model_id, []);
      byModel.get(row.model_id).push(toItem(row));
    });
    return [...byModel].map(([modelId, items]) => docOf(modelId, { items }));
  }

  const SNAPSHOT_READERS = {
    catalog: async () => catalogDocs(await ler("catalogo")),
    news: async () => itemsByModel(await ler("noticias"), ({ model_id, extra, ...item }) => ({ ...item, ...extra })),
    alerts: async () => itemsByModel(await ler("alertas"), ({ model_id, ...item }) => item),
    price_changes: async () => (await ler("precos")).map((row) => docOf(String(row.id), row)),
    // Novidades: lançamentos que ainda estão no prazo (a visão do banco aplica as regras de entrada e saída)
    lancamentos: async () => (await ler("lancamentos")).map((row) => docOf(String(row.id), row)),
    comments: readComments,
    photos: readPhotos,
    logos: readLogos,
    brands: async () => (await ler("marcas")).map((row) => docOf(row.id, row.raw)),
    // só admin
    radar: async () => (await api("admin/radar")).map(({ id, raw, status, ...applied }) => docOf(id, { ...raw, status, ...(applied.applied_at ? applied : {}) })),
    radar_runs: async () => (await api("admin/radar_runs")).map((row) => docOf(row.id, row.raw)),
  };

  async function readSnapshot(name) {
    if (name === "votes") return readVotes();
    if (SNAPSHOT_READERS[name]) return snapshotOf(await SNAPSHOT_READERS[name]());
    throw new Error(`Coleção sem leitura: ${name}`);
  }

  async function getDocument(name, id) {
    if (!["versions", "sources", "models", "brands", "meta", "catalog"].includes(name)) throw new Error(`Coleção sem leitura de documento: ${name}`);
    return docOf(id, await lerDoc(name, id));
  }

  const gravar = (colecao, acao, id, dados) => api("gravar", { metodo: "POST", corpo: { colecao, acao, id, dados } });
  const WRITERS = {
    votes: (id, data) => saveVotes(id, data.cars),
    comments: (id, data) => saveComments(id, data.items),
    photos: (id, data) => saveImage("photos", id, data),
    logos: (id, data) => saveImage("logos", id, data),
  };
  ["meta", "versions", "models", "brands", "catalog", "change_log", "price_changes"].forEach((name) => { WRITERS[name] = (id, data) => gravar(name, "set", id, data); });

  const subscribers = new Map();

  async function refresh(name) {
    const list = subscribers.get(name);
    if (!list || !list.length) return;
    try {
      const snapshot = await readSnapshot(name);
      list.forEach((subscriber) => subscriber.next(snapshot));
    } catch (error) {
      list.forEach((subscriber) => subscriber.error && subscriber.error(error));
    }
  }

  function afterWrite(name) {
    if (IMAGE_KINDS[name]) imagesLoading = null;
    // a curtida já aparece na hora na tela; a recontagem vem na próxima atualização
    if (name !== "votes") refresh(name);
  }

  function collection(name) {
    return {
      onSnapshot(next, error) {
        if (!subscribers.has(name)) subscribers.set(name, []);
        const subscriber = { next, error };
        subscribers.get(name).push(subscriber);
        readSnapshot(name).then(next, (failure) => error && error(failure));
        return () => subscribers.set(name, subscribers.get(name).filter((item) => item !== subscriber));
      },
      doc(id) {
        return {
          get: () => getDocument(name, id),
          async set(data) {
            if (!WRITERS[name]) throw new Error(`Coleção sem gravação: ${name}`);
            await WRITERS[name](id, data);
            afterWrite(name);
          },
          async update(patch) {
            if (name !== "radar") throw new Error(`Coleção sem atualização: ${name}`);
            await gravar("radar", "update", id, patch);
            afterWrite(name);
          },
          async delete() {
            if (!IMAGE_KINDS[name]) throw new Error(`Coleção sem exclusão: ${name}`);
            await gravar(name, "apagar", id);
            afterWrite(name);
          },
        };
      },
    };
  }

  setInterval(() => {
    if (document.visibilityState !== "visible") return;
    refresh("votes");
    refresh("comments");
  }, REFRESH_MS);

  window.claude = {
    async use(name) {
      await ready;
      if (name === "db") return { collection };
      if (name === "user") return userApi;
      if (name === "assets") return currentUser && currentUser.isAdmin ? assetsApi : null;
      return null;
    },
  };
})();
