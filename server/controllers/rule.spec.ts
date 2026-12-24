import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import * as store from '../test-support.js';

const notify = jest.fn<(owner: string) => Promise<void>>().mockResolvedValue(undefined);
jest.unstable_mockModule('../store.js', () => store);
jest.unstable_mockModule('../services/channel.socket.js', () => ({
  notifyOwnerChanged: notify,
  notifyChannelChanged: jest.fn<(name: string) => Promise<void>>().mockResolvedValue(undefined)
}));

const { default: RuleCtrl } = await import('./rule.js');
const { default: ChannelCtrl } = await import('./channel.js');
const { channelCache, rulesCache } = await import('../services/store.cache.js');

describe('RuleCtrl with lowdb data', () => {
  const ctrl = new RuleCtrl();
  const group = { id: 'owner-1', role: 'groupadmin' };
  beforeEach(() => {
    store.resetData();
    channelCache.clearAll();
    rulesCache.clearAll();
    notify.mockClear();
  });

  it('lists rules in priority order, searches and enforces owner scope', async () => {
    store.data.rules.push(
      store.rule({ _id: 'first', priority: 1, search: 'promo' }),
      store.rule({ _id: 'second', priority: 2, search: 'promo' }),
      store.rule({ _id: 'other', owner: 'other', search: 'promo' })
    );
    const res = store.response();
    await ctrl.getOrderedRules(store.request({ id: 'owner-1', last: '1' }, {}, group, { term: 'promo' }), res);
    expect(res.json).toHaveBeenCalledWith({ count: 2, rules: [expect.objectContaining({ _id: 'second' })] });
    const forbidden = store.response();
    await ctrl.getOrderedRules(store.request({ id: 'other' }, {}, group), forbidden);
    expect(forbidden.status).toHaveBeenCalledWith(403);
    const invalid = store.response();
    await ctrl.getOrderedRules(store.request({}, {}, group, { term: 'x'.repeat(1001) }), invalid);
    expect(invalid.status).toHaveBeenCalledWith(400);
  });

  it('creates rules with normalized schedules, tags and priorities', async () => {
    store.data.rules.push(store.rule({ priority: 3 }));
    const res = store.response();
    await ctrl.insert(store.request({ id: 'owner-1' }, {
      name: ' New ', overrideUrl: ' https://example.com ', tags: [' NEWS '],
      startDate: '2024-01-01', endDate: '', startTime: '', endTime: null,
      scheduleType: 'GLOBAL_INSTANT', timezone: 'Europe/London', daysOfWeek: [1]
    }, group), res);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(store.data.rules[1]).toMatchObject({
      owner: 'owner-1', name: 'New', tags: ['news'], priority: 2,
      startDate: '2024-01-01T00:00:00.000Z', endDate: null, startTime: null,
      scheduleType: 'GLOBAL_INSTANT', timezone: 'Europe/London'
    });

    expect(notify).toHaveBeenCalledWith('owner-1');
    const defaults = store.response();
    await ctrl.insert(store.request({}, { owner: 'new-owner', name: 'Default', overrideUrl: 'https://example.com' }), defaults);
    expect(store.data.rules[2]).toMatchObject({ priority: 0, scheduleType: 'CLIENT_CLOCK', timezone: 'UTC', isActive: true });
  });

  it('applies an administrator-owned rule to the administrator channel', async () => {
    const admin = { id: 'admin-id', role: 'admin' };
    const channels = new ChannelCtrl();
    const channelResponse = store.response();
    await channels.insert(store.request({}, { name: 'screen', displayName: 'Screen', value: 'original' }, admin), channelResponse);
    expect(channelResponse.status).toHaveBeenCalledWith(201);
    expect(store.data.channels[0].owner).toBe(admin.id);

    const ruleResponse = store.response();
    await ctrl.insert(store.request({ id: admin.id }, {
      owner: admin.id, name: 'Override', overrideUrl: 'https://example.com/override'
    }, admin), ruleResponse);
    expect(ruleResponse.status).toHaveBeenCalledWith(201);
    expect(store.data.rules[0].owner).toBe(admin.id);

    const list = store.response();
    await ctrl.getOrderedRules(store.request({ id: admin.id }, {}, admin), list);
    expect(list.json).toHaveBeenCalledWith({ count: 1, rules: [expect.objectContaining({ owner: admin.id })] });

    const member = { id: 'member-id', role: admin.id };
    const memberChannels = store.response();
    await channels.getAll(store.request({ id: admin.id }, {}, member), memberChannels);
    expect(memberChannels.json).toHaveBeenCalledWith({ count: 1, channels: [expect.objectContaining({ name: 'screen' })] });
    const memberRules = store.response();
    await ctrl.getOrderedRules(store.request({ id: admin.id }, {}, member), memberRules);
    expect(memberRules.json).toHaveBeenCalledWith({ count: 1, rules: [expect.objectContaining({ owner: admin.id })] });
    const foreignRules = store.response();
    await ctrl.getOrderedRules(store.request({ id: 'other' }, {}, member), foreignRules);
    expect(foreignRules.status).toHaveBeenCalledWith(403);

    const display = store.response();
    await channels.getByNameApplyRules(store.request({ name: 'screen' }), display);
    expect(display.json).toHaveBeenCalledWith(expect.objectContaining({
      value: 'https://example.com/override', matchedRuleName: 'Override'
    }));
  });

  it('rejects invalid rule data and forbidden owners', async () => {
    const base = { owner: 'owner-1', name: 'Rule', overrideUrl: 'https://example.com' };
    const invalid = [
      { ...base, scheduleType: 'OTHER' }, { ...base, timezone: 'not/a-zone' },
      { ...base, matchStrategy: 'OTHER' }, { ...base, daysOfWeek: ['1'] },
      { ...base, startDate: 'invalid' }, { ...base, tags: 'bad' },
      { ...base, isActive: 'yes' }, { ...base, name: '' }
    ];
    for (const body of invalid) {
      const res = store.response();
      await ctrl.insert(store.request({}, body), res);
      expect(res.status).toHaveBeenCalledWith(400);
    }
    const forbidden = store.response();
    await ctrl.insert(store.request({ id: 'other' }, base, group), forbidden);
    expect(forbidden.status).toHaveBeenCalledWith(403);
    expect(store.data.rules).toEqual([]);
  });

  it('gets, counts, updates and deletes rules within the owner scope', async () => {
    store.data.rules.push(store.rule());
    const get = store.response();
    await ctrl.get(store.request({ id: 'owner-1', ruleId: 'rule-1' }, {}, group), get);
    expect(get.json).toHaveBeenCalledWith(expect.objectContaining({ _id: 'rule-1' }));
    const count = store.response();
    await ctrl.count(store.request({ id: 'owner-1' }, {}, group), count);
    expect(count.json).toHaveBeenCalledWith(1);
    const update = store.response();
    await ctrl.update(store.request({ id: 'owner-1', ruleId: 'rule-1' }, {
      tags: [' SPORTS '], startTime: '', endTime: '', startDate: '', timezone: '', scheduleType: ''
    }, group), update);
    expect(update.status).toHaveBeenCalledWith(200);
    expect(store.data.rules[0]).toMatchObject({ tags: ['sports'], startTime: null, startDate: null, timezone: 'UTC', scheduleType: 'CLIENT_CLOCK' });
    const removed = store.response();
    await ctrl.delete(store.request({ id: 'owner-1', ruleId: 'rule-1' }, {}, group), removed);
    expect(removed.status).toHaveBeenCalledWith(200);
    for (const action of [ctrl.get, ctrl.update, ctrl.delete]) {
      const res = store.response();
      await action(store.request({ id: 'owner-1', ruleId: 'missing' }, {}, group), res);
      expect(res.status).toHaveBeenCalledWith(404);
    }
    for (const action of [ctrl.get, ctrl.count, ctrl.update, ctrl.delete]) {
      const res = store.response();
      await action(store.request({ id: 'other', ruleId: 'rule-1' }, {}, group), res);
      expect(res.status).toHaveBeenCalledWith(403);
    }
  });

  it('swaps priorities atomically and rejects missing or unauthorized rules', async () => {
    store.data.rules.push(store.rule({ _id: 'a', priority: 1 }), store.rule({ _id: 'b', priority: 2 }));
    const res = store.response();
    await ctrl.swapPriority(store.request({}, { ruleIdA: 'a', ruleIdB: 'b', ownerId: 'owner-1' }, group), res);
    expect(store.data.rules.map(rule => rule.priority)).toEqual([2, 1]);
    expect(res.status).toHaveBeenCalledWith(200);
    for (const [body, expected] of [
      [{}, 400],
      [{ ruleIdA: 'a', ruleIdB: 'missing', ownerId: 'owner-1' }, 404],
      [{ ruleIdA: 'a', ruleIdB: 'b', ownerId: 'other' }, 403]
    ] as const) {
      const result = store.response();
      await ctrl.swapPriority(store.request({}, body, group), result);
      expect(result.status).toHaveBeenCalledWith(expected);
    }
  });

  it('partitions unique channel tags and refuses a different owner', async () => {
    store.data.channels.push(store.channel({ tags: ['news', 'id:screen', 'news'] }));
    const res = store.response();
    await ctrl.getDropdownTags(store.request({ id: 'owner-1' }, {}, group), res);
    expect(res.json).toHaveBeenCalledWith({ tags: ['news'], channels: ['id:screen'] });
    const forbidden = store.response();
    await ctrl.getDropdownTags(store.request({ id: 'other' }, {}, group), forbidden);
    expect(forbidden.status).toHaveBeenCalledWith(403);
  });
});
