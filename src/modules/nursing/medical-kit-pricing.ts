import { BadRequestError } from '../../utils/errors';

/**
 * The medical kit / consumables a booking adds, priced from the service's own
 * kit configuration — never from what the app sent. Shared by every booking
 * path so a kit costs the same however the visit is booked.
 */
export function priceMedicalKit(configuredKitRaw: unknown, kitSelection: any): { kitCost: number; verifiedKitSelection: any } {
  const configuredKit: any = configuredKitRaw;
  let kitCost = 0;
  let verifiedKitSelection: any = null;

  if (kitSelection && configuredKit?.enabled !== true) {
    throw new BadRequestError('Medical kit is no longer available for this service');
  }
  if (configuredKit?.enabled === true && kitSelection) {
    if (kitSelection.includeEntireKit === true || kitSelection.kitIncluded === true) {
      const entireKitPrice = Number(configuredKit.price) || 0;
      kitCost += entireKitPrice;
      verifiedKitSelection = {
        kitIncluded: true,
        type: 'FULL_KIT',
        kitName: configuredKit.kitName || configuredKit.name || 'Medical Kit',
        brand: configuredKit.brand || '',
        price: entireKitPrice,
        strikePrice: configuredKit.strikePrice ? Number(configuredKit.strikePrice) : undefined,
        images: configuredKit.images || [],
        tags: configuredKit.tags || [],
        specifications: configuredKit.specifications || [],
        items: Array.isArray(configuredKit.items) ? configuredKit.items : [],
        additionalProducts: []
      };
    } else if (Array.isArray(kitSelection.selectedItems) && kitSelection.selectedItems.length > 0) {
      const dbItems: any[] = Array.isArray(configuredKit.items) ? configuredKit.items : [];
      const chosenItems: any[] = [];
      for (const itemReq of kitSelection.selectedItems) {
        const matchedDbItem = dbItems.find((it: any) => String(it.id) === String(itemReq.id) || it.name === itemReq.name);
        if (matchedDbItem) {
          const qty = Math.max(1, Number(itemReq.quantity) || 1);
          const itemPrice = Number(matchedDbItem.price) || 0;
          kitCost += itemPrice * qty;
          chosenItems.push({
            id: matchedDbItem.id,
            name: matchedDbItem.name,
            image: matchedDbItem.image ?? matchedDbItem.imageUrl,
            spec: matchedDbItem.spec,
            icon: matchedDbItem.icon,
            price: itemPrice,
            quantity: qty,
            total: itemPrice * qty
          });
        }
      }
      if (chosenItems.length > 0) {
        verifiedKitSelection = {
          kitIncluded: false,
          type: 'INDIVIDUAL_ITEMS',
          kitName: configuredKit.kitName || configuredKit.name || 'Medical Supplies',
          price: kitCost,
          items: chosenItems,
          additionalProducts: []
        };
      }
    }

    // Check additionalProducts if any
    if (Array.isArray(kitSelection.selectedProducts) && kitSelection.selectedProducts.length > 0) {
      const dbProducts: any[] = Array.isArray(configuredKit.additionalProducts) ? configuredKit.additionalProducts : [];
      const chosenProducts: any[] = [];
      for (const prodReq of kitSelection.selectedProducts) {
        const matchedDbProd = dbProducts.find((p: any) => String(p.id) === String(prodReq.id) || p.name === prodReq.name);
        if (matchedDbProd) {
          const qty = Math.max(1, Number(prodReq.quantity) || 1);
          const prodPrice = Number(matchedDbProd.price) || 0;
          kitCost += prodPrice * qty;
          chosenProducts.push({
            id: matchedDbProd.id,
            name: matchedDbProd.name,
            image: matchedDbProd.image ?? matchedDbProd.imageUrl,
            price: prodPrice,
            quantity: qty,
            total: prodPrice * qty
          });
        }
      }
      if (chosenProducts.length > 0) {
        if (!verifiedKitSelection) {
          verifiedKitSelection = {
            kitIncluded: false,
            type: 'ADDITIONAL_PRODUCTS',
            price: kitCost,
            items: [],
            additionalProducts: chosenProducts
          };
        } else {
          verifiedKitSelection.additionalProducts = chosenProducts;
          verifiedKitSelection.price = kitCost;
        }
      }
    }
  }

  return { kitCost, verifiedKitSelection };
}

/** The kit selection in any of the shapes clients send it. */
export function kitSelectionFrom(data: any): any {
  return data?.medicalKitSelection || data?.medicalKit
    || (data?.consumables && typeof data.consumables === 'object' ? data.consumables : null);
}
