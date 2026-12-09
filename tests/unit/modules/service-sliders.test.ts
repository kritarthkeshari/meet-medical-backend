jest.mock('../../../src/modules/settings/settings.service', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn() } }));
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: { nursingService: { findMany: jest.fn() } } }));
import SettingsService from '../../../src/modules/settings/settings.service';
import prisma from '../../../src/utils/prisma';
import { ServiceSlidersService } from '../../../src/modules/settings/service-sliders.service';
import { SLIDER_PLACEMENTS, defaultSlider, publicSlider, serviceSliderSchema } from '../../../src/modules/settings/service-sliders.config';

describe('admin-managed service sliders', () => {
  const stored = new Map<string, string>();
  beforeEach(() => {
    stored.clear();
    (SettingsService.get as jest.Mock).mockImplementation(async key => stored.get(key) ?? null);
    (SettingsService.set as jest.Mock).mockImplementation(async (key, value) => { stored.set(key, value); });
    (prisma.nursingService.findMany as jest.Mock).mockResolvedValue([]);
  });
  it('supplies server-managed starter content when a placement has never been saved', async () => {
    expect((await ServiceSlidersService.get('ALL_SERVICES')).slides).toHaveLength(3);
  });
  it('persists a master disable and never falls back to starter promos', async () => {
    await ServiceSlidersService.save('ALL_SERVICES', { ...defaultSlider('ALL_SERVICES'), enabled: false });
    expect(await ServiceSlidersService.publicGet('ALL_SERVICES')).toMatchObject({ enabled: false, slides: [] });
  });
  it('filters inactive slides while preserving the admin order and all content fields', () => {
    const config = defaultSlider('NURSING');
    config.slides[0].isActive = false;
    config.slides = [config.slides[2], config.slides[0], config.slides[1]];
    expect(publicSlider(config).slides).toEqual([config.slides[0], config.slides[2]]);
  });
  it('allows an empty slider and saves placements independently', async () => {
    await ServiceSlidersService.save('NURSING', { enabled: true, autoplaySeconds: 0, slides: [] });
    expect((await ServiceSlidersService.publicGet('NURSING')).slides).toEqual([]);
    expect((await ServiceSlidersService.get('ALL_SERVICES')).slides).toHaveLength(3);
  });
  it('fails closed for corrupt saved configuration', async () => {
    stored.set('SERVICE_SLIDER_NURSING', 'bad json');
    expect(await ServiceSlidersService.publicGet('NURSING')).toEqual({ enabled: false, autoplaySeconds: 0, slides: [] });
  });
  it('rejects unsupported destinations, unsafe links and duplicate slide IDs', () => {
    const config = defaultSlider('NURSING');
    expect(serviceSliderSchema.safeParse({ ...config, slides: [{ ...config.slides[0], target: 'UNKNOWN' }] }).success).toBe(false);
    expect(serviceSliderSchema.safeParse({ ...config, slides: [{ ...config.slides[0], action: 'URL', target: 'javascript:alert(1)' }] }).success).toBe(false);
    expect(serviceSliderSchema.safeParse({ ...config, slides: [config.slides[0], config.slides[0]] }).success).toBe(false);
  });
  it('hides promos whose linked service has been deactivated or deleted', async () => {
    const config = defaultSlider('NURSING');
    config.slides = [{ ...config.slides[0], action: 'SERVICE', target: 'real-service' }];
    stored.set('SERVICE_SLIDER_NURSING', JSON.stringify(config));
    expect((await ServiceSlidersService.publicGet('NURSING')).slides).toEqual([]);
  });
  it('validates starter content for every admin placement', () => {
    for (const placement of SLIDER_PLACEMENTS) expect(serviceSliderSchema.safeParse(defaultSlider(placement)).success).toBe(true);
  });
  it('rejects a nonexistent service destination before changing saved content', async () => {
    const config = defaultSlider('NURSING');
    config.slides = [{ ...config.slides[0], action: 'SERVICE', target: 'missing' }];
    await expect(ServiceSlidersService.save('NURSING', config)).rejects.toThrow('no longer exist');
    expect(stored.size).toBe(0);
  });

  it('lets the admin turn off a slider even after its linked service was deleted', async () => {
    const config = defaultSlider('NURSING');
    config.enabled = false;
    config.slides = [{ ...config.slides[0], action: 'SERVICE', target: 'deleted' }];
    await expect(ServiceSlidersService.save('NURSING', config)).resolves.toMatchObject({ enabled: false });
    expect((await ServiceSlidersService.publicGet('NURSING')).slides).toEqual([]);
  });

it('keeps home slides independent of coupons and all service categories', async () => {
  expect(ServiceSlidersService.placement('HOME')).toBe('HOME');
  const config = defaultSlider('HOME');
  config.slides[0].title = 'Home care campaign';
  await ServiceSlidersService.save('HOME', config);
  expect((await ServiceSlidersService.publicGet('HOME')).slides[0].title).toBe('Home care campaign');
  expect((await ServiceSlidersService.publicGet('NURSING')).slides[0].title).toBe('Expert Nursing Care');
  await ServiceSlidersService.save('HOME', {...config, enabled:false});
  expect((await ServiceSlidersService.publicGet('HOME')).slides).toEqual([]);
});

});
