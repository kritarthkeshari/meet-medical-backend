import { Request, Response, NextFunction } from 'express';
import prisma from '../../utils/prisma';
import { BadRequestError } from '../../utils/errors';
import { UploadsService } from '../uploads/uploads.service';

/** Collect all image references (single + gallery) stored on a product row. */
function productImageRefs(p: { imageUrl?: string | null; images?: any } | null | undefined): string[] {
  if (!p) return [];
  const refs: string[] = [];
  if (p.imageUrl) refs.push(String(p.imageUrl));
  if (Array.isArray(p.images)) refs.push(...p.images.map((i: any) => String(i)));
  return refs;
}

export class PharmacyAdminController {
  // --- Categories ---
  static async getCategories(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const categories = await prisma.pharmacyCategory.findMany({
        orderBy: { createdAt: 'desc' },
        include: { _count: { select: { products: true } } }
      });
      res.status(200).json({ status: 'success', data: { categories } });
    } catch (error) { next(error); }
  }

  static async createCategory(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { name, description, iconUrl, isActive } = req.body;
      const category = await prisma.pharmacyCategory.create({
        data: { name, description, iconUrl, isActive: isActive ?? true }
      });
      res.status(201).json({ status: 'success', data: { category } });
    } catch (error: any) {
      if (error.code === 'P2002') return next(new BadRequestError('Category name already exists'));
      next(error);
    }
  }

  static async updateCategory(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { name, description, iconUrl, isActive } = req.body;
      const existing = await prisma.pharmacyCategory.findUnique({ where: { id }, select: { iconUrl: true } });
      const category = await prisma.pharmacyCategory.update({
        where: { id },
        data: { name, description, iconUrl, isActive }
      });
      // Remove the old icon from S3 if it was replaced or cleared.
      if (iconUrl !== undefined) {
        await UploadsService.deleteRemovedImages([existing?.iconUrl], [iconUrl]);
      }
      res.status(200).json({ status: 'success', data: { category } });
    } catch (error: any) {
      if (error.code === 'P2002') return next(new BadRequestError('Category name already exists'));
      next(error);
    }
  }

  static async deleteCategory(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const existing = await prisma.pharmacyCategory.findUnique({ where: { id }, select: { iconUrl: true } });
      await prisma.pharmacyCategory.delete({ where: { id } });
      await UploadsService.deleteFiles([existing?.iconUrl]);
      res.status(200).json({ status: 'success', message: 'Category deleted successfully' });
    } catch (error) { next(error); }
  }

  // --- Products ---
  static async getProducts(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { categoryId } = req.query;
      const where = categoryId ? { categoryId: String(categoryId) } : {};
      const products = await prisma.pharmacyProduct.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        include: { category: true, variants: { orderBy: { sortOrder: 'asc' } } }
      });
      res.status(200).json({ status: 'success', data: { products } });
    } catch (error) { next(error); }
  }

  /**
   * Normalize the `variants` payload into rows for ProductVariant. Keeps only
   * rows that have a pack-size label and a valid price.
   */
  private static normalizeVariants(variants: any): { packSize: string; price: number; mrp: number | null; sku: string | null; stockQuantity: number; sortOrder: number }[] {
    if (!Array.isArray(variants)) return [];
    return variants
      .map((v: any, i: number) => ({
        packSize: String(v?.packSize ?? '').trim(),
        price: Number(v?.price),
        mrp: v?.mrp != null && v?.mrp !== '' ? Number(v.mrp) : null,
        sku: v?.sku ? String(v.sku).trim() : null,
        stockQuantity: Number(v?.stockQuantity) || 0,
        sortOrder: i,
      }))
      .filter((v) => v.packSize.length > 0 && Number.isFinite(v.price) && v.price >= 0);
  }

  static async createProduct(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const {
        name, genericName, brandName, description, price, discountPrice, purchasePrice, mrp, taxPercentage,
        requiresPrescription, inStock, stockQuantity, reorderLevel, imageUrl, images, manufacturer, categoryId,
        sku, barcode, dosageForm, strength, unit, packSize, isActive, variants
      } = req.body;

      const variantRows = PharmacyAdminController.normalizeVariants(variants);
      // Keep the legacy comma-separated packSize in sync from the variant labels.
      const packSizeStr = variantRows.length ? variantRows.map((v) => v.packSize).join(', ') : packSize;

      const product = await prisma.pharmacyProduct.create({
        data: {
          name, genericName, brandName, description, price, discountPrice, purchasePrice, mrp, taxPercentage,
          requiresPrescription, inStock, stockQuantity, reorderLevel, imageUrl, images, manufacturer, categoryId,
          dosageForm, strength, unit, packSize: packSizeStr,
          sku: sku || undefined,
          barcode: barcode || undefined,
          isActive: isActive ?? true,
          ...(variantRows.length ? { variants: { create: variantRows } } : {}),
        },
        include: { category: true, variants: { orderBy: { sortOrder: 'asc' } } }
      });
      res.status(201).json({ status: 'success', data: { product } });
    } catch (error) { next(error); }
  }

  static async updateProduct(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const {
        name, genericName, brandName, description, price, discountPrice, purchasePrice, mrp, taxPercentage,
        requiresPrescription, inStock, stockQuantity, reorderLevel, imageUrl, images, manufacturer, categoryId,
        sku, barcode, dosageForm, strength, unit, packSize, isActive, variants
      } = req.body;

      // Only touch variants when the client actually sent the field.
      const hasVariants = variants !== undefined;
      const variantRows = hasVariants ? PharmacyAdminController.normalizeVariants(variants) : [];
      const packSizeStr = hasVariants && variantRows.length ? variantRows.map((v) => v.packSize).join(', ') : packSize;

      // Snapshot the current images so we can prune the ones being replaced.
      const before = await prisma.pharmacyProduct.findUnique({
        where: { id }, select: { imageUrl: true, images: true }
      });

      const product = await prisma.$transaction(async (tx) => {
        if (hasVariants) {
          await tx.productVariant.deleteMany({ where: { productId: id } });
        }
        return tx.pharmacyProduct.update({
          where: { id },
          data: {
            name, genericName, brandName, description, price, discountPrice, purchasePrice, mrp, taxPercentage,
            requiresPrescription, inStock, stockQuantity, reorderLevel, imageUrl, images, manufacturer, categoryId,
            dosageForm, strength, unit, packSize: packSizeStr,
            sku: sku || undefined,
            barcode: barcode || undefined,
            isActive,
            ...(hasVariants && variantRows.length ? { variants: { create: variantRows } } : {}),
          },
          include: { category: true, variants: { orderBy: { sortOrder: 'asc' } } }
        });
      });
      // Delete from S3 any old image that is no longer referenced by the product.
      await UploadsService.deleteRemovedImages(
        productImageRefs(before),
        productImageRefs({ imageUrl, images })
      );
      res.status(200).json({ status: 'success', data: { product } });
    } catch (error) { next(error); }
  }

  static async deleteProduct(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const before = await prisma.pharmacyProduct.findUnique({
        where: { id }, select: { imageUrl: true, images: true }
      });
      await prisma.pharmacyProduct.delete({ where: { id } });
      await UploadsService.deleteFiles(productImageRefs(before));
      res.status(200).json({ status: 'success', message: 'Product deleted successfully' });
    } catch (error) { next(error); }
  }

  // --- Suppliers ---
  static async getSuppliers(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const suppliers = await prisma.pharmacySupplier.findMany({ orderBy: { createdAt: 'desc' } });
      res.status(200).json({ status: 'success', data: { suppliers } });
    } catch (error) { next(error); }
  }

  static async createSupplier(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { name, contactPerson, phone, email, address, gstNumber, paymentTerms, isActive } = req.body;
      const supplier = await prisma.pharmacySupplier.create({
        data: { name, contactPerson, phone, email, address, gstNumber, paymentTerms, isActive: isActive ?? true }
      });
      res.status(201).json({ status: 'success', data: { supplier } });
    } catch (error) { next(error); }
  }

  static async updateSupplier(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { name, contactPerson, phone, email, address, gstNumber, paymentTerms, isActive } = req.body;
      const supplier = await prisma.pharmacySupplier.update({
        where: { id },
        data: { name, contactPerson, phone, email, address, gstNumber, paymentTerms, isActive }
      });
      res.status(200).json({ status: 'success', data: { supplier } });
    } catch (error) { next(error); }
  }

  static async deleteSupplier(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      await prisma.pharmacySupplier.delete({ where: { id } });
      res.status(200).json({ status: 'success', message: 'Supplier deleted successfully' });
    } catch (error) { next(error); }
  }

  // --- Purchases (Inventory Intake) ---
  static async getPurchases(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const purchases = await prisma.pharmacyPurchase.findMany({
        orderBy: { purchaseDate: 'desc' },
        include: { supplier: true, items: { include: { product: true } } }
      });
      res.status(200).json({ status: 'success', data: { purchases } });
    } catch (error) { next(error); }
  }

  static async createPurchase(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { invoiceNumber, purchaseDate, subTotal, taxTotal, discount, grandTotal, paymentStatus, paymentMethod, notes, supplierId, items } = req.body;
      
      const purchase = await prisma.$transaction(async (tx) => {
        // 1. Create the purchase record
        const newPurchase = await tx.pharmacyPurchase.create({
          data: {
            invoiceNumber, purchaseDate: purchaseDate ? new Date(purchaseDate) : new Date(),
            subTotal, taxTotal, discount, grandTotal,
            paymentStatus, paymentMethod, notes, supplierId,
            items: {
              create: items.map((item: any) => ({
                quantity: item.quantity,
                purchasePrice: item.purchasePrice,
                mrp: item.mrp,
                taxPercentage: item.taxPercentage,
                total: item.total,
                batchNumber: item.batchNumber,
                manufacturingDate: item.manufacturingDate ? new Date(item.manufacturingDate) : undefined,
                expiryDate: item.expiryDate ? new Date(item.expiryDate) : undefined,
                productId: item.productId
              }))
            }
          },
          include: { items: true }
        });

        // 2. Process each item: create batches, update stock, log inventory txn
        for (const item of newPurchase.items) {
          if (item.batchNumber && item.expiryDate) {
            await tx.pharmacyBatch.create({
              data: {
                batchNumber: item.batchNumber,
                manufacturingDate: item.manufacturingDate,
                expiryDate: item.expiryDate,
                quantity: item.quantity,
                remainingQuantity: item.quantity,
                purchasePrice: item.purchasePrice,
                sellingPrice: item.mrp || item.purchasePrice, // Using MRP or fallback
                productId: item.productId,
                purchaseItemId: item.id
              }
            });
          }

          await tx.pharmacyProduct.update({
            where: { id: item.productId },
            data: { 
              stockQuantity: { increment: item.quantity },
              inStock: true
            }
          });

          await tx.pharmacyInventoryTxn.create({
            data: {
              type: 'STOCK_IN',
              quantity: item.quantity,
              referenceId: newPurchase.invoiceNumber,
              notes: 'Purchase Received',
              productId: item.productId
            }
          });
        }
        
        return newPurchase;
      });

      res.status(201).json({ status: 'success', data: { purchase } });
    } catch (error: any) { 
      if (error.code === 'P2002') return next(new BadRequestError('Invoice number must be unique or batch already exists for product.'));
      next(error); 
    }
  }
}

