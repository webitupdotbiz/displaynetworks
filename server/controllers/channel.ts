import { Request, Response } from 'express';
import type { IChannel } from '../models/channel.js';
import type { IRule } from '../models/rule.js';
import { newId, readStore, writeStore } from '../store.js';
import { RuleEngine } from '../services/rule.engine.js';
import { channelCache, rulesCache } from '../services/store.cache.js';
import { notifyChannelChanged } from '../services/channel.socket.js';
import {
  copyAllowedFields, createSearchRegex, requireBodyObject,
  validateOptionalString, validateOptionalStringArray
} from '../middleware/validate-body.js';

export default class ChannelCtrl {
  private getOwnerScope(req: Request): string | undefined {
    if (req.user?.role === 'admin') return undefined;
    if (req.user?.role === 'groupadmin') return req.user.id;
    return req.user?.role;
  }

  private sanitizePayload(body: unknown): Partial<IChannel> {
    const input = requireBodyObject(body);
    for (const field of ['name', 'displayName', 'value', 'search', 'notes']) {
      validateOptionalString(input, field);
    }
    validateOptionalStringArray(input, 'tags');
    const payload = copyAllowedFields(input, ['name', 'displayName', 'value', 'search', 'tags', 'notes']) as Partial<IChannel>;
    if (payload.name !== undefined) {
      payload.name = payload.name.toLowerCase();
      if (!/^[a-z0-9-]+$/.test(payload.name)) throw new Error('Name must contain only alphanumeric characters and dashes');
    }
    if (payload.value) {
      const match = payload.value.match(/^https?:\/\/(?:www\.)?youtu\.be\/([A-Za-z0-9_-]+)(?:\?.*)?$/);
      if (match) payload.value = `https://youtube.com/embed/${match[1]}?autoplay=1`;
    }
    return payload;
  }

  private headers(res: Response): void {
    res.header('Cache-Control', 'private, no-cache, no-store, must-revalidate');
    res.header('Expires', '-1');
    res.header('Pragma', 'no-cache');
  }

