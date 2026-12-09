import { Router } from 'express';
import { PharmacyController } from './pharmacy.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { createPharmacyOrderSchema, updatePharmacyOrderStatusSchema, assignVendorSchema } from './pharmacy.schema';
import { Role } from '@prisma/client';
import { PharmacyAdminController } from './pharmacy.admin.controller';

const router = Router();

// Create a pharmacy order (Patient only)
router.post(
  '/order',
  authenticate,
  restrictTo(Role.PATIENT),
  validate(createPharmacyOrderSchema),
  PharmacyController.createOrder
);

// List orders (role-dependent: patient sees own, vendor sees assigned, admin sees all)
router.get('/', authenticate, PharmacyController.getMyOrders);

// --- Public / Patient Ecommerce Endpoints ---
router.get('/categories', authenticate, PharmacyController.getCategories);
router.get('/products', authenticate, PharmacyController.getProducts);

// Get single order by ID
router.get('/:id', authenticate, PharmacyController.getOrderById);

// Update order status (role-guarded in service layer)
router.post(
  '/:id/status',
  authenticate,
  validate(updatePharmacyOrderStatusSchema),
  PharmacyController.updateOrderStatus
);

// Assign vendor to an order (Admin only)
router.post(
  '/:id/assign-vendor',
  authenticate,
  restrictTo(Role.ADMIN),
  validate(assignVendorSchema),
  PharmacyController.assignVendor
);

// --- Ecommerce Management (Admin Only) ---
router.get('/admin/categories', authenticate, restrictTo(Role.ADMIN), PharmacyAdminController.getCategories);
router.post('/admin/categories', authenticate, restrictTo(Role.ADMIN), PharmacyAdminController.createCategory);
router.patch('/admin/categories/:id', authenticate, restrictTo(Role.ADMIN), PharmacyAdminController.updateCategory);
router.delete('/admin/categories/:id', authenticate, restrictTo(Role.ADMIN), PharmacyAdminController.deleteCategory);

router.get('/admin/products', authenticate, restrictTo(Role.ADMIN), PharmacyAdminController.getProducts);
router.post('/admin/products', authenticate, restrictTo(Role.ADMIN), PharmacyAdminController.createProduct);
router.patch('/admin/products/:id', authenticate, restrictTo(Role.ADMIN), PharmacyAdminController.updateProduct);
router.delete('/admin/products/:id', authenticate, restrictTo(Role.ADMIN), PharmacyAdminController.deleteProduct);

router.get('/admin/suppliers', authenticate, restrictTo(Role.ADMIN), PharmacyAdminController.getSuppliers);
router.post('/admin/suppliers', authenticate, restrictTo(Role.ADMIN), PharmacyAdminController.createSupplier);
router.patch('/admin/suppliers/:id', authenticate, restrictTo(Role.ADMIN), PharmacyAdminController.updateSupplier);
router.delete('/admin/suppliers/:id', authenticate, restrictTo(Role.ADMIN), PharmacyAdminController.deleteSupplier);

router.get('/admin/purchases', authenticate, restrictTo(Role.ADMIN), PharmacyAdminController.getPurchases);
router.post('/admin/purchases', authenticate, restrictTo(Role.ADMIN), PharmacyAdminController.createPurchase);

export default router;
