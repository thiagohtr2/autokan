/* Uma vez por dia (00:07 em Brasília), numa visita só ao banco:
   - a fila do contador de visitas entra no banco (server/visitas.mjs);
   - encerra as ofertas vencidas (public.encerra_ofertas, antes no pg_cron do Supabase);
   - refaz as cópias públicas e limpa o cache, porque o que está no ar depende da data
     (lançamentos que saem da lista, ofertas que acabam). */
import { comBanco, copiasDe, lojas } from '../../server/ambiente.mjs';
import { descarregar } from '../../server/visitas.mjs';

export default async (req, context) => {
  const visitas = await descarregar({ store: lojas(context).visitas, comBanco }).catch(e => ({ erro: String(e) }));
  await comBanco(c => c.query('select public.encerra_ofertas()'));
  const copias = await copiasDe(context).refazer();
  console.log('diaria', JSON.stringify({ visitas, copias: copias.length }));
};
export const config = { schedule: '7 3 * * *' };
