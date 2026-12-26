import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import {
  clientOrders,
  customers,
  dailySheets,
  orderItems,
  products,
  subMerchants,
  systemSettings,
  type ClientOrderRow,
  type DailySheetRow,
  type ProductRow,
} from '@/db/schema';
import type { AppDatabase } from '@/db';
import { orderModesForProduct } from '@/shared/labels';
import { CACHE_NAMESPACES, readVersionedCache } from '@/worker/cache';
import { chunkedInArrayQuery } from '@/worker/utils/dbChunk';
import { calculateOrderItemTotals, computeNextSheetNumber } from '@/shared/domain';
import type { ClientOrderDetailDTO, DailySheetDetailDTO, FulfillmentStatus, OrderItemDetailDTO, OrderMode } from '@/shared/types';

export interface ParsedOrderItem {
  productId: number;
  orderMode: OrderMode;
  cartonsQty: number;
  loosePiecesQty: number;
  weightKg: number;
  notes?: string | null;
}

async function computeStoredNextSheetNumber(db: AppDatabase): Promise<string> {
  const settings = await db
    .select({ startingOrderNumber: systemSettings.startingOrderNumber })
    .from(systemSettings)
    .where(eq(systemSettings.id, 1))
    .get();

  const maxRow = await db
    .select({
      maxNum: sql<number | null>`MAX(CAST(${dailySheets.sheetNumber} AS INTEGER))`,
    })
    .from(dailySheets)
    .where(sql`${dailySheets.sheetNumber} != '' AND ${dailySheets.sheetNumber} NOT GLOB '*[^0-9]*'`)
    .get();

  return computeNextSheetNumber(settings?.startingOrderNumber ?? 1000, maxRow?.maxNum ?? null);
}

export async function nextSheetNumber(db: AppDatabase): Promise<string> {
  return readVersionedCache(db, CACHE_NAMESPACES.nextSheet, 'current', () => computeStoredNextSheetNumber(db));
}

/** Bypasses the next-sheet cache so a collided auto-allocation can read the latest number. */
export async function readLiveNextSheetNumber(db: AppDatabase): Promise<string> {
  return computeStoredNextSheetNumber(db);
}

export function distinctUpdatedAt(previous?: string | null): string {
  const nowMs = Date.now();
  const candidate = new Date(nowMs).toISOString();
  if (!previous || candidate !== previous) return candidate;
  return new Date(nowMs + 1).toISOString();
}

