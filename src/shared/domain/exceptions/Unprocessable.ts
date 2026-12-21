import { Exception } from './Exception';

/** Pedido bien formado que viola una regla de negocio. HTTP 422. */
export class Unprocessable extends Exception {}
