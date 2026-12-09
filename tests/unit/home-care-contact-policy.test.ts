jest.mock('../../src/utils/prisma',()=>({__esModule:true,default:{}}));
import {homeCareContactAllowed} from '../../src/utils/home-care-contact-policy';
it.each(['PENDING','ASSIGNED','REQUESTED','LIVE','CANCELLED','COMPLETED','REJECTED','',null,undefined])('does not allow patient contact for %s',status=>{expect(homeCareContactAllowed(status,'staff')).toBe(false);});
it.each(['ACCEPTED','NURSE_ASSIGNED','ON_THE_WAY','ARRIVED','IN_PROGRESS'])('allows accepted/active %s only with an assigned provider',status=>{expect(homeCareContactAllowed(status,'staff')).toBe(true);expect(homeCareContactAllowed(status,null)).toBe(false);});
