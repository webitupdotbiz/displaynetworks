import { jest } from '@jest/globals';
import type { Request, Response } from 'express';
import type { Database } from './store.js';
import type { IUser } from './models/user.js';
import type { IChannel } from './models/channel.js';
import type { IRuleDoc } from './models/rule.js';

export let data: Database = { users: [], channels: [], rules: [] };
let sequence = 0;

export function resetData(): void {
  data = { users: [], channels: [], rules: [] };
  sequence = 0;
}

export function readStore<T>(read: (database: Readonly<Database>) => T): T {
  return read(structuredClone(data));
}

export async function writeStore<T>(write: (database: Database) => T): Promise<T> {
  const next = structuredClone(data);
  const result = write(next);
  data = next;
  return structuredClone(result);
}

export function newId(): string {
  return String(++sequence).padStart(24, '0');
}

const now = '2024-01-01T00:00:00.000Z';

export function user(overrides: Partial<IUser> = {}): IUser {
  return {
    _id: 'user-1', email: 'user@example.com', password: 'hash', role: 'groupadmin',
    active: true, search: 'user', tags: [], notes: '', createdAt: now, updatedAt: now, ...overrides
  };
}

export function channel(overrides: Partial<IChannel> = {}): IChannel {
  return {
    _id: 'channel-1', name: 'demo', displayName: 'Demo', owner: 'owner-1', value: 'https://example.com',
    search: 'demo', tags: [], notes: '', createdAt: now, updatedAt: now, ...overrides
  };
}

export function rule(overrides: Partial<IRuleDoc> = {}): IRuleDoc {
  return {
    _id: 'rule-1', name: 'Rule', owner: 'owner-1', overrideUrl: 'https://example.com/override',
    matchStrategy: 'ANY', tags: [], priority: 1, isActive: true, createdAt: now, updatedAt: now, ...overrides
  };
}

export function request(
  params: Record<string, string> = {}, body: unknown = {}, userData: { id: string; role: string } = { id: 'admin', role: 'admin' },
  query: Record<string, string> = {}
): Request {
  return { params, body, user: userData, query } as unknown as Request;
}

export function response() {
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    sendStatus: jest.fn().mockReturnThis(),
    header: jest.fn().mockReturnThis()
  };
  return res as typeof res & Response;
}
