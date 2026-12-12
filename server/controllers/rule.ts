import type { Request, Response } from 'express';
import { type IRuleDoc, type RuleScheduleType } from '../models/rule.js';
import { newId, readStore, writeStore } from '../store.js';
import { rulesCache } from '../services/store.cache.js';     
import { notifyOwnerChanged } from '../services/channel.socket.js';
import {
  copyAllowedFields,
  createSearchRegex,
  requireBodyObject,
  validateOptionalBoolean,
  validateOptionalNullableString,
  validateOptionalString,
  validateOptionalStringArray
} from '../middleware/validate-body.js';

export default class RuleCtrl {

  private getOwnerScope(req: Request): string | undefined {
    if (req.user?.role === 'admin') return undefined;
    if (req.user?.role === 'groupadmin') return req.user.id;
    return req.user?.role;
  }

  private hasOwnerAccess(req: Request, owner: string | undefined): boolean {
    const ownerScope = this.getOwnerScope(req);
    return ownerScope === undefined || ownerScope === owner;
  }

  private normalizeScheduleType(value: unknown): RuleScheduleType {
    if (value === undefined || value === null || value === '') {
      return 'CLIENT_CLOCK';
    }

    if (value === 'CLIENT_CLOCK' || value === 'GLOBAL_INSTANT') {
      return value;
    }

    throw new Error('Invalid scheduleType. Must be CLIENT_CLOCK or GLOBAL_INSTANT.');
  }

