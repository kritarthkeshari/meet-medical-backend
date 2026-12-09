import SettingsService, { commissionRoleForService } from '../../src/modules/settings/settings.service';
import prisma from '../../src/utils/prisma';
(async () => {
  console.log(await SettingsService.getCommissionConfig());
  console.log('physio share', await SettingsService.payoutShare(commissionRoleForService('PHYSIOTHERAPY')));
  await prisma.$disconnect();
})();
