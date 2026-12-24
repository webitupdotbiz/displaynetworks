import { jest, describe, it, expect, beforeEach, afterAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import * as store from './test-support.js';

const sendEmail = jest.fn<(options: Record<string, unknown>) => void>();
jest.unstable_mockModule('./store.js', () => store);
jest.unstable_mockModule('./services/emailService.js', () => ({ default: sendEmail }));
jest.unstable_mockModule('./services/channel.socket.js', () => ({
  notifyUserStatusChanged: jest.fn(),
  notifyChannelChanged: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  notifyOwnerChanged: jest.fn<() => Promise<void>>().mockResolvedValue(undefined)
}));

const { default: setRoutes } = await import('./routes.js');

describe('admin-owned group API', () => {
  const oldAccess = process.env.TOKEN_SECRET;
  const oldRefresh = process.env.REFRESH_TOKEN_SECRET;

  beforeEach(() => {
    store.resetData();
    sendEmail.mockClear();
    process.env.TOKEN_SECRET = 'test-access-secret';
    process.env.REFRESH_TOKEN_SECRET = 'test-refresh-secret';
  });

  afterAll(() => {
    if (oldAccess === undefined) delete process.env.TOKEN_SECRET; else process.env.TOKEN_SECRET = oldAccess;
    if (oldRefresh === undefined) delete process.env.REFRESH_TOKEN_SECRET; else process.env.REFRESH_TOKEN_SECRET = oldRefresh;
  });

  it('lets an invited member use the admin group while keeping other groups separate', async () => {
    const app = express();
    app.use(express.json());
    setRoutes(app);
    store.data.users.push(store.user({
      _id: 'admin-id', role: 'admin', email: 'admin@example.com', password: await bcrypt.hash('password', 4)
    }));

    const login = await request(app).post('/_api/login').send({ email: 'admin@example.com', password: 'password' });
    expect(login.status).toBe(200);
    const adminToken: string = login.body.accessToken;
    const createdChannel = await request(app).post('/_api/channels').set('x-access-token', adminToken)
      .send({ name: 'admin-screen', displayName: 'Admin Screen', value: 'https://example.com', tags: ['promo'] });
    expect(createdChannel.status).toBe(201);
    const createdRule = await request(app).post('/_api/user/admin-id/rule').set('x-access-token', adminToken)
      .send({ owner: 'admin-id', name: 'Promo', overrideUrl: 'https://example.com/promo', tags: ['promo'] });
    expect(createdRule.status).toBe(201);

    const invite = await request(app).post('/_api/user').set('x-access-token', adminToken)
      .send({ scope: 'members', data: { email: 'member@example.com', search: 'member' }, origin: 'https://example.com' });
    expect(invite.status).toBe(201);
    expect(invite.body.role).toBe('admin-id');
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ subject: 'Group Member Invitation' }));
    const invitationText = sendEmail.mock.calls[0][0].text;
    expect(typeof invitationText).toBe('string');
    const token = (invitationText as string).match(/_reset\/([a-f0-9]+)/)?.[1];
    expect(token).toBeDefined();
    const reset = await request(app).post(`/_api/reset/${token}`).send({ password: 'member-password' });
    expect(reset.status).toBe(200);
    const memberLogin = await request(app).post('/_api/login').send({ email: 'member@example.com', password: 'member-password' });
    expect(memberLogin.status).toBe(200);
    const memberToken: string = memberLogin.body.accessToken;

    const channels = await request(app).get('/_api/user/admin-id/channels').set('x-access-token', memberToken);
    expect(channels.body.channels).toEqual([expect.objectContaining({ name: 'admin-screen', owner: 'admin-id' })]);
    expect((await request(app).get('/_api/user/admin-id/channels/count').set('x-access-token', memberToken)).body).toBe(1);
    const rules = await request(app).get('/_api/user/admin-id/rules').set('x-access-token', memberToken);
    expect(rules.body.rules).toEqual([expect.objectContaining({ name: 'Promo', owner: 'admin-id' })]);
    expect((await request(app).get('/_api/user/admin-id/rules/count').set('x-access-token', memberToken)).body).toBe(1);
    const display = await request(app).get('/_api/channel/admin-screen');
    expect(display.body.value).toBe('https://example.com/promo');

    expect((await request(app).get('/_api/user/other/channels').set('x-access-token', memberToken)).status).toBe(403);
    expect((await request(app).get('/_api/user/other/channels/count').set('x-access-token', memberToken)).status).toBe(403);
    expect((await request(app).get('/_api/user/other/rules').set('x-access-token', memberToken)).status).toBe(403);
    expect((await request(app).post('/_api/user').set('x-access-token', memberToken).send({ data: { email: 'other@example.com' } })).status).toBe(403);
  });
});
