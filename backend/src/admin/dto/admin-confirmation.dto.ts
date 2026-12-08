import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  Length,
  MaxLength,
} from 'class-validator';

// What takes something away from someone (taking an event down, annulling a
// ticket, suspending an account) is confirmed with the ADMIN's password, so
// an open session isn't enough to do it.
export class AdminPasswordDto {
  @IsString({ message: 'Escribí tu contraseña' })
  @IsNotEmpty({ message: 'Escribí tu contraseña' })
  @MaxLength(200, { message: 'Contraseña incorrecta.' })
  password: string;
}

// The reason stays in NeoPass: neither the owner nor the organizer sees it.
export class AdminReasonDto extends AdminPasswordDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString({ message: 'Escribí el motivo' })
  @Length(3, 300, {
    message: 'El motivo tiene que tener entre 3 y 300 caracteres',
  })
  reason: string;
}

export class ResendTicketDto {
  // A new QR first: the one that leaked stops letting anyone in.
  @IsOptional()
  @IsBoolean({ message: 'No es válido' })
  newQr?: boolean;
}
