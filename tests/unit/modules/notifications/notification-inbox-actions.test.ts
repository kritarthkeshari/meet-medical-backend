jest.mock('../../../../src/modules/notifications/notifications.service', () => ({
  NotificationsService: {deleteSelected: jest.fn(), clearAll: jest.fn()},
}));
jest.mock('../../../../src/utils/logger', () => ({__esModule: true, default: {error: jest.fn()}}));
import {NotificationsController} from '../../../../src/modules/notifications/notifications.controller';
import {NotificationsService} from '../../../../src/modules/notifications/notifications.service';

const response = () => {
  const res: any = {status: jest.fn(), json: jest.fn()};
  res.status.mockReturnValue(res); res.json.mockReturnValue(res);
  return res;
};
beforeEach(() => jest.clearAllMocks());

test('bulk deletion requires authentication', async () => {
  const res = response();
  await NotificationsController.deleteSelected({body:{ids:['a']}} as any, res);
  expect(res.status).toHaveBeenCalledWith(401);
  expect(NotificationsService.deleteSelected).not.toHaveBeenCalled();
});

test.each([undefined, [], [''], [5], 'all', Array(501).fill('a')].map(ids => [ids]))('invalid bulk IDs are rejected', async ids => {
  const res = response();
  await NotificationsController.deleteSelected({user:{id:'patient'},body:{ids}} as any, res);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(NotificationsService.deleteSelected).not.toHaveBeenCalled();
});

test('bulk IDs are deduplicated and the authenticated user overrides supplied identity', async () => {
  (NotificationsService.deleteSelected as jest.Mock).mockResolvedValue({count:1});
  const res = response();
  await NotificationsController.deleteSelected({user:{id:'patient'},body:{userId:'other',ids:['a','a']}} as any, res);
  expect(NotificationsService.deleteSelected).toHaveBeenCalledWith('patient',['a']);
  expect(res.status).toHaveBeenCalledWith(200);
});

test('clear all requires authentication and deletes only the signed-in account', async () => {
  const res = response();
  await NotificationsController.clearAll({} as any, res);
  expect(res.status).toHaveBeenCalledWith(401);
  expect(NotificationsService.clearAll).not.toHaveBeenCalled();
  await NotificationsController.clearAll({user:{id:'patient'},body:{userId:'other'}} as any,res);
  expect(NotificationsService.clearAll).toHaveBeenCalledWith('patient');
});

test('database failures are reported as failures rather than successful deletion', async () => {
  (NotificationsService.clearAll as jest.Mock).mockRejectedValue(new Error('offline'));
  const res = response();
  await NotificationsController.clearAll({user:{id:'patient'}} as any, res);
  expect(res.status).toHaveBeenCalledWith(500);
});
