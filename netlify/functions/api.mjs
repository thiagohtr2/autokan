// /api/*: a API do site (server/api.mjs), no lugar do acesso direto ao Supabase.
import { getPool } from '../../server/database.mjs';
import { criarAPI } from '../../server/api.mjs';
import { criarIdentidade } from '../../server/identidade.mjs';
import { lojas, purgar } from '../../server/ambiente.mjs';

export default criarAPI({
  identidade: (req, context) => criarIdentidade({ req, cookies: context.cookies, site: context.site?.url }),
  pool: getPool,
  lojas,
  purgar
});
export const config = { path: '/api/*' };
