import { jest } from '@jest/globals';
import { mkdtemp, readFile, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from 'bcryptjs';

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
    expect(await readFile(file, 'utf8')).toContain('"path":"/users"');
  });
});
