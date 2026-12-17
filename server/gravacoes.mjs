/* =====================================================================
   Gravações que o site faz (as mesmas de public/supabase-adapter.js, que
   gravava direto no Supabase). Quem pode o quê, como as regras do banco
   (RLS) faziam lá:
     conta  curtidas e comentários da própria pessoa (o admin apaga comentário de qualquer um)
     admin  catálogo, marcas, modelos, versões, radar, imagens, configurações
   ===================================================================== */
import { fail, UUID } from './ops.mjs';

/* ---------- utilidades */

const tiposCache = new Map();
async function tipos(c, tabela) {
  if (!tiposCache.has(tabela)) {
    const r = await c.query(`select a.attname as nome, format_type(a.atttypid, a.atttypmod) as tipo from pg_attribute a
      where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped`, [`public.${tabela}`]);
    tiposCache.set(tabela, new Map(r.rows.map(x => [x.nome, x.tipo])));
  }
  return tiposCache.get(tabela);
}
const valor = (v, tipo) => (v == null ? null : /^jsonb?$/.test(tipo) ? JSON.stringify(v) : v);

/** insert ... on conflict: igual ao upsert do supabase-js (ignorar = ignoreDuplicates) */
export async function upsert(c, tabela, linha, { conflito = 'id', ignorar = false } = {}) {
  const t = await tipos(c, tabela);
  const cols = Object.keys(linha).filter(k => t.has(k));
  if (!cols.length) return;
  const params = cols.map(k => valor(linha[k], t.get(k)));
  const alvo = conflito.split(',').map(s => s.trim());
  const sets = cols.filter(k => !alvo.includes(k)).map(k => `"${k}" = excluded."${k}"`);
  const acao = ignorar || !sets.length ? 'do nothing' : `do update set ${sets.join(', ')}`;
  await c.query(`insert into public.${tabela} (${cols.map(k => `"${k}"`).join(', ')}) values (${cols.map((k, i) => `$${i + 1}::${t.get(k)}`).join(', ')})
    on conflict (${alvo.map(k => `"${k}"`).join(', ')}) ${acao}`, params);
}

const dataOuNulo = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
const semIndefinido = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === undefined ? null : v]));
const texto = (v, max = 200) => (typeof v === 'string' && v.length <= max ? v : fail(400, 'Dados inválidos.'));
const objeto = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : fail(400, 'Dados inválidos.'));

/* ---------- versões, modelos, marcas e catálogo (mesmo mapeamento do supabase-adapter.js) */

function linhaVersao(v) {
  const pt = v.powertrain || {}, preco = v.price || {}, origem = v.origin || {};
  return semIndefinido({
    id: v.id, brand_id: v.brand_id, model_id: v.model_id, brand: v.brand, model: v.model, version: v.version || '',
    display_name: v.display_name, model_year: v.model_year, status: v.status || 'on_sale', body: v.body,
    price: preco.value, price_kind: preco.kind, price_ref_month: preco.ref_month, price_promo: preco.promo,
    price_validity: preco.validity, price_source_id: preco.source_id,
    engine_desc: pt.engine_desc, fuel: pt.fuel, fuel_raw: pt.fuel_raw, propulsion: pt.propulsion, power_cv: pt.power_cv,
    power_cv_status: pt.power_cv_status, torque_kgfm: pt.torque_kgfm, displacement_l: pt.displacement_l,
    transmission: pt.transmission, transmission_raw: pt.transmission_raw, drive: pt.drive, turbo: pt.turbo,
    brand_country: origem.brand_country, manufactured_in: origem.manufactured_in, national: origem.national,
    highlights: v.highlights || [],
    // specs não vai aqui: é montado no banco a partir de version_specs (fonte por dado) e o radar não pode sobrescrever
    quality: v.quality || {}, notes: v.notes, source_ids: v.sources || [], image_refs: v.images || [], radar_item_id: v.radar,
    raw: v
  });
}

async function gravarVersao(c, id, doc) {
  const v = { ...objeto(doc), id: texto(id) };
  // o radar grava a versão antes do modelo e da marca, mas o banco exige que eles existam
  await upsert(c, 'brands', { id: v.brand_id, name: v.brand || v.brand_id }, { ignorar: true });
  await upsert(c, 'models', { id: v.model_id, brand_id: v.brand_id, name: v.model || v.model_id }, { ignorar: true });
  await upsert(c, 'versions', linhaVersao(v));
  const fontes = [...new Set(Array.isArray(v.sources) ? v.sources.filter(x => typeof x === 'string') : [])];
  if (fontes.length) {
    await c.query(`insert into public.version_sources (version_id, source_id)
      select $1, s.id from public.sources s where s.id = any($2::text[]) on conflict (version_id, source_id) do nothing`, [v.id, fontes]);
  }
}

