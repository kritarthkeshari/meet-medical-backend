jest.mock('../../src/utils/prisma', () => ({ __esModule: true, default: {
  patientProfile: { findUnique: jest.fn(), update: jest.fn() },
} }));
jest.mock('../../src/modules/uploads/uploads.service', () => ({ UploadsService: { uploadFile: jest.fn(), deleteFiles: jest.fn() } }));
import prisma from '../../src/utils/prisma';
import { UploadsService } from '../../src/modules/uploads/uploads.service';
import { removePatientAvatar, setPatientAvatar } from '../../src/modules/users/patient-avatar.service';

const file = (over: Partial<Express.Multer.File> = {}) => ({ buffer: Buffer.from('img'), size: 3, mimetype: 'image/png', originalname: 'a.png', ...over }) as Express.Multer.File;
const find = prisma.patientProfile.findUnique as jest.Mock;
const update = prisma.patientProfile.update as jest.Mock;

beforeEach(() => {
  jest.resetAllMocks();
  (UploadsService.uploadFile as jest.Mock).mockResolvedValue('patient-avatars/p1/new.png');
  update.mockResolvedValue({});
});

it('stores the new picture, then deletes the old one', async () => {
  find.mockResolvedValue({ id: 'p1', profilePicUrl: 'patient-avatars/p1/old.png' });
  await expect(setPatientAvatar('u1', file())).resolves.toBe('patient-avatars/p1/new.png');
  expect(update).toHaveBeenCalledWith({ where: { id: 'p1' }, data: { profilePicUrl: 'patient-avatars/p1/new.png' } });
  expect(UploadsService.deleteFiles).toHaveBeenCalledWith(['patient-avatars/p1/old.png']);
});

it('never deletes a file outside the avatar folder', async () => {
  find.mockResolvedValue({ id: 'p1', profilePicUrl: 'documents/someone-elses.pdf' });
  await setPatientAvatar('u1', file());
  expect(UploadsService.deleteFiles).not.toHaveBeenCalled();
});

it('removes the uploaded file if saving the profile fails', async () => {
  find.mockResolvedValue({ id: 'p1', profilePicUrl: null });
  update.mockRejectedValue(new Error('db down'));
  await expect(setPatientAvatar('u1', file())).rejects.toThrow('db down');
  expect(UploadsService.deleteFiles).toHaveBeenCalledWith(['patient-avatars/p1/new.png']);
});

it('rejects non-images and oversize files before uploading', async () => {
  find.mockResolvedValue({ id: 'p1', profilePicUrl: null });
  await expect(setPatientAvatar('u1', file({ mimetype: 'application/pdf' }))).rejects.toThrow(/JPG, PNG/);
  await expect(setPatientAvatar('u1', file({ size: 6 * 1024 * 1024 }))).rejects.toThrow(/5 MB/);
  expect(UploadsService.uploadFile).not.toHaveBeenCalled();
});

it('remove clears the field and deletes the file', async () => {
  find.mockResolvedValue({ id: 'p1', profilePicUrl: 'patient-avatars/p1/old.png' });
  await removePatientAvatar('u1');
  expect(update).toHaveBeenCalledWith({ where: { id: 'p1' }, data: { profilePicUrl: null } });
  expect(UploadsService.deleteFiles).toHaveBeenCalledWith(['patient-avatars/p1/old.png']);
});
