import { jest } from '@jest/globals';
import { copyFile, mkdtemp, readFile, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from 'bcryptjs';
import { open } from 'lowdb';
import type { Database } from './store.js';

describe('lowdb store', () => {
  let directory: string;
  let file: string;
  let store: typeof import('./store.js');
  const saved = {
    path: process.env.LOWDB_PATH,
    email: process.env.APP_ADMIN_LOGIN_EMAIL,
    password: process.env.APP_ADMIN_LOGIN_PASSWORD,
    umask: process.umask()
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'displaynetworks-store-'));
    file = join(directory, 'database.jsonl');
    await jest.isolateModulesAsync(async () => {
      store = await import('./store.js');
    });
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries({
      LOWDB_PATH: saved.path, APP_ADMIN_LOGIN_EMAIL: saved.email, APP_ADMIN_LOGIN_PASSWORD: saved.password
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    process.umask(saved.umask);
    await rm(file, { force: true });
    await rm(join(directory, 'database.json'), { force: true });
    await rm(join(directory, 'replay.jsonl'), { force: true });
    await rmdir(directory);
  });

  it('rejects invalid paths, legacy data, malformed data and missing admin credentials', async () => {
    expect(() => store.readStore(db => db.users)).toThrow('not been initialized');
    await expect(store.writeStore(db => db.users)).rejects.toThrow('not been initialized');
    process.env.LOWDB_PATH = join(directory, 'database.json');
    await expect(store.initializeStore()).rejects.toThrow('must end in .jsonl');
    process.env.LOWDB_PATH = file;
    const legacy = join(directory, 'database.json');
    await writeFile(legacy, '{}');
    await expect(store.initializeStore()).rejects.toThrow('fresh installations only');
    await unlink(legacy);
    await writeFile(file, '');
    await expect(store.initializeStore()).rejects.toThrow('Invalid lowdb database file');
    await writeFile(file, '{}\n');
    await expect(store.initializeStore()).rejects.toThrow('Invalid lowdb database structure');
    await writeFile(file, 'invalid');
    await expect(store.initializeStore()).rejects.toThrow();
    await unlink(file);
    delete process.env.APP_ADMIN_LOGIN_EMAIL;
    delete process.env.APP_ADMIN_LOGIN_PASSWORD;
    await expect(store.initializeStore()).rejects.toThrow('required to initialize');
  });

  it('bootstraps a private database once with a hashed admin password', async () => {
    process.env.LOWDB_PATH = file;
    process.env.APP_ADMIN_LOGIN_EMAIL = 'Admin@Example.com';
    process.env.APP_ADMIN_LOGIN_PASSWORD = 'password';
    await store.initializeStore();
    await store.initializeStore();
    const users = store.readStore(db => db.users);
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ email: 'admin@example.com', role: 'admin', active: true });
    expect(await bcrypt.compare('password', users[0].password)).toBe(true);
    expect((await stat(file)).mode & 0o077).toBe(0);
    expect(await readFile(file, 'utf8')).not.toContain('"password":"password"');
  });

  it('selects from a read-only view and detaches only the result', async () => {
    process.env.LOWDB_PATH = file;
    process.env.APP_ADMIN_LOGIN_EMAIL = 'admin@example.com';
    process.env.APP_ADMIN_LOGIN_PASSWORD = 'password';
    await store.initializeStore();

    const stringify = jest.spyOn(JSON, 'stringify');
    let user;
    try {
      user = store.readStore(db => {
        expect(() => Reflect.set(db.users[0], 'email', 'changed@example.com')).toThrow('read-only');
        return db.users.find(candidate => candidate.email === 'admin@example.com');
      });
      expect(stringify).toHaveBeenCalledTimes(1);
      expect(stringify.mock.calls[0][0]).toMatchObject({ email: 'admin@example.com' });
    } finally {
      stringify.mockRestore();
    }

    expect(user).toBeDefined();
    user!.email = 'changed@example.com';
    user!.tags.push('changed');
    expect(store.readStore(db => db.users[0])).toMatchObject({ email: 'admin@example.com', tags: [] });
    expect(store.readStore(db => db.users.find(candidate => candidate.email === 'missing@example.com'))).toBeUndefined();
    expect(store.readStore(db => db.users.length)).toBe(1);
    expect(store.readStore(() => null)).toBeNull();
    expect(() => store.readStore(async () => 1)).toThrow('must be synchronous');
    const previous = store.readStore(db => db.users[0]);
    await store.writeStore(db => {
      db.users[0].tags.push('new');
      db.users.push({ ...db.users[0], _id: 'second', email: 'second@example.com' });
    });
    expect(previous.tags).toEqual([]);
    expect(store.readStore(db => db.users[0].tags)).toEqual(['new']);
    const sorted = store.readStore(db => db.users.filter(() => true).sort((a, b) => b.email.localeCompare(a.email)));
    expect(sorted.map(entry => entry.email)).toEqual(['second@example.com', 'admin@example.com']);
    sorted[0].tags.push('local');
    expect(store.readStore(db => db.users[1].tags)).toEqual(['new']);
  });

  it('serializes writes, persists changes and rolls back failed updates', async () => {
    process.env.LOWDB_PATH = file;
    process.env.APP_ADMIN_LOGIN_EMAIL = 'admin@example.com';
    process.env.APP_ADMIN_LOGIN_PASSWORD = 'password';
    await store.initializeStore();
    const ids = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      store.writeStore(db => {
        db.users[0].tags.push(String(i));
        return store.newId();
      })
    ));
    expect(new Set(ids).size).toBe(10);
    await expect(store.writeStore(db => {
      db.users[0].tags = [];
      throw new Error('cancelled');
    })).rejects.toThrow('cancelled');
    const snapshot = store.readStore(db => db.users);
    expect(snapshot[0].tags).toHaveLength(10);
    snapshot[0].tags.length = 0;
    expect(store.readStore(db => db.users[0].tags)).toHaveLength(10);
    expect(await readFile(file, 'utf8')).toContain('"path":"/users/0/tags/');
  });

  it('writes record-level patches and replays insertions, edits and deletions', async () => {
    process.env.LOWDB_PATH = file;
    process.env.APP_ADMIN_LOGIN_EMAIL = 'admin@example.com';
    process.env.APP_ADMIN_LOGIN_PASSWORD = 'password';
    await store.initializeStore();
    await store.writeStore(db => {
      const template = db.users[0];
      for (let i = 0; i < 25; i++) {
        db.users.push({ ...template, _id: `user-${i}`, email: `user-${i}@example.com`, notes: 'x'.repeat(2000) });
      }
    });

    const beforeEdit = (await readFile(file, 'utf8')).length;
    const old = await store.writeStore(db => {
      const previous = db.users[11];
      db.users[11] = { ...previous, notes: 'edited' };
      return previous;
    });
    expect(old.notes).toHaveLength(2000);
    old.tags.push('local');
    expect(store.readStore(db => db.users[11].tags)).toEqual([]);
    const afterEdit = await readFile(file, 'utf8');
    const edit = afterEdit.slice(beforeEdit);
    expect(Buffer.byteLength(edit)).toBeLessThan(4000);
    expect(JSON.parse(edit)).toEqual([
      expect.objectContaining({ op: 'replace', path: '/users/11', value: expect.objectContaining({ notes: 'edited' }) })
    ]);

    await store.writeStore(db => { db.users.splice(5, 1); });
    const replayFile = join(directory, 'replay.jsonl');
    await copyFile(file, replayFile);
    const reopened = open<Database>(replayFile, { users: [], channels: [], rules: [] });
    try {
      expect(JSON.parse(JSON.stringify(reopened.data))).toEqual(store.readStore(db => db));
    } finally {
      reopened.close();
    }
  });

  it('rolls back invalid writes without appending and allows later writes', async () => {
    process.env.LOWDB_PATH = file;
    process.env.APP_ADMIN_LOGIN_EMAIL = 'admin@example.com';
    process.env.APP_ADMIN_LOGIN_PASSWORD = 'password';
    await store.initializeStore();
    const before = await readFile(file, 'utf8');
    await expect(store.writeStore(db => {
      db.users[0].notes = 'changed';
      Reflect.set(db.users[0], 'email', 42);
    })).rejects.toThrow('Invalid lowdb database structure');
    expect(await readFile(file, 'utf8')).toBe(before);
    expect(store.readStore(db => db.users[0])).toMatchObject({ email: 'admin@example.com', notes: '' });
    await expect(store.writeStore(async db => {
      db.users[0].notes = 'not saved';
    })).rejects.toThrow('Store write callback must be synchronous');
    await expect(store.writeStore(db => {
      db.users[0].notes = 'not saved';
      return Symbol('invalid');
    })).rejects.toThrow('Store write result must be JSON-serializable');
    expect(await readFile(file, 'utf8')).toBe(before);
    await store.writeStore(db => { db.users[0].notes = 'saved'; });
    expect(store.readStore(db => db.users[0].notes)).toBe('saved');
  });

  it('supports controller updates using the real lowdb draft', async () => {
    process.env.LOWDB_PATH = file;
    process.env.APP_ADMIN_LOGIN_EMAIL = 'admin@example.com';
    process.env.APP_ADMIN_LOGIN_PASSWORD = 'password';
    await jest.isolateModulesAsync(async () => {
      store = await import('./store.js');
      const { request, response } = await import('./test-support.js');
      const { default: ChannelCtrl } = await import('./controllers/channel.js');
      const { default: RuleCtrl } = await import('./controllers/rule.js');
      const { default: UserCtrl } = await import('./controllers/user.js');
      await store.initializeStore();
      const admin = { id: store.readStore(db => db.users[0]._id), role: 'admin' };
      const channels = new ChannelCtrl();
      const rules = new RuleCtrl();
      const users = new UserCtrl();

      const createdChannel = response();
      await channels.insert(request({}, { name: 'screen', displayName: 'Screen', value: 'original' }, admin), createdChannel);
      expect(createdChannel.status).toHaveBeenCalledWith(201);
      const channelId = store.readStore(db => db.channels[0]._id);
      const changedChannel = response();
      await channels.update(request({ id: channelId }, { name: 'new-screen' }, admin), changedChannel);
      expect(changedChannel.status).toHaveBeenCalledWith(200);
      expect(store.readStore(db => db.channels[0].name)).toBe('new-screen');

      const createdRule = response();
      await rules.insert(request({ id: admin.id }, {
        owner: admin.id, name: 'Rule', overrideUrl: 'https://example.com/first'
      }, admin), createdRule);
      expect(createdRule.status).toHaveBeenCalledWith(201);
      const ruleId = store.readStore(db => db.rules[0]._id);
      const changedRule = response();
      await rules.update(request({ id: admin.id, ruleId }, { overrideUrl: 'https://example.com/next' }, admin), changedRule);
      expect(changedRule.status).toHaveBeenCalledWith(200);
      expect(store.readStore(db => db.rules[0].overrideUrl)).toBe('https://example.com/next');

      const changedUser = response();
      await users.update(request({ id: admin.id }, { notes: 'updated' }, admin), changedUser);
      expect(changedUser.status).toHaveBeenCalledWith(200);
      expect(store.readStore(db => db.users[0].notes)).toBe('updated');
    });
  });
});
