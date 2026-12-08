import {
  Injectable,
  BadRequestException,
  UnauthorizedException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UserRepository } from './repositories/user.repository';
import { MailService } from '../mail/mail.service';
import { SUPPORT_EMAIL } from '../mail/mail-addresses';
import * as bcrypt from 'bcrypt';
import { hasUsableMercadoPagoToken } from '../payments/mercadopago-token';
import * as crypto from 'crypto';
import { Prisma, User, UserRole } from '@prisma/client';
import { RegisterUserDto } from './dto/register-user.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { isUniqueViolation } from '../prisma/prisma-errors';
import { BRAND_NAME_MESSAGE, mentionsNeoPass } from '../common/brand-name';
import { isOwnAvatarUrl } from './avatar-url';
import { EmailConfirmationService } from './email-confirmation.service';
import {
  CURRENT_LEGAL_VERSIONS,
  legalDocumentsFor,
} from '../legal/legal-documents';

const EMAIL_TAKEN = 'El correo electrónico ya existe';
const RESET_LINK_MS = 60 * 60 * 1000;
// One recovery mail per account every 5 minutes: asking again sooner keeps the
// link already sent. Nobody can flood a mailbox or spend the day's mails.
const RESET_MAIL_GAP_MS = 5 * 60 * 1000;
const RESET_SENT_MESSAGE =
  'Si el correo existe, te enviamos un enlace para recuperar la contraseña.';

function hashResetToken(token: string) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

@Injectable()
export class AuthService {
  constructor(
    private readonly userRepository: UserRepository,
    private readonly jwtService: JwtService,
    private readonly mailService: MailService,
    private readonly config: ConfigService,
    private readonly emailConfirmation: EmailConfirmationService,
  ) {}

  async validateUser(email: string, pass: string): Promise<any> {
    const user = await this.userRepository.findByEmail(email);
    // An account that only enters with Google has no password to match.
    if (user?.passwordHash && (await bcrypt.compare(pass, user.passwordHash))) {
      const { passwordHash, ...result } = user;
      return result;
    }
    return null;
  }

  private signToken(user: { id: string; email: string; role: string }) {
    return this.jwtService.sign({
      email: user.email,
      sub: user.id,
      role: user.role,
    });
  }

  // The session and the same profile as GET /auth/me. Every way in (password,
  // Google, registering) gets its session here, so a suspended account gets
  // none.
  async login(user: Pick<User, 'id' | 'email' | 'role'>) {
    const profile = await this.getProfile(user.id);
    return { access_token: this.signToken(user), user: profile };
  }

