import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import * as store from '../test-support.js';

const notify = jest.fn<(name: string) => Promise<void>>().mockResolvedValue(undefined);
jest.unstable_mockModule('../store.js', () => store);
jest.unstable_mockModule('../services/channel.socket.js', () => ({ notifyChannelChanged: notify }));

const { default: ChannelCtrl } = await import('./channel.js');
const { channelCache, rulesCache } = await import('../services/store.cache.js');

describe('ChannelCtrl with lowdb data', () => {
  const ctrl = new ChannelCtrl();
  beforeEach(() => {
    store.resetData();
    channelCache.clearAll();
    rulesCache.clearAll();
    notify.mockClear();
  });

  it('lists, searches and paginates channels within an owner scope', async () => {
    store.data.channels.push(
      store.channel({ _id: '2', owner: 'owner-1', search: 'demo' }),
      store.channel({ _id: '1', name: 'other', owner: 'owner-1', search: 'demo' }),
      store.channel({ _id: '3', owner: 'owner-2' })
    );
    const res = store.response();
    await ctrl.getAll(store.request({ id: 'owner-1', last: '2' }, {}, { id: 'owner-1', role: 'groupadmin' }, { term: 'demo' }), res);
    expect(res.json).toHaveBeenCalledWith({ count: 2, channels: [expect.objectContaining({ _id: '1' })] });
    expect(res.header).toHaveBeenCalledWith('Cache-Control', expect.stringContaining('no-cache'));
    const forbidden = store.response();
    await ctrl.getAll(store.request({ id: 'owner-2' }, {}, { id: 'owner-1', role: 'groupadmin' }), forbidden);
    expect(forbidden.status).toHaveBeenCalledWith(403);
    const invalid = store.response();
    await ctrl.getAll(store.request({}, {}, undefined, { term: '[' }), invalid);
    expect(invalid.status).toHaveBeenCalledWith(200);
  });

  it('creates a normalized channel and rejects invalid or duplicate input', async () => {
    const res = store.response();
    await ctrl.insert(store.request({}, { name: 'DEMO', displayName: 'Demo', value: 'https://youtu.be/abc' }), res);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(store.data.channels[0]).toMatchObject({ name: 'demo', value: 'https://youtube.com/embed/abc?autoplay=1', owner: 'admin' });
    expect(notify).toHaveBeenCalledWith('demo');
    for (const body of [{ name: 'demo', displayName: 'Duplicate' }, { name: 'bad name', displayName: 'Bad' }, { name: 'missing' }, { tags: 'bad' }]) {
      const bad = store.response();
      await ctrl.insert(store.request({}, body), bad);
      expect(bad.status).toHaveBeenCalledWith(400);
    }
  });

  it('gets, updates, counts, checks names and deletes scoped channels', async () => {
    store.data.channels.push(store.channel());
    const group = { id: 'owner-1', role: 'groupadmin' };
    const get = store.response();
    await ctrl.get(store.request({ id: 'channel-1' }, {}, group), get);
    expect(get.status).toHaveBeenCalledWith(200);
    const missing = store.response();
    await ctrl.get(store.request({ id: 'channel-1' }, {}, { id: 'other', role: 'groupadmin' }), missing);
    expect(missing.status).toHaveBeenCalledWith(404);
    const update = store.response();
    await ctrl.update(store.request({ id: 'channel-1' }, { name: 'NEWS', value: 'https://youtu.be/xyz' }, group), update);
    expect(store.data.channels[0]).toMatchObject({ name: 'news', value: 'https://youtube.com/embed/xyz?autoplay=1' });
    expect(notify).toHaveBeenCalledWith('demo');
    const count = store.response();
    await ctrl.count(store.request({ id: 'owner-1' }), count);
    expect(count.json).toHaveBeenCalledWith(1);
    const foreignCount = store.response();
    await ctrl.count(store.request({ id: 'owner-1' }, {}, { id: 'member', role: 'owner-2' }), foreignCount);
    expect(foreignCount.status).toHaveBeenCalledWith(403);
    const scopedCount = store.response();
    await ctrl.count(store.request({}, {}, { id: 'member', role: 'owner-2' }), scopedCount);
    expect(scopedCount.json).toHaveBeenCalledWith(0);
    const available = store.response();
    await ctrl.checkNameAvailable(store.request({ name: 'NEWS' }), available);
    expect(available.json).toHaveBeenCalledWith({ exists: true });
    const removed = store.response();
    await ctrl.delete(store.request({ id: 'NEWS' }, {}, group), removed);
    expect(removed.status).toHaveBeenCalledWith(200);
    expect(store.data.channels).toEqual([]);
    const absent = store.response();
    await ctrl.delete(store.request({ id: 'news' }, {}, group), absent);
    expect(absent.status).toHaveBeenCalledWith(404);
  });

  it('deletes the ID match before a channel whose name matches that ID', async () => {
    const id = '60c72b2f9b1d8b2bad123456';
    const nameMatch = store.channel({ _id: 'other-id', name: id });
    const idMatch = store.channel({ _id: id, name: 'target' });
    store.data.channels.push(nameMatch, idMatch);
    channelCache.set(nameMatch.name, nameMatch);
    channelCache.set(idMatch.name, idMatch);

    const res = store.response();
    await ctrl.delete(store.request({ id }, {}, { id: 'owner-1', role: 'groupadmin' }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(store.data.channels).toEqual([nameMatch]);
    expect(channelCache.get(idMatch.name)).toBeUndefined();
    expect(channelCache.get(nameMatch.name)).toEqual(nameMatch);
    expect(notify).toHaveBeenCalledWith('target');
  });

  it('falls back to a scoped name when the ID belongs to another owner', async () => {
    const id = '60c72b2f9b1d8b2bad123456';
    const foreign = store.channel({ _id: id, name: 'foreign', owner: 'owner-2' });
    const nameMatch = store.channel({ _id: 'other-id', name: id, owner: 'owner-1' });
    store.data.channels.push(foreign, nameMatch);
    const group = { id: 'owner-1', role: 'groupadmin' };

    const res = store.response();
    await ctrl.delete(store.request({ id }, {}, group), res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(store.data.channels).toEqual([foreign]);

    const missing = store.response();
    await ctrl.delete(store.request({ id }, {}, group), missing);
    expect(missing.status).toHaveBeenCalledWith(404);
    expect(store.data.channels).toEqual([foreign]);
  });

  it('returns a public channel with applicable rules and caches lookups', async () => {
    store.data.channels.push(store.channel({ tags: ['id:demo'] }));
    store.data.rules.push(store.rule({ tags: ['id:demo'] }));
    const res = store.response();
    await ctrl.getByNameApplyRules(store.request({ name: ' DEMO ' }), res);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ owner: '', value: 'https://example.com/override', matchedRuleName: 'Rule' }));
    const cached = store.response();
    await ctrl.getByNameApplyRules(store.request({ name: 'demo' }), cached);
    expect(cached.status).toHaveBeenCalledWith(200);
    const absent = store.response();
    await ctrl.getByNameApplyRules(store.request({ name: 'absent' }), absent);
    expect(absent.status).toHaveBeenCalledWith(404);
    expect(await ctrl.fetchChannelByName('missing')).toBeNull();
    expect(await ctrl.fetchActiveRulesForOwner('other')).toEqual([]);
  });
});
