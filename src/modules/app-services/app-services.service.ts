import { BadRequestError, NotFoundError } from '../../utils/errors';
import { UploadsService } from '../uploads/uploads.service';
import prisma from '../../utils/prisma';

type SearchRow = {
  id: string; kind: string; title: string; description: string | null;
  imageUrl: string | null; category: string; price: number | null;
  originalPrice: number | null; parametersCount: number | null;
  discountLabel: string | null; popularity: number;
};

type IndexedSearchRow = SearchRow & {
  normalizedTitle: string; normalizedDescription: string; normalizedCategory: string; titleWords: string[];
};
const normalizeSearch = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .toLocaleLowerCase('en').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');

function oneEditApart(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0; let j = 0; let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return edits + Number(i < a.length || j < b.length) <= 1;
}

export class AppServicesService {
  private static searchIndex: IndexedSearchRow[] | null = null;
  private static searchIndexExpiresAt = 0;
  private static searchIndexRefresh: Promise<void> | null = null;

  /** Refresh the in-memory catalogue at most once per process per TTL, never per keystroke. */
  private static refreshSearchIndex(): Promise<void> {
    if (this.searchIndexRefresh) return this.searchIndexRefresh;
    this.searchIndexRefresh = (async () => {
      const [care, labs, specialities] = await Promise.all([
        prisma.nursingService.findMany({ where: { isActive: true },
          select: { id: true, name: true, description: true, iconUrl: true, type: true, basePrice: true, bookedCount: true } }),
        prisma.labTest.findMany({ where: { isActive: true },
          select: { id: true, name: true, about: true, imageUrl: true, price: true, originalPrice: true,
            parametersCount: true, discountLabel: true, isFeatured: true } }),
        prisma.speciality.findMany({ where: { isActive: true },
          select: { id: true, name: true, description: true, iconUrl: true } }),
      ]);
      const rows: SearchRow[] = [
        ...care.map((s) => ({ id: s.id, kind: 'HOME_CARE', title: s.name, description: s.description,
          imageUrl: s.iconUrl, category: s.type, price: s.basePrice == null ? null : Number(s.basePrice),
          originalPrice: null, parametersCount: null, discountLabel: null, popularity: s.bookedCount })),
        ...labs.map((s) => ({ id: s.id, kind: 'LAB_TEST', title: s.name, description: s.about,
          imageUrl: s.imageUrl, category: 'Lab test', price: s.price, originalPrice: s.originalPrice,
          parametersCount: s.parametersCount, discountLabel: s.discountLabel, popularity: s.isFeatured ? 100 : 0 })),
        ...specialities.map((s) => ({ id: s.id, kind: 'SPECIALITY', title: s.name, description: s.description,
          imageUrl: s.iconUrl, category: 'Doctor consultation', price: null, originalPrice: null,
          parametersCount: null, discountLabel: null, popularity: 0 })),
      ];
      this.searchIndex = rows.map((row) => ({ ...row,
        normalizedTitle: normalizeSearch(row.title), normalizedDescription: normalizeSearch(row.description ?? ''),
        normalizedCategory: normalizeSearch(row.kind === 'SPECIALITY' ? 'doctor doctors specialist specialists'
          : row.kind === 'LAB_TEST' ? 'lab labs tests'
          : /physio/i.test(row.category) ? 'physiotherapy physio'
          : /caretaker/i.test(row.category) ? 'caretaker elder care'
          : `nursing nurse ${row.category}`),
        titleWords: normalizeSearch(row.title).split(' '),
      }));
      this.searchIndexExpiresAt = Date.now() + 2 * 60 * 1000;
    })().catch((error) => {
      this.searchIndexExpiresAt = Date.now() + 15 * 1000;
      if (!this.searchIndex) throw error;
    }).finally(() => { this.searchIndexRefresh = null; });
    return this.searchIndexRefresh;
  }

