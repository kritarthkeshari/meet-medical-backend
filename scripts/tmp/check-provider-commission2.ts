import prisma from '../../src/utils/prisma';
import SettingsService from '../../src/modules/settings/settings.service';
(async () => {
  const s = await prisma.staffProfile.findFirst({ where: { id: { startsWith: 'aa25cf89' } }, select: { id: true } });
  const id = s!.id;
  console.log('before', await SettingsService.getProviderCommission('STAFF', id));
  await SettingsService.setProviderCommission('STAFF', id, 15);
  console.log('set 15 ->', (await SettingsService.getProviderCommission('STAFF', id))?.effective, 'share', await SettingsService.payoutShare('PHYSIO', { staffId: id }));
  await SettingsService.setProviderCommission('STAFF', id, null);
  console.log('cleared ->', await SettingsService.getProviderCommission('STAFF', id));
  await prisma.$disconnect();
})();
