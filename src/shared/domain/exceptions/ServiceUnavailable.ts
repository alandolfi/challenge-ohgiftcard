import { Exception } from './Exception';

/** Una dependencia externa no respondió; el cliente reintenta. HTTP 503. */
export class ServiceUnavailable extends Exception {}
