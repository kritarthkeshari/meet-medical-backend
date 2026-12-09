import prisma from '../../utils/prisma';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { Prisma, LabSection } from '@prisma/client';

const SECTIONS: LabSection[] = [
  'BY_PATIENT_PROFILE',
  'BY_HEALTH_CONCERN',
  'BROWSE_BY_ORGAN',
  'FULL_BODY_CHECKUP',
];

function toNum(v: any, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** Standalone lab catalogue (categories + tests), admin-managed like pharmacy. */
export class LabsCatalogService {
  // ── Categories ─────────────────────────────────────────────────────────────
  static async listCategories(params: { section?: string; includeInactive?: boolean } = {}) {
    const where: Prisma.LabCategoryWhereInput = {};
    if (params.section) where.section = params.section as LabSection;
    if (!params.includeInactive) where.isActive = true;
    return prisma.labCategory.findMany({
      where,
      orderBy: [{ section: 'asc' }, { order: 'asc' }, { createdAt: 'desc' }],
      include: { _count: { select: { tests: true } } },
    });
  }

  static async createCategory(data: any) {
    const section = String(data.section || '').toUpperCase();
    if (!SECTIONS.includes(section as LabSection)) {
      throw new BadRequestError(`section must be one of: ${SECTIONS.join(', ')}`);
    }
    if (!data.name || !String(data.name).trim()) throw new BadRequestError('Category name is required');
    return prisma.labCategory.create({
      data: {
        section: section as LabSection,
        name: String(data.name).trim(),
        iconUrl: data.iconUrl || null,
        imageUrl: data.imageUrl || null,
        bgColor: data.bgColor || null,
        order: toNum(data.order, 0),
        isActive: data.isActive ?? true,
      },
    });
  }

  static async updateCategory(id: string, data: any) {
    const existing = await prisma.labCategory.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Category not found');
    const section = data.section ? String(data.section).toUpperCase() : existing.section;
    if (!SECTIONS.includes(section as LabSection)) {
      throw new BadRequestError(`section must be one of: ${SECTIONS.join(', ')}`);
    }
    return prisma.labCategory.update({
      where: { id },
      data: {
        section: section as LabSection,
        name: data.name !== undefined ? String(data.name).trim() : existing.name,
        iconUrl: data.iconUrl !== undefined ? data.iconUrl : existing.iconUrl,
        imageUrl: data.imageUrl !== undefined ? data.imageUrl : existing.imageUrl,
        bgColor: data.bgColor !== undefined ? data.bgColor : existing.bgColor,
        order: data.order !== undefined ? toNum(data.order, existing.order) : existing.order,
        isActive: data.isActive ?? existing.isActive,
      },
    });
  }

  static async deleteCategory(id: string) {
    const existing = await prisma.labCategory.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Category not found');
    // Tests keep existing (categoryId set null via onDelete: SetNull).
    await prisma.labCategory.delete({ where: { id } });
  }

  // ── Tests ──────────────────────────────────────────────────────────────────
  static async listTests(params: { categoryId?: string; section?: string; includeInactive?: boolean } = {}) {
    const where: Prisma.LabTestWhereInput = {};
    if (params.categoryId) where.categoryId = params.categoryId;
    if (params.section) where.category = { section: params.section as LabSection };
    if (!params.includeInactive) where.isActive = true;
    return prisma.labTest.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: { category: true },
    });
  }

  static async getTest(id: string) {
    const test = await prisma.labTest.findUnique({ where: { id }, include: { category: true } });
    if (!test) throw new NotFoundError('Lab test not found');
    return test;
  }

  /** Normalise the pricing-tier / included-test JSON arrays defensively. */
  private static normalizePricingTiers(v: any): any {
    if (!Array.isArray(v)) return undefined;
    return v
      .map((t: any) => ({
        patients: toNum(t?.patients, 1),
        price: toNum(t?.price),
        originalPrice: toNum(t?.originalPrice),
        discountLabel: t?.discountLabel ? String(t.discountLabel) : null,
      }))
      .filter((t) => t.patients > 0 && t.price >= 0);
  }

  private static normalizeIncludedTests(v: any): any {
    if (!Array.isArray(v)) return undefined;
    return v
      .map((t: any) => ({
        title: String(t?.title ?? '').trim(),
        description: t?.description ? String(t.description) : '',
        subtests: Array.isArray(t?.subtests) ? t.subtests.map((s: any) => String(s)).filter(Boolean) : [],
      }))
      .filter((t) => t.title.length > 0);
  }

  private static buildTestData(data: any): any {
    return {
      name: String(data.name).trim(),
      about: data.about || null,
      parametersCount: toNum(data.parametersCount, 0),
      imageUrl: data.imageUrl || null,
      price: toNum(data.price),
      originalPrice: toNum(data.originalPrice),
      discountLabel: data.discountLabel || null,
      testCode: data.testCode ? String(data.testCode).trim().toUpperCase() : null,
      isPanel: data.isPanel === true,
      fastingRequired: data.fastingRequired === true,
      fastingHours: data.fastingRequired === true && toNum(data.fastingHours) > 0 ? Math.round(toNum(data.fastingHours)) : null,
      parameters: Array.isArray(data.parameters) ? data.parameters.map((t: any) => String(t).trim()).filter(Boolean) : [],
      fasting: data.fasting || null,
      reportTime: data.reportTime || null,
      gender: data.gender || null,
      ageGroup: data.ageGroup || null,
      sampleType: data.sampleType || null,
      isAtHome: data.isAtHome ?? true,
      rating: toNum(data.rating, 4.5),
      bookingsLabel: data.bookingsLabel || null,
      tags: Array.isArray(data.tags) ? data.tags.map((t: any) => String(t)).filter(Boolean) : [],
      highlights: Array.isArray(data.highlights) ? data.highlights.map((t: any) => String(t)).filter(Boolean) : [],
      pricingTiers: this.normalizePricingTiers(data.pricingTiers) ?? undefined,
      includedTests: this.normalizeIncludedTests(data.includedTests) ?? undefined,
      isActive: data.isActive ?? true,
      isFeatured: data.isFeatured ?? false,
      categoryId: data.categoryId || null,
    };
  }

  private static assertPrice(price: unknown) {
    if (price === undefined || price === null || price === '' || !Number.isFinite(Number(price)) || Number(price) < 0) {
      throw new BadRequestError('A valid price is required');
    }
  }

  /**
   * The display text and the structured fields say the same thing, whichever
   * one the caller edited (older admin screens only know the text).
   */
  private static fastingFields(data: any) {
    if (typeof data.fastingRequired === 'boolean') {
      const hours = toNum(data.fastingHours);
      return { fasting: !data.fastingRequired ? 'No fasting' : hours > 0 ? `${Math.round(hours)} hrs fasting` : 'Fasting required' };
    }
    if (data.fasting === undefined) return {};
    const text = String(data.fasting ?? '').trim();
    const fastingRequired = /fast/i.test(text) && !/^(no|non|not)\b/i.test(text);
    const hours = text.match(/\d+/);
    return { fastingRequired, fastingHours: fastingRequired && hours ? Number(hours[0]) : null };
  }

  static async createTest(data: any) {
    if (!data.name || !String(data.name).trim()) throw new BadRequestError('Test name is required');
    this.assertPrice(data.price);
    data = { ...data, ...this.fastingFields(data) };
    return prisma.labTest.create({ data: this.buildTestData(data), include: { category: true } });
  }

  static async updateTest(id: string, data: any) {
    const existing = await prisma.labTest.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Lab test not found');
    if (data.price !== undefined) this.assertPrice(data.price);
    // Merge over existing so partial updates don't wipe fields.
    const merged = { ...existing, ...data, ...this.fastingFields(data) };
    return prisma.labTest.update({
      where: { id },
      data: this.buildTestData(merged),
      include: { category: true },
    });
  }

  static async deleteTest(id: string) {
    const existing = await prisma.labTest.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Lab test not found');
    await prisma.labTest.delete({ where: { id } });
  }

  // ── Packages ───────────────────────────────────────────────────────────────
  static async listPackages() {
    return prisma.labTestPackage.findMany({
      orderBy: { title: 'asc' },
    });
  }

  static async createPackage(data: any) {
    if (!data.title || !String(data.title).trim()) throw new BadRequestError('Package title is required');
    return prisma.labTestPackage.create({
      data: {
        title: String(data.title).trim(),
        description: data.description || null,
        subtests: Array.isArray(data.subtests) ? data.subtests.map((s: any) => String(s)).filter(Boolean) : [],
      },
    });
  }

  static async updatePackage(id: string, data: any) {
    const existing = await prisma.labTestPackage.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Package not found');
    return prisma.labTestPackage.update({
      where: { id },
      data: {
        title: data.title !== undefined ? String(data.title).trim() : existing.title,
        description: data.description !== undefined ? data.description : existing.description,
        subtests: data.subtests !== undefined 
          ? (Array.isArray(data.subtests) ? data.subtests.map((s: any) => String(s)).filter(Boolean) : []) 
          : existing.subtests,
      },
    });
  }

  static async deletePackage(id: string) {
    const existing = await prisma.labTestPackage.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Package not found');
    await prisma.labTestPackage.delete({ where: { id } });
  }
}