const gravarModelo = (c, id, d) => upsert(c, 'models', semIndefinido({ id: texto(id), brand_id: d.brand_id, name: d.name, body: d.body,
  status: d.status || 'on_sale', price_min: d.price_min, price_max: d.price_max, raw: { ...objeto(d), id } }));

const gravarMarca = (c, id, d) => upsert(c, 'brands', semIndefinido({ id: texto(id), name: d.name, group_name: d.group, country: d.country,
  status: d.status || 'on_sale', raw: { ...objeto(d), id } }));

async function gravarCatalogo(c, marcaId, doc) {
  objeto(doc);
  for (const r of Array.isArray(doc.rows) ? doc.rows : []) {
    await upsert(c, 'versions', semIndefinido({ id: texto(r.i), brand_id: doc.brand_id || marcaId, brand: doc.brand, model_id: r.m, model: r.mn,
      version: r.v || '', catalog_row: r, new_since: dataOuNulo(r.nv), updated_since: dataOuNulo(r.up) }));
  }
}

/* ---------- radar */

const COLUNAS_RADAR = ['status', 'applied_at', 'applied_log', 'applied_brand', 'applied_model'];
async function atualizarRadar(c, id, patch) {
  objeto(patch);
  const r = (await c.query(`select raw from public.radar_items where id = $1`, [texto(id)])).rows[0];
  if (!r) fail(404, 'Item do radar não encontrado.');
  const cols = COLUNAS_RADAR.filter(k => k in patch);
  const t = await tipos(c, 'radar_items');
  const params = [id, JSON.stringify({ ...(r.raw || {}), ...patch }), ...cols.map(k => valor(patch[k], t.get(k)))];
  await c.query(`update public.radar_items set raw = $2::jsonb${cols.map((k, i) => `, "${k}" = $${i + 3}::${t.get(k)}`).join('')} where id = $1`, params);
}

/* ---------- imagens (o arquivo em si fica no Blobs: server/imagens.mjs) */

export const TIPOS_IMAGEM = {
  photos: { kind: 'model_photo', bucket: 'car-photos', tabela: 'models', coluna: 'photo_media_id' },
  logos: { kind: 'brand_logo', bucket: 'brand-logos', tabela: 'brands', coluna: 'logo_media_id' }
};
const slugMarca = nome => String(nome).normalize('NFKD').replace(/[^\w]/g, '').toLowerCase();

/** dono da imagem: o modelo (fotos) ou a marca pelo nome simplificado (logos), como o site faz */
export async function donoImagem(c, colecao, docId) {
  if (colecao === 'photos') return texto(docId);
  const marcas = (await c.query(`select id, name from public.brands`)).rows;
  const m = marcas.find(b => slugMarca(b.name) === docId);
  if (!m) fail(404, `Marca não encontrada: ${docId}`);
  return m.id;
}

export async function registrarImagem(c, { colecao, owner, path, tipo, bytes, asset, ai, em }) {
  const cfg = TIPOS_IMAGEM[colecao];
  await c.query(`update public.media set is_current = false where kind = $1 and owner_id = $2 and is_current`, [cfg.kind, owner]);
  const m = (await c.query(`insert into public.media (kind, owner_id, bucket, storage_path, mime_type, bytes, ai_generated, is_current, legacy_asset_id, uploaded_at)
    values ($1, $2, $3, $4, $5, $6, $7, true, $8, $9) returning id`, [cfg.kind, owner, cfg.bucket, path, tipo, bytes, ai === true, asset, em])).rows[0];
  await c.query(`update public.${cfg.tabela} set ${cfg.coluna} = $1 where id = $2`, [m.id, owner]);
}

async function tirarImagem(c, colecao, docId) {
  const cfg = TIPOS_IMAGEM[colecao], owner = await donoImagem(c, colecao, docId);
  await c.query(`update public.media set is_current = false where kind = $1 and owner_id = $2 and is_current`, [cfg.kind, owner]);
  await c.query(`update public.${cfg.tabela} set ${cfg.coluna} = null where id = $1`, [owner]);
}

