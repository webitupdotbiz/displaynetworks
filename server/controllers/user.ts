import { createHash, randomBytes } from 'node:crypto';
import { Request, Response } from 'express';
import jwt, { JwtPayload } from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { type IUser, type PublicUser, publicUser } from '../models/user.js';
import { newId, readStore, writeStore } from '../store.js';
import sendEmail from '../services/emailService.js';
import { notifyUserStatusChanged } from '../services/channel.socket.js';
import { getAccessTokenTtlSeconds, getRefreshTokenTtlSeconds, getJwtSecret, signToken } from '../middleware/utils/jwt.js';
import {
  copyAllowedFields,
  createSearchRegex,
  requireBodyObject,
  validateEmail,
  validateOptionalString,
  validateOptionalStringArray,
  validateOrigin
} from '../middleware/validate-body.js';

export const hashPassword = async (password: string): Promise<string> => {
  return await bcrypt.hash(password, 10);
};

export const hashResetToken = (token: string): string => {
  return createHash('sha256').update(token).digest('hex');
};

interface UserJwtPayload extends JwtPayload {
  user?: {
    id?: string;
    role?: string;
    email?: string;
  };
}

function isUserJwtPayload(decoded: unknown): decoded is UserJwtPayload {
  if (typeof decoded !== 'object' || decoded === null) {
    return false;
  }
  
  const payload = decoded as Record<string, unknown>;
  if (typeof payload['user'] !== 'object' || payload['user'] === null) {
    return false;
  }

  const user = payload['user'] as Record<string, unknown>;
  return (
    typeof user['id'] === 'string' &&
    typeof user['role'] === 'string' &&
    typeof user['email'] === 'string'
  );
}

export default class UserCtrl {
  private isManager(req: Request): boolean {
    return !!req.user?.id && (req.user.role === 'admin' || req.user.role === 'groupadmin');
  }

  private canManage(req: Request, user: Pick<IUser, 'role'>): boolean {
    return this.isManager(req) &&
      (user.role === req.user?.id || (req.user?.role === 'admin' && user.role === 'groupadmin'));
  }

  private managedUser(req: Request, id: string): IUser | undefined {
    return readStore(db => db.users.find(user => user._id === id && this.canManage(req, user)));
  }

  private updateUser = async (id: string, patch: Partial<IUser>): Promise<IUser | null> =>
    writeStore(db => {
      const index = db.users.findIndex(user => user._id === id);
      if (index < 0) return null;
      if (patch.email !== undefined) {
        patch.email = validateEmail(patch.email.trim()).toLowerCase();
        if (db.users.some(user => user._id !== id && user.email === patch.email)) {
          throw new Error('Email already exists');
        }
      }
      db.users[index] = { ...db.users[index], ...patch, updatedAt: new Date().toISOString() };
      return db.users[index];
    });

  update = async (req: Request, res: Response): Promise<Response> => {
    if (!this.isManager(req)) return res.status(403).json({ error: 'Forbidden' });
    if (!this.managedUser(req, req.params.id)) return res.status(404).json({ error: 'User not found' });
    try {
      const body = requireBodyObject(req.body);
      validateOptionalString(body, 'email');
      validateOptionalString(body, 'search');
      validateOptionalString(body, 'notes');
      validateOptionalStringArray(body, 'tags');
      const payload = copyAllowedFields(body, ['email', 'search', 'tags', 'notes']);
      await this.updateUser(req.params.id, payload as Partial<IUser>);
      return res.status(200).json({ message: 'OK' });
    } catch (err) {
      const error = err instanceof Error ? err.message : 'An unknown error occurred';
      return res.status(400).json({ error });
    }
  };

