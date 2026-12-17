/* =====================================================================
   Cópias prontas das leituras públicas, guardadas no Netlify Blobs.
   O visitante lê a cópia (pelo cache da Netlify, que guarda a resposta);
   o banco só é lido quando a cópia falta ou quando algo mudou.
   Depois de uma gravação, refazer() monta de novo as cópias afetadas e
   limpa as etiquetas do cache, para a mudança aparecer na hora.
   ===================================================================== */
import { PUBLICAS } from './leituras.mjs';

const VERSAO = 'v1';                 // mude se o formato de alguma cópia mudar
const chave = nome => `${VERSAO}/${nome}.json`;

/* store: Blobs com consistência forte (a cópia nova vale na hora em todo lugar);
   comBanco(fn): roda fn(cliente) numa conexão; purgar(tags): limpa o cache da Netlify */
export function criarInstantaneos({ store, comBanco, purgar = async () => {} }) {
  const memoria = new Map();         // nome → { etag, dados }: cópias grandes não são baixadas de novo se não mudaram
  const montando = new Map();        // nome → promessa: duas leituras ao mesmo tempo montam uma vez só

  async function montar(nome) {
    if (montando.has(nome)) return montando.get(nome);
    const p = (async () => {
      const dados = await comBanco(c => PUBLICAS[nome].ler(c));
      const r = await store.setJSON(chave(nome), dados);
      memoria.set(nome, { etag: r && r.etag, dados });
      return dados;
    })().finally(() => montando.delete(nome));
    montando.set(nome, p);
    return p;
  }

  return {
    /** dados da cópia (monta a partir do banco se ainda não existe) */
    async obter(nome) {
      if (!PUBLICAS[nome]) throw new Error(`leitura desconhecida: ${nome}`);
      const m = memoria.get(nome);
      if (m && m.etag) {
        const meta = await store.getMetadata(chave(nome)).catch(() => null);
        if (meta && meta.etag === m.etag) return m.dados;
      }
      const r = await store.getWithMetadata(chave(nome), { type: 'json' }).catch(() => null);
      if (r && r.data != null) { memoria.set(nome, { etag: r.etag, dados: r.data }); return r.data; }
      return montar(nome);
    },
    /** monta de novo as cópias (todas, se nomes vier vazio) e limpa o cache das etiquetas delas */
    async refazer(nomes) {
      const lista = nomes && nomes.length ? nomes.filter(n => PUBLICAS[n]) : Object.keys(PUBLICAS);
      for (const n of lista) { memoria.delete(n); await montar(n); }
      await purgar([...new Set(lista.map(n => PUBLICAS[n].tag))]);
      return lista;
    },
    /** apaga as cópias (a próxima leitura monta de novo) */
    async esquecer(nomes) {
      for (const n of nomes) { memoria.delete(n); await store.delete(chave(n)).catch(() => {}); }
    }
  };
}

export const TAGS = [...new Set(Object.values(PUBLICAS).map(x => x.tag))];
