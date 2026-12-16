import { describe, it, expect, afterAll } from 'vitest';
import request from 'supertest';
import app from '../app';
import pool from '../config/db';

describe('Mobile App API Compatibility Suite', () => {
  let authToken = '';
  let createdLeadId = null;
  let createdTicketId = null;

  afterAll(async () => {
    if (createdTicketId) {
      await pool.query('DELETE FROM ticket_status_history WHERE ticket_id = ?', [createdTicketId]);
      await pool.query('DELETE FROM tickets WHERE id = ?', [createdTicketId]);
    }
    if (createdLeadId) {
      await pool.query('DELETE FROM lead_workflow_history WHERE lead_id = ?', [createdLeadId]);
      await pool.query('DELETE FROM lead_workflow_progress WHERE lead_id = ?', [createdLeadId]);
      await pool.query('DELETE FROM leads WHERE id = ?', [createdLeadId]);
    }
  });

  it('GET /api/appData should return application branding and settings', async () => {
    const res = await request(app).get('/api/appData');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe(true);
    expect(res.body.data).toBeDefined();
    expect(res.body.data.company_name).toBe('Duak Energy Pvt Ltd');
  });

  it('GET /api/get-states, /api/get-districts, /api/get-cities should return geography arrays', async () => {
    const statesRes = await request(app).get('/api/get-states');
    expect(statesRes.status).toBe(200);
    expect(Array.isArray(statesRes.body)).toBe(true);

    const districtsRes = await request(app).get('/api/get-districts');
    expect(districtsRes.status).toBe(200);
    expect(Array.isArray(districtsRes.body)).toBe(true);

    const citiesRes = await request(app).get('/api/get-cities');
    expect(citiesRes.status).toBe(200);
    expect(Array.isArray(citiesRes.body)).toBe(true);
  });

  it('GET /api/get-lead-sources should return lead source array', async () => {
    const res = await request(app).get('/api/get-lead-sources');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  it('POST /api/login should authenticate Admin user and return access_token', async () => {
    const res = await request(app)
      .post('/api/login')
      .send({ username: 'veonkumawat@gmail.com', password: 'password123' });

    // Try rusoft if password123 isn't match
    let finalRes = res;
    if (res.status !== 200) {
      finalRes = await request(app)
        .post('/api/login')
        .send({ username: 'veonkumawat@gmail.com', password: 'rusoft' });
    }

    expect(finalRes.status).toBe(200);
    expect(finalRes.body.status).toBe(true);
    expect(finalRes.body.access_token).toBeDefined();
    expect(finalRes.body.user).toBeDefined();
    expect(finalRes.body.user.role_name).toBe('Admin');
    authToken = finalRes.body.access_token;
  });

  it('GET /api/user-profile should return user info with token', async () => {
    const res = await request(app)
      .get('/api/user-profile')
      .set('Authorization', `Bearer ${authToken}`);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe(true);
    expect(res.body.user).toBeDefined();
  });

  it('POST /api/dashboard-counts should return count stats', async () => {
    const res = await request(app)
      .post('/api/dashboard-counts')
      .set('Authorization', `Bearer ${authToken}`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.status).toBe(true);
    expect(typeof res.body.leads).toBe('number');
    expect(typeof res.body.tickets).toBe('number');
  });

  it('GET /api/get-hierarchy and /api/get-sidebar should return navigation & team tree', async () => {
    const hierRes = await request(app)
      .get('/api/get-hierarchy')
      .set('Authorization', `Bearer ${authToken}`);
    expect(hierRes.status).toBe(200);
    expect(hierRes.body.status).toBe(true);

    const sideRes = await request(app)
      .get('/api/get-sidebar')
      .set('Authorization', `Bearer ${authToken}`);
    expect(sideRes.status).toBe(200);
    expect(sideRes.body.status).toBe(true);
  });

  it('GET /api/get-discoms, /api/get-bankers, /api/get-installers should return master lists', async () => {
    const discomRes = await request(app)
      .get('/api/get-discoms')
      .set('Authorization', `Bearer ${authToken}`);
    expect(discomRes.status).toBe(200);
    expect(Array.isArray(discomRes.body)).toBe(true);

    const bankerRes = await request(app)
      .get('/api/get-bankers')
      .set('Authorization', `Bearer ${authToken}`);
    expect(bankerRes.status).toBe(200);
    expect(Array.isArray(bankerRes.body)).toBe(true);

    const instRes = await request(app)
      .get('/api/get-installers')
      .set('Authorization', `Bearer ${authToken}`);
    expect(instRes.status).toBe(200);
    expect(Array.isArray(instRes.body)).toBe(true);
  });

  it('POST /api/lead-create and POST /api/my-leads should create and list leads', async () => {
    const mobile = `98${String(Date.now()).slice(-8)}`;
    const createRes = await request(app)
      .post('/api/lead-create')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        name: 'Test Mobile Lead',
        mobile,
        address: '123 Solar Street',
        pincode: '302001'
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.status).toBe(true);
    expect(createRes.body.lead_id).toBeDefined();
    createdLeadId = createRes.body.lead_id;

    const listRes = await request(app)
      .post('/api/my-leads')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ search: 'Test Mobile Lead' });

    expect(listRes.status).toBe(200);
    expect(listRes.body.status).toBe(true);
    expect(Array.isArray(listRes.body.leads)).toBe(true);
  });

  it('POST /api/create-ticket and POST /api/get-my-tickets should handle tickets', async () => {
    const ticketRes = await request(app)
      .post('/api/create-ticket')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        subject: 'Mobile Test Ticket',
        description: 'Testing ticket creation from mobile suite',
        priority: 'high'
      });

    expect(ticketRes.status).toBe(201);
    expect(ticketRes.body.status).toBe(true);
    expect(ticketRes.body.ticket_number).toBeDefined();
    createdTicketId = ticketRes.body.ticket_id;

    const myTicketsRes = await request(app)
      .post('/api/get-my-tickets')
      .set('Authorization', `Bearer ${authToken}`)
      .send({});

    expect(myTicketsRes.status).toBe(200);
    expect(myTicketsRes.body.status).toBe(true);
    expect(Array.isArray(myTicketsRes.body.tickets)).toBe(true);
  });

  it('GET /api/products should return product catalog', async () => {
    const prodRes = await request(app)
      .get('/api/products')
      .set('Authorization', `Bearer ${authToken}`);

    expect(prodRes.status).toBe(200);
    expect(prodRes.body.status).toBe(true);
    expect(Array.isArray(prodRes.body.products)).toBe(true);
  });
});
