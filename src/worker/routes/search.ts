import { Hono } from 'hono';
import { asc, desc, eq, or, type AnyColumn, type SQL } from 'drizzle-orm';
import { clientOrders, customers, dailySheets, products, subMerchants } from '@/db/schema';
import type { AppContextEnv } from '@/worker/types';
import { requireAuth } from '@/worker/middleware/auth';
import { containsLike } from '@/worker/utils/like';
import type {
  GlobalSearchCustomerDTO,
  GlobalSearchOrderDTO,
  GlobalSearchProductDTO,
  GlobalSearchResponseDTO,
  GlobalSearchSubMerchantDTO,
} from '@/shared/types';

export const searchRoutes = new Hono<AppContextEnv>();

searchRoutes.use('*', requireAuth);

const GROUP_LIMIT = 8;

function normalizeArabicDigits(value: string): string {
  return value.replace(/[٠-٩۰-۹]/g, (digit) => {
    const map = '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹';
    const index = map.indexOf(digit);
    return index >= 0 ? String(index % 10) : digit;
  });
}

function multiContainsLike(column: AnyColumn, terms: string[]): SQL {
  if (terms.length === 1) return containsLike(column, terms[0]);
  return or(...terms.map((term) => containsLike(column, term)))!;
}

searchRoutes.get('/', async (c) => {
  const query = (c.req.query('q') ?? '').trim().slice(0, 80);
  if (query.length < 2) {
    const empty: GlobalSearchResponseDTO = {
      query,
      orders: [],
      customers: [],
      subMerchants: [],
      products: [],
    };
    return c.json(empty);
  }

  const normalized = normalizeArabicDigits(query);
  const digitVariants = normalized !== query ? [query, normalized] : [query];
  const user = c.get('user');
  const isAdmin = user.role === 'admin';
  const canViewOrders = isAdmin || Boolean(user.permissions.dailySheets.view);
  const canViewCustomers = isAdmin || Boolean(user.permissions.customers.view);
  const canViewCatalog = isAdmin || Boolean(user.permissions.catalog.view);
  const db = c.get('db');

  const [orderRows, customerRows, subMerchantRows, productRows] = await Promise.all([
    canViewOrders
      ? db
          .select({
            id: clientOrders.id,
            dailySheetId: clientOrders.dailySheetId,
            sheetNumber: dailySheets.sheetNumber,
            sheetDate: dailySheets.sheetDate,
            customerName: customers.name,
            customerCode: customers.clientCode,
            deliveryType: clientOrders.deliveryType,
            recipientName: clientOrders.recipientName,
            subMerchantName: subMerchants.name,
            subMerchantPhone: subMerchants.phone,
            deliveryPhone: clientOrders.deliveryPhone,
            deliveryLocation: clientOrders.deliveryLocation,
            warehouseRef: clientOrders.warehouseRef,
            fulfillmentStatus: clientOrders.fulfillmentStatus,
          })
          .from(clientOrders)
          .innerJoin(dailySheets, eq(clientOrders.dailySheetId, dailySheets.id))
          .innerJoin(customers, eq(clientOrders.customerId, customers.id))
          .leftJoin(subMerchants, eq(clientOrders.subMerchantId, subMerchants.id))
          .where(
            or(
              multiContainsLike(clientOrders.deliveryPhone, digitVariants),
              containsLike(clientOrders.recipientName, query),
              multiContainsLike(clientOrders.warehouseRef, digitVariants),
              containsLike(clientOrders.deliveryLocation, query),
              multiContainsLike(dailySheets.sheetNumber, digitVariants),
              multiContainsLike(subMerchants.phone, digitVariants),
              containsLike(subMerchants.name, query),
            ),
          )
          .orderBy(desc(dailySheets.sheetDate), desc(clientOrders.id))
          .limit(GROUP_LIMIT)
          .all()
      : Promise.resolve([]),
    canViewCustomers
      ? db
          .select({
            id: customers.id,
            clientCode: customers.clientCode,
            name: customers.name,
            defaultPhone: customers.defaultPhone,
            defaultLocation: customers.defaultLocation,
          })
          .from(customers)
          .where(
            or(
              multiContainsLike(customers.clientCode, digitVariants),
              containsLike(customers.name, query),
              multiContainsLike(customers.defaultPhone, digitVariants),
              containsLike(customers.defaultLocation, query),
            ),
          )
          .orderBy(asc(customers.name))
          .limit(GROUP_LIMIT)
          .all()
      : Promise.resolve([]),
    canViewCustomers
      ? db
          .select({
            id: subMerchants.id,
            customerId: subMerchants.customerId,
            customerCode: customers.clientCode,
            customerName: customers.name,
            name: subMerchants.name,
            phone: subMerchants.phone,
            location: subMerchants.location,
          })
          .from(subMerchants)
          .innerJoin(customers, eq(subMerchants.customerId, customers.id))
          .where(
            or(
              containsLike(subMerchants.name, query),
              multiContainsLike(subMerchants.phone, digitVariants),
              containsLike(subMerchants.location, query),
            ),
          )
          .orderBy(asc(subMerchants.name))
          .limit(GROUP_LIMIT)
          .all()
      : Promise.resolve([]),
    canViewCatalog
      ? db
          .select({
            id: products.id,
            code: products.code,
            name: products.name,
            itemType: products.itemType,
            packingCapacity: products.packingCapacity,
            isActive: products.isActive,
          })
          .from(products)
          .where(
            or(
              multiContainsLike(products.code, digitVariants),
              containsLike(products.name, query),
            ),
          )
          .orderBy(desc(products.isActive), asc(products.code))
          .limit(GROUP_LIMIT)
          .all()
      : Promise.resolve([]),
  ]);

  const orders: GlobalSearchOrderDTO[] = orderRows.map((row) => {
    const customRecipient = row.recipientName?.trim() || '';
    const recipientLabel =
      row.deliveryType === 'sub_merchant'
        ? customRecipient || row.subMerchantName?.trim() || '—'
        : customRecipient && customRecipient !== row.customerName.trim()
          ? customRecipient
          : row.customerName;
    const deliveryPhone =
      row.deliveryPhone.trim() ||
      (row.deliveryType === 'sub_merchant' ? row.subMerchantPhone?.trim() || '' : '');
    return {
      id: row.id,
      dailySheetId: row.dailySheetId,
      sheetNumber: row.sheetNumber,
      sheetDate: row.sheetDate,
      customerName: row.customerName,
      customerCode: row.customerCode,
      deliveryType: row.deliveryType,
      recipientLabel,
      deliveryPhone,
      deliveryLocation: row.deliveryLocation,
      warehouseRef: row.warehouseRef,
      fulfillmentStatus: row.fulfillmentStatus,
    };
  });

  const payload: GlobalSearchResponseDTO = {
    query,
    orders,
    customers: customerRows as GlobalSearchCustomerDTO[],
    subMerchants: subMerchantRows as GlobalSearchSubMerchantDTO[],
    products: productRows as GlobalSearchProductDTO[],
  };
  return c.json(payload);
});