  getAll = async (req: Request, res: Response): Promise<Response> => {
    try {
      this.headers(res);
      const scope = this.getOwnerScope(req);
      if (scope && req.params.id && req.params.id !== scope) return res.status(403).json({ error: 'Forbidden' });
      const owner = scope ?? req.params.id;
      const search = createSearchRegex(req.query.term);
      const matches = readStore(db => db.channels.filter(c => (!owner || c.owner === owner) && (!search || search.test(c.search))));
      matches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b._id.localeCompare(a._id));
      const lastIndex = req.params.last ? matches.findIndex(c => c._id === req.params.last) : -1;
      const channels = (req.params.last && lastIndex < 0
        ? matches.filter(c => c._id < req.params.last)
        : matches.slice(lastIndex + 1)).slice(0, 15);
      return res.status(200).json({ count: matches.length, channels });
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : 'An unknown error occurred' });
    }
  };

  get = async (req: Request, res: Response): Promise<Response> => {
    const scope = this.getOwnerScope(req);
    const channel = readStore(db => db.channels.find(c => c._id === req.params.id && (!scope || c.owner === scope)));
    return channel ? res.status(200).json(channel) : res.status(404).json({ error: 'Channel not found' });
  };

  insert = async (req: Request, res: Response): Promise<Response> => {
    try {
      const payload = this.sanitizePayload(req.body);
      if (!payload.name || !payload.displayName) throw new Error('name and displayName are required');
      const now = new Date().toISOString();
      const channel: IChannel = {
        _id: newId(), name: payload.name, displayName: payload.displayName,
        owner: this.getOwnerScope(req) ?? req.user?.id ?? '', value: payload.value ?? '', search: payload.search ?? '',
        tags: payload.tags ?? [], notes: payload.notes ?? '', createdAt: now, updatedAt: now
      };
      await writeStore(db => {
        if (db.channels.some(c => c.name === channel.name)) throw new Error('Channel name already exists');
        db.channels.push(channel);
      });
      await notifyChannelChanged(channel.name);
      return res.status(201).json(channel);
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : 'An unknown error occurred' });
    }
  };

  update = async (req: Request, res: Response): Promise<Response> => {
    try {
      const payload = this.sanitizePayload(req.body);
      const scope = this.getOwnerScope(req);
      const previous = await writeStore(db => {
        const index = db.channels.findIndex(c => c._id === req.params.id && (!scope || c.owner === scope));
        if (index < 0) return null;
        if (payload.name && db.channels.some(c => c._id !== req.params.id && c.name === payload.name)) {
          throw new Error('Channel name already exists');
        }
        const old = db.channels[index];
        db.channels[index] = { ...old, ...payload, updatedAt: new Date().toISOString() };
        return old;
      });
      if (!previous) return res.status(404).json({ error: 'Channel not found' });
      channelCache.invalidate(previous.name);
      if (payload.name) channelCache.invalidate(payload.name);
      await notifyChannelChanged(previous.name);
      if (payload.name && payload.name !== previous.name) await notifyChannelChanged(payload.name);
      return res.status(200).json({ message: 'OK' });
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : 'An unknown error occurred' });
    }
  };

  count = async (req: Request, res: Response): Promise<Response> => {
    this.headers(res);
    const scope = this.getOwnerScope(req);
    if (scope && req.params.id && req.params.id !== scope) return res.status(403).json({ error: 'Forbidden' });
    const owner = scope ?? req.params.id;
    const count = readStore(db => db.channels.filter(c => !owner || c.owner === owner).length);
    return res.status(200).json(count);
  };

  delete = async (req: Request, res: Response): Promise<Response> => {
    try {
      const scope = this.getOwnerScope(req);
      const deleted = await writeStore(db => {
        let index = db.channels.findIndex(c => c._id === req.params.id && (!scope || c.owner === scope));
        if (index < 0) {
          index = db.channels.findIndex(c => c.name === req.params.id.toLowerCase() && (!scope || c.owner === scope));
        }
        return index < 0 ? null : db.channels.splice(index, 1)[0];
      });
      if (!deleted) return res.status(404).json({ error: 'Channel not found' });
      channelCache.invalidate(deleted.name);
      await notifyChannelChanged(deleted.name);
      return res.status(200).json({ message: 'OK' });
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : 'An unknown error occurred' });
    }
  };

  fetchChannelByName = async (name: string): Promise<IChannel | null> =>
    readStore(db => db.channels.find(c => c.name === name) ?? null);

  fetchActiveRulesForOwner = async (owner: string): Promise<IRule[]> =>
    readStore(db => db.rules.filter(r => r.owner === owner && r.isActive).sort((a, b) => a.priority - b.priority));

  evaluateAndApplyRules = (channel: IChannel, rules: IRule[]): IChannel => {
    const match = RuleEngine.findFirstMatch(channel, rules);
    return { ...channel, ...(match ? { value: match.overrideUrl, matchedRuleName: match.name } : {}), owner: '' };
  };

  getByNameApplyRules = async (req: Request, res: Response): Promise<Response> => {
    try {
      this.headers(res);
      const name = (req.params.name || '').trim().toLowerCase();
      let channel = channelCache.get(name);
      if (!channel) {
        channel = await this.fetchChannelByName(name) ?? undefined;
        if (channel) channelCache.set(name, channel);
      }
      if (!channel) return res.status(404).json({ error: 'Channel not found' });
      let rules = rulesCache.get(channel.owner);
      if (!rules) {
        rules = await this.fetchActiveRulesForOwner(channel.owner);
        rulesCache.set(channel.owner, rules);
      }
      return res.status(200).json(this.evaluateAndApplyRules(channel, rules));
    } catch (error) {
      return res.status(500).json({ error: error instanceof Error ? error.message : 'An unknown error occurred' });
    }
  };

  checkNameAvailable = async (req: Request, res: Response): Promise<Response> => {
    const exists = readStore(db => db.channels.some(c => c.name === req.params.name.toLowerCase()));
    return res.status(200).json({ exists });
  };
}
