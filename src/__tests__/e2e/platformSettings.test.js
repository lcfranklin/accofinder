import request from 'supertest';
import app from '../../app.mjs';
import { PlatformSetting } from '../../models/PlatformSetting.mjs';
import { User } from '../../models/User.mjs';
import { createTestUser } from '../../test-utils/testUser.mjs';

describe('Platform settings API', () => {
  let adminToken;
  let clientToken;
  let adminUser;
  let clientUser;

  beforeAll(async () => {
    const admin = await createTestUser({
      firstName: 'Settings',
      surname: 'Admin',
      email: 'settings-admin@test.com',
      role: 'ADMIN',
    });
    adminUser = admin.user;
    adminToken = admin.accessToken;

    const client = await createTestUser({
      firstName: 'Settings',
      surname: 'Client',
      email: 'settings-client@test.com',
    });
    clientUser = client.user;
    clientToken = client.accessToken;
  });

  afterEach(async () => {
    await PlatformSetting.deleteMany({});
  });

  afterAll(async () => {
    await User.deleteMany({ _id: { $in: [adminUser._id, clientUser._id] } });
  });

  it('returns the platform share and derives the equal partner shares', async () => {
    const res = await request(app).get('/api/settings/platform');

    expect(res.statusCode).toBe(200);
    expect(res.body.data.bookingFee).toBe(0);
    expect(res.body.data.platformPercentage).toBe(3);
    expect(res.body.data.landlordPercentage).toBe(48.5);
    expect(res.body.data.agentPercentage).toBe(48.5);
  });

  it('persists an admin-set platform percentage and derives the split', async () => {
    const res = await request(app)
      .put('/api/settings/platform')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bookingFee: 2500, platformPercentage: 10 });

    expect(res.statusCode).toBe(200);
    expect(res.body.data.bookingFee).toBe(2500);
    expect(res.body.data.platformPercentage).toBe(10);
    expect(res.body.data.landlordPercentage).toBe(45);
    expect(res.body.data.agentPercentage).toBe(45);

    const saved = await PlatformSetting.getPlatform();
    expect(saved.bookingFee).toBe(2500);
    expect(saved.platformPercentage).toBe(10);
    expect(saved.landlordPercentage).toBe(45);
    expect(saved.agentPercentage).toBe(45);
  });

  it('rejects partner percentages supplied by a client', async () => {
    const res = await request(app)
      .put('/api/settings/platform')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ landlordPercentage: 20, agentPercentage: 20 });

    expect(res.statusCode).toBe(400);
  });

  it('rejects non-admin updates', async () => {
    const res = await request(app)
      .put('/api/settings/platform')
      .set('Authorization', `Bearer ${clientToken}`)
      .send({ platformPercentage: 10 });

    expect(res.statusCode).toBe(403);
  });
});
