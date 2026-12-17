/* =====================================================================
   O que o site lê do banco. As leituras públicas viram cópias prontas no
   Netlify Blobs (server/instantaneos.mjs), refeitas só quando algo muda:
   visitante nunca acorda o banco. Os formatos são os mesmos que o site
   recebia do Supabase (json_agg do Postgres, como o PostgREST fazia).
   ===================================================================== */

/** linhas de uma consulta no formato JSON do Postgres (datas em texto, números como números) */
export async function linhas(c, sql, params = []) {
  const r = await c.query(`select coalesce(json_agg(t), '[]'::json) as j from (${sql}) t`, params);
  const j = r.rows[0].j;
  return typeof j === 'string' ? JSON.parse(j) : j;
}

const porId = lista => Object.fromEntries(lista.map(x => [x.id, x]));

/* Regras de leitura que o Supabase aplicava (RLS) e que o servidor aplica aqui:
   comentários apagados não aparecem; do radar, o público vê só as notícias (colunas de notícia, sem as ignoradas);
   lancamentos_no_ar já tira os ocultos. */
const RADAR_PUBLICO = `coalesce(status, 'novo') <> 'ignorado' and url is not null`;

/* nome → { tag, ler(c) }. tag = etiqueta do cache da Netlify, limpa quando a cópia é refeita. */
export const PUBLICAS = {
  catalogo: { tag: 'catalogo', ler: c => linhas(c, `select brand_id, brand, catalog_row from public.versions where catalog_row is not null order by id`) },
  marcas: { tag: 'catalogo', ler: c => linhas(c, `select id, name, raw from public.brands order by id`) },
  modelos: { tag: 'catalogo', ler: async c => porId(await linhas(c, `select id, raw from public.models order by id`)) },
  versoes: { tag: 'catalogo', ler: async c => porId(await linhas(c, `select id, raw, specs from public.versions order by id`)) },
  fontes: { tag: 'catalogo', ler: async c => porId(await linhas(c, `select id, raw, name, url, consulted_at from public.sources order by id`)) },
  imagens: { tag: 'imagens', ler: c => linhas(c, `select id, kind, owner_id, bucket, storage_path, legacy_asset_id, ai_generated, uploaded_at from public.media where is_current order by id`) },
  noticias: { tag: 'noticias', ler: c => linhas(c, `select model_id, title, summary, source, url, date, extra from public.news order by id`) },
  alertas: { tag: 'noticias', ler: c => linhas(c, `select model_id, kind, title, summary, affects, source, url, date from public.alerts order by id`) },
  precos: { tag: 'precos', ler: c => linhas(c, `select id, version_id, old_price, new_price, change_type, starts_on, ends_on, reason, source_name, source_url, reported_on, encerrada_em from public.price_changes order by id`) },
  lancamentos: { tag: 'lancamentos', ler: c => linhas(c, `select id, model_id, tipo, titulo, versoes, lancado_em, data_precisao, fica_ate from public.lancamentos_no_ar order by id`) },
  meta: { tag: 'meta', ler: async c => Object.fromEntries((await linhas(c, `select key, value from public.site_meta order by key`)).map(x => [x.key, x.value])) },
  comentarios: { tag: 'comentarios', ler: c => linhas(c, `select id, user_id, legacy_user_id, model_id, version_id, body, created_at from public.comments where deleted_at is null order by created_at, id`) },
  // nome de quem comentou (o site mostra o nome ao lado do comentário; e-mail nunca sai daqui)
  perfis: { tag: 'comentarios', ler: async c => Object.fromEntries((await linhas(c, `select p.id, p.display_name from public.profiles p where exists (select 1 from public.comments m where m.user_id = p.id and m.deleted_at is null) order by p.id`)).map(x => [x.id, x.display_name])) },
  votos: { tag: 'votos', ler: async c => ({
    counts: Object.fromEntries((await linhas(c, `select version_id, votes from public.vote_counts()`)).map(x => [x.version_id, Number(x.votes)])),
    people: Number((await c.query(`select public.vote_people() as n`)).rows[0].n) || 0
  }) },
  // tudo o que as páginas do servidor (netlify/functions/paginas.mjs) usam, numa leitura só
  paginas: { tag: 'paginas', ler: async c => ({
    versoes: await linhas(c, `select id, brand_id, brand, model_id, catalog_row, price_source_id, price_ref_month, drive, manufactured_in, updated_at, specs from public.versions where catalog_row is not null order by id`),
    marcas: await linhas(c, `select id, name, country from public.brands order by id`),
    modelos: await linhas(c, `select id, brand_id, name, body from public.models order by id`),
    midias: await linhas(c, `select kind, owner_id, bucket, storage_path, uploaded_at from public.media where is_current and kind in ('model_photo', 'brand_logo') order by id`),
    meta: await linhas(c, `select key, value from public.site_meta where key in ('visibility', 'brand_sites') order by key`),
    fontes: await linhas(c, `select id, name, url, consulted_at from public.sources order by id`),
    noticias: await linhas(c, `select model_id, title, summary, source, url, date from public.news order by id`),
    alertas: await linhas(c, `select model_id, kind, title, summary, affects, source, url, date from public.alerts order by id`),
    radar: await linhas(c, `select id, title, summary, kind, brand, model, model_id, date, source, url from public.radar_items where ${RADAR_PUBLICO} order by id`),
    precos: await linhas(c, `select version_id, price, price_kind, valid_from from public.version_prices order by valid_from`),
    mudancas: await linhas(c, `select version_id, old_price, new_price, change_type, starts_on, ends_on, reported_on, source_name, source_url from public.price_changes order by id`),
    lancamentos: await linhas(c, `select id, model_id, tipo, titulo, resumo, versoes, lancado_em, data_precisao, fonte, fonte_url, fica_ate from public.lancamentos_no_ar order by lancado_em desc, id desc`)
  }) }
};

/* listas que só o admin lê (direto do banco, sem cópia) */
export const DO_ADMIN = {
  radar: c => linhas(c, `select id, raw, status, applied_at, applied_log, applied_brand, applied_model from public.radar_items order by id`),
  radar_runs: c => linhas(c, `select id, raw from public.radar_runs order by id`)
};
