/* Erros com status HTTP e mensagem em português para quem usa o site.
   codigo: o código que o site reconhece (ex.: os de AUTH_ERRORS em public/index.html). */
export class HttpError extends Error {
  constructor(status, message, codigo) { super(message); this.status = status; this.codigo = codigo; }
}
export const fail = (status, message, codigo) => { throw new HttpError(status, message, codigo); };
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
