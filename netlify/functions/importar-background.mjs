/* TEMPORÁRIA (sai depois da troca): cópia dos dados do Supabase (server/importar.mjs), como função de fundo
   (até 15 minutos). Chamada por POST /.netlify/functions/importar-background?etapa=tabelas|arquivos,
   só com as variáveis SUPABASE_URL e SUPABASE_SECRET_KEY no Netlify. O andamento e as contagens ficam no
   Blobs (chave "importacao"); GET /api/importar mostra. Nenhum dado vai na resposta. */
import { comBanco, copiasDe, lojas } from '../../server/ambiente.mjs';
import { importarTabelas, importarArquivos } from '../../server/importar.mjs';

export default async (req, context) => {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) return;
  const url = new URL(req.url);
  if (req.method !== 'POST' || req.headers.get('origin') !== url.origin) return;
  const etapa = url.searchParams.get('etapa') === 'arquivos' ? 'arquivos' : 'tabelas';
  const { dados, imagens } = lojas(context);
  const anterior = (await dados.get('importacao', { type: 'json' }).catch(() => null)) || {};
  const salvar = x => dados.setJSON('importacao', { ...anterior, ...x, em: new Date().toISOString() });
  await salvar({ [etapa]: { andamento: 'rodando' } });
  try {
    const r = etapa === 'tabelas' ? await importarTabelas({ tx: comBanco }) : await importarArquivos({ tx: comBanco, store: imagens });
    if (etapa === 'tabelas') await copiasDe(context).refazer();
    await salvar({ [etapa]: { andamento: 'pronto', resultado: r } });
  } catch (e) {
    console.error('importar', etapa, String(e));
    await salvar({ [etapa]: { andamento: 'erro', erro: String(e.message || e).slice(0, 300) } });
  }
};
