// /imagens/<pasta>/<arquivo>: fotos dos carros e logos das marcas, guardadas no Netlify Blobs.
// O cache da Netlify guarda cada uma para sempre (o nome muda quando a imagem muda).
import { getStore } from '@netlify/blobs';
import { servirImagem } from '../../server/imagens.mjs';

export default async req => servirImagem(getStore({ name: 'imagens' }), new URL(req.url).pathname);
export const config = { path: '/imagens/*', method: ['GET', 'HEAD'] };