  /** Matching, ranking and pagination operate only on the cached index. */
  static async searchServices(query: string, page: number, limit: number) {
    if (!this.searchIndex) await this.refreshSearchIndex();
    else if (Date.now() >= this.searchIndexExpiresAt) void this.refreshSearchIndex();
    const normalized = normalizeSearch(query);
    const words = normalized.split(' ').filter(Boolean);
    const ranked = (this.searchIndex ?? []).filter((row) => words.length > 0 || row.kind !== 'LAB_TEST').map((row) => {
      const title = row.normalizedTitle;
      const description = row.normalizedDescription;
      if (!words.length) return { row, score: row.popularity };
      let score = 0;
      let matchedWords = 0;
      for (const word of words) {
        // Common connector words still match, but must not outrank a specific
        // medical term such as ECG in a query like "ECG at home".
        const weight = /^(at|in|for|to|the|and|of|on|a)$/.test(word) ? 0.08
          : /^(home|care|service|services)$/.test(word) ? 0.3 : 1;
        if (row.titleWords.includes(word)) { score += 100 * weight; matchedWords++; }
        else if (row.titleWords.some((part) => part.startsWith(word))) { score += 75 * weight; matchedWords++; }
        else if (title.includes(word)) { score += 55 * weight; matchedWords++; }
        else if (description.includes(word)) { score += 20 * weight; matchedWords++; }
        else if (row.normalizedCategory.split(' ').some((part) => part === word || part.startsWith(word))) {
          score += 25 * weight; matchedWords++;
        }
        else if (word.length >= 4 && row.titleWords.some((part) => oneEditApart(word, part))) {
          score += 8 * weight; matchedWords++;
        }
      }
      if (matchedWords === 0) return null;
      score += matchedWords * 4;
      if (title === normalized) score += 1000;
      else if (title.startsWith(normalized)) score += 400;
      else if (title.includes(normalized)) score += 180;
      return { row, score };
    }).filter((item): item is { row: IndexedSearchRow; score: number } => item !== null);
    ranked.sort((a, b) => b.score - a.score || b.row.popularity - a.row.popularity ||
      a.row.title.localeCompare(b.row.title) || a.row.kind.localeCompare(b.row.kind) || a.row.id.localeCompare(b.row.id));
    if (!words.length) {
      // Guarantee the initial set spans care types, rather than filling it with
      // the most-booked nursing records alone. Remaining slots retain popularity order.
      const group = (row: IndexedSearchRow) => row.kind === 'SPECIALITY' ? 'doctor'
        : /physio/i.test(row.category) ? 'physio'
        : /caretaker/i.test(row.category) ? 'caretaker' : 'nursing';
      const featured: typeof ranked = [];
      const selected = new Set<string>();
      for (const kind of ['nursing', 'doctor', 'caretaker', 'physio']) {
        const found = ranked.find(({ row }) => group(row) === kind);
        if (found) { featured.push(found); selected.add(`${found.row.kind}:${found.row.id}`); }
      }
      ranked.splice(0, ranked.length, ...featured,
        ...ranked.filter(({ row }) => !selected.has(`${row.kind}:${row.id}`)));
    }
    const offset = (page - 1) * limit;
    return { items: ranked.slice(offset, offset + limit).map(({ row }) => ({
      id: row.id, kind: row.kind, title: row.title, description: row.description,
      imageUrl: row.imageUrl, category: row.category, price: row.price,
      originalPrice: row.originalPrice, parametersCount: row.parametersCount, discountLabel: row.discountLabel,
    })), page, limit, hasMore: ranked.length > offset + limit };
  }
  private static readonly instantKey = 'INSTANT_BOOKING_SERVICE_IDS';

