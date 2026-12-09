import { Request, Response, NextFunction } from 'express';
import { LabsCatalogService } from './labs.catalog.service';

export class LabsCatalogController {
  // ── Public ─────────────────────────────────────────────────────────────────
  static async getCategories(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const categories = await LabsCatalogService.listCategories({
        section: req.query.section ? String(req.query.section) : undefined,
      });
      res.status(200).json({ status: 'success', data: { categories } });
    } catch (e) { next(e); }
  }

  static async getTests(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const tests = await LabsCatalogService.listTests({
        categoryId: req.query.categoryId ? String(req.query.categoryId) : undefined,
        section: req.query.section ? String(req.query.section) : undefined,
      });
      res.status(200).json({ status: 'success', data: { tests } });
    } catch (e) { next(e); }
  }

  static async getTest(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const test = await LabsCatalogService.getTest(req.params.id);
      res.status(200).json({ status: 'success', data: { test } });
    } catch (e) { next(e); }
  }

  // ── Admin ──────────────────────────────────────────────────────────────────
  static async adminGetCategories(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const categories = await LabsCatalogService.listCategories({
        section: req.query.section ? String(req.query.section) : undefined,
        includeInactive: true,
      });
      res.status(200).json({ status: 'success', data: { categories } });
    } catch (e) { next(e); }
  }

  static async createCategory(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const category = await LabsCatalogService.createCategory(req.body);
      res.status(201).json({ status: 'success', data: { category } });
    } catch (e) { next(e); }
  }

  static async updateCategory(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const category = await LabsCatalogService.updateCategory(req.params.id, req.body);
      res.status(200).json({ status: 'success', data: { category } });
    } catch (e) { next(e); }
  }

  static async deleteCategory(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await LabsCatalogService.deleteCategory(req.params.id);
      res.status(200).json({ status: 'success', message: 'Category deleted' });
    } catch (e) { next(e); }
  }

  static async adminGetTests(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const tests = await LabsCatalogService.listTests({
        categoryId: req.query.categoryId ? String(req.query.categoryId) : undefined,
        section: req.query.section ? String(req.query.section) : undefined,
        includeInactive: true,
      });
      res.status(200).json({ status: 'success', data: { tests } });
    } catch (e) { next(e); }
  }

  static async createTest(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const test = await LabsCatalogService.createTest(req.body);
      res.status(201).json({ status: 'success', data: { test } });
    } catch (e) { next(e); }
  }

  static async updateTest(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const test = await LabsCatalogService.updateTest(req.params.id, req.body);
      res.status(200).json({ status: 'success', data: { test } });
    } catch (e) { next(e); }
  }

  static async deleteTest(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await LabsCatalogService.deleteTest(req.params.id);
      res.status(200).json({ status: 'success', message: 'Lab test deleted' });
    } catch (e) { next(e); }
  }

  // ── Packages (Admin) ───────────────────────────────────────────────────────
  static async getPackages(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const packages = await LabsCatalogService.listPackages();
      res.status(200).json({ status: 'success', data: { packages } });
    } catch (e) { next(e); }
  }

  static async createPackage(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const pkg = await LabsCatalogService.createPackage(req.body);
      res.status(201).json({ status: 'success', data: { package: pkg } });
    } catch (e) { next(e); }
  }

  static async updatePackage(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const pkg = await LabsCatalogService.updatePackage(req.params.id, req.body);
      res.status(200).json({ status: 'success', data: { package: pkg } });
    } catch (e) { next(e); }
  }

  static async deletePackage(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await LabsCatalogService.deletePackage(req.params.id);
      res.status(200).json({ status: 'success', message: 'Package deleted' });
    } catch (e) { next(e); }
  }
}
