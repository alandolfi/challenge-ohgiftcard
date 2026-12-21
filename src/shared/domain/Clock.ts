/** Reloj de la aplicación (puerto): los tests lo reemplazan por uno controlable. */
export abstract class Clock {
  abstract now(): Date;
}