  getAll = async (req: Request, res: Response): Promise<Response> => {
    if (!this.isManager(req)) return res.status(403).json({ error: 'Forbidden' });
    try {
      res.header('Cache-Control', 'private, no-cache, no-store, must-revalidate');
      res.header('Expires', '-1');
      res.header('Pragma', 'no-cache');
      const result: { count?: number; users?: PublicUser[] } = {};
      const searchRegex = createSearchRegex(req.query.term);
      const scope = req.query.scope;
      if (scope !== undefined && scope !== 'members' && scope !== 'admins') {
        return res.status(400).json({ error: 'Invalid user scope' });
      }
      if (scope === 'admins' && req.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const role = req.user?.role === 'admin' && scope !== 'members' ? 'groupadmin' : req.user?.id;
      const matches = readStore(db => db.users.filter(user =>
        user.role === role && (!searchRegex || searchRegex.test(user.search))));
      result.count = matches.length;
      matches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b._id.localeCompare(a._id));
      const lastIndex = req.params.last ? matches.findIndex(user => user._id === req.params.last) : -1;
      result.users = (req.params.last && lastIndex < 0
        ? matches.filter(user => user._id < req.params.last)
        : matches.slice(lastIndex + 1)).slice(0, 15).map(publicUser);
      return res.status(200).json(result);
    } catch (err) {
      const error = err instanceof Error ? err.message : 'An unknown error occurred';
      return res.status(400).json({ error });
    }
  };

login = async (req: Request, res: Response): Promise<Response> => {
    try {
      const body = requireBodyObject(req.body);
      const { email, password } = body;
      if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
        return res.sendStatus(403);
      }
      const normalizedEmail = validateEmail(email.trim()).toLowerCase();

      // Trim secrets to sanitize whitespace or carriage returns from env loading
      const envSecretToken = getJwtSecret('TOKEN_SECRET')?.trim();
      const refreshSecretToken = getJwtSecret('REFRESH_TOKEN_SECRET')?.trim();
      if (!envSecretToken || !refreshSecretToken) {
        return res.status(500).json({ error: 'JWT secrets misconfigured' });
      }

      const user = readStore(db => db.users.find(candidate => candidate.email === normalizedEmail));
      if (!user || !user.password) {
        return res.sendStatus(403);
      }

      const isMatch = await bcrypt.compare(password, user.password);
      if (!isMatch) {
        return res.sendStatus(403);
      }

      const userIdStr = user._id.toString();

      if (!user.active) {
        await this.updateUser(user._id, { active: true });
        notifyUserStatusChanged(userIdStr, true);
      }

      const basePayload = { id: userIdStr, role: user.role, email: user.email };

      // Pass cloned payload objects to prevent exp claim mutation across calls
      const accessToken = signToken(
        { user: { ...basePayload } },
        envSecretToken,
        getAccessTokenTtlSeconds()
      );
      const refreshToken = signToken(
        { user: { ...basePayload } },
        refreshSecretToken,
        getRefreshTokenTtlSeconds()
      );

      return res.status(200).json({ accessToken, refreshToken });
    } catch (err) {
      console.log('Login runtime error:', err);
      return res.sendStatus(500);
    }
  };