  static async getInstantBookingConfig() {
    const [setting, services] = await Promise.all([
      prisma.appConfig.findUnique({ where: { key: this.instantKey } }),
      prisma.nursingService.findMany({
        where: { isActive: true },
        select: { id: true, name: true, type: true, iconUrl: true, basePrice: true, perDayPrice: true, description: true, displayOrder: true },
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
      }),
    ]);
    let ids: string[] = [];
    if (setting) {
      try {
        const parsed: unknown = JSON.parse(setting.value);
        if (Array.isArray(parsed)) ids = parsed.filter((id): id is string => typeof id === 'string');
      } catch { /* Invalid legacy setting behaves as unconfigured. */ }
    }
    const byId = new Map(services.map((service) => [service.id, service]));
    const configured = ids.length > 0;
    const defaults = [
      services.find((service) => /inject/i.test(service.name)),
      services.find((service) => service.type.toUpperCase().includes('PHYSIO')),
      services.find((service) => service.type.toUpperCase().includes('CARETAKER')),
    ].filter((service): service is typeof services[number] => Boolean(service));
    if (!defaults.some((service) => /inject/i.test(service.name))) {
      const quick = services.find((service) => service.type.toUpperCase().includes('QUICK'));
      if (quick) defaults.unshift(quick);
    }
    const selected = configured
      ? ids.map((id) => byId.get(id)).filter((service): service is typeof services[number] => Boolean(service))
      : defaults;
    const items: Array<{
      kind: 'HOME_CARE_SERVICE' | 'DOCTOR_SYMPTOMS'; id: string; name: string;
      type: string; iconUrl: string | null; description: string | null;
      basePrice: typeof services[number]['basePrice'];
      perDayPrice: typeof services[number]['perDayPrice'];
    }> = selected.map((service) => ({
      kind: 'HOME_CARE_SERVICE' as const,
      id: service.id,
      name: service.name,
      type: service.type,
      iconUrl: service.iconUrl,
      description: service.description,
      basePrice: service.basePrice,
      perDayPrice: service.perDayPrice,
    }));
    if (!configured) {
      items.splice(Math.min(1, items.length), 0, {
        kind: 'DOCTOR_SYMPTOMS',
        id: 'doctor-symptoms',
        name: 'Consultation for Symptoms',
        type: 'DOCTOR',
        iconUrl: null,
        description: 'Find a doctor based on your symptoms',
        basePrice: null,
        perDayPrice: null,
      });
    }
    return { source: configured ? 'admin' : 'default', selectedIds: ids, availableServices: services, items };
  }

  static async saveInstantBooking(ids: string[]) {
    if (!Array.isArray(ids) || ids.length > 30 || ids.some((id) => typeof id !== 'string') || new Set(ids).size !== ids.length) {
      throw new BadRequestError('Provide up to 30 unique service IDs.');
    }
    const count = await prisma.nursingService.count({ where: { id: { in: ids }, isActive: true } });
    if (count !== ids.length) throw new BadRequestError('Every selected service must be active.');
    await prisma.appConfig.upsert({
      where: { key: this.instantKey },
      create: { key: this.instantKey, value: JSON.stringify(ids) },
      update: { value: JSON.stringify(ids) },
    });
    return this.getInstantBookingConfig();
  }
  static async getAllCategories(includeInactive = false) {
    return prisma.appServiceCategory.findMany({
      where: includeInactive ? undefined : { isActive: true },
      orderBy: { order: 'asc' },
    });
  }

  static async createCategory(data: any) {
    return prisma.appServiceCategory.create({
      data: {
        title: data.title,
        image: data.image,
        color: data.color,
        bg: data.bg,
        order: data.order ?? 0,
        isActive: data.isActive ?? true,
      },
    });
  }

  static async updateCategory(id: string, data: any) {
    const existing = await prisma.appServiceCategory.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundError('Category not found');
    }
    const updated = await prisma.appServiceCategory.update({
      where: { id },
      data: {
        title: data.title,
        image: data.image,
        color: data.color,
        bg: data.bg,
        order: data.order,
        isActive: data.isActive,
      },
    });
    // Remove the old image from S3 if it was replaced or cleared.
    if (data.image !== undefined) {
      await UploadsService.deleteRemovedImages([existing.image], [data.image]);
    }
    return updated;
  }

  static async deleteCategory(id: string) {
    const existing = await prisma.appServiceCategory.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundError('Category not found');
    }
    const deleted = await prisma.appServiceCategory.delete({ where: { id } });
    await UploadsService.deleteFiles([existing.image]);
    return deleted;
  }
}
