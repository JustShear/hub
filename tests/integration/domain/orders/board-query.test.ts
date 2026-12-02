import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  AssignmentRole,
  DueDateSource,
  DueDateType,
  IntegrationFailureStatus,
  IntegrationType,
  OrderStatus,
  Priority,
  Severity,
} from "@prisma/client";
import { db } from "~/lib/db.server";
import { loadBoardColumns } from "~/domain/orders/board-query.server";
import { EMPTY_BOARD_FILTERS } from "~/domain/orders/board-filters";
import { BOARD_COLUMNS } from "~/domain/orders/board-columns";

// Every order this file creates is numbered "#board-test-<uuid>". Searching for that
// prefix makes each test look only at its own orders. Without it, orders that OTHER
// test files create at the same moment (all in the same shared database, mostly in
// the New column) can fill the board's 40-cards-per-column cap and push a test's own
// card out of view - failing it for a reason that has nothing to do with what it
// checks. A test that supplies its own search term keeps it.
function loadBoard(params: Parameters<typeof loadBoardColumns>[0]) {
  return loadBoardColumns({
    ...params,
    filters: { ...params.filters, search: params.filters.search || "#board-test-" },
  });
}

describe("loadBoardColumns (integration)", () => {
  const createdOrderIds: string[] = [];
  const createdStaffUserIds: string[] = [];

  // After EACH test, not once at the end: the board shows at most 40 cards per
  // column, so orders left over from earlier tests would push a later test's
  // card out of view and make it fail for reasons unrelated to what it checks.
  // Also deletes everything hanging off an order's lines and proof groups -
  // missing those deletes used to make this cleanup throw halfway, leaking
  // orders into the shared database for every later run.
  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      const lineIds = (
        await db.shopifyOrderLine.findMany({
          where: { orderId: { in: createdOrderIds } },
          select: { id: true },
        })
      ).map((l) => l.id);
      const groupIds = (
        await db.proofGroup.findMany({
          where: { orderId: { in: createdOrderIds } },
          select: { id: true },
        })
      ).map((g) => g.id);
      const versionIds = (
        await db.proofVersion.findMany({
          where: { proofGroupId: { in: groupIds } },
          select: { id: true },
        })
      ).map((v) => v.id);

      await db.orderAssignment.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await db.orderDueDate.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await db.integrationFailure.deleteMany({
        where: { relatedOrderId: { in: createdOrderIds } },
      });
      await db.proofAsset.deleteMany({ where: { proofVersionId: { in: versionIds } } });
      await db.proofVersion.deleteMany({ where: { id: { in: versionIds } } });
      await db.proofGroupOrderLine.deleteMany({ where: { proofGroupId: { in: groupIds } } });
      await db.proofRequirement.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await db.proofGroup.deleteMany({ where: { id: { in: groupIds } } });
      await db.artworkOrderLineLink.deleteMany({ where: { orderLineId: { in: lineIds } } });
      await db.shopifyLineProperty.deleteMany({ where: { orderLineId: { in: lineIds } } });
      await db.shopifyOrderLine.deleteMany({ where: { id: { in: lineIds } } });
      await db.activityEvent.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await db.shopifyOrder.deleteMany({ where: { id: { in: createdOrderIds } } });
      createdOrderIds.length = 0;
    }
    if (createdStaffUserIds.length > 0) {
      await db.staffUser.deleteMany({ where: { id: { in: createdStaffUserIds } } });
      createdStaffUserIds.length = 0;
    }
  });

  async function createStaffUser(name: string) {
    const shop = await db.shop.findFirstOrThrow();
    const staffUser = await db.staffUser.create({
      data: {
        shopId: shop.id,
        email: `test-${randomUUID()}@example.com`,
        name,
        passwordHash: "irrelevant",
      },
    });
    createdStaffUserIds.push(staffUser.id);
    return staffUser;
  }

  it("places a real order in the correct column, and reports honest thumbnails/tags/priority/time-in-state", async () => {
    const shop = await db.shop.findFirstOrThrow();
    const changedAt = new Date(Date.now() - 5 * 86_400_000);

    const order = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: ["embroidery", "rush"],
        rawPayload: {},
        workflowStatus: OrderStatus.PROOFING_IN_PROGRESS,
        workflowStatusChangedAt: changedAt,
        priority: Priority.HIGH,
      },
    });
    createdOrderIds.push(order.id);

    await db.shopifyOrderLine.create({
      data: {
        orderId: order.id,
        shopifyLineGid: `gid://shopify/LineItem/${randomUUID()}`,
        productTitle: "Test Product With Image",
        quantity: 2,
        imageUrl: "https://cdn.shopify.com/s/files/1/example.png",
      },
    });
    await db.shopifyOrderLine.create({
      data: {
        orderId: order.id,
        shopifyLineGid: `gid://shopify/LineItem/${randomUUID()}`,
        productTitle: "Test Product Without Image",
        quantity: 1,
        imageUrl: null,
      },
    });

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const column = result.columns.find((c) => c.key === "proof_being_prepared");
    expect(column).toBeDefined();
    const card = column?.cards.find((c) => c.id === order.id);
    expect(card).toBeDefined();

    expect(card?.tags).toEqual(["embroidery", "rush"]);
    expect(card?.priority).toBe(Priority.HIGH);
    expect(card?.lineCount).toBe(2);
    expect(card?.lines.some((l) => l.imageUrl === null)).toBe(true);
    expect(card?.lines.some((l) => l.imageUrl !== null)).toBe(true);
    expect(card?.daysInState).toBeGreaterThanOrEqual(4);
  });

  it("reports assignment, due-date state, and integration warnings honestly", async () => {
    const shop = await db.shop.findFirstOrThrow();
    const staffUser = await createStaffUser("Assignment Test Staff");

    const order = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
      },
    });
    createdOrderIds.push(order.id);

    await db.orderAssignment.create({
      data: { orderId: order.id, staffUserId: staffUser.id, role: AssignmentRole.ARTWORK },
    });
    await db.orderDueDate.create({
      data: {
        orderId: order.id,
        type: DueDateType.DISPATCH,
        dueDate: new Date(Date.now() - 86_400_000),
        source: DueDateSource.MANUAL_OVERRIDE,
      },
    });
    const failure = await db.integrationFailure.create({
      data: {
        shopId: shop.id,
        integration: IntegrationType.SHOPIFY_TAG_UPDATE,
        action: "test-action",
        relatedOrderId: order.id,
        summary: "Test failure",
        severity: Severity.HIGH,
        status: IntegrationFailureStatus.NEW,
      },
    });

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const card = result.columns.flatMap((c) => c.cards).find((c) => c.id === order.id);
    expect(card).toBeDefined();
    expect(card?.assignment).toMatchObject({
      staffUserId: staffUser.id,
      staffUserName: "Assignment Test Staff",
    });
    expect(card?.nearestDueDate?.state).toBe("overdue");
    expect(card?.hasIntegrationIssue).toBe(true);
    expect(card?.integrationIssues.map((i) => i.id)).toContain(failure.id);
  });

  it("never places an on-hold, cancelled, or archived order on the main board", async () => {
    const shop = await db.shop.findFirstOrThrow();
    const order = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.CANCELLED,
      },
    });
    createdOrderIds.push(order.id);

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const found = result.columns.flatMap((c) => c.cards).find((c) => c.id === order.id);
    expect(found).toBeUndefined();
  });

  it("filters by priority", async () => {
    const shop = await db.shop.findFirstOrThrow();
    const urgentOrder = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
        priority: Priority.URGENT,
      },
    });
    createdOrderIds.push(urgentOrder.id);
    const normalOrder = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
        priority: Priority.NORMAL,
      },
    });
    createdOrderIds.push(normalOrder.id);

    const result = await loadBoard({
      shopId: shop.id,
      filters: { ...EMPTY_BOARD_FILTERS, priority: ["URGENT"] },
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const ids = result.columns.flatMap((c) => c.cards).map((c) => c.id);
    expect(ids).toContain(urgentOrder.id);
    expect(ids).not.toContain(normalOrder.id);
  });

  it("matches search across order number, customer, product title, and SKU", async () => {
    const shop = await db.shop.findFirstOrThrow();
    const uniqueMarker = randomUUID().slice(0, 8);
    const order = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
        customerName: `Search Marker ${uniqueMarker}`,
      },
    });
    createdOrderIds.push(order.id);

    const result = await loadBoard({
      shopId: shop.id,
      filters: { ...EMPTY_BOARD_FILTERS, search: uniqueMarker },
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const ids = result.columns.flatMap((c) => c.cards).map((c) => c.id);
    expect(ids).toContain(order.id);
  });

  it('places an order tagged "Exported for Print" in the Exported for Print column, not New', async () => {
    const shop = await db.shop.findFirstOrThrow();
    const order = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: ["Exported for Print"],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
      },
    });
    createdOrderIds.push(order.id);

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const column = result.columns.find((c) => c.key === "exported_for_print");
    expect(column?.cards.some((c) => c.id === order.id)).toBe(true);
    const newColumn = result.columns.find((c) => c.key === "new");
    expect(newColumn?.cards.some((c) => c.id === order.id)).toBe(false);
  });

  it("reports the active freight shipment's full shape and isCancelled on a Pack-column card", async () => {
    const shop = await db.shop.findFirstOrThrow();
    const staffUser = await createStaffUser("Freight Test Staff");
    const order = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.READY_TO_PACK,
      },
    });
    createdOrderIds.push(order.id);
    const shipment = await db.freightShipment.create({
      data: {
        shopId: shop.id,
        orderId: order.id,
        status: "CREATED",
        idempotencyKey: randomUUID(),
        carrierCode: "AusPost",
        carrierServiceCode: "3D85",
        weightKg: 1.5,
        trackingNumber: "TRACK123",
        createdByStaffId: staffUser.id,
      },
    });

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const column = result.columns.find((c) => c.key === "pack");
    const card = column?.cards.find((c) => c.id === order.id);
    expect(card).toBeDefined();
    expect(card?.isCancelled).toBe(false);
    expect(card?.freightShipment).toMatchObject({
      id: shipment.id,
      status: "CREATED",
      trackingNumber: "TRACK123",
      weightKg: 1.5,
      carrierCode: "AusPost",
      carrierServiceCode: "3D85",
    });

    await db.freightShipment.delete({ where: { id: shipment.id } });
  });

  it("reports hasCustomerUpload only for an order with a linked CustomerArtworkAsset, not a plain order", async () => {
    const shop = await db.shop.findFirstOrThrow();

    const uploadOrder = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
      },
    });
    createdOrderIds.push(uploadOrder.id);
    const line = await db.shopifyOrderLine.create({
      data: {
        orderId: uploadOrder.id,
        shopifyLineGid: `gid://shopify/LineItem/${randomUUID()}`,
        productTitle: "Personalised Jumper",
        quantity: 1,
      },
    });
    const asset = await db.customerArtworkAsset.create({
      data: {
        shopId: shop.id,
        sourceUrl: `https://cdn.shopify.com/s/files/1/upload-${randomUUID()}.png`,
        sourceType: "EXTERNAL_REFERENCE",
      },
    });
    const link = await db.artworkOrderLineLink.create({
      data: { assetId: asset.id, orderLineId: line.id },
    });

    const plainOrder = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
      },
    });
    createdOrderIds.push(plainOrder.id);

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const cards = result.columns.flatMap((c) => c.cards);
    expect(cards.find((c) => c.id === uploadOrder.id)?.hasCustomerUpload).toBe(true);
    expect(cards.find((c) => c.id === plainOrder.id)?.hasCustomerUpload).toBe(false);

    await db.artworkOrderLineLink.delete({ where: { id: link.id } });
    await db.customerArtworkAsset.delete({ where: { id: asset.id } });
  });

  it("reports hasDecorationLineMarker for an order whose line carries a decoration marker property, not a plain order", async () => {
    const shop = await db.shop.findFirstOrThrow();

    const markedOrder = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
      },
    });
    createdOrderIds.push(markedOrder.id);
    const markedLine = await db.shopifyOrderLine.create({
      data: {
        orderId: markedOrder.id,
        shopifyLineGid: `gid://shopify/LineItem/${randomUUID()}`,
        productTitle: "Personalised Polo",
        quantity: 1,
      },
    });
    const property = await db.shopifyLineProperty.create({
      data: { orderLineId: markedLine.id, name: "Printing note", value: "Printing" },
    });

    const plainOrder = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
      },
    });
    createdOrderIds.push(plainOrder.id);

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const cards = result.columns.flatMap((c) => c.cards);
    expect(cards.find((c) => c.id === markedOrder.id)?.hasDecorationLineMarker).toBe(true);
    expect(cards.find((c) => c.id === plainOrder.id)?.hasDecorationLineMarker).toBe(false);

    await db.shopifyLineProperty.delete({ where: { id: property.id } });
  });

  it('does NOT report hasDecorationLineMarker for a "_bssIntegrate" property alone — the shop found it tinting orders pink with no actual printing involved', async () => {
    const shop = await db.shop.findFirstOrThrow();

    const order = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
      },
    });
    createdOrderIds.push(order.id);
    const line = await db.shopifyOrderLine.create({
      data: {
        orderId: order.id,
        shopifyLineGid: `gid://shopify/LineItem/${randomUUID()}`,
        productTitle: "Personalised Polo",
        quantity: 1,
      },
    });
    const property = await db.shopifyLineProperty.create({
      data: { orderLineId: line.id, name: "_bssIntegrate", value: "true" },
    });

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const card = result.columns.flatMap((c) => c.cards).find((c) => c.id === order.id);
    expect(card?.hasDecorationLineMarker).toBe(false);

    await db.shopifyLineProperty.delete({ where: { id: property.id } });
  });

  it('reports hasDecorationLineMarker for a line property named/valued "Add-Ons" — that\'s order information, not a product name', async () => {
    const shop = await db.shop.findFirstOrThrow();

    const order = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
      },
    });
    createdOrderIds.push(order.id);
    const line = await db.shopifyOrderLine.create({
      data: {
        orderId: order.id,
        shopifyLineGid: `gid://shopify/LineItem/${randomUUID()}`,
        productTitle: "Personalised Polo",
        quantity: 1,
      },
    });
    const property = await db.shopifyLineProperty.create({
      data: { orderLineId: line.id, name: "Add-Ons", value: "Gift wrap" },
    });

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const card = result.columns.flatMap((c) => c.cards).find((c) => c.id === order.id);
    expect(card?.hasDecorationLineMarker).toBe(true);

    await db.shopifyLineProperty.delete({ where: { id: property.id } });
  });

  it('reports hasDecorationLineMarker for a line whose product title contains "printing", with no line property at all', async () => {
    const shop = await db.shop.findFirstOrThrow();

    const printingOrder = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
      },
    });
    createdOrderIds.push(printingOrder.id);
    await db.shopifyOrderLine.create({
      data: {
        orderId: printingOrder.id,
        shopifyLineGid: `gid://shopify/LineItem/${randomUUID()}`,
        productTitle: "Custom Printing Service",
        quantity: 1,
      },
    });

    const plainOrder = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
      },
    });
    createdOrderIds.push(plainOrder.id);
    await db.shopifyOrderLine.create({
      data: {
        orderId: plainOrder.id,
        shopifyLineGid: `gid://shopify/LineItem/${randomUUID()}`,
        productTitle: "Personalised Polo",
        quantity: 1,
      },
    });

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const cards = result.columns.flatMap((c) => c.cards);
    expect(cards.find((c) => c.id === printingOrder.id)?.hasDecorationLineMarker).toBe(true);
    expect(cards.find((c) => c.id === plainOrder.id)?.hasDecorationLineMarker).toBe(false);
  });

  it("reports hasEmbroideryLineMarker (not hasDecorationLineMarker) for an order whose line carries an Embroidery property", async () => {
    const shop = await db.shop.findFirstOrThrow();

    const embroideredOrder = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
      },
    });
    createdOrderIds.push(embroideredOrder.id);
    const embroideredLine = await db.shopifyOrderLine.create({
      data: {
        orderId: embroideredOrder.id,
        shopifyLineGid: `gid://shopify/LineItem/${randomUUID()}`,
        productTitle: "Personalised Cap",
        quantity: 1,
      },
    });
    const property = await db.shopifyLineProperty.create({
      data: { orderLineId: embroideredLine.id, name: "Embroidery text", value: "JS" },
    });

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const card = result.columns.flatMap((c) => c.cards).find((c) => c.id === embroideredOrder.id);
    expect(card?.hasEmbroideryLineMarker).toBe(true);
    expect(card?.hasDecorationLineMarker).toBe(false);

    await db.shopifyLineProperty.delete({ where: { id: property.id } });
  });

  it('does NOT report hasGreenLineMarker for a bare "tail" property alone — the shop found it tinting unrelated orders green (e.g. "Retail"/"Details"/"Tailored")', async () => {
    const shop = await db.shop.findFirstOrThrow();

    const order = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
      },
    });
    createdOrderIds.push(order.id);
    const line = await db.shopifyOrderLine.create({
      data: {
        orderId: order.id,
        shopifyLineGid: `gid://shopify/LineItem/${randomUUID()}`,
        productTitle: "Personalised Blanket",
        quantity: 1,
      },
    });
    const property = await db.shopifyLineProperty.create({
      data: { orderLineId: line.id, name: "Tail Name", value: "Rex" },
    });

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const card = result.columns.flatMap((c) => c.cards).find((c) => c.id === order.id);
    expect(card?.hasGreenLineMarker).toBe(false);

    await db.shopifyLineProperty.delete({ where: { id: property.id } });
  });

  it('reports hasGreenLineMarker for a variant title containing "Lower Back", with no line property at all', async () => {
    const shop = await db.shop.findFirstOrThrow();

    const order = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
      },
    });
    createdOrderIds.push(order.id);
    await db.shopifyOrderLine.create({
      data: {
        orderId: order.id,
        shopifyLineGid: `gid://shopify/LineItem/${randomUUID()}`,
        productTitle: "Embroidered Tee",
        variantTitle: "Lower Back Placement",
        quantity: 1,
      },
    });

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const card = result.columns.flatMap((c) => c.cards).find((c) => c.id === order.id);
    expect(card?.hasGreenLineMarker).toBe(true);
  });

  it('reports hasGreenLineMarker for a line property named "Custom Name"', async () => {
    const shop = await db.shop.findFirstOrThrow();

    const order = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
      },
    });
    createdOrderIds.push(order.id);
    const line = await db.shopifyOrderLine.create({
      data: {
        orderId: order.id,
        shopifyLineGid: `gid://shopify/LineItem/${randomUUID()}`,
        productTitle: "Personalised Jumper",
        quantity: 1,
      },
    });
    const property = await db.shopifyLineProperty.create({
      data: { orderLineId: line.id, name: "Custom Name", value: "Bella" },
    });

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const card = result.columns.flatMap((c) => c.cards).find((c) => c.id === order.id);
    expect(card?.hasGreenLineMarker).toBe(true);

    await db.shopifyLineProperty.delete({ where: { id: property.id } });
  });

  it('tints green an order whose line carries the optional "Add your name to the tail" field, but not unrelated "tail" words', async () => {
    const shop = await db.shop.findFirstOrThrow();

    async function orderWith(productTitle: string, properties: { name: string; value: string }[]) {
      const order = await db.shopifyOrder.create({
        data: {
          shopId: shop.id,
          shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
          orderNumber: `#board-test-${randomUUID()}`,
          shopifyCreatedAt: new Date(),
          tags: [],
          rawPayload: {},
          workflowStatus: OrderStatus.NEW,
        },
      });
      createdOrderIds.push(order.id);
      const line = await db.shopifyOrderLine.create({
        data: {
          orderId: order.id,
          shopifyLineGid: `gid://shopify/LineItem/${randomUUID()}`,
          productTitle,
          quantity: 1,
        },
      });
      await db.shopifyLineProperty.createMany({
        data: properties.map((p) => ({ orderLineId: line.id, ...p })),
      });
      return order;
    }

    // Exactly what the options app writes when the customer types a name: the
    // field as its own property AND inside the hidden summary. (The Customize
    // option set also earns pink, which outranks green on the tile - this test
    // is about the green marker flag itself.)
    const withName = await orderWith("Merry Christmas Singlet", [
      { name: "Add your name to the tail (optional)", value: "Sarah" },
      {
        name: "_options_summary",
        value: "Option set~:~Customize~|~Add your name to the tail (optional)~:~Sarah",
      },
    ]);
    // Field left blank: the options app writes no such property, only the set name.
    const withoutName = await orderWith("Merry Christmas Singlet", [
      { name: "_options_summary", value: "Option set~:~Customize" },
    ]);
    // "tail" inside other words must stay un-green.
    const retail = await orderWith("Retail Details Hoodie", [{ name: "Note", value: "Retail Details" }]);

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });
    const cards = new Map(result.columns.flatMap((c) => c.cards).map((c) => [c.id, c]));
    expect(cards.get(withName.id)?.hasGreenLineMarker).toBe(true);
    expect(cards.get(withoutName.id)?.hasGreenLineMarker).toBe(false);
    expect(cards.get(retail.id)?.hasGreenLineMarker).toBe(false);
  });

  it("reports hasCustomerNote only for an order with a non-blank Shopify checkout note", async () => {
    const shop = await db.shop.findFirstOrThrow();

    const notedOrder = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
        noteFromCustomer: "Please leave with the neighbour if I'm not home",
      },
    });
    createdOrderIds.push(notedOrder.id);

    const blankNoteOrder = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
        noteFromCustomer: "   ",
      },
    });
    createdOrderIds.push(blankNoteOrder.id);

    const plainOrder = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
      },
    });
    createdOrderIds.push(plainOrder.id);

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const cards = result.columns.flatMap((c) => c.cards);
    expect(cards.find((c) => c.id === notedOrder.id)?.hasCustomerNote).toBe(true);
    expect(cards.find((c) => c.id === blankNoteOrder.id)?.hasCustomerNote).toBe(false);
    expect(cards.find((c) => c.id === plainOrder.id)?.hasCustomerNote).toBe(false);
  });

  it("flags hasApprovalOrPaymentIssue for an order with no proof groups that isn't paid in full, not for one that is", async () => {
    const shop = await db.shop.findFirstOrThrow();

    const unpaidOrder = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
        financialStatus: "PARTIALLY_PAID",
      },
    });
    createdOrderIds.push(unpaidOrder.id);

    const paidOrder = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
        financialStatus: "PAID",
      },
    });
    createdOrderIds.push(paidOrder.id);

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const cards = result.columns.flatMap((c) => c.cards);
    expect(cards.find((c) => c.id === unpaidOrder.id)?.hasApprovalOrPaymentIssue).toBe(true);
    expect(cards.find((c) => c.id === paidOrder.id)?.hasApprovalOrPaymentIssue).toBe(false);
  });

  it("flags hasApprovalOrPaymentIssue while a paid order's only proof group is still unapproved, clears once approved", async () => {
    const shop = await db.shop.findFirstOrThrow();

    const order = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
        financialStatus: "PAID",
      },
    });
    createdOrderIds.push(order.id);
    const proofGroup = await db.proofGroup.create({
      data: {
        orderId: order.id,
        name: "Left chest embroidery",
        decorationMethod: "EMBROIDERY",
        status: "SENT",
      },
    });

    let result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });
    let card = result.columns.flatMap((c) => c.cards).find((c) => c.id === order.id);
    expect(card?.hasApprovalOrPaymentIssue).toBe(true);

    await db.proofGroup.update({ where: { id: proofGroup.id }, data: { status: "APPROVED" } });

    result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });
    card = result.columns.flatMap((c) => c.cards).find((c) => c.id === order.id);
    expect(card?.hasApprovalOrPaymentIssue).toBe(false);
  });

  it("flags hasReusedArtwork for an order with an auto-approved reused proof, and clears when it is undone", async () => {
    const shop = await db.shop.findFirstOrThrow();
    const makeOrder = async () => {
      const order = await db.shopifyOrder.create({
        data: {
          shopId: shop.id,
          shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
          orderNumber: `#board-test-${randomUUID()}`,
          shopifyCreatedAt: new Date(),
          tags: [],
          rawPayload: {},
          workflowStatus: OrderStatus.NEW,
        },
      });
      createdOrderIds.push(order.id);
      return order;
    };
    const reusedOrder = await makeOrder();
    const plainOrder = await makeOrder();
    const group = await db.proofGroup.create({
      data: {
        orderId: reusedOrder.id,
        name: "Reorder: Left chest",
        decorationMethod: "EMBROIDERY",
        status: "APPROVED",
      },
    });
    const version = await db.proofVersion.create({
      data: {
        proofGroupId: group.id,
        versionNumber: 1,
        status: "APPROVED",
        createdByStaffId: "system:reorder",
        reusedFromVersionId: "some-earlier-version",
      },
    });
    const load = async () => {
      const result = await loadBoard({
        shopId: shop.id,
        filters: EMPTY_BOARD_FILTERS,
        sort: { field: "urgency_default" },
        currentStaffUserId: "irrelevant",
      });
      return result.columns.flatMap((c) => c.cards);
    };

    let cards = await load();
    expect(cards.find((c) => c.id === reusedOrder.id)?.hasReusedArtwork).toBe(true);
    expect(cards.find((c) => c.id === plainOrder.id)?.hasReusedArtwork).toBe(false);

    // Undoing a reuse cancels the group and its version.
    await db.proofVersion.update({ where: { id: version.id }, data: { status: "CANCELLED" } });
    await db.proofGroup.update({ where: { id: group.id }, data: { status: "CANCELLED" } });
    cards = await load();
    expect(cards.find((c) => c.id === reusedOrder.id)?.hasReusedArtwork).toBe(false);
  });

  it("carries the customer's lifetime order count onto the card, and null when unknown", async () => {
    const shop = await db.shop.findFirstOrThrow();
    const make = async (customerOrderCount: number | null) => {
      const order = await db.shopifyOrder.create({
        data: {
          shopId: shop.id,
          shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
          orderNumber: `#board-test-${randomUUID()}`,
          shopifyCreatedAt: new Date(),
          tags: [],
          rawPayload: {},
          workflowStatus: OrderStatus.NEW,
          customerOrderCount,
        },
      });
      createdOrderIds.push(order.id);
      return order;
    };
    const repeat = await make(4);
    const unknown = await make(null);

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });
    const cards = result.columns.flatMap((c) => c.cards);
    expect(cards.find((c) => c.id === repeat.id)?.customerOrderCount).toBe(4);
    expect(cards.find((c) => c.id === unknown.id)?.customerOrderCount).toBeNull();
  });

  it('reports hasDecorationLineMarker for an order whose options summary names the "Customize" option set, and not for a plain order', async () => {
    const shop = await db.shop.findFirstOrThrow();
    const make = async (properties: { name: string; value: string }[]) => {
      const order = await db.shopifyOrder.create({
        data: {
          shopId: shop.id,
          shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
          orderNumber: `#board-test-${randomUUID()}`,
          shopifyCreatedAt: new Date(),
          tags: [],
          rawPayload: {},
          workflowStatus: OrderStatus.NEW,
        },
      });
      createdOrderIds.push(order.id);
      await db.shopifyOrderLine.create({
        data: {
          orderId: order.id,
          shopifyLineGid: `gid://shopify/LineItem/${randomUUID()}`,
          productTitle: "Full Zip Collared Long Tail Jumper",
          quantity: 1,
          properties: { create: properties },
        },
      });
      return order;
    };

    // What the options app really writes: a hidden summary property.
    const customized = await make([
      {
        name: "_options_summary",
        value: "Option set~:~Customize~|~Add-Ons~:~Tail name",
      },
    ]);
    // Lower-case, in a plain property name.
    const lowerCase = await make([{ name: "customize", value: "yes" }]);
    // Similar-looking but different words must NOT match.
    const customisation = await make([{ name: "Customization", value: "none" }]);
    const plain = await make([{ name: "Size", value: "L" }]);

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });
    const cards = result.columns.flatMap((c) => c.cards);
    expect(cards.find((c) => c.id === customized.id)?.hasDecorationLineMarker).toBe(true);
    expect(cards.find((c) => c.id === lowerCase.id)?.hasDecorationLineMarker).toBe(true);
    expect(cards.find((c) => c.id === customisation.id)?.hasDecorationLineMarker).toBe(false);
    expect(cards.find((c) => c.id === plain.id)?.hasDecorationLineMarker).toBe(false);
  });

  describe("tile colour filter", () => {
    async function makeOrder(options: {
      properties?: { name: string; value: string }[];
      productTitle?: string;
      cardTintOverride?: "PINK" | "BLUE" | "NONE";
      customerUpload?: boolean;
    }) {
      const shop = await db.shop.findFirstOrThrow();
      const order = await db.shopifyOrder.create({
        data: {
          shopId: shop.id,
          shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
          orderNumber: `#board-test-${randomUUID()}`,
          shopifyCreatedAt: new Date(),
          tags: [],
          rawPayload: {},
          workflowStatus: OrderStatus.NEW,
          cardTintOverride: options.cardTintOverride ?? null,
        },
      });
      createdOrderIds.push(order.id);
      const line = await db.shopifyOrderLine.create({
        data: {
          orderId: order.id,
          shopifyLineGid: `gid://shopify/LineItem/${randomUUID()}`,
          productTitle: options.productTitle ?? "Plain Jumper",
          quantity: 1,
          properties: options.properties ? { create: options.properties } : undefined,
        },
      });
      if (options.customerUpload) {
        const asset = await db.customerArtworkAsset.create({
          data: {
            shopId: shop.id,
            sourceUrl: `https://cdn.shopify.com/s/files/1/upload-${randomUUID()}.png`,
            sourceType: "EXTERNAL_REFERENCE",
          },
        });
        await db.artworkOrderLineLink.create({
          data: { assetId: asset.id, orderLineId: line.id },
        });
      }
      return order;
    }

    async function idsFor(tints: ("pink" | "green")[]) {
      const shop = await db.shop.findFirstOrThrow();
      const result = await loadBoard({
        shopId: shop.id,
        filters: { ...EMPTY_BOARD_FILTERS, tints },
        sort: { field: "urgency_default" },
        currentStaffUserId: "irrelevant",
      });
      return new Set(result.columns.flatMap((c) => c.cards).map((c) => c.id));
    }

    it("selects exactly the orders whose tile is pink or green, following the same precedence as the tile colours", async () => {
      // pink: each way an order earns pink
      const pinkProperty = await makeOrder({
        properties: [{ name: "_options_summary", value: "Option set~:~Customize" }],
      });
      const pinkTitle = await makeOrder({ productTitle: "Custom Printing Hoodie" });
      const pinkUpload = await makeOrder({ customerUpload: true });
      const pinkOverride = await makeOrder({ cardTintOverride: "PINK" });
      // green: a green marker, in a property or in the title
      const greenProperty = await makeOrder({
        properties: [{ name: "Option", value: "Custom Name" }],
      });
      const greenTitle = await makeOrder({ productTitle: "Long Tail Jumper - lower back" });
      // pink beats green when both signals are present
      const pinkAndGreen = await makeOrder({
        properties: [
          { name: "Option", value: "lower back" },
          { name: "Add-Ons", value: "x" },
        ],
      });
      // neither: embroidery wins (blue), manual BLUE / NONE override both, plain
      const blueEmbroidery = await makeOrder({
        properties: [
          { name: "Decoration", value: "Embroidery" },
          { name: "Option", value: "Custom Name" },
        ],
      });
      const overriddenBlue = await makeOrder({
        cardTintOverride: "BLUE",
        properties: [{ name: "Add-Ons", value: "x" }],
      });
      const overriddenNone = await makeOrder({
        cardTintOverride: "NONE",
        properties: [{ name: "Option", value: "Custom Name" }],
      });
      const plain = await makeOrder({});

      const pink = await idsFor(["pink"]);
      for (const order of [pinkProperty, pinkTitle, pinkUpload, pinkOverride, pinkAndGreen]) {
        expect(pink.has(order.id)).toBe(true);
      }
      for (const order of [
        greenProperty,
        greenTitle,
        blueEmbroidery,
        overriddenBlue,
        overriddenNone,
        plain,
      ]) {
        expect(pink.has(order.id)).toBe(false);
      }

      const green = await idsFor(["green"]);
      for (const order of [greenProperty, greenTitle]) {
        expect(green.has(order.id)).toBe(true);
      }
      for (const order of [
        pinkProperty,
        pinkTitle,
        pinkUpload,
        pinkOverride,
        pinkAndGreen,
        blueEmbroidery,
        overriddenBlue,
        overriddenNone,
        plain,
      ]) {
        expect(green.has(order.id)).toBe(false);
      }

      // Both chosen: the union.
      const both = await idsFor(["pink", "green"]);
      for (const order of [pinkProperty, pinkOverride, greenProperty, pinkAndGreen]) {
        expect(both.has(order.id)).toBe(true);
      }
      expect(both.has(plain.id)).toBe(false);
      expect(both.has(blueEmbroidery.id)).toBe(false);
    });

    it("agrees with the colour each card is actually given", async () => {
      // The filter and the tile are two implementations of one rule: check that
      // every card the board returns is in the filtered set exactly when its own
      // flags say it should be pink / green.
      const order = await makeOrder({ properties: [{ name: "Add-Ons", value: "x" }] });
      const shop = await db.shop.findFirstOrThrow();
      const all = await loadBoard({
        shopId: shop.id,
        filters: EMPTY_BOARD_FILTERS,
        sort: { field: "urgency_default" },
        currentStaffUserId: "irrelevant",
      });
      const cards = all.columns.flatMap((c) => c.cards);
      const pink = await idsFor(["pink"]);
      const green = await idsFor(["green"]);
      for (const card of cards) {
        const manual = card.cardTintOverride;
        const expectedPink =
          manual === "PINK" ||
          (manual === null &&
            !card.hasEmbroideryLineMarker &&
            (card.hasCustomerUpload || card.hasDecorationLineMarker));
        const expectedGreen =
          manual === null &&
          !card.hasEmbroideryLineMarker &&
          !card.hasCustomerUpload &&
          !card.hasDecorationLineMarker &&
          card.hasGreenLineMarker;
        expect(pink.has(card.id), `pink for ${card.orderNumber}`).toBe(expectedPink);
        expect(green.has(card.id), `green for ${card.orderNumber}`).toBe(expectedGreen);
      }
      expect(cards.some((c) => c.id === order.id)).toBe(true);
    });
  });

  it("never loses a new order when the board has more active orders than it shows (Black Friday regression)", async () => {
    // The board used to fetch ONE shared batch of 40 x column-count orders.
    // Under the default sort (priority, then longest in state), a busy board
    // pushed the newest orders past that cap: they vanished from every
    // column, and their column showed no "load more" either.
    const shop = await db.shop.findFirstOrThrow();
    const longAgo = new Date(Date.now() - 30 * 86_400_000);
    const busyCount = 40 * BOARD_COLUMNS.length + 5; // more than the old shared cap

    const busy = await db.shopifyOrder.createManyAndReturn({
      data: Array.from({ length: busyCount }, () => ({
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: longAgo,
        tags: [],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
        workflowStatusChangedAt: longAgo, // sorts FIRST under the default sort
      })),
      select: { id: true },
    });
    createdOrderIds.push(...busy.map((o) => o.id));

    // The brand-new order, in a different (quiet) column: it sorts LAST.
    const fresh = await db.shopifyOrder.create({
      data: {
        shopId: shop.id,
        shopifyOrderGid: `gid://shopify/Order/${randomUUID()}`,
        orderNumber: `#board-test-${randomUUID()}`,
        shopifyCreatedAt: new Date(),
        tags: ["proof_sent"],
        rawPayload: {},
        workflowStatus: OrderStatus.NEW,
        workflowStatusChangedAt: new Date(),
      },
    });
    createdOrderIds.push(fresh.id);

    const result = await loadBoard({
      shopId: shop.id,
      filters: EMPTY_BOARD_FILTERS,
      sort: { field: "urgency_default" },
      currentStaffUserId: "irrelevant",
    });

    const proofSent = result.columns.find((c) => c.key === "proof_sent");
    expect(proofSent?.cards.map((c) => c.id)).toContain(fresh.id);

    const newColumn = result.columns.find((c) => c.key === "new");
    expect(newColumn?.cards).toHaveLength(40);
    // The busy column must say there are more, so staff can load them.
    expect(newColumn?.hasMore).toBe(true);
    // And a quiet column must not claim more than it has.
    expect(proofSent?.hasMore).toBe(false);
  }, 60_000);
});
