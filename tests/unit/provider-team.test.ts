import express from 'express';
import request from 'supertest';

const mockFindMany = jest.fn();
const mockMembers = jest.fn();
jest.mock('../../src/utils/prisma', () => ({
  __esModule: true,
  default: { staffProfile: { findMany: mockFindMany }, careTeamMember: { findMany: mockMembers } },
}));

beforeEach(() => {
  mockFindMany.mockReset();
  mockMembers.mockReset();
  mockMembers.mockResolvedValue([]);
});
jest.mock('../../src/modules/providers/provider-status', () => ({
  takingNewWork: { isPublished: true, verificationStatus: 'APPROVED' },
}));

import routes from '../../src/modules/providers/provider-team.routes';
import { ProviderTeamService } from '../../src/modules/providers/provider-team.service';

/** A care-team row that points at a provider account. */
function picked(staffProfileId: string, staffType: string, photoUrl: string | null = null) {
  return { id: `m-${staffProfileId}`, staffProfileId, photoUrl, name: null, category: null, speciality: null, staffProfile: { staffType } };
}

function providerRow(id: string, staffType: string, name = `Name ${id}`) {
  return { id, staffType, rating: 4.5, isOnline: false, profilePicUrl: null, gender: null, user: { name }, doctorProfile: null };
}

describe('ProviderTeamService.getTeam', () => {
  it('shows nobody when the admin has chosen nobody, even if approved providers exist', async () => {
    expect(await ProviderTeamService.getTeam()).toEqual({ providers: [] });
    // No provider query at all: approved accounts are never used to fill the team.
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it('shows only the providers the admin picked, in category then admin order', async () => {
    mockMembers.mockResolvedValue([picked('n-2', 'NURSE'), picked('d-1', 'DOCTOR'), picked('n-1', 'NURSE')]);
    mockFindMany.mockImplementationOnce(async ({ where }: any) =>
      where.id.in.map((id: string) => providerRow(id, id.startsWith('d') ? 'DOCTOR' : 'NURSE')),
    );

    const { providers } = await ProviderTeamService.getTeam();

    expect(providers.map((p) => p.id)).toEqual(['d-1', 'n-2', 'n-1']);
    expect(mockFindMany).toHaveBeenCalledTimes(1);
    expect(mockFindMany.mock.calls[0][0].where).toEqual({ id: { in: ['d-1', 'n-2', 'n-1'] } });
  });

  it('only loads picks whose provider passes the patient-visibility filter', async () => {
    await ProviderTeamService.getTeam();

    const where = mockMembers.mock.calls[0][0].where;
    expect(where.isVisible).toBe(true);
    expect(where.OR[0].staffProfile.is).toMatchObject({
      isPublished: true,
      verificationStatus: 'APPROVED',
      staffType: { in: ['DOCTOR', 'NURSE', 'PHYSIOTHERAPIST', 'CARETAKER'] },
    });
  });

  it('drops providers with a blank name', async () => {
    mockMembers.mockResolvedValue([picked('n-0', 'NURSE')]);
    mockFindMany.mockResolvedValueOnce([providerRow('n-0', 'NURSE', '  ')]);

    expect((await ProviderTeamService.getTeam()).providers).toEqual([]);
  });
});

describe('members added by hand', () => {
  it('shows them in their category, in the admin order, without a provider lookup', async () => {
    mockMembers.mockResolvedValue([
      { id: 'm-1', staffProfileId: null, photoUrl: '/team/asha.png', name: 'Asha Verma', category: 'NURSE', speciality: 'ICU', staffProfile: null },
    ]);

    const { providers } = await ProviderTeamService.getTeam();

    expect(providers).toEqual([
      {
        id: 'm-1',
        name: 'Asha Verma',
        category: 'NURSE',
        speciality: 'ICU',
        rating: 0,
        isOnline: false,
        photoUrl: '/team/asha.png',
        teamPhotoUrl: '/team/asha.png',
        gender: null,
        isManual: true,
      },
    ]);
    // Only hand-added members were picked, so no provider rows are fetched.
    expect(mockFindMany).not.toHaveBeenCalled();
  });
});

describe('GET /team', () => {
  const app = express().use(routes);

  it('needs no sign-in and exposes only the public fields', async () => {
    mockMembers.mockResolvedValue([picked('DOCTOR-0', 'DOCTOR')]);
    mockFindMany.mockResolvedValueOnce([
      {
        id: 'DOCTOR-0',
        staffType: 'DOCTOR',
        rating: 4.7,
        isOnline: true,
        profilePicUrl: '/pic.png',
        user: { name: 'Dr. Rao' },
        doctorProfile: { speciality: { name: 'Cardiology' } },
      },
    ]);

    const res = await request(app).get('/team').expect(200);

    expect(res.body.data.providers).toEqual([
      {
        id: 'DOCTOR-0',
        name: 'Dr. Rao',
        category: 'DOCTOR',
        speciality: 'Cardiology',
        rating: 4.7,
        isOnline: true,
        photoUrl: '/pic.png',
        teamPhotoUrl: null,
        isManual: false,
      },
    ]);

    const selected = mockFindMany.mock.calls[0][0].select;
    expect(Object.keys(selected).sort()).toEqual(
      ['doctorProfile', 'gender', 'id', 'isOnline', 'profilePicUrl', 'rating', 'staffType', 'user'].sort(),
    );
    expect(selected.user).toEqual({ select: { name: true } });
  });
});
