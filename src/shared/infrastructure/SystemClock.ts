import { Clock } from 'src/shared/domain/Clock';

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}
