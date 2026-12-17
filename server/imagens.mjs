/* =====================================================================
   Fotos dos carros e logos das marcas, no Netlify Blobs (store "imagens",
   chave <pasta>/<arquivo>, as mesmas pastas do Storage do Supabase:
   car-photos e brand-logos). Servidas em /imagens/<pasta>/<arquivo> pela
   função netlify/functions/imagens.mjs; o CDN de imagens da Netlify
   (/.netlify/images) reduz cada uma para o tamanho da tela.
   ===================================================================== */
import { fail } from './ops.mjs';
import { TIPOS_IMAGEM, donoImagem, registrarImagem } from './gravacoes.mjs';

export const EXTENSOES = { 'image/png': 'png', 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/avif': 'avif', 'image/svg+xml': 'svg' };
export const TAMANHO_MAX = 5.5 * 1024 * 1024;   // as funções aceitam até 6 MB por requisição
const PASTAS = new Set(Object.values(TIPOS_IMAGEM).map(t => t.bucket));

/** guarda o arquivo e registra no banco (o que o supabase-adapter.js fazia em saveImage) */
export async function salvarImagem({ store, comBanco, colecao, docId, asset, ai, em, tipo, bytes }) {
  const cfg = TIPOS_IMAGEM[colecao];
  if (!cfg) fail(400, 'Coleção sem imagem.');
  if (!/^[0-9a-f]{32}$/.test(asset || '')) fail(400, 'Imagem inválida.');
  const ext = EXTENSOES[tipo];
  if (!ext) fail(415, 'Use PNG, JPG, WebP, AVIF ou SVG.');
  if (!bytes || !bytes.byteLength) fail(400, 'Arquivo vazio.');
  if (bytes.byteLength > TAMANHO_MAX) fail(413, 'A imagem passa de 5,5 MB. Reduza antes de enviar.');
  return comBanco(async c => {
    const owner = await donoImagem(c, colecao, docId);
    const path = `${owner}-${asset.slice(0, 8)}.${ext}`;
    const r = await store.set(`${cfg.bucket}/${path}`, bytes, { metadata: { tipo }, onlyIfNew: true });
    if (r && r.modified === false) fail(409, 'Já existe um arquivo com este nome.');
    await registrarImagem(c, { colecao, owner, path, tipo, bytes: bytes.byteLength, asset, ai, em: new Date(Number(em) || Date.now()).toISOString() });
    return { path };
  });
}

/** apaga o arquivo e a linha dele (assets.delete do site); na prévia (manterArquivo) só a linha do banco da prévia */
export async function apagarImagem({ store, comBanco, asset, manterArquivo = false }) {
  if (!/^[0-9a-f]{32}$/.test(asset || '')) fail(400, 'Imagem inválida.');
  const m = await comBanco(c => c.query(`delete from public.media where legacy_asset_id = $1 returning bucket, storage_path`, [asset]).then(r => r.rows));
  if (!manterArquivo) for (const x of m) await store.delete(`${x.bucket}/${x.storage_path}`).catch(() => {});
}

/** resposta para GET /imagens/<pasta>/<arquivo> */
export async function servirImagem(store, caminho) {
  const partes = caminho.replace(/^\/?imagens\//, '').split('/').map(decodeURIComponent);
  if (partes.length < 2 || !PASTAS.has(partes[0]) || partes.some(p => !p || p === '..' || p === '.')) return new Response('Não encontrado', { status: 404 });
  const r = await store.getWithMetadata(partes.join('/'), { type: 'arrayBuffer' }).catch(() => null);
  if (!r || !r.data) return new Response('Não encontrado', { status: 404, headers: { 'Cache-Control': 'public, max-age=60' } });
  const tipo = (r.metadata && r.metadata.tipo) || 'application/octet-stream';
  return new Response(r.data, { headers: {
    'Content-Type': tipo,
    // o nome do arquivo muda a cada envio, então a mesma URL nunca muda de conteúdo
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Netlify-CDN-Cache-Control': 'public, durable, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    ...(tipo === 'image/svg+xml' ? { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" } : {})
  } });
}
