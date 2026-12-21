import { IsInt, IsUUID, Min } from 'class-validator';

/** Validación de forma en el borde HTTP. Las reglas de negocio (límite por cuenta) viven en el dominio. */
export class ReserveTicketsDto {
  @IsUUID()
  sectorId!: string;

  @IsInt()
  @Min(1)
  quantity!: number;
}