export function syncSheetTotals(db: AppDatabase, sheetId: number) {
  return db
    .update(dailySheets)
    .set({
      totalCartons: sql`(SELECT COALESCE(SUM(${clientOrders.totalCartons}), 0) FROM ${clientOrders} WHERE ${clientOrders.dailySheetId} = ${sheetId} AND ${clientOrders.fulfillmentStatus} != 'cancelled')`,
      totalPieces: sql`(SELECT COALESCE(SUM(${clientOrders.totalPieces}), 0) FROM ${clientOrders} WHERE ${clientOrders.dailySheetId} = ${sheetId} AND ${clientOrders.fulfillmentStatus} != 'cancelled')`,
      totalWeightKg: sql`(SELECT COALESCE(SUM(${clientOrders.totalWeightKg}), 0) FROM ${clientOrders} WHERE ${clientOrders.dailySheetId} = ${sheetId} AND ${clientOrders.fulfillmentStatus} != 'cancelled')`,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(dailySheets.id, sheetId));
}

export async function buildOrderItemRows(
  db: AppDatabase,
  items: ParsedOrderItem[]
): Promise<{ ok: true; rows: Array<{
  productId: number;
  orderMode: OrderMode;
  cartonsQty: number;
  packingCapacitySnapshot: number;
  totalPieces: number;
  weightKg: number;
  notes: string | null;
}> } | { ok: false; error: string }> {
  const ids = [...new Set(items.map((item) => item.productId))];
  const productRows = await chunkedInArrayQuery(ids, 75, (chunk) =>
    db.select().from(products).where(inArray(products.id, chunk)).all(),
  );
  const byId = new Map<number, ProductRow>(productRows.map((row) => [row.id, row]));
  const rows = [];

  for (const item of items) {
    const product = byId.get(item.productId);
    if (!product) {
      return { ok: false, error: 'أحد الأصناف المحددة غير موجود في الكتالوج' };
    }
    if (!product.isActive) {
      return { ok: false, error: `الصنف ${product.name} موقوف ولا يمكن إضافته إلى الأوردر` };
    }
    if (!orderModesForProduct(product.itemType).includes(item.orderMode)) {
      return { ok: false, error: `نمط البيع غير مطابق لتعبئة الصنف ${product.name}` };
    }
    const totals = calculateOrderItemTotals({
      orderMode: item.orderMode,
      cartonsQty: item.cartonsQty,
      packingCapacitySnapshot: product.packingCapacity,
      directPiecesQty: item.loosePiecesQty,
      weightKg: item.weightKg,
    });
    if (totals.totalPieces < 1) {
      return { ok: false, error: `كمية ${product.name} يجب أن تكون أكبر من صفر` };
    }
    if (item.orderMode === 'kg' && totals.weightKg <= 0) {
      return { ok: false, error: `أدخل وزن ${product.name} بالكيلو` };
    }
    rows.push({
      productId: product.id,
      orderMode: item.orderMode,
      cartonsQty: totals.cartonsQty,
      packingCapacitySnapshot: product.packingCapacity,
      totalPieces: totals.totalPieces,
      weightKg: totals.weightKg,
      notes: item.notes?.trim() || null,
    });
  }

  return { ok: true, rows };
}

function itemTotals(rows: Array<{ cartonsQty: number; totalPieces: number; weightKg: number }>) {
  return {
    totalCartons: rows.reduce((sum, row) => sum + row.cartonsQty, 0),
    totalPieces: rows.reduce((sum, row) => sum + row.totalPieces, 0),
    totalWeightKg: rows.reduce((sum, row) => sum + row.weightKg, 0),
  };
}

type BuiltOrderItemRow = {
  productId: number;
  orderMode: OrderMode;
  cartonsQty: number;
  packingCapacitySnapshot: number;
  totalPieces: number;
  weightKg: number;
  notes: string | null;
};

/** One bound JSON parameter, so an 80-line order stays under D1's 100-parameter limit. */
function orderItemsJson(rows: BuiltOrderItemRow[]): string {
  return JSON.stringify(rows.map((row) => ({
    product_id: row.productId,
    order_mode: row.orderMode,
    cartons_qty: row.cartonsQty,
    packing_capacity_snapshot: row.packingCapacitySnapshot,
    total_pieces: row.totalPieces,
    weight_kg: row.weightKg,
    notes: row.notes,
  })));
}

const orderItemValueSql = `
  CAST(json_extract(j.value, '$.product_id') AS INTEGER),
  json_extract(j.value, '$.order_mode'),
  CAST(json_extract(j.value, '$.cartons_qty') AS REAL),
  CAST(json_extract(j.value, '$.packing_capacity_snapshot') AS REAL),
  CAST(json_extract(j.value, '$.total_pieces') AS REAL),
  CASE
    WHEN json_type(j.value, '$.weight_kg') IN ('null', NULL) THEN NULL
    ELSE CAST(json_extract(j.value, '$.weight_kg') AS REAL)
  END,
  json_extract(j.value, '$.notes')
`;

const insertOrderIfOpenSql = `
INSERT INTO client_orders (
  daily_sheet_id, customer_id, delivery_type, sub_merchant_id,
  recipient_name, delivery_phone, delivery_location, trucks_count,
  representative_name, warehouse_ref, notes,
  total_cartons, total_pieces, total_weight_kg, updated_at
)
SELECT
  ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
FROM daily_sheets
WHERE id = ? AND status = 'open'
RETURNING id
`;

/**
 * The parent id is materialized once. Repeating last_insert_rowid() inside a
 * multi-row VALUES list changes after the first item and fails the foreign key.
 * Gating by changes() > 0 and sheet status = 'open' ensures zero orphan items
 * if the sheet closed mid-flight.
 */
const insertNewOrderItemsSql = `
WITH parent AS MATERIALIZED (
  SELECT last_insert_rowid() AS id
  WHERE changes() > 0
    AND EXISTS (SELECT 1 FROM daily_sheets WHERE id = ? AND status = 'open')
)
INSERT INTO order_items (
  client_order_id, product_id, order_mode, cartons_qty,
  packing_capacity_snapshot, total_pieces, weight_kg, notes
)
SELECT
  parent.id,
  ${orderItemValueSql}
FROM parent
JOIN json_each(?) AS j
`;

const insertExistingOrderItemsIfUpdatedSql = `
INSERT INTO order_items (
  client_order_id, product_id, order_mode, cartons_qty,
  packing_capacity_snapshot, total_pieces, weight_kg, notes
)
SELECT
  ?,
  ${orderItemValueSql}
FROM json_each(?) AS j
WHERE EXISTS (SELECT 1 FROM client_orders WHERE id = ? AND updated_at = ?)
`;

const deleteOrderIfOpenSql = `
DELETE FROM client_orders
WHERE id = ?
  AND daily_sheet_id = ?
  AND fulfillment_status != 'cancelled'
  AND EXISTS (SELECT 1 FROM daily_sheets WHERE id = ? AND status = 'open')
RETURNING id
`;

const cleanupDeletedOrderItemsSql = `
DELETE FROM order_items
WHERE client_order_id = ?
  AND NOT EXISTS (SELECT 1 FROM client_orders WHERE id = ?)
`;

type BoundStatement = { sql: string; params: unknown[] };

function d1Client(db: AppDatabase): D1Database {
  return (db as AppDatabase & { $client: D1Database }).$client;
}

/** Drizzle's raw query has no prepared statement, so D1 batch cannot bind it. */
async function executeBatch(db: AppDatabase, statements: BoundStatement[]): Promise<D1Result[]> {
  const client = d1Client(db);
  return client.batch(statements.map((statement) => client.prepare(statement.sql).bind(...statement.params)));
}

export async function insertOrderAtomic(
  db: AppDatabase,
  input: {
    sheetId: number;
    customerId: number;
    deliveryType: 'client_warehouse' | 'sub_merchant';
    subMerchantId: number | null;
    recipientName: string | null;
    deliveryPhone: string;
    deliveryLocation: string;
    trucksCount: number;
    representativeName: string | null;
    warehouseRef: string | null;
    notes: string | null;
    items: ParsedOrderItem[];
  }
): Promise<{ ok: true; orderId: number } | { ok: false; status: 400 | 404; code?: string; error: string }> {
  const built = await buildOrderItemRows(db, input.items);
  if (!built.ok) return { ok: false, status: 400, error: built.error };
  const totals = itemTotals(built.rows);
  const now = new Date().toISOString();
  const [inserted] = await executeBatch(db, [
    {
      sql: insertOrderIfOpenSql,
      params: [
        input.sheetId,
        input.customerId,
        input.deliveryType,
        input.subMerchantId,
        input.recipientName,
        input.deliveryPhone,
        input.deliveryLocation,
        input.trucksCount,
        input.representativeName,
        input.warehouseRef,
        input.notes,
        totals.totalCartons,
        totals.totalPieces,
        totals.totalWeightKg,
        now,
        input.sheetId,
      ],
    },
    { sql: insertNewOrderItemsSql, params: [input.sheetId, orderItemsJson(built.rows)] },
    db
      .update(dailySheets)
      .set({
        totalCartons: sql`(SELECT COALESCE(SUM(${clientOrders.totalCartons}), 0) FROM ${clientOrders} WHERE ${clientOrders.dailySheetId} = ${input.sheetId} AND ${clientOrders.fulfillmentStatus} != 'cancelled')`,
        totalPieces: sql`(SELECT COALESCE(SUM(${clientOrders.totalPieces}), 0) FROM ${clientOrders} WHERE ${clientOrders.dailySheetId} = ${input.sheetId} AND ${clientOrders.fulfillmentStatus} != 'cancelled')`,
        totalWeightKg: sql`(SELECT COALESCE(SUM(${clientOrders.totalWeightKg}), 0) FROM ${clientOrders} WHERE ${clientOrders.dailySheetId} = ${input.sheetId} AND ${clientOrders.fulfillmentStatus} != 'cancelled')`,
        updatedAt: now,
      })
      .where(and(eq(dailySheets.id, input.sheetId), eq(dailySheets.status, 'open')))
      .toSQL(),
  ]);
  const orderId = Number((inserted.results[0] as { id?: number } | undefined)?.id);
  if (!Number.isInteger(orderId) || orderId <= 0) {
    const latestSheet = await db
      .select({ status: dailySheets.status })
      .from(dailySheets)
      .where(eq(dailySheets.id, input.sheetId))
      .get();
    if (!latestSheet) return { ok: false, status: 404, error: 'أوردر اليوم غير موجود' };
    if (latestSheet.status !== 'open') {
      return { ok: false, status: 400, code: 'SHEET_NOT_OPEN', error: 'لا يمكن إضافة طلبات إلا بعد إعادة فتح الأوردر' };
    }
    return { ok: false, status: 400, error: 'تعذر حفظ الطلب' };
  }
  return { ok: true, orderId };
}

export async function updateOrderAtomic(
  db: AppDatabase,
  orderId: number,
  sheetId: number,
  input: {
    customerId: number;
    deliveryType: 'client_warehouse' | 'sub_merchant';
    subMerchantId: number | null;
    recipientName: string | null;
    deliveryPhone: string;
    deliveryLocation: string;
    trucksCount: number;
    representativeName: string | null;
    warehouseRef: string | null;
    notes: string | null;
    items: ParsedOrderItem[];
    expectedUpdatedAt?: string;
    previousUpdatedAt?: string;
  }
): Promise<{ ok: true; updatedAt: string } | { ok: false; status: 400 | 404 | 409; code?: string; error: string }> {
  const built = await buildOrderItemRows(db, input.items);
  if (!built.ok) return { ok: false, status: 400, error: built.error };
  const totals = itemTotals(built.rows);
  const nextUpdatedAt = distinctUpdatedAt(input.expectedUpdatedAt ?? input.previousUpdatedAt);
  const updateConditions = [
    eq(clientOrders.id, orderId),
    eq(clientOrders.dailySheetId, sheetId),
    ne(clientOrders.fulfillmentStatus, 'cancelled'),
    sql`EXISTS (SELECT 1 FROM daily_sheets WHERE id = ${sheetId} AND status = 'open')`,
  ];
  if (input.expectedUpdatedAt) {
    updateConditions.push(eq(clientOrders.updatedAt, input.expectedUpdatedAt));
  }
  const orderUpdatedGuard = sql`EXISTS (SELECT 1 FROM client_orders WHERE id = ${orderId} AND updated_at = ${nextUpdatedAt})`;

  const [updated] = await executeBatch(db, [
    db
      .update(clientOrders)
      .set({
        customerId: input.customerId,
        deliveryType: input.deliveryType,
        subMerchantId: input.subMerchantId,
        recipientName: input.recipientName,
        deliveryPhone: input.deliveryPhone,
        deliveryLocation: input.deliveryLocation,
        trucksCount: input.trucksCount,
        representativeName: input.representativeName,
        warehouseRef: input.warehouseRef,
        notes: input.notes,
        ...totals,
        updatedAt: nextUpdatedAt,
      })
      .where(and(...updateConditions))
      .returning({ id: clientOrders.id })
      .toSQL(),
    db
      .delete(orderItems)
      .where(and(eq(orderItems.clientOrderId, orderId), orderUpdatedGuard))
      .toSQL(),
    {
      sql: insertExistingOrderItemsIfUpdatedSql,
      params: [orderId, orderItemsJson(built.rows), orderId, nextUpdatedAt],
    },
    db
      .update(dailySheets)
      .set({
        totalCartons: sql`(SELECT COALESCE(SUM(${clientOrders.totalCartons}), 0) FROM ${clientOrders} WHERE ${clientOrders.dailySheetId} = ${sheetId} AND ${clientOrders.fulfillmentStatus} != 'cancelled')`,
        totalPieces: sql`(SELECT COALESCE(SUM(${clientOrders.totalPieces}), 0) FROM ${clientOrders} WHERE ${clientOrders.dailySheetId} = ${sheetId} AND ${clientOrders.fulfillmentStatus} != 'cancelled')`,
        totalWeightKg: sql`(SELECT COALESCE(SUM(${clientOrders.totalWeightKg}), 0) FROM ${clientOrders} WHERE ${clientOrders.dailySheetId} = ${sheetId} AND ${clientOrders.fulfillmentStatus} != 'cancelled')`,
        updatedAt: nextUpdatedAt,
      })
      .where(and(eq(dailySheets.id, sheetId), orderUpdatedGuard))
      .toSQL(),
  ]);
  const updatedId = Number((updated.results[0] as { id?: number } | undefined)?.id);
  if (updatedId !== orderId) {
    const [latestOrder, latestSheet] = await Promise.all([
      db
        .select({
          id: clientOrders.id,
          fulfillmentStatus: clientOrders.fulfillmentStatus,
          updatedAt: clientOrders.updatedAt,
        })
        .from(clientOrders)
        .where(eq(clientOrders.id, orderId))
        .get(),
      db
        .select({ status: dailySheets.status })
        .from(dailySheets)
        .where(eq(dailySheets.id, sheetId))
        .get(),
    ]);
    if (!latestOrder) return { ok: false, status: 404, error: 'طلب العميل غير موجود' };
    if (!latestSheet || latestSheet.status !== 'open') {
      return { ok: false, status: 400, code: 'SHEET_NOT_OPEN', error: 'لا يمكن تعديل طلبات إلا بعد إعادة فتح الأوردر' };
    }
    if (latestOrder.fulfillmentStatus === 'cancelled') {
      return { ok: false, status: 400, error: 'لا يمكن تعديل أو استبدال أصناف طلب ملغى؛ يرجى استرجاعه أولاً' };
    }
    if (input.expectedUpdatedAt && latestOrder.updatedAt !== input.expectedUpdatedAt) {
      return {
        ok: false,
        status: 409,
        code: 'CONFLICT',
        error: 'تم تعديل هذا الطلب من مستخدم آخر؛ يرجى تحديث البيانات والمحاولة مرة أخرى',
      };
    }
    return { ok: false, status: 400, error: 'تعذر تحديث الطلب في مكانه' };
  }
  return { ok: true, updatedAt: nextUpdatedAt };
}

function mapOrderDetail(
  order: ClientOrderRow,
  customerCode: string,
  customerName: string,
  subMerchantName: string | null,
  subMerchantPhone: string | null,
  items: OrderItemDetailDTO[],
): ClientOrderDetailDTO {
  return {
    id: order.id,
    dailySheetId: order.dailySheetId,
    customerId: order.customerId,
    customerCode,
    customerName,
    deliveryType: order.deliveryType,
    subMerchantId: order.subMerchantId,
    subMerchantName,
    subMerchantPhone,
    recipientName: order.recipientName,
    deliveryPhone: order.deliveryPhone,
    deliveryLocation: order.deliveryLocation,
    trucksCount: order.trucksCount,
    representativeName: order.representativeName,
    warehouseRef: order.warehouseRef,
    notes: order.notes,
    totalCartons: order.totalCartons,
    totalPieces: order.totalPieces,
    totalWeightKg: order.totalWeightKg,
    fulfillmentStatus: order.fulfillmentStatus,
    dispatchedAt: order.dispatchedAt,
    cancelledAt: order.cancelledAt,
    cancelReason: order.cancelReason,
    updatedAt: order.updatedAt,
    items,
  };
}

export async function loadSheetDetail(db: AppDatabase, sheet: DailySheetRow): Promise<DailySheetDetailDTO> {
  const [orders, items] = await Promise.all([
    db
      .select()
      .from(clientOrders)
      .where(eq(clientOrders.dailySheetId, sheet.id))
      .orderBy(asc(clientOrders.id))
      .all(),
    db
      .select({
        item: orderItems,
        productCode: products.code,
        productName: products.name,
      })
      .from(orderItems)
      .innerJoin(clientOrders, eq(orderItems.clientOrderId, clientOrders.id))
      .innerJoin(products, eq(orderItems.productId, products.id))
      .where(eq(clientOrders.dailySheetId, sheet.id))
      .orderBy(asc(orderItems.id))
      .all(),
  ]);

  const customerIds = [...new Set(orders.map((order) => order.customerId))];
  const merchantIds = [...new Set(orders.map((order) => order.subMerchantId).filter((id): id is number => id !== null))];
  const customerRows = await chunkedInArrayQuery(customerIds, 75, (chunk) =>
    db.select().from(customers).where(inArray(customers.id, chunk)).all(),
  );
  const merchantRows = await chunkedInArrayQuery(merchantIds, 75, (chunk) =>
    db.select().from(subMerchants).where(inArray(subMerchants.id, chunk)).all(),
  );

  const customerNames = new Map(customerRows.map((row) => [row.id, row.name]));
  const customerCodes = new Map(customerRows.map((row) => [row.id, row.clientCode]));
  const merchantNames = new Map(merchantRows.map((row) => [row.id, row.name]));
  const merchantPhones = new Map(merchantRows.map((row) => [row.id, row.phone]));
  const itemsByOrder = new Map<number, OrderItemDetailDTO[]>();
  for (const row of items) {
    const detail: OrderItemDetailDTO = {
      id: row.item.id,
      productId: row.item.productId,
      productCode: row.productCode,
      productName: row.productName,
      orderMode: row.item.orderMode,
      cartonsQty: row.item.cartonsQty,
      packingCapacitySnapshot: row.item.packingCapacitySnapshot,
      totalPieces: row.item.totalPieces,
      weightKg: row.item.weightKg,
      notes: row.item.notes,
    };
    const list = itemsByOrder.get(row.item.clientOrderId) ?? [];
    list.push(detail);
    itemsByOrder.set(row.item.clientOrderId, list);
  }

  return {
    id: sheet.id,
    sheetNumber: sheet.sheetNumber,
    sheetDate: sheet.sheetDate,
    status: sheet.status,
    totalCartons: sheet.totalCartons,
    totalPieces: sheet.totalPieces,
    totalWeightKg: sheet.totalWeightKg,
    notes: sheet.notes,
    createdBy: sheet.createdBy,
    orderCount: orders.filter((order) => order.fulfillmentStatus !== 'cancelled').length,
    createdAt: sheet.createdAt,
    updatedAt: sheet.updatedAt,
    orders: orders.map((order) =>
      mapOrderDetail(
        order,
        customerCodes.get(order.customerId) ?? '',
        customerNames.get(order.customerId) ?? 'عميل محذوف',
        order.subMerchantId ? (merchantNames.get(order.subMerchantId) ?? null) : null,
        order.subMerchantId ? (merchantPhones.get(order.subMerchantId) ?? null) : null,
        [...(itemsByOrder.get(order.id) ?? [])].sort((a, b) => a.id - b.id),
      ),
    ),
  };
}

function fulfillmentPatch(
  current: { fulfillmentStatus: FulfillmentStatus; dispatchedAt: string | null },
  next: FulfillmentStatus,
  cancelReason: string | undefined,
  now: string,
): {
  fulfillmentStatus: FulfillmentStatus;
  dispatchedAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  updatedAt: string;
} {
  if (next === 'dispatched') {
    return { fulfillmentStatus: next, dispatchedAt: now, cancelledAt: null, cancelReason: null, updatedAt: now };
  }
  if (next === 'cancelled') {
    return {
      fulfillmentStatus: next,
      dispatchedAt: current.dispatchedAt,
      cancelledAt: now,
      cancelReason: cancelReason?.trim() || null,
      updatedAt: now,
    };
  }
  return { fulfillmentStatus: 'pending', dispatchedAt: null, cancelledAt: null, cancelReason: null, updatedAt: now };
}

function allowsFulfillmentChange(sheetStatus: string, current: FulfillmentStatus, next: FulfillmentStatus): string | null {
  if (sheetStatus === 'archived') return 'لا يمكن تغيير حالة طلب داخل أوردر مؤرشف';
  if (current === next) return null;
  if (sheetStatus === 'closed') {
    const toggle = (current === 'pending' && next === 'dispatched') || (current === 'dispatched' && next === 'pending');
    return toggle ? null : 'افتح الأوردر أولاً لإلغاء أو استرجاع الطلب';
  }
  const open =
    (current === 'pending' && (next === 'dispatched' || next === 'cancelled')) ||
    (current === 'dispatched' && (next === 'pending' || next === 'cancelled')) ||
    (current === 'cancelled' && next === 'pending');
  return open ? null : 'انتقال الحالة غير مسموح';
}

export async function updateOrderFulfillment(
  db: AppDatabase,
  orderId: number,
  input: { status: FulfillmentStatus; cancelReason?: string },
): Promise<{ ok: true; sheetId: number } | { ok: false; status: 400 | 404; error: string }> {
  const order = await db.select().from(clientOrders).where(eq(clientOrders.id, orderId)).get();
  if (!order) return { ok: false, status: 404, error: 'الطلب غير موجود' };
  const sheet = await db.select().from(dailySheets).where(eq(dailySheets.id, order.dailySheetId)).get();
  if (!sheet) return { ok: false, status: 404, error: 'الأوردر غير موجود' };
  const rejected = allowsFulfillmentChange(sheet.status, order.fulfillmentStatus, input.status);
  if (rejected) return { ok: false, status: 400, error: rejected };

  const now = new Date().toISOString();
  const patch = fulfillmentPatch(order, input.status, input.cancelReason, now);
  const update = db.update(clientOrders).set(patch).where(eq(clientOrders.id, orderId));
  const crossesCancelled = (order.fulfillmentStatus === 'cancelled') !== (input.status === 'cancelled');
  if (crossesCancelled) {
    await executeBatch(db, [update.toSQL(), syncSheetTotals(db, order.dailySheetId).toSQL()]);
  } else {
    await update;
  }
  return { ok: true, sheetId: order.dailySheetId };
}

export async function deleteOrderAtomic(
  db: AppDatabase,
  orderId: number,
  sheetId: number,
): Promise<{ ok: true } | { ok: false; status: 400 | 404; code?: string; error: string }> {
  const now = new Date().toISOString();
  const [deleted] = await executeBatch(db, [
    { sql: deleteOrderIfOpenSql, params: [orderId, sheetId, sheetId] },
    { sql: cleanupDeletedOrderItemsSql, params: [orderId, orderId] },
    db
      .update(dailySheets)
      .set({
        totalCartons: sql`(SELECT COALESCE(SUM(${clientOrders.totalCartons}), 0) FROM ${clientOrders} WHERE ${clientOrders.dailySheetId} = ${sheetId} AND ${clientOrders.fulfillmentStatus} != 'cancelled')`,
        totalPieces: sql`(SELECT COALESCE(SUM(${clientOrders.totalPieces}), 0) FROM ${clientOrders} WHERE ${clientOrders.dailySheetId} = ${sheetId} AND ${clientOrders.fulfillmentStatus} != 'cancelled')`,
        totalWeightKg: sql`(SELECT COALESCE(SUM(${clientOrders.totalWeightKg}), 0) FROM ${clientOrders} WHERE ${clientOrders.dailySheetId} = ${sheetId} AND ${clientOrders.fulfillmentStatus} != 'cancelled')`,
        updatedAt: now,
      })
      .where(
        and(
          eq(dailySheets.id, sheetId),
          eq(dailySheets.status, 'open'),
          sql`NOT EXISTS (SELECT 1 FROM client_orders WHERE id = ${orderId})`,
        ),
      )
      .toSQL(),
  ]);
  const deletedId = Number((deleted.results[0] as { id?: number } | undefined)?.id);
  if (deletedId !== orderId) {
    const [latestOrder, latestSheet] = await Promise.all([
      db
        .select({ id: clientOrders.id, fulfillmentStatus: clientOrders.fulfillmentStatus })
        .from(clientOrders)
        .where(eq(clientOrders.id, orderId))
        .get(),
      db
        .select({ status: dailySheets.status })
        .from(dailySheets)
        .where(eq(dailySheets.id, sheetId))
        .get(),
    ]);
    if (!latestOrder) return { ok: false, status: 404, error: 'طلب العميل غير موجود' };
    if (!latestSheet || latestSheet.status !== 'open') {
      return { ok: false, status: 400, code: 'SHEET_NOT_OPEN', error: 'لا يمكن حذف الطلب إلا بعد إعادة فتح الأوردر' };
    }
    if (latestOrder.fulfillmentStatus === 'cancelled') {
      return { ok: false, status: 400, error: 'لا يمكن تعديل أو استبدال أصناف طلب ملغى؛ يرجى استرجاعه أولاً' };
    }
    return { ok: false, status: 400, error: 'تعذر حذف الطلب' };
  }
  return { ok: true };
}
