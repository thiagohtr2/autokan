/* =====================================================================
   Onde cada coisa fica no Netlify, conforme o endereço:
     produção    lojas do site inteiro (Blobs com nome)
     prévia      lojas só daquela publicação (getDeployStore): a prévia tem
                 o próprio banco, e as cópias e a fila de visitas dela não
                 podem se misturar com as da produção.
   As imagens são as mesmas em todo lugar (um arquivo nunca muda de conteúdo).
   ===================================================================== */
import { getStore, getDeployStore } from '@netlify/blobs';
import { purgeCache } from '@netlify/cache';
import { getPool } from './database.mjs';
import { criarInstantaneos } from './instantaneos.mjs';

export const ehProducao = context => !context?.deploy?.context || context.deploy.context === 'production';

export function lojas(context) {
  const producao = ehProducao(context);
  const loja = name => (producao ? getStore({ name, consistency: 'strong' }) : getDeployStore({ name, consistency: 'strong' }));
  // a prévia grava imagens novas na loja comum (nomes únicos), mas não apaga as que a produção usa
  return { dados: loja('dados'), visitas: loja('visitas'), imagens: getStore({ name: 'imagens' }), producao };
}

/** limpa o cache da Netlify das etiquetas (as páginas e as leituras públicas) */
export async function purgar(tags) {
  if (!tags.length) return;
  try { await purgeCache({ tags }); } catch (e) { console.error('cache: não deu para limpar', tags, String(e)); }
}

/* ---------- para as funções da Netlify: banco e cópias públicas */

export async function comBanco(fn) {
  const c = await getPool().connect();
  try {
    await c.query('begin');
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (e) { await c.query('rollback').catch(() => {}); throw e; }
  finally { c.release(); }
}

const copias = new Map();
/** cópias públicas desta publicação (produção ou a prévia) */
export function copiasDe(context) {
  const k = context?.deploy?.id || 'local';
  if (!copias.has(k)) copias.set(k, criarInstantaneos({ store: lojas(context).dados, comBanco, purgar }));
  return copias.get(k);
}