refresh = async (req: Request, res: Response): Promise<Response> => {
    try {
      const refreshToken = typeof req.body?.refreshToken === 'string' ? req.body.refreshToken.trim() : '';
      const secret = getJwtSecret('REFRESH_TOKEN_SECRET')?.trim();

      if (!refreshToken || !secret) {
        return res.status(401).json({ error: 'Missing or invalid refresh token' });
      }

      const decoded = jwt.verify(refreshToken, secret);

      if (!isUserJwtPayload(decoded) || !decoded.user?.id) {
        return res.status(401).json({ error: 'Invalid refresh token payload' });
      }
      const userId = decoded.user.id;

      const user = readStore(db => db.users.find(candidate => candidate._id === userId));
      if (!user) {
        return res.status(401).json({ error: 'User not found' });
      }

      const userIdStr = user._id.toString();
      const basePayload = { id: userIdStr, role: user.role, email: user.email };

      const accessToken = signToken(
        { user: { ...basePayload } },
        getJwtSecret('TOKEN_SECRET')?.trim() ?? '',
        getAccessTokenTtlSeconds()
      );
      const nextRefreshToken = signToken(
        { user: { ...basePayload } },
        secret,
        getRefreshTokenTtlSeconds()
      );

      return res.status(200).json({ accessToken, refreshToken: nextRefreshToken });
    } catch (error) {
      const errorName = error instanceof Error ? error.name : 'UnknownError';
      console.error(`Refresh token verification failed: ${errorName}`);
      return res.status(401).json({ error: 'Invalid or expired refresh token' });
    }
  };

  sendResetEmail = (origin: string, email: string, token: string): void => {
    const mailOptions = {
      from: `"${process.env.SEND_EMAIL_NAME}" <${process.env.SEND_EMAIL_ADDRESS}>`,
      to: email,
      subject: 'Account Password Reset',
      text: `You are receiving this email because you (or someone else) requested a password reset for this account.\n\nPlease click the link below or paste it into your browser to complete this process\n\n<${origin}/_reset/${token}>\n\nIf you did not request this, please ignore this email and your password will remain unchanged.`,
      html: `<h2>Password Reset</h2>You are receiving this email because you (or someone else) requested a password reset for this account.<br><br>Please click the link below or paste it into your browser to complete this process<br><br><a href="${origin}/_reset/${token}">${origin}/_reset/${token}</a><br><br>If you did not request this, please ignore this email and your password will remain unchanged.`
    };

    sendEmail(mailOptions);
  };

  sendInviteEmail = (admin: boolean, origin: string, email: string, token: string): void => {
    const appName = 'Display Networks';
    const msg = admin
      ? `You have been invited to be a ${appName} Group Admin.`
      : `You been invited to be a ${appName} Group Member.`;
    const subject = admin ? 'Group Admin Invitation' : 'Group Member Invitation';

    const mailOptions = {
      from: `"${process.env.SEND_EMAIL_NAME}" <${process.env.SEND_EMAIL_ADDRESS}>`,
      to: email,
      subject,
      text: `${msg}\n\nPlease click the link below or paste it into your browser to accept and complete the process\n\n<${origin}/_reset/${token}>`,
      html: `<h2>${appName} Invitation</h2>${msg}<br><br>Please click the link below or paste it into your browser to accept and complete the process<br><br><a href="${origin}/_reset/${token}">${origin}/_reset/${token}</a>`
    };

    sendEmail(mailOptions);
  };

  sendInvite = async (req: Request, res: Response): Promise<Response> => {
    try {
      const body = requireBodyObject(req.body);
      const recipientId = typeof body.userId === 'string' ? body.userId : '';
      const origin = typeof body.origin === 'string' ? body.origin : '';
      if (!this.isManager(req)) return res.status(403).json({ error: 'Forbidden' });

      if (!recipientId) {
        return res.status(400).json({ error: 'Missing recipient userId' });
      }
      if (origin) validateOrigin(origin);

      const recipient = this.managedUser(req, recipientId);
      if (!recipient) {
        return res.status(404).json({ error: 'Recipient user not found' });
      }

      const token = await new Promise<string>((resolve, reject) => {
        randomBytes(20, (err, buf) => {
          if (err) return reject(err);
          resolve(buf.toString('hex'));
        });
      });

      const hashedPassword = await hashPassword(token);
      const hashedToken = hashResetToken(token);
      await this.updateUser(recipientId, {
          resetPasswordToken: hashedToken,
          resetPasswordExpires: Date.now() + 365 * 24 * 60 * 60 * 1000,
          password: hashedPassword,
          active: false,
        });

      this.sendInviteEmail(recipient.role === 'groupadmin', origin, recipient.email, token);
      return res.status(200).json({ success: true, email: recipient.email });
    } catch {
      return res.status(500).json({ error: 'Failed to resend invite' });
    }
  };

  reset = async (req: Request, res: Response): Promise<Response> => {
    try {
      const body = requireBodyObject(req.body);
      if (typeof body.email !== 'string' || !body.email) {
        return res.sendStatus(403);
      }
      const normalizedEmail = validateEmail(body.email.trim()).toLowerCase();
      if (body.origin !== undefined) validateOrigin(body.origin);
      const user = readStore(db => db.users.find(candidate => candidate.email === normalizedEmail));
      if (!user) {
        return res.sendStatus(403);
      }

      const token = await new Promise<string>((resolve, reject) => {
        randomBytes(20, (err, buf) => {
          if (err) return reject(err);
          resolve(buf.toString('hex'));
        });
      });

      user.resetPasswordToken = hashResetToken(token);
      user.resetPasswordExpires = Date.now() + 24 * 60 * 60 * 1000;

      await this.updateUser(user._id, {
        resetPasswordToken: user.resetPasswordToken,
        resetPasswordExpires: user.resetPasswordExpires
      });

      this.sendResetEmail(typeof body.origin === 'string' ? body.origin : '', user.email, token);
      return res.status(200).json({});
    } catch {
      return res.sendStatus(500);
    }
  };

  doReset = async (req: Request, res: Response): Promise<Response> => {
    try {
      const body = requireBodyObject(req.body);
      const { password } = body;
      const { token } = req.params;

      if (typeof password !== 'string' || !password) {
        return res.sendStatus(400);
      }

      const user = readStore(db => db.users.find(candidate =>
        candidate.resetPasswordToken === hashResetToken(token) &&
        (candidate.resetPasswordExpires ?? 0) > Date.now()));

      if (!user) {
        return res.sendStatus(400);
      }

      const hashedPassword = await hashPassword(password);
      const userIdStr = user._id.toString();

      await this.updateUser(user._id, {
          password: hashedPassword,
          resetPasswordToken: '',
          resetPasswordExpires: undefined,
          active: true,
        });

      notifyUserStatusChanged(userIdStr, true);

      const updatedUser = readStore(db => db.users.find(candidate => candidate._id === user._id));
      if (!updatedUser) {
        return res.sendStatus(500);
      }

      return res.status(200).json(publicUser(updatedUser));
    } catch {
      return res.sendStatus(500);
    }
  };

  showReset = async (req: Request, res: Response): Promise<Response> => {
    try {
      const user = readStore(db => db.users.find(candidate =>
        candidate.resetPasswordToken === hashResetToken(req.params.token) &&
        (candidate.resetPasswordExpires ?? 0) > Date.now()));

      if (!user) {
        return res.sendStatus(400);
      }

      return res.status(200).json(publicUser(user));
    } catch {
      return res.sendStatus(500);
    }
  };

