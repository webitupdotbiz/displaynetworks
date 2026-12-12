import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import bcrypt from 'bcryptjs';
import { open, type Db, type DeepReadonly } from 'lowdb';
import type { IUser } from './models/user.js';
import type { IChannel } from './models/channel.js';
import type { IRuleDoc } from './models/rule.js';
import { validateEmail } from './middleware/validate-body.js';

export interface Database {
  users: IUser[];
  channels: IChannel[];
  rules: IRuleDoc[];
}

type Detached<T> = T extends readonly (infer Item)[]
  ? Detached<Item>[]
  : T extends object
    ? { -readonly [Key in keyof T]: Detached<T[Key]> }
    : T;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isNullableString(value: unknown): boolean {
  return value === null || isOptionalString(value);
}

function isUser(value: unknown): value is IUser {
  return isRecord(value) && typeof value._id === 'string' &&
    typeof value.email === 'string' && typeof value.password === 'string' &&
    typeof value.role === 'string' && typeof value.active === 'boolean' &&
    typeof value.search === 'string' && isStringArray(value.tags) &&
    typeof value.notes === 'string' && typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' && isOptionalString(value.resetPasswordToken) &&
    (value.resetPasswordExpires === undefined || typeof value.resetPasswordExpires === 'number');
}

function isChannel(value: unknown): value is IChannel {
  return isRecord(value) && typeof value._id === 'string' &&
    typeof value.name === 'string' && typeof value.displayName === 'string' &&
    typeof value.owner === 'string' && typeof value.value === 'string' &&
    typeof value.search === 'string' && isStringArray(value.tags) &&
    typeof value.notes === 'string' && typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' && isOptionalString(value.matchedRuleName);
}

function isRule(value: unknown): value is IRuleDoc {
  return isRecord(value) && typeof value._id === 'string' &&
    typeof value.name === 'string' && typeof value.owner === 'string' &&
    typeof value.overrideUrl === 'string' &&
    (value.matchStrategy === 'ANY' || value.matchStrategy === 'ALL') &&
    isStringArray(value.tags) && typeof value.priority === 'number' &&
    typeof value.isActive === 'boolean' && typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' && isOptionalString(value.notes) &&
    isOptionalString(value.search) && isNullableString(value.startTime) &&
    isNullableString(value.endTime) && isNullableString(value.startDate) &&
    isNullableString(value.endDate) &&
    (value.daysOfWeek === undefined || (Array.isArray(value.daysOfWeek) &&
      value.daysOfWeek.every(day => typeof day === 'number'))) &&
    (value.scheduleType === undefined || value.scheduleType === 'CLIENT_CLOCK' || value.scheduleType === 'GLOBAL_INSTANT') &&
    isOptionalString(value.timezone);
}

function isDatabase(value: unknown): value is Database {
  return isRecord(value) && Array.isArray(value.users) && value.users.every(isUser) &&
    Array.isArray(value.channels) && value.channels.every(isChannel) &&
    Array.isArray(value.rules) && value.rules.every(isRule);
}

let database: Db<Database> | undefined;
let writes: Promise<void> = Promise.resolve();
const processId = randomBytes(3).toString('hex');
let idCounter = randomBytes(3).readUIntBE(0, 3);
let lastIdTime = 0;

export function newId(): string {
  lastIdTime = Math.max(Date.now(), lastIdTime);
  idCounter = (idCounter + 1) % 0x1000000;
  return lastIdTime.toString(16).padStart(12, '0') + processId + idCounter.toString(16).padStart(6, '0');
}

export async function initializeStore(): Promise<void> {
  if (database) return;
  const filename = resolve(process.env.LOWDB_PATH || 'data/displaynetworks.jsonl');
  if (!filename.toLowerCase().endsWith('.jsonl')) {
    throw new Error('LOWDB_PATH must end in .jsonl; lowdb 7 JSON databases are not supported');
  }
  try {
    await access(filename.slice(0, -1));
    throw new Error('Existing lowdb 7 JSON database found; fresh installations only');
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  process.umask(0o077);
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 });
  let exists = false;
  try {
    const info = await stat(filename);
    if (!info.isFile() || info.size === 0) throw new Error('Invalid lowdb database file');
    const firstLine = (await readFile(filename, 'utf8')).split('\n', 1)[0];
    const snapshot: unknown = JSON.parse(firstLine);
    if (!isDatabase(snapshot)) throw new Error('Invalid lowdb database structure');
    exists = true;
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  const initial: Database = { users: [], channels: [], rules: [] };
  if (!exists) {
    const email = process.env.APP_ADMIN_LOGIN_EMAIL;
    const password = process.env.APP_ADMIN_LOGIN_PASSWORD;
    if (!email || !password) {
      throw new Error('APP_ADMIN_LOGIN_EMAIL and APP_ADMIN_LOGIN_PASSWORD are required to initialize the database');
    }
    const normalizedEmail = validateEmail(email.trim()).toLowerCase();
    const now = new Date().toISOString();
    initial.users.push({
      _id: newId(), email: normalizedEmail, password: await bcrypt.hash(password, 10),
      role: 'admin', active: true, search: normalizedEmail, tags: [], notes: '',
      createdAt: now, updatedAt: now
    });
  }
  const db = open<Database>(filename, initial);
  if (!isDatabase(db.data)) {
    db.close();
    throw new Error('Invalid lowdb database structure');
  }
  database = db;
}

export function readStore<T>(read: (data: DeepReadonly<Database>) => T): Detached<T> {
  if (!database) throw new Error('Database has not been initialized');
  const result = read(database.data);
  if (result === undefined) return result as Detached<T>;
  if (result !== null && typeof result === 'object' && 'then' in result && typeof result.then === 'function') {
    throw new Error('Store read callback must be synchronous');
  }
  const serialized = JSON.stringify(result);
  if (serialized === undefined) throw new Error('Store read result must be JSON-serializable');
  return JSON.parse(serialized);
}

export function writeStore<T>(update: (data: Database) => T): Promise<T> {
  const operation = writes.then(async () => {
    if (!database) throw new Error('Database has not been initialized');
    let result: T;
    database.update(draft => {
      const selected = update(draft);
      if (selected !== null && typeof selected === 'object' && 'then' in selected && typeof selected.then === 'function') {
        void Promise.resolve(selected).catch(error => console.error('Asynchronous store write callback failed:', error));
        throw new Error('Store write callback must be synchronous');
      }
      if (!isDatabase(draft)) throw new Error('Invalid lowdb database structure');
      if (selected === undefined) {
        result = selected;
      } else {
        const serialized = JSON.stringify(selected);
        if (serialized === undefined) throw new Error('Store write result must be JSON-serializable');
        result = JSON.parse(serialized);
      }
    });
    return result!;
  });
  writes = operation.then(() => undefined, () => undefined);
  return operation;
}
