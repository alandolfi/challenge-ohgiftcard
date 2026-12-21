import { Exception } from './Exception';

/** El recurso no existe (o no es visible para quien lo pide). HTTP 404. */
export class NotFound extends Exception {}