  async getProfile(userId: string) {
    const user = await this.userRepository.findProfile(userId);
    if (!user) throw new UnauthorizedException();
    if (user.suspendedAt) {
      throw new ForbiddenException(
        `Tu cuenta está suspendida. Si creés que es un error, escribinos a ${SUPPORT_EMAIL}.`,
      );
    }

    const hasBeenRpp = await this.userRepository.checkHasBeenRpp(user.id);
    const isCurrentlyScanner =
      await this.userRepository.checkIsCurrentlyScanner(user.id);

    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      avatarUrl: user.avatarUrl,
      // Organizers only; null without a producer name.
      companyName: user.organizerProfile?.companyName ?? null,
      emailVerified: user.emailVerifiedAt !== null,
      // Ways to enter, never the values themselves.
      hasPassword: user.passwordHash !== null,
      hasGoogle: user.googleId !== null,
      hasLinkedMp: hasUsableMercadoPagoToken(user, new Date()),
      hasBeenRpp,
      isCurrentlyScanner,
    };
  }

  // Name, producer name (organizers) and photo; only the fields sent change.
  // Nobody but the ADMIN account passes as NeoPass.
  async updateProfile(userId: string, role: UserRole, dto: UpdateProfileDto) {
    const canUseBrand = role === 'ADMIN';
    const data: Prisma.UserUpdateInput = {};

    if (dto.name !== undefined) {
      if (!canUseBrand && mentionsNeoPass(dto.name)) {
        throw new BadRequestException(BRAND_NAME_MESSAGE);
      }
      data.name = dto.name;
    }

    if (dto.companyName !== undefined) {
      const companyName = dto.companyName || null;
      if (!(await this.userRepository.hasOrganizerProfile(userId))) {
        throw new ForbiddenException(
          'Solo los organizadores tienen productora',
        );
      }
      if (companyName && !canUseBrand && mentionsNeoPass(companyName)) {
        throw new BadRequestException(BRAND_NAME_MESSAGE);
      }
      data.organizerProfile = { update: { companyName } };
    }

    if (dto.avatarUrl !== undefined) {
      const cloudinaryUrl = this.config.getOrThrow<string>('CLOUDINARY_URL');
      if (
        dto.avatarUrl !== null &&
        !isOwnAvatarUrl(dto.avatarUrl, cloudinaryUrl, userId)
      ) {
        throw new BadRequestException('Subí la foto desde NeoPass');
      }
      data.avatarUrl = dto.avatarUrl;
    }

    await this.userRepository.update(userId, data);
    return this.getProfile(userId);
  }

  async register(data: RegisterUserDto) {
    const existingUser = await this.userRepository.findByEmail(data.email);
    if (existingUser) {
      throw new ConflictException(EMAIL_TAKEN);
    }

    const salt = await bcrypt.genSalt();
    const hashedPassword = await bcrypt.hash(data.password, salt);
    // The account starts unconfirmed, with a code on its way to that email.
    const { code, record } = await this.emailConfirmation.newCode(
      'VERIFY',
      data.email,
      null,
      new Date(),
    );

    const userCreateInput: Prisma.UserCreateInput = {
      name: `${data.firstName} ${data.lastName}`.trim(),
      email: data.email,
      passwordHash: hashedPassword,
      role: data.role as any,
      emailCode: { create: record },
      // Saved with the account: the DTO only lets the versions in force in.
      legalAcceptances: {
        create: legalDocumentsFor(data.role).map((document) => ({
          document,
          version: CURRENT_LEGAL_VERSIONS[document],
        })),
      },
    };

    if (data.role === 'ORGANIZER') {
      userCreateInput.organizerProfile = {
        create: {
          phone: data.phone,
          companyName: data.companyName,
        },
      };

      userCreateInput.ticketPresets = {
        create: [
          { name: 'General', price: 0 },
          { name: 'VIP', price: 0 },
        ],
      };
    }

    let user: User;
    try {
      user = await this.userRepository.create(userCreateInput);
    } catch (error) {
      // Another registration for the same mailbox was saved in between.
      if (isUniqueViolation(error)) throw new ConflictException(EMAIL_TAKEN);
      throw error;
    }

    await this.emailConfirmation.mailRegistrationCode(user, code);
    // Starts the session: the next step is typing that code.
    return this.login(user);
  }

  async changePassword(userId: string, oldPass: string, newPass: string) {
    const user = await this.userRepository.findById(userId);
    if (!user) throw new UnauthorizedException('Usuario no encontrado');

    if (!user.passwordHash) {
      throw new BadRequestException(
        'Tu cuenta no tiene contraseña: creala desde Configuración.',
      );
    }
    const isValid = await bcrypt.compare(oldPass, user.passwordHash);
    // 400 and not 401: the front treats a 401 as an expired session.
    if (!isValid) {
      throw new BadRequestException('La contraseña actual es incorrecta');
    }

    const salt = await bcrypt.genSalt();
    const newHash = await bcrypt.hash(newPass, salt);

    // Closes every other session; this one continues with a new token.
    await this.userRepository.update(userId, {
      passwordHash: newHash,
      passwordChangedAt: new Date(),
    });

    return {
      message: 'Contraseña actualizada con éxito',
      access_token: this.signToken(user),
    };
  }

  // The same answer whether the account exists, gets a mail or already got
  // one a moment ago: it never tells which emails are registered.
  async forgotPassword(email: string) {
    const user = await this.userRepository.findByEmail(email);
    if (!user) return { message: RESET_SENT_MESSAGE };

    const resetToken = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    // Only the hash is stored: a database leak doesn't expose usable links.
    const started = await this.userRepository.startPasswordReset(
      user.id,
      hashResetToken(resetToken),
      new Date(now + RESET_LINK_MS),
      new Date(now + RESET_LINK_MS - RESET_MAIL_GAP_MS),
    );
    if (!started) return { message: RESET_SENT_MESSAGE };

    const resetLink = `${this.config.getOrThrow<string>('FRONTEND_URL')}/reset-password?token=${resetToken}`;

    await this.mailService.queuePasswordResetEmail({
      to: user.email,
      name: user.name,
      resetLink,
    });

    return { message: RESET_SENT_MESSAGE };
  }

  async resetPassword(token: string, newPass: string) {
    const user = await this.userRepository.findByResetToken(
      hashResetToken(token),
    );

    if (!user) {
      throw new BadRequestException(
        'El link para cambiar la contraseña no es válido o venció',
      );
    }

    const salt = await bcrypt.genSalt();
    const newHash = await bcrypt.hash(newPass, salt);

    // Whoever had the old password loses their open sessions too, and the
    // link proved the mailbox: the email ends up confirmed.
    await this.userRepository.completePasswordReset(
      user.id,
      newHash,
      new Date(),
    );

    return { message: 'Contraseña restablecida con éxito' };
  }

  async searchUsers(query: string, excludeUserId?: string) {
    if (!query || query.length < 3) return [];
    return this.userRepository.search(query, excludeUserId);
  }
}