private sanitizeInsert = (req: Request, hashpass: string, token: string) => {
    const body = requireBodyObject(req.body);
    const data = requireBodyObject(body.data);
    const { email, search, tags, notes } = data;
    const roledata = req?.user?.role;
    const userId = typeof req?.user?.id === 'string' ? req.user.id : '';
    if (typeof roledata !== 'string') {
      throw new Error('Invalid Role parameter');
    }
    if (typeof email !== 'string') {
      throw new Error('Invalid Email parameter');
    }
    validateEmail(email);
    if (tags !== undefined && !Array.isArray(tags)) {
      throw new Error('Invalid tags parameter');
    }
    if (search !== undefined && search !== null && typeof search !== 'string') {
      throw new Error('Invalid Search parameter');
    }
    if (notes !== undefined && notes !== null && typeof notes !== 'string') {
      throw new Error('Invalid Notes parameter');
    }
    const normalizedTags = Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === 'string') : [];
    if (body.scope !== undefined && body.scope !== 'members' && body.scope !== 'admins') {
      throw new Error('Invalid user scope');
    }
    if (body.scope === 'admins' && roledata !== 'admin') {
      throw new Error('Forbidden user scope');
    }
    const role = roledata === 'admin' && body.scope !== 'members' ? 'groupadmin' : userId;
    const resetPasswordExpires = Date.now() + 365 * 24 * 60 * 60 * 1000;

    return {
      email,
      search: typeof search === 'string' ? search : '',
      tags: normalizedTags,
      notes: typeof notes === 'string' ? notes : '',
      role,
      password: hashpass,
      resetPasswordToken: hashResetToken(token),
      resetPasswordExpires,
      active: false
    };
  };

  insert = async (req: Request, res: Response): Promise<Response> => {
    if (!this.isManager(req)) return res.status(403).json({ error: 'Forbidden' });
    if (req.user?.role !== 'admin' && req.body?.scope === 'admins') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    try {
      const token = await new Promise<string>((resolve, reject) => {
        randomBytes(20, (err, buf) => {
          if (err) return reject(err);
          resolve(buf.toString('hex'));
        });
      });
      const hashedPassword = await hashPassword(token);
      const body = requireBodyObject(req.body);
      const origin = body.origin;
      if (origin && typeof origin !== 'string') {
        throw new Error('Invalid Origin parameter');
      }
      if (origin) validateOrigin(origin);
      const sanitizedData = this.sanitizeInsert(req, hashedPassword, token);
      const now = new Date().toISOString();
      const obj: IUser = {
        ...sanitizedData,
        _id: newId(),
        email: sanitizedData.email.trim().toLowerCase(),
        search: sanitizedData.search ?? '',
        createdAt: now,
        updatedAt: now
      };
      await writeStore(db => {
        if (db.users.some(user => user.email === obj.email)) throw new Error('Email already exists');
        db.users.push(obj);
      });
      this.sendInviteEmail(obj.role === 'groupadmin', typeof origin === 'string' ? origin : '', sanitizedData.email, token);

      return res.status(201).json(publicUser(obj));
    } catch (err) {
      const error = err instanceof Error ? err.message : 'An unknown error occurred';
      return res.status(400).json({ error });
    }
  };

  get = async (req: Request, res: Response): Promise<Response> => {
    if (!this.isManager(req)) return res.status(403).json({ error: 'Forbidden' });
    const user = this.managedUser(req, req.params.id);
    return user ? res.status(200).json(publicUser(user)) : res.status(404).json({ error: 'User not found' });
  };

  count = async (req: Request, res: Response): Promise<Response> => {
    if (!this.isManager(req)) return res.status(403).json({ error: 'Forbidden' });
    return res.status(200).json(readStore(db => req.user?.role === 'admin'
      ? db.users.length
      : db.users.filter(user => user.role === req.user?.id).length));
  };

  delete = async (req: Request, res: Response): Promise<Response> => {
    if (!this.isManager(req)) return res.status(403).json({ error: 'Forbidden' });
    if (!this.managedUser(req, req.params.id)) return res.status(404).json({ error: 'User not found' });
    try {
      await writeStore(db => {
        const index = db.users.findIndex(user => user._id === req.params.id);
        if (index >= 0) db.users.splice(index, 1);
      });
      return res.status(200).json({ message: 'OK' });
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : 'An unknown error occurred' });
    }
  };
}
