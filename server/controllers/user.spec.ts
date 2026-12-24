import { jest, describe, it, expect, beforeEach, afterAll } from '@jest/globals';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import * as store from '../test-support.js';

const sendEmail = jest.fn<(options: unknown) => void>();
const notify = jest.fn<(id: string, active: boolean) => void>();
jest.unstable_mockModule('../store.js', () => store);
jest.unstable_mockModule('../services/emailService.js', () => ({ default: sendEmail }));
jest.unstable_mockModule('../services/channel.socket.js', () => ({ notifyUserStatusChanged: notify }));

const { default: UserCtrl, hashResetToken } = await import('./user.js');

describe('UserCtrl with lowdb data', () => {
  const ctrl = new UserCtrl();
  const oldAccess = process.env.TOKEN_SECRET;
  const oldRefresh = process.env.REFRESH_TOKEN_SECRET;
  beforeEach(() => {
    store.resetData();
    sendEmail.mockClear();
    notify.mockClear();
    process.env.TOKEN_SECRET = 'test-access-secret';
    process.env.REFRESH_TOKEN_SECRET = 'test-refresh-secret';
  });
  afterAll(() => {
    if (oldAccess === undefined) delete process.env.TOKEN_SECRET; else process.env.TOKEN_SECRET = oldAccess;
    if (oldRefresh === undefined) delete process.env.REFRESH_TOKEN_SECRET; else process.env.REFRESH_TOKEN_SECRET = oldRefresh;
  });

  it('creates users, normalizes email, sends an invite and rejects duplicates', async () => {
    const body = { data: { email: 'Member@Example.com', search: 'member', tags: ['team'], notes: 'hello' }, origin: 'https://example.com' };
    const res = store.response();
    await ctrl.insert(store.request({}, body), res);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(store.data.users[0]).toMatchObject({ email: 'member@example.com', role: 'groupadmin', active: false });
    expect(res.json).toHaveBeenCalledWith(expect.not.objectContaining({ password: expect.anything() }));
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'Member@Example.com' }));
    const duplicate = store.response();
    await ctrl.insert(store.request({}, body), duplicate);
    expect(duplicate.status).toHaveBeenCalledWith(400);
    for (const invalid of [
      { data: { email: 'invalid' } },
      { data: { email: 'a@example.com', tags: 'bad' } },
      { data: { email: 'a@example.com', search: 3 } },
      { data: { email: 'a@example.com', notes: 3 } },
      { data: { email: 'a@example.com' }, origin: 'javascript:alert(1)' }
    ]) {
      const bad = store.response();
      await ctrl.insert(store.request({}, invalid), bad);
      expect(bad.status).toHaveBeenCalledWith(400);
    }
  });

  it('creates and lists admin group members separately from group admins', async () => {
    const admin = { id: 'admin-id', role: 'admin' };
    const member = store.response();
    await ctrl.insert(store.request({}, {
      scope: 'members', data: { email: 'member@example.com', search: 'member' }
    }, admin), member);
    expect(member.status).toHaveBeenCalledWith(201);
    expect(store.data.users[0]).toMatchObject({ role: 'admin-id' });
    expect(sendEmail).toHaveBeenLastCalledWith(expect.objectContaining({ subject: 'Group Member Invitation' }));

    const groupAdmin = store.response();
    await ctrl.insert(store.request({}, { data: { email: 'group@example.com' } }, admin), groupAdmin);
    expect(store.data.users[1]).toMatchObject({ role: 'groupadmin' });
    expect(sendEmail).toHaveBeenLastCalledWith(expect.objectContaining({ subject: 'Group Admin Invitation' }));

    const members = store.response();
    await ctrl.getAll(store.request({}, {}, admin, { scope: 'members', term: 'member' }), members);
    expect(members.json).toHaveBeenCalledWith({ count: 1, users: [expect.objectContaining({ email: 'member@example.com' })] });
    const admins = store.response();
    await ctrl.getAll(store.request({}, {}, admin), admins);
    expect(admins.json).toHaveBeenCalledWith({ count: 1, users: [expect.objectContaining({ email: 'group@example.com' })] });

    const resend = store.response();
    await ctrl.sendInvite(store.request({}, { userId: store.data.users[0]._id }, admin), resend);
    expect(resend.status).toHaveBeenCalledWith(200);
    expect(sendEmail).toHaveBeenLastCalledWith(expect.objectContaining({ subject: 'Group Member Invitation' }));
  });

  it('enforces user management permissions and group boundaries', async () => {
    const group = { id: 'group-1', role: 'groupadmin' };
    const member = { id: 'member-1', role: 'group-1' };
    store.data.users.push(
      store.user({ _id: 'owned', role: 'group-1' }),
      store.user({ _id: 'foreign', role: 'other-group', email: 'foreign@example.com' }),
      store.user({ _id: 'admin-member', role: 'admin', email: 'admin-member@example.com' })
    );
    const owned = store.response();
    await ctrl.get(store.request({ id: 'owned' }, {}, group), owned);
    expect(owned.status).toHaveBeenCalledWith(200);

    for (const action of [ctrl.get, ctrl.update, ctrl.delete]) {
      const foreign = store.response();
      await action(store.request({ id: 'foreign' }, {}, group), foreign);
      expect(foreign.status).toHaveBeenCalledWith(404);
      const forbidden = store.response();
      await action(store.request({ id: 'owned' }, {}, member), forbidden);
      expect(forbidden.status).toHaveBeenCalledWith(403);
    }
    for (const action of [ctrl.getAll, ctrl.count, ctrl.insert, ctrl.sendInvite]) {
      const forbidden = store.response();
      await action(store.request({}, {}, member), forbidden);
      expect(forbidden.status).toHaveBeenCalledWith(403);
    }
    const foreignInvite = store.response();
    await ctrl.sendInvite(store.request({}, { userId: 'foreign' }, group), foreignInvite);
    expect(foreignInvite.status).toHaveBeenCalledWith(404);
    const adminScope = store.response();
    await ctrl.insert(store.request({}, { scope: 'admins', data: { email: 'new@example.com' } }, group), adminScope);
    expect(adminScope.status).toHaveBeenCalledWith(403);
    const groupCount = store.response();
    await ctrl.count(store.request({}, {}, group), groupCount);
    expect(groupCount.json).toHaveBeenCalledWith(1);
    expect(store.data.users).toHaveLength(3);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('keeps the existing group-admin member creation and invitation behavior', async () => {
    const group = { id: 'group-1', role: 'groupadmin' };
    const created = store.response();
    await ctrl.insert(store.request({}, { data: { email: 'member@example.com', search: 'member' } }, group), created);
    expect(created.status).toHaveBeenCalledWith(201);
    expect(store.data.users[0].role).toBe('group-1');
    expect(sendEmail).toHaveBeenLastCalledWith(expect.objectContaining({ subject: 'Group Member Invitation' }));

    const list = store.response();
    await ctrl.getAll(store.request({}, {}, group), list);
    expect(list.json).toHaveBeenCalledWith({ count: 1, users: [expect.objectContaining({ email: 'member@example.com' })] });
    const resend = store.response();
    await ctrl.sendInvite(store.request({}, { userId: store.data.users[0]._id }, group), resend);
    expect(resend.status).toHaveBeenCalledWith(200);
    expect(sendEmail).toHaveBeenLastCalledWith(expect.objectContaining({ subject: 'Group Member Invitation' }));
  });

  it('lists, searches, paginates, gets, updates and deletes public users', async () => {
    store.data.users.push(store.user({ _id: '2' }), store.user({ _id: '1', email: 'another@example.com' }), store.user({ _id: '3', role: 'other' }));
    const list = store.response();
    await ctrl.getAll(store.request({ last: '2' }, {}, undefined, { term: 'user' }), list);
    expect(list.json).toHaveBeenCalledWith({ count: 2, users: [expect.objectContaining({ _id: '1' })] });
    const get = store.response();
    await ctrl.get(store.request({ id: '2' }), get);
    expect(get.json).toHaveBeenCalledWith(expect.not.objectContaining({ password: expect.anything() }));
    const update = store.response();
    await ctrl.update(store.request({ id: '2' }, { email: 'Updated@Example.com', notes: 'changed', role: 'admin' }), update);
    expect(store.data.users[0]).toMatchObject({ email: 'updated@example.com', notes: 'changed', role: 'groupadmin' });
    const duplicate = store.response();
    await ctrl.update(store.request({ id: '2' }, { email: 'another@example.com' }), duplicate);
    expect(duplicate.status).toHaveBeenCalledWith(400);
    const invalid = store.response();
    await ctrl.update(store.request({ id: '2' }, { tags: [123] }), invalid);
    expect(invalid.status).toHaveBeenCalledWith(400);
    const count = store.response();
    await ctrl.count(store.request(), count);
    expect(count.json).toHaveBeenCalledWith(3);
    const deleted = store.response();
    await ctrl.delete(store.request({ id: '2' }), deleted);
    expect(deleted.status).toHaveBeenCalledWith(200);
    const missing = store.response();
    await ctrl.get(store.request({ id: '2' }), missing);
    expect(missing.status).toHaveBeenCalledWith(404);
  });

  it('logs in an inactive user and refreshes tokens using current user data', async () => {
    store.data.users.push(store.user({ password: await bcrypt.hash('password', 4), active: false }));
    const login = store.response();
    await ctrl.login(store.request({}, { email: 'user@example.com', password: 'password' }), login);
    expect(login.status).toHaveBeenCalledWith(200);
    expect(notify).toHaveBeenCalledWith('user-1', true);
    expect(store.data.users[0].active).toBe(true);
    const tokens = login.json.mock.calls[0][0] as { accessToken: string; refreshToken: string };
    expect(jwt.verify(tokens.accessToken, 'test-access-secret')).toMatchObject({ user: { id: 'user-1' } });
    const refresh = store.response();
    await ctrl.refresh(store.request({}, { refreshToken: tokens.refreshToken }), refresh);
    expect(refresh.status).toHaveBeenCalledWith(200);
    expect(refresh.json).toHaveBeenCalledWith(expect.objectContaining({ accessToken: expect.any(String), refreshToken: expect.any(String) }));
  });

  it('accepts a mixed-case email and surrounding whitespace when logging in', async () => {
    store.data.users.push(store.user({
      email: 'member@example.com',
      password: await bcrypt.hash('password', 4)
    }));
    const login = store.response();
    await ctrl.login(store.request({}, { email: ' Member@Example.com ', password: 'password' }), login);
    expect(login.status).toHaveBeenCalledWith(200);
    const tokens = login.json.mock.calls[0][0] as { accessToken: string };
    expect(jwt.verify(tokens.accessToken, 'test-access-secret')).toMatchObject({
      user: { email: 'member@example.com' }
    });

    const wrongPassword = store.response();
    await ctrl.login(store.request({}, { email: 'MEMBER@example.com', password: 'wrong' }), wrongPassword);
    expect(wrongPassword.sendStatus).toHaveBeenCalledWith(403);
  });

  it('rejects invalid login and refresh requests', async () => {
    store.data.users.push(store.user({ password: await bcrypt.hash('password', 4) }));
    for (const body of [{}, { email: 'missing@example.com', password: 'x' }, { email: 'user@example.com', password: 'wrong' }]) {
      const res = store.response();
      await ctrl.login(store.request({}, body), res);
      expect(res.sendStatus).toHaveBeenCalledWith(403);
    }
    for (const refreshToken of [
      '', 'invalid', jwt.sign({ user: { id: 'missing', email: 'a@b.c', role: 'user' } }, 'test-refresh-secret'),
      jwt.sign({ user: { id: 'user-1' } }, 'test-refresh-secret')
    ]) {
      const res = store.response();
      await ctrl.refresh(store.request({}, { refreshToken }), res);
      expect(res.status).toHaveBeenCalledWith(401);
    }
  });

  it('sends and completes password resets, without exposing passwords', async () => {
    store.data.users.push(store.user());
    const reset = store.response();
    await ctrl.reset(store.request({}, { email: 'user@example.com', origin: 'https://example.com' }), reset);
    expect(reset.status).toHaveBeenCalledWith(200);
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'user@example.com' }));
    expect(store.data.users[0].resetPasswordToken).toBeTruthy();
    store.data.users[0].resetPasswordToken = hashResetToken('valid-token');
    store.data.users[0].resetPasswordExpires = Date.now() + 60_000;
    const show = store.response();
    await ctrl.showReset(store.request({ token: 'valid-token' }), show);
    expect(show.json).toHaveBeenCalledWith(expect.not.objectContaining({ password: expect.anything() }));
    const done = store.response();
    await ctrl.doReset(store.request({ token: 'valid-token' }, { password: 'new-password' }), done);
    expect(done.status).toHaveBeenCalledWith(200);
    expect(await bcrypt.compare('new-password', store.data.users[0].password)).toBe(true);
    expect(notify).toHaveBeenCalledWith('user-1', true);
    const expired = store.response();
    await ctrl.showReset(store.request({ token: 'valid-token' }), expired);
    expect(expired.sendStatus).toHaveBeenCalledWith(400);
    const invalid = store.response();
    await ctrl.doReset(store.request({ token: 'bad' }, { password: 'new-password' }), invalid);
    expect(invalid.sendStatus).toHaveBeenCalledWith(400);
  });

  it('sends a reset for a mixed-case email using the stored address', async () => {
    store.data.users.push(store.user({ email: 'member@example.com' }));
    const reset = store.response();
    await ctrl.reset(store.request({}, { email: ' Member@Example.com ', origin: 'https://example.com' }), reset);
    expect(reset.status).toHaveBeenCalledWith(200);
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'member@example.com' }));
    expect(store.data.users[0].resetPasswordToken).toBeTruthy();
  });

  it('rejects missing and invalid password reset requests', async () => {
    const missingEmail = store.response();
    await ctrl.reset(store.request({}, {}), missingEmail);
    expect(missingEmail.sendStatus).toHaveBeenCalledWith(403);
    const unknownUser = store.response();
    await ctrl.reset(store.request({}, { email: 'missing@example.com' }), unknownUser);
    expect(unknownUser.sendStatus).toHaveBeenCalledWith(403);
    const invalidOrigin = store.response();
    await ctrl.reset(store.request({}, { email: 'user@example.com', origin: 'invalid' }), invalidOrigin);
    expect(invalidOrigin.sendStatus).toHaveBeenCalledWith(500);
    const missingPassword = store.response();
    await ctrl.doReset(store.request({ token: 'token' }, {}), missingPassword);
    expect(missingPassword.sendStatus).toHaveBeenCalledWith(400);
  });

  it('resends invites and handles missing recipients and invalid origins', async () => {
    store.data.users.push(store.user());
    const res = store.response();
    await ctrl.sendInvite(store.request({}, { userId: 'user-1', origin: 'https://example.com' }), res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(store.data.users[0].active).toBe(false);
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'user@example.com' }));
    for (const [body, status] of [[{}, 400], [{ userId: 'missing' }, 404], [{ userId: 'user-1', origin: 'bad' }, 500]] as const) {
      const result = store.response();
      await ctrl.sendInvite(store.request({}, body), result);
      expect(result.status).toHaveBeenCalledWith(status);
    }
  });
});
