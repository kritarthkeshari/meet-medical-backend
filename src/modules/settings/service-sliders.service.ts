import SettingsService from './settings.service';
import prisma from '../../utils/prisma';
import { BadRequestError } from '../../utils/errors';
import { SLIDER_PLACEMENTS, SliderPlacement, ServiceSliderConfig, defaultSlider, serviceSliderSchema, publicSlider } from './service-sliders.config';

export class ServiceSlidersService {
  static placement(value: string): SliderPlacement {
    if (!(SLIDER_PLACEMENTS as readonly string[]).includes(value)) throw new BadRequestError('Unknown slider placement');
    return value as SliderPlacement;
  }
  static async get(placement: SliderPlacement): Promise<ServiceSliderConfig> {
    const stored = await SettingsService.get(`SERVICE_SLIDER_${placement}`);
    if (stored === null) return defaultSlider(placement);
    try {
      return serviceSliderSchema.parse(JSON.parse(stored));
    } catch {
      // Corrupt configuration must not accidentally resurrect a disabled promo.
      return { enabled: false, autoplaySeconds: 0, slides: [] };
    }
  }
  static async publicGet(placement: SliderPlacement): Promise<ServiceSliderConfig> {
    const config = publicSlider(await this.get(placement));
    const ids = config.slides.filter(slide => slide.action === 'SERVICE').map(slide => slide.target);
    if (ids.length) {
      const services = await prisma.nursingService.findMany({ where: { id: { in: ids }, isActive: true }, select: { id: true } });
      const available = new Set(services.map(service => service.id));
      config.slides = config.slides.filter(slide => slide.action !== 'SERVICE' || available.has(slide.target));
    }
    return config;
  }
  static async save(placement: SliderPlacement, input: unknown): Promise<ServiceSliderConfig> {
    const result = serviceSliderSchema.safeParse(input);
    if (!result.success) throw new BadRequestError(result.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '));
    const ids = [...new Set(result.data.slides.filter(slide => result.data.enabled && slide.isActive && slide.action === 'SERVICE').map(slide => slide.target))];
    if (ids.length) {
      const services = await prisma.nursingService.findMany({ where: { id: { in: ids } }, select: { id: true } });
      if (services.length !== ids.length) throw new BadRequestError('One or more linked services no longer exist');
    }
    await SettingsService.set(`SERVICE_SLIDER_${placement}`, JSON.stringify(result.data));
    return result.data;
  }
}