/* ---------- curtidas e comentários (da própria conta) */

async function gravarCurtidas(c, uid, carros) {
  if (!Array.isArray(carros) || carros.length > 2000 || carros.some(x => typeof x !== 'string' || x.length > 200)) fail(400, 'Dados inválidos.');
  const lista = [...new Set(carros)];
  await c.query(`delete from public.votes where user_id = $1 and not (version_id = any($2::text[]))`, [uid, lista]);
  await c.query(`insert into public.votes (user_id, version_id) select $1, v.id from public.versions v where v.id = any($2::text[]) on conflict do nothing`, [uid, lista]);
}

/* o site regrava a lista inteira de comentários de uma pessoa: o que é novo entra, o que sumiu sai.
   Devolve { idDoNavegador: idDaLinha } para o site reconhecer os novos na próxima gravação. */
async function gravarComentarios(c, uid, docId, itens, admin) {
  if (!Array.isArray(itens) || itens.length > 5000) fail(400, 'Dados inválidos.');
  const propria = docId === uid;
  if (!propria && !admin) fail(403, 'Sem permissão.', 'permission_denied');
  const conhecidos = new Set((await c.query(UUID.test(docId)
    ? `select id from public.comments where user_id = $1::uuid and deleted_at is null`
    : `select id from public.comments where user_id is null and legacy_user_id = $1 and deleted_at is null`, [docId])).rows.map(r => r.id));
  const mantidos = new Set(), novos = {};
  for (const it of itens) {
    objeto(it);
    if (conhecidos.has(it.id)) { mantidos.add(it.id); continue; }
    if (!propria) fail(403, 'Sem permissão.', 'permission_denied');
    const corpo = texto(it.text, 10000);
    const r = (await c.query(`insert into public.comments (user_id, model_id, version_id, body) values ($1, $2, $3, $4) returning id`,
      [uid, texto(it.mid), it.vid ? texto(it.vid) : null, corpo])).rows[0];
    novos[String(it.id)] = r.id;
  }
  const sair = [...conhecidos].filter(id => !mantidos.has(id));
  if (sair.length) await c.query(`delete from public.comments where id = any($1::uuid[])`, [sair]);
  return { ids: novos };
}

/* ---------- tabela de gravações: colecao → { nivel, refazer (cópias públicas), set/update/apagar } */

export const ESCRITAS = {
  votes: { nivel: 'conta', refazer: ['votos'], set: (c, { uid, id, dados }) => { if (id !== uid) fail(403, 'Sem permissão.', 'permission_denied'); return gravarCurtidas(c, uid, objeto(dados).cars); } },
  comments: { nivel: 'conta', refazer: ['comentarios', 'perfis'], set: (c, { uid, id, dados, admin }) => gravarComentarios(c, uid, texto(id), objeto(dados).items, admin) },
  meta: { nivel: 'admin', set: (c, { id, dados }) => upsert(c, 'site_meta', { key: texto(id), value: dados }, { conflito: 'key' }) },
  versions: { nivel: 'admin', set: (c, { id, dados }) => gravarVersao(c, id, dados) },
  models: { nivel: 'admin', set: (c, { id, dados }) => gravarModelo(c, id, objeto(dados)) },
  brands: { nivel: 'admin', set: (c, { id, dados }) => gravarMarca(c, id, objeto(dados)) },
  catalog: { nivel: 'admin', set: (c, { id, dados }) => gravarCatalogo(c, texto(id), dados) },
  change_log: { nivel: 'admin', set: (c, { dados: d }) => upsert(c, 'change_log', semIndefinido({ at: objeto(d).at, actor: d.by, radar_item_id: d.item, model_id: d.model, payload: d }), { conflito: 'id', ignorar: true }) },
  // a mesma notícia sobre a mesma versão não vira um segundo registro
  price_changes: { nivel: 'admin', set: (c, { dados }) => upsert(c, 'price_changes', semIndefinido(objeto(dados)), { conflito: 'version_id,source_url', ignorar: true }) },
  radar: { nivel: 'admin', update: (c, { id, dados }) => atualizarRadar(c, id, dados) },
  photos: { nivel: 'admin', apagar: (c, { id }) => tirarImagem(c, 'photos', texto(id)) },
  logos: { nivel: 'admin', apagar: (c, { id }) => tirarImagem(c, 'logos', texto(id)) }
};