  private normalizeTimezone(value: unknown): string {
    if (value === undefined || value === null || value === '') {
      return 'UTC';
    }

    if (typeof value !== 'string') {
      throw new Error('Invalid timezone. Must be an IANA timezone string.');
    }

    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value });
      return value;
    } catch {
      throw new Error('Invalid timezone. Must be a valid IANA timezone string.');
    }
  }

  private sanitizePayload(body: unknown): Partial<IRuleDoc> {
    const input = requireBodyObject(body);
    for (const field of [
      'name', 'overrideUrl', 'matchStrategy', 'search', 'scheduleType', 'timezone', 'owner', 'notes'
    ]) {
      validateOptionalString(input, field);
    }
    for (const field of ['startTime', 'endTime', 'startDate', 'endDate']) {
      validateOptionalNullableString(input, field);
    }
    validateOptionalBoolean(input, 'isActive');
    validateOptionalStringArray(input, 'tags');
    if (input.daysOfWeek !== undefined &&
        (!Array.isArray(input.daysOfWeek) || input.daysOfWeek.some((value) => typeof value !== 'number'))) {
      throw new Error('daysOfWeek must be an array of numbers');
    }
    if (input.matchStrategy !== undefined && input.matchStrategy !== 'ANY' && input.matchStrategy !== 'ALL') {
      throw new Error('Invalid matchStrategy');
    }
    for (const field of ['startDate', 'endDate']) {
      if (input[field] === '') input[field] = null;
      if (typeof input[field] === 'string') {
        const date = new Date(input[field]);
        if (Number.isNaN(date.getTime())) throw new Error(`${field} must be a valid date`);
        input[field] = date.toISOString();
      }
    }
    return copyAllowedFields(input, [
      'name', 'overrideUrl', 'matchStrategy', 'tags', 'search', 'startTime', 'endTime',
      'startDate', 'endDate', 'daysOfWeek', 'scheduleType', 'timezone', 'owner', 'notes', 'isActive'
    ]) as Partial<IRuleDoc>;
  }

  getOrderedRules = async (req: Request, res: Response): Promise<Response> => {
    try {
      res.header('Cache-Control', 'private, no-cache, no-store, must-revalidate');
      res.header('Expires', '-1');
      res.header('Pragma', 'no-cache');

      const result: { count?: number; rules?: IRuleDoc[] } = {};
      
      const ownerScope = this.getOwnerScope(req);
      if (ownerScope && req.params.id && req.params.id !== ownerScope) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const owner = ownerScope ?? req.params.id;

      const searchRegex = createSearchRegex(req.query.term as string | undefined);
      const matches = readStore(db => db.rules.filter(rule =>
        (!owner || rule.owner === owner) && (!searchRegex || searchRegex.test(rule.search ?? ''))));
      result.count = matches.length;
      const lastPriority = Number(req.params.last);
      result.rules = matches.filter(rule => !req.params.last || Number.isNaN(lastPriority) || rule.priority > lastPriority)
        .sort((a, b) => a.priority - b.priority).slice(0, 15);
      return res.status(200).json(result);
    } catch (err) {
      const error = err instanceof Error ? err.message : 'An unknown error occurred';
      return res.status(400).json({ error });
    }
  };

  get = async (req: Request, res: Response): Promise<Response> => {
    try {
      const ownerScope = this.getOwnerScope(req);
      if (ownerScope && req.params.id !== ownerScope) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const rule = readStore(db => db.rules.find(r => r._id === req.params.ruleId && r.owner === (ownerScope ?? req.params.id)));
      if (!rule) {
        return res.status(404).json({ error: 'Rule not found' });
      }
      return res.status(200).json(rule);
    } catch (err) {
      const error = err instanceof Error ? err.message : 'An unknown error occurred';
      return res.status(500).json({ error });
    }
  };

  count = async (req: Request, res: Response): Promise<Response> => {
    res.header('Cache-Control', 'private, no-cache, no-store, must-revalidate');
    res.header('Expires', '-1');
    res.header('Pragma', 'no-cache');
    try {
      const ownerScope = this.getOwnerScope(req);
      if (ownerScope && req.params.id && req.params.id !== ownerScope) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const owner = ownerScope ?? req.params.id;
      const count = readStore(db => db.rules.filter(r => !owner || r.owner === owner).length);
      return res.status(200).json(count);
    } catch (err) {
      const error = err instanceof Error ? err.message : 'An unknown error occurred';
      return res.status(400).json({ error });
    }
  };

  insert = async (req: Request, res: Response): Promise<Response> => {
    try {
      const ruleData = this.sanitizePayload(req.body);
      const ownerScope = this.getOwnerScope(req);
      if (ownerScope && req.params.id && req.params.id !== ownerScope) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      if (ownerScope) ruleData.owner = ownerScope;
      if (ruleData.isActive === undefined) {
        ruleData.isActive = true;
      }
      ruleData.scheduleType = this.normalizeScheduleType(ruleData.scheduleType);
      ruleData.timezone = this.normalizeTimezone(ruleData.timezone);

      if (Array.isArray(ruleData.tags)) {
        ruleData.tags = ruleData.tags.map((tag: string) => tag.trim().toLowerCase());
      }

      if (!ruleData.owner || !ruleData.name?.trim() || !ruleData.overrideUrl?.trim()) {
        throw new Error('owner, name and overrideUrl are required');
      }
      const now = new Date().toISOString();
      const obj = await writeStore(db => {
        const first = db.rules.filter(r => r.owner === ruleData.owner).sort((a, b) => a.priority - b.priority)[0];
        const rule: IRuleDoc = {
          ...ruleData, _id: newId(), owner: ruleData.owner!, name: ruleData.name!.trim(),
          overrideUrl: ruleData.overrideUrl!.trim(), matchStrategy: ruleData.matchStrategy ?? 'ANY',
          tags: ruleData.tags ?? [], notes: ruleData.notes ?? '', search: ruleData.search ?? '',
          startTime: ruleData.startTime || null, endTime: ruleData.endTime || null,
          startDate: ruleData.startDate ?? null, endDate: ruleData.endDate ?? null,
          daysOfWeek: ruleData.daysOfWeek ?? [], priority: first ? first.priority - 1 : 0,
          isActive: ruleData.isActive ?? true, createdAt: now, updatedAt: now
        };
        db.rules.push(rule);
        return rule;
      });
      rulesCache.invalidate(obj.owner);
      await notifyOwnerChanged(obj.owner);
      return res.status(201).json(obj);
    } catch (err) {
      const error = err instanceof Error ? err.message : 'An unknown error occurred';
      return res.status(400).json({ error });
    }
  };

  update = async (req: Request, res: Response): Promise<Response> => {
    try {
      const ruleId = typeof req.params.ruleId === 'string' ? req.params.ruleId : req.params.id;
      const updatePayload = this.sanitizePayload(req.body);
      const ownerScope = this.getOwnerScope(req);
      if (ownerScope && req.params.id && req.params.id !== ownerScope) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      if (ownerScope) updatePayload.owner = ownerScope;

      if (Array.isArray(updatePayload.tags)) {
        updatePayload.tags = updatePayload.tags.map((tag: string) => tag.trim().toLowerCase());
      }

      if (updatePayload.startDate === '') updatePayload.startDate = null;
      if (updatePayload.endDate === '') updatePayload.endDate = null;
      if (updatePayload.startTime === '') updatePayload.startTime = null;
      if (updatePayload.endTime === '') updatePayload.endTime = null;

      if (Object.prototype.hasOwnProperty.call(updatePayload, 'scheduleType')) {
        updatePayload.scheduleType = this.normalizeScheduleType(updatePayload.scheduleType);
      }

      if (Object.prototype.hasOwnProperty.call(updatePayload, 'timezone')) {
        updatePayload.timezone = this.normalizeTimezone(updatePayload.timezone);
      }

      const existingRule = await writeStore(db => {
        const index = db.rules.findIndex(r => r._id === ruleId && (!ownerScope || r.owner === ownerScope));
        if (index < 0) return null;
        const existing = db.rules[index];
        db.rules[index] = { ...existing, ...updatePayload, updatedAt: new Date().toISOString() };
        return existing;
      });
      if (!existingRule) {
        return res.status(404).json({ error: 'Rule not found.' });
      }

      const ownerId = typeof updatePayload.owner === 'string' ? updatePayload.owner : existingRule.owner;
      rulesCache.invalidate(ownerId);
      await notifyOwnerChanged(ownerId);
      return res.status(200).json({ message: 'OK' });
    } catch (err) {
      const error = err instanceof Error ? err.message : 'An unknown error occurred';
      return res.status(400).json({ error });
    }
  };

  delete = async (req: Request, res: Response): Promise<Response> => {
    try {
      const ruleId = typeof req.params.ruleId === 'string' ? req.params.ruleId : req.params.id;
      const ownerScope = this.getOwnerScope(req);
      if (ownerScope && req.params.id && req.params.id !== ownerScope) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const ruleToDelete = await writeStore(db => {
        const index = db.rules.findIndex(r => r._id === ruleId && (!ownerScope || r.owner === ownerScope));
        return index < 0 ? null : db.rules.splice(index, 1)[0];
      });
      
      if (!ruleToDelete) {
        return res.status(404).json({ error: 'Rule not found.' });
      }

      rulesCache.invalidate(ruleToDelete.owner);
      await notifyOwnerChanged(ruleToDelete.owner);
      
      return res.status(200).json({ message: 'OK' });
    } catch (err) {
      const error = err instanceof Error ? err.message : 'An unknown error occurred';
      return res.status(400).json({ error });
    }
  };

  swapPriority = async (req: Request, res: Response): Promise<Response> => {
    try {
      const body = requireBodyObject(req.body);
      const { ruleIdA, ruleIdB, ownerId } = body;

      if (typeof ruleIdA !== 'string' || typeof ruleIdB !== 'string' || typeof ownerId !== 'string' ||
          !ruleIdA || !ruleIdB || !ownerId) {
        return res.status(400).json({ error: 'Missing swap transaction variables.' });
      }
      if (!this.hasOwnerAccess(req, ownerId)) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const swapped = await writeStore(db => {
        const ruleA = db.rules.find(r => r._id === ruleIdA && r.owner === ownerId);
        const ruleB = db.rules.find(r => r._id === ruleIdB && r.owner === ownerId);
        if (!ruleA || !ruleB) return false;
        [ruleA.priority, ruleB.priority] = [ruleB.priority, ruleA.priority];
        ruleA.updatedAt = ruleB.updatedAt = new Date().toISOString();
        return true;
      });
      if (!swapped) {
        return res.status(404).json({ error: 'Rules not found or scope mismatched.' });
      }

      rulesCache.invalidate(ownerId);
      await notifyOwnerChanged(ownerId);
      return res.status(200).json({ message: 'OK' });
    } catch (err) {
      const error = err instanceof Error ? err.message : 'An unknown error occurred';
      return res.status(400).json({ error });
    }
  };

  getDropdownTags = async (req: Request, res: Response): Promise<Response> => {
    try {
      res.header('Cache-Control', 'private, no-cache, no-store, must-revalidate');
      res.header('Expires', '-1');
      res.header('Pragma', 'no-cache');
      
      const ownerScope = this.getOwnerScope(req);
      if (ownerScope && req.params.id !== ownerScope) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const ownerId = ownerScope ?? req.params.id;

      const rawTags = readStore(db => [...new Set(db.channels.filter(c => c.owner === ownerId).flatMap(c => c.tags))]);
      const sortedTags = rawTags.slice().sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
      const tags = sortedTags.filter((tag) => !tag.startsWith('id:'));
      const channels = sortedTags.filter((tag) => tag.startsWith('id:'));

      return res.status(200).json({
        tags,
        channels,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : 'An unknown error occurred';
      return res.status(400).json({ error });
    }
  };
}
