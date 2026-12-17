/* De hora em hora: avisos por e-mail de baixa de preço dos carros salvos (server/avisos.mjs).
   Só abre o banco quando o admin gravou algo depois da última rodada (marca "avisos-pendentes"
   no Blobs, posta pela API): sem mudança de preço não há o que avisar, e o banco continua dormindo. */
import { comBanco, lojas } from '../../server/ambiente.mjs';
import { enviarAvisos } from '../../server/avisos.mjs';

export default async (req, context) => {
  const { dados } = lojas(context);
  const marca = await dados.get('avisos-pendentes');
  if (!marca) return;
  const r = await enviarAvisos({ comBanco });
  // só tira a marca se nada foi gravado durante a rodada
  if ((await dados.get('avisos-pendentes')) === marca) await dados.delete('avisos-pendentes');
  console.log('avisos-preco', JSON.stringify(r));
};
export const config = { schedule: '17 * * * *' };
