import prisma from '../../src/utils/prisma';
import SettingsService from '../../src/modules/settings/settings.service';
(async () => {
  const s = await prisma.staffProfile.findFirst({ where: { id: { startsWith: 'aa25cf89' } }, select: { id: true } });
  console.log(await SettingsService.getProviderCommission('STAFF', s!.id));
  console.log('share', await SettingsService.payoutShare('PHYSIO', { staffId: s!.id }));
  await prisma.$disconnect();
})();
