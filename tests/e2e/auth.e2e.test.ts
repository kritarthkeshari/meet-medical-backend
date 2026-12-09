import request from 'supertest';
import app from '../../src/app';
import prisma from '../../src/utils/prisma';
import bcrypt from 'bcryptjs';
import { Role } from '@prisma/client';

describe('Authentication E2E Tests', () => {
  let userPayload: any;

  beforeAll(async () => {
    // Seed a test user directly into the database
    const passwordHash = await bcrypt.hash('password123', 10);
    const user = await prisma.user.create({
      data: {
        name: 'Test Patient',
        email: 'patient@test.com',
        phone: '+1234567890',
        passwordHash,
        role: Role.PATIENT,
        status: 'ACTIVE',
      },
    });

    userPayload = {
      phone: user.phone,
      password: 'password123',
    };
  });

  describe('POST /api/v1/auth/login', () => {
    it('should successfully log in a valid user and return a JWT', async () => {
      const response = await request(app)
        .post('/api/v1/auth/login')
        .send(userPayload)
        .expect('Content-Type', /json/)
        .expect(200);

      expect(response.body.status).toBe('success');
      expect(response.body.data.token).toBeDefined();
      expect(response.body.data.user.phone).toBe(userPayload.phone);
    });

    it('should reject login with incorrect password', async () => {
      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({
          phone: userPayload.phone,
          password: 'wrongpassword',
        })
        .expect('Content-Type', /json/)
        .expect(401);

      expect(response.body.status).toBe('error');
    });

    it('should reject login for a non-existent user', async () => {
      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({
          phone: '+0000000000',
          password: 'password123',
        })
        .expect('Content-Type', /json/)
        .expect(401);

      expect(response.body.status).toBe('error');
    });
  });

  describe('POST /api/v1/auth/register', () => {
    it('should successfully initiate registration for a new user', async () => {
      const newUser = {
        name: 'New User',
        phone: '+9876543210',
        email: 'newuser@test.com',
        password: 'password123',
        confirmPassword: 'password123',
        role: Role.PATIENT,
      };

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send(newUser)
        .expect('Content-Type', /json/)
        .expect(201);

      expect(response.body.status).toBe('success');
      expect(response.body.data.user.phone).toBe(newUser.phone);
      
      // Ensure user was added to DB
      const dbUser = await prisma.user.findUnique({
        where: { phone: newUser.phone }
      });
      expect(dbUser).toBeDefined();
      expect(dbUser?.name).toBe(newUser.name);
    });

    it('should reject registration if phone already exists', async () => {
      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({
          name: 'Duplicate',
          phone: userPayload.phone, // Exists from beforeAll
          email: 'duplicate@test.com',
          password: 'password123',
          confirmPassword: 'password123',
          role: Role.PATIENT,
        })
        .expect('Content-Type', /json/)
        .expect(409); // Typically Conflict for duplicates

      expect(response.body.status).toBe('error');
    });
  });
});
