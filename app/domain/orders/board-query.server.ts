import {
  OrderStatus,
  OrderProofSummary,
  type AssignmentRole,
  type CardTintOverride,
  type DueDateType,
  type OrderWarehousePickSummary,
  type Priority,
  type Severity,
  type Prisma,
} from "@prisma/client";
import { db } from "~/lib/db.server";
import { OPEN_STATUSES } from "~/domain/integrations/record-failure.server";
import { classifyDueDate, daysSince, type DueDateState } from "~/lib/dates";
import { resolveStaffNames } from "~/domain/orders/staff-names.server";
import {
  summarizeProofGroupsForBoard,
  type BoardProofSummary,
} from "~/domain/proofs/board-summary";
import {
  BOARD_COLUMNS,
  getBoardColumn,
  getBoardColumnKey,
  SPECIAL_STATUSES,
  type BoardColumnKey,
  type SpecialViewKey,
} from "~/domain/orders/board-columns";
import {
  usesCursorPagination,
  type BoardFilters,
  type BoardSort,
  type SortField,
  type TintFilter,
} from "~/domain/orders/board-filters";

// Bounds how much the board ever loads in one round trip — see
// docs/development.md "Kanban board" for the reasoning and expected
// behaviour at 100/500/1000+ active orders.
const PER_COLUMN_LIMIT = 40;
const LOAD_MORE_PAGE_SIZE = 40;
// Sorts that need a computed field (nearest due date, or the composite
// default) can't be expressed as a single indexed ORDER BY, so "load more"
// for them falls back to bounded offset pagination instead of a true
// cursor — this cap stops that path from ever full-scanning the table.
const MAX_OFFSET_PAGINATION_ROWS = 500;

const SPECIAL_STATUS_VALUES = Object.values(SPECIAL_STATUSES);

const ASSIGNMENT_ROLE_PRIORITY: AssignmentRole[] = [
  "OWNER",
  "ARTWORK",
  "GENERAL",
  "PRODUCTION",
  "PACKING",
];

const PRIORITY_RANK: Record<Priority, number> = { LOW: 0, NORMAL: 1, HIGH: 2, URGENT: 3 };

const BOARD_CARD_SELECT = {
  id: true,
  orderNumber: true,
  customerName: true,
  customerEmail: true,
  customerOrderCount: true,
  shopifyCreatedAt: true,
  workflowStatus: true,
  workflowStatusChangedAt: true,
  proofSummary: true,
  warehousePickSummary: true,
  priority: true,
  tags: true,
  isPreorder: true,
  cardTintOverride: true,
  cancelledAt: true,
  noteFromCustomer: true,
  financialStatus: true,
  lines: {
    take: 6,
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      productTitle: true,
      variantTitle: true,
      quantity: true,
      imageUrl: true,
      sku: true,
    },
  },
  _count: { select: { lines: true, proofGroups: true } },
  proofGroups: {
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      status: true,
      assignedStaffId: true,
      versions: {
        where: { status: { not: "CANCELLED" } },
        orderBy: { versionNumber: "desc" },
        take: 10,
        select: {
          status: true,
          reusedFromVersionId: true,
          assets: { where: { isPrimary: true }, take: 1, select: { id: true, mimeType: true } },
        },
      },
    },
  },
  dueDates: { select: { type: true, dueDate: true } },
  assignments: {
    where: { unassignedAt: null },
    select: { role: true, staffUserId: true, staffUser: { select: { name: true } } },
  },
  integrationFailures: {
    where: { status: { in: OPEN_STATUSES } },
    take: 3,
    select: { id: true, severity: true, summary: true },
  },
} satisfies Prisma.ShopifyOrderSelect;

type BoardOrderRow = Prisma.ShopifyOrderGetPayload<{ select: typeof BOARD_CARD_SELECT }>;

export interface BoardCardProductLine {
  id: string;
  productTitle: string;
  variantTitle: string | null;
  quantity: number;
  imageUrl: string | null;
  sku: string | null;
}

export interface BoardCardAssignment {
  role: AssignmentRole;
  staffUserId: string;
  staffUserName: string;
}

export interface BoardCardIntegrationIssue {
  id: string;
  severity: Severity;
  summary: string;
}

export interface BoardCardDueDate {
  type: DueDateType;
  dueDate: string;
  state: DueDateState;
}

export interface BoardCardProofSummary extends BoardProofSummary {
  latestThumbnail: { assetId: string; mimeType: string | null } | null;
  /** Same as latestThumbnail, but only a version whose status is APPROVED — null if none has been approved yet, even if latestThumbnail isn't. */
  latestApprovedThumbnail: { assetId: string; mimeType: string | null } | null;
  assignedStaffNames: string[];
}

export interface BoardCard {
  id: string;
  orderNumber: string;
  customerName: string | null;
  customerEmail: string | null;
  /** The customer's lifetime order count in Shopify (null = guest, or not synced yet). */
  customerOrderCount: number | null;
  shopifyCreatedAt: string;
  workflowStatus: OrderStatus;
  workflowStatusChangedAt: string;
  daysInState: number;
  proofSummary: OrderProofSummary;
  priority: Priority;
  tags: string[];
  isPreorder: boolean;
  /** Manual staff override for the card's tint (null = automatic). Hub-only, never synced to Shopify. */
  cardTintOverride: CardTintOverride | null;
  isWaitingOnCustomer: boolean;
  hasCustomerResponseAlert: boolean;
  /** True for workflowStatus PARTIALLY_APPROVED/READY_FOR_EXPORT — approved but not yet exported. */
  isApprovedNotExported: boolean;
  /** An open EMAIL-integration failure exists for this order (Milestone 09) — a proof-request email failed to send. */
  hasFailedProofDelivery: boolean;
  /** A non-cancelled/non-failed FreightShipment exists for this order (Milestone 12). */
  hasActiveFreightShipment: boolean;
  /** The tracking number of the most recent CREATED shipment, if any (Milestone 12). */
  freightTrackingNumber: string | null;
  /** Full active-shipment shape for the inline Pack-column freight controls, if one exists. */
  freightShipment: BoardCardFreightShipment | null;
  /** ShopifyOrder.cancelledAt !== null — distinct from workflowStatus === CANCELLED, since a Shopify-cancelled order's workflowStatus isn't forced to move. */
  isCancelled: boolean;
  /** Rolled up from the order's WarehousePickJob (Milestone 13) — never hand-set. */
  warehousePickSummary: OrderWarehousePickSummary;
  /** An open (non-resolved/cancelled) WarehouseIssue exists somewhere on this order (Milestone 13). */
  hasOpenWarehouseIssue: boolean;
  /** At least one WarehousePickItem on this order's pick job is SHORT (Milestone 13). */
  hasShortPickItems: boolean;
  /** An open (non-resolved/cancelled) ExceptionCase exists somewhere on this order (Milestone 14). */
  hasOpenExceptionCase: boolean;
  /** At least one line has a customer-uploaded file (OPTIS/Shopify FILE_UPLOAD property) linked via CustomerArtworkAsset. */
  hasCustomerUpload: boolean;
  /** Customer reordered with a previously approved proof; the Hub auto-approved it for staff to glance at. */
  hasReusedArtwork: boolean;
  /** At least one line's Shopify property name/value contains a decoration marker ("Printing", "Printed", or "Add-Ons"), or a line's product title contains "printing". */
  hasDecorationLineMarker: boolean;
  /** At least one line's Shopify property name/value contains "Embroidery" — tinted blue instead of the pink hasDecorationLineMarker uses. */
  hasEmbroideryLineMarker: boolean;
  /** At least one line's Shopify property name/value, or its product/variant title, contains "lower back", "Custom Name" or "name to the tail" — tinted light green. */
  hasGreenLineMarker: boolean;
  /** The customer left a free-text note at Shopify checkout (ShopifyOrder.noteFromCustomer) — never staff-authored. */
  hasCustomerNote: boolean;
  /** True if this order has an active proof group not yet approved-or-beyond (or not-required), or its Shopify financialStatus isn't "PAID" — a Proof Approved/Exported for Print column placement can lag behind either fact. */
  hasApprovalOrPaymentIssue: boolean;
  /** Null only for special-view (on hold / cancelled / archived) cards. */
  columnKey: BoardColumnKey | null;
  lines: BoardCardProductLine[];
  lineCount: number;
  proofGroupCount: number;
  proofGroupSummary: BoardCardProofSummary;
  assignment: BoardCardAssignment | null;
  nearestDueDate: BoardCardDueDate | null;
  integrationIssues: BoardCardIntegrationIssue[];
  hasIntegrationIssue: boolean;
}

export interface BoardColumnResult {
  key: BoardColumnKey;
  label: string;
  purpose: string;
  interactive: boolean;
  readOnlyReason?: string;
  cards: BoardCard[];
  hasMore: boolean;
}

function pickNearestDueDate(
  dueDates: { type: DueDateType; dueDate: Date }[],
  now: Date,
): BoardCardDueDate | null {
  if (dueDates.length === 0) return null;
  const nearest = dueDates.reduce((closest, current) =>
    current.dueDate < closest.dueDate ? current : closest,
  );
  return {
    type: nearest.type,
    dueDate: nearest.dueDate.toISOString(),
    state: classifyDueDate(nearest.dueDate, now),
  };
}

function pickPrimaryAssignment(
  assignments: { role: AssignmentRole; staffUserId: string; staffUser: { name: string } }[],
): BoardCardAssignment | null {
  if (assignments.length === 0) return null;
  for (const role of ASSIGNMENT_ROLE_PRIORITY) {
    const match = assignments.find((a) => a.role === role);
    if (match)
      return {
        role: match.role,
        staffUserId: match.staffUserId,
        staffUserName: match.staffUser.name,
      };
  }
  const first = assignments[0];
  if (!first) return null;
  return { role: first.role, staffUserId: first.staffUserId, staffUserName: first.staffUser.name };
}

function summarizeCardProofGroups(
  groups: BoardOrderRow["proofGroups"],
  blockedProofGroupIds: Set<string>,
  staffNames: Map<string, string>,
): BoardCardProofSummary {
  const counts = summarizeProofGroupsForBoard(
    groups.map((g) => ({
      status: g.status,
      hasOpenIntegrationFailure: blockedProofGroupIds.has(g.id),
    })),
  );

  let latestThumbnail: { assetId: string; mimeType: string | null } | null = null;
  for (const group of groups) {
    if (group.status === "CANCELLED") continue;
    const asset = group.versions[0]?.assets[0];
    if (asset) {
      latestThumbnail = { assetId: asset.id, mimeType: asset.mimeType };
      break;
    }
  }

  // Same idea as latestThumbnail above, but scoped to an APPROVED version
  // specifically — a group's latest version can be a newer draft/
  // changes-requested revision that supersedes the approved one, so this
  // can't reuse latestThumbnail's loop.
  let latestApprovedThumbnail: { assetId: string; mimeType: string | null } | null = null;
  for (const group of groups) {
    if (group.status === "CANCELLED") continue;
    const approvedAsset = group.versions.find((v) => v.status === "APPROVED")?.assets[0];
    if (approvedAsset) {
      latestApprovedThumbnail = { assetId: approvedAsset.id, mimeType: approvedAsset.mimeType };
      break;
    }
  }

  const assignedStaffNames = [
    ...new Set(
      groups
        .filter(
          (g): g is typeof g & { assignedStaffId: string } =>
            g.status !== "CANCELLED" && !!g.assignedStaffId,
        )
        .map((g) => staffNames.get(g.assignedStaffId) ?? "Unknown staff member"),
    ),
  ];

  return { ...counts, latestThumbnail, latestApprovedThumbnail, assignedStaffNames };
}

function toBoardCard(
  row: BoardOrderRow,
  now: Date,
  blockedProofGroupIds: Set<string>,
  staffNames: Map<string, string>,
  failedDeliveryOrderIds: Set<string>,
  freightShipmentByOrderId: Map<string, BoardCardFreightShipment>,
  warehousePickIndicators: { openIssueOrderIds: Set<string>; shortItemOrderIds: Set<string> },
  openExceptionCaseOrderIds: Set<string>,
  customerUploadOrderIds: Set<string>,
  decorationLineMarkerOrderIds: Set<string>,
  embroideryLineMarkerOrderIds: Set<string>,
  greenLineMarkerOrderIds: Set<string>,
): BoardCard {
  const proofGroupSummary = summarizeCardProofGroups(
    row.proofGroups,
    blockedProofGroupIds,
    staffNames,
  );
  // "Resolved" means approved-or-further-along-or-not-required — the
  // group-status pipeline advances APPROVED -> READY_FOR_EXPORT ->
  // EXPORTED_FOR_PRINT, so a group doesn't stay counted in approvedCount
  // once it's progressed past it. An order with zero proof groups at all
  // trivially satisfies this (0 === 0) — nothing to flag.
  const allProofsResolved =
    proofGroupSummary.activeGroupCount ===
    proofGroupSummary.approvedCount +
      proofGroupSummary.readyForExportCount +
      proofGroupSummary.exportedCount +
      proofGroupSummary.noProofRequiredCount;

  return {
    id: row.id,
    orderNumber: row.orderNumber,
    customerName: row.customerName,
    customerEmail: row.customerEmail,
    customerOrderCount: row.customerOrderCount,
    shopifyCreatedAt: row.shopifyCreatedAt.toISOString(),
    workflowStatus: row.workflowStatus,
    workflowStatusChangedAt: row.workflowStatusChangedAt.toISOString(),
    daysInState: daysSince(row.workflowStatusChangedAt, now),
    proofSummary: row.proofSummary,
    priority: row.priority,
    tags: row.tags,
    isPreorder: row.isPreorder,
    cardTintOverride: row.cardTintOverride,
    isWaitingOnCustomer:
      row.workflowStatus === OrderStatus.WAITING_CUSTOMER ||
      row.proofSummary === OrderProofSummary.WAITING_ON_CUSTOMER,
    hasCustomerResponseAlert: row.proofSummary === OrderProofSummary.CHANGES_REQUESTED,
    isApprovedNotExported:
      row.workflowStatus === OrderStatus.PARTIALLY_APPROVED ||
      row.workflowStatus === OrderStatus.READY_FOR_EXPORT,
    hasFailedProofDelivery: failedDeliveryOrderIds.has(row.id),
    hasActiveFreightShipment: freightShipmentByOrderId.has(row.id),
    freightTrackingNumber: freightShipmentByOrderId.get(row.id)?.trackingNumber ?? null,
    freightShipment: freightShipmentByOrderId.get(row.id) ?? null,
    isCancelled: row.cancelledAt !== null,
    warehousePickSummary: row.warehousePickSummary,
    hasOpenWarehouseIssue: warehousePickIndicators.openIssueOrderIds.has(row.id),
    hasShortPickItems: warehousePickIndicators.shortItemOrderIds.has(row.id),
    hasOpenExceptionCase: openExceptionCaseOrderIds.has(row.id),
    hasCustomerUpload: customerUploadOrderIds.has(row.id),
    hasDecorationLineMarker: decorationLineMarkerOrderIds.has(row.id),
    hasEmbroideryLineMarker: embroideryLineMarkerOrderIds.has(row.id),
    hasGreenLineMarker: greenLineMarkerOrderIds.has(row.id),
    hasCustomerNote: Boolean(row.noteFromCustomer?.trim()),
    // The customer reordered with a previously approved proof and the Hub
    // auto-approved it (reuse-previous-proof.server.ts). Undoing it cancels the
    // group and its version, so this drops off the card by itself.
    hasReusedArtwork: row.proofGroups.some(
      (group) =>
        group.status !== "CANCELLED" &&
        group.versions.some((version) => version.reusedFromVersionId !== null),
    ),
    hasApprovalOrPaymentIssue: !allProofsResolved || row.financialStatus !== "PAID",
    columnKey: getBoardColumnKey(row),
    lines: row.lines.map((line) => ({
      id: line.id,
      productTitle: line.productTitle,
      variantTitle: line.variantTitle,
      quantity: line.quantity,
      imageUrl: line.imageUrl,
      sku: line.sku,
    })),
    lineCount: row._count.lines,
    proofGroupCount: row._count.proofGroups,
    proofGroupSummary,
    assignment: pickPrimaryAssignment(row.assignments),
    nearestDueDate: pickNearestDueDate(row.dueDates, now),
    integrationIssues: row.integrationFailures.map((failure) => ({
      id: failure.id,
      severity: failure.severity,
      summary: failure.summary,
    })),
    hasIntegrationIssue: row.integrationFailures.length > 0,
  };
}

// IntegrationFailure.relatedProofGroupId has no Prisma relation defined (a
// plain string reference, matching OrderNote.authorStaffId's pattern), so
// it can't be `include`d — one batched query per board load instead of
// per-card, avoiding N+1.
async function loadBlockedProofGroupIds(proofGroupIds: string[]): Promise<Set<string>> {
  if (proofGroupIds.length === 0) return new Set();
  const failures = await db.integrationFailure.findMany({
    where: { relatedProofGroupId: { in: proofGroupIds }, status: { in: OPEN_STATUSES } },
    select: { relatedProofGroupId: true },
  });
  return new Set(
    failures.map((f) => f.relatedProofGroupId).filter((id): id is string => id !== null),
  );
}

// Same batched, no-Prisma-relation pattern as loadBlockedProofGroupIds —
// KlaviyoDispatch failures are recorded as IntegrationFailure rows scoped
// by relatedOrderId (not relatedProofGroupId), so a delivery-failed
// indicator costs one more batched query, not per-card N+1, and never
// requires loading the full proof-request/response history onto the board.
async function loadFailedDeliveryOrderIds(orderIds: string[]): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set();
  const failures = await db.integrationFailure.findMany({
    where: {
      relatedOrderId: { in: orderIds },
      integration: "EMAIL",
      status: { in: OPEN_STATUSES },
    },
    select: { relatedOrderId: true },
  });
  return new Set(failures.map((f) => f.relatedOrderId).filter((id): id is string => id !== null));
}

// Card-level freight shipment shape for the inline Pack-column controls
// (weight/dims/carrier so the card can distinguish "no shipment yet, show
// the create-new form" from "already has one, show its status") — kept
// alongside, not replacing, the lighter hasActiveFreightShipment/
// freightTrackingNumber fields the existing indicator chip already uses.
export interface BoardCardFreightShipment {
  id: string;
  status: "PREPARING" | "CREATED";
  trackingNumber: string | null;
  weightKg: number | null;
  heightM: number | null;
  widthM: number | null;
  lengthM: number | null;
  carrierCode: string;
  carrierServiceCode: string;
}

// Same batched, no-N+1 pattern as loadOpenProductionIssueOrderIds —
// FreightShipment.orderId is a real FK, so one indexed query per board load
// covers every card (Milestone 12). Prefers a CREATED shipment over a still-
// PREPARING one when an order somehow has more than one non-terminal row
// (shouldn't normally happen — creation rejects a second active shipment —
// but this stays defensive rather than assuming).
async function loadFreightShipmentsByOrderId(
  orderIds: string[],
): Promise<Map<string, BoardCardFreightShipment>> {
  if (orderIds.length === 0) return new Map();
  const shipments = await db.freightShipment.findMany({
    where: { orderId: { in: orderIds }, status: { in: ["PREPARING", "CREATED"] } },
    select: {
      orderId: true,
      id: true,
      status: true,
      trackingNumber: true,
      weightKg: true,
      heightM: true,
      widthM: true,
      lengthM: true,
      carrierCode: true,
      carrierServiceCode: true,
    },
    orderBy: { createdAt: "desc" },
  });
  const result = new Map<string, BoardCardFreightShipment>();
  for (const shipment of shipments) {
    const existing = result.get(shipment.orderId);
    if (!existing || (shipment.status === "CREATED" && existing.status !== "CREATED")) {
      result.set(shipment.orderId, {
        id: shipment.id,
        // The where clause above guarantees only PREPARING/CREATED rows are
        // ever fetched — Prisma's generated type doesn't narrow on that,
        // hence the assertion.
        status: shipment.status as "PREPARING" | "CREATED",
        trackingNumber: shipment.trackingNumber,
        weightKg: shipment.weightKg,
        heightM: shipment.heightM,
        widthM: shipment.widthM,
        lengthM: shipment.lengthM,
        carrierCode: shipment.carrierCode,
        carrierServiceCode: shipment.carrierServiceCode,
      });
    }
  }
  return result;
}

// Same batched, no-N+1 pattern as loadOpenProductionIssueOrderIds — two
// small indexed queries (WarehouseIssue.orderId and
// WarehousePickItem.status via its job's orderId) cover every card in one
// pass each per board load (Milestone 13).
async function loadWarehousePickIndicatorsByOrderId(orderIds: string[]): Promise<{
  openIssueOrderIds: Set<string>;
  shortItemOrderIds: Set<string>;
}> {
  if (orderIds.length === 0) return { openIssueOrderIds: new Set(), shortItemOrderIds: new Set() };
  const [issues, shortItems] = await Promise.all([
    db.warehouseIssue.findMany({
      where: { orderId: { in: orderIds }, status: { in: ["OPEN", "INVESTIGATING", "WAITING"] } },
      select: { orderId: true },
      distinct: ["orderId"],
    }),
    db.warehousePickItem.findMany({
      where: { status: "SHORT", warehousePickJob: { orderId: { in: orderIds } } },
      select: { warehousePickJob: { select: { orderId: true } } },
      distinct: ["warehousePickJobId"],
    }),
  ]);
  return {
    openIssueOrderIds: new Set(issues.map((i) => i.orderId)),
    shortItemOrderIds: new Set(shortItems.map((i) => i.warehousePickJob.orderId)),
  };
}

// Same batched, no-N+1 pattern as loadOpenProductionIssueOrderIds —
// ExceptionCase.orderId is a real FK, so one indexed query per board load
// covers every card (Milestone 14).
async function loadOpenExceptionCaseOrderIds(orderIds: string[]): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set();
  const cases = await db.exceptionCase.findMany({
    where: { orderId: { in: orderIds }, status: { notIn: ["RESOLVED", "CANCELLED"] } },
    select: { orderId: true },
    distinct: ["orderId"],
  });
  return new Set(cases.map((c) => c.orderId));
}

// Same batched, no-N+1 pattern as loadOpenExceptionCaseOrderIds —
// ArtworkOrderLineLink only has a FK to ShopifyOrderLine (not directly to
// ShopifyOrder), so this joins through orderLine.orderId rather than a
// direct where clause. Existence of a link is exactly "the importer
// detected a FILE_UPLOAD OPTIS/Shopify line property for this order" (see
// import-order.server.ts), so this is a free, already-computed proxy —
// nothing needs re-parsing here.
async function loadOrderIdsWithCustomerUpload(orderIds: string[]): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set();
  const links = await db.artworkOrderLineLink.findMany({
    where: { orderLine: { orderId: { in: orderIds } } },
    select: { orderLine: { select: { orderId: true } } },
  });
  return new Set(links.map((l) => l.orderLine.orderId));
}

// Shop-requested markers indicating a line needs decoration (print) attention
// — checked as a case-insensitive substring against both the raw Shopify
// line-property name and value, since we don't know in advance which side a
// given integration puts the marker on (an OPTIS-style "Printing"/"Printed"
// value, or an "Add-Ons" line-property entry). "_bssIntegrate" was removed —
// the shop found it was tinting orders pink that had no actual printing
// involved. Embroidery is deliberately excluded here too — it gets its own
// blue tint below instead of the pink one these markers drive.
// "Customize" is the name of the product-options set (the options app writes
// "Option set: Customize" into the line's hidden _options_summary property
// whenever a customer picks anything from it), so it rides in a line property
// value like "Add-Ons" does - not in the product title.
const DECORATION_LINE_MARKERS = ["Printing", "Printed", "Add-Ons", "Customize"];

// Same substring/case-insensitivity rules as DECORATION_LINE_MARKERS, but its
// own array/tint so an embroidery line reads as light blue on the board
// instead of pink, even if it also happens to carry one of the pink markers.
const EMBROIDERY_LINE_MARKERS = ["Embroidery"];

// Same pink signal as DECORATION_LINE_MARKERS, but matched against the
// line's own product/variant title rather than a Shopify line property — any
// title containing "printing" tints the card pink even when the line
// carries no property at all. ("Add-Ons" lives in DECORATION_LINE_MARKERS
// instead — it's line-property information, not a product name.)
const PINK_PRODUCT_TITLE_MARKERS = ["printing"];

// Shop-requested light-green signal — a line whose placement/personalisation
// info mentions "lower back" or "Custom Name". "tail" was removed — as a
// bare substring it was matching unrelated words (e.g. "Retail", "Details",
// "Tailored") and tinting the wrong orders green. Checked against BOTH the
// line property name/value AND the product/variant title
// (loadOrderIdsWithLineTitleMarker below), same "don't assume which side
// carries it" reasoning as every other marker here.
//
// "name to the tail" is the label of the options app's optional field "Add
// your name to the tail (optional)" (e.g. the Merry Christmas singlet). The
// options app only writes a field the customer actually filled in - blank
// ones are skipped - so the label appearing on an order, either as its own
// line property or inside the hidden _options_summary, means a name was typed.
// Deliberately the specific phrase, not "tail": that bare word matched
// "Retail"/"Details" and tinted the wrong orders green.
const GREEN_LINE_MARKERS = ["lower back", "Custom Name", "name to the tail"];

// ILIKE pattern for "contains this text, ignoring case" - the same match Prisma's
// `contains` + mode "insensitive" produces, with LIKE's own wildcards escaped.
function containsPattern(marker: string): string {
  return `%${marker.replace(/[\\%_]/g, "\\$&")}%`;
}

interface LineMarkerOrderIds {
  decoration: Set<string>;
  embroidery: Set<string>;
  green: Set<string>;
}

// All five "does any line of this order carry marker X" tile-colour signals,
// answered in ONE round trip. They used to be five separate queries (three over
// line properties, two over line titles) on every board load and every
// 20-second poll; each was cheap alone but they were most of the loader's
// query count. EXISTS stops at the first matching line, and the database
// only sends back one row of five booleans per order.
async function loadLineMarkerOrderIds(orderIds: string[]): Promise<LineMarkerOrderIds> {
  const empty = { decoration: new Set<string>(), embroidery: new Set<string>(), green: new Set<string>() };
  if (orderIds.length === 0) return empty;

  const decoration = DECORATION_LINE_MARKERS.map(containsPattern);
  const embroidery = EMBROIDERY_LINE_MARKERS.map(containsPattern);
  const green = GREEN_LINE_MARKERS.map(containsPattern);
  const pinkTitle = PINK_PRODUCT_TITLE_MARKERS.map(containsPattern);

  // Each order's lines and their properties are read ONCE (via the indexed
  // order -> line -> property path), then every marker is tested against that
  // one set of rows. (A correlated EXISTS per marker looked tidier but made
  // Postgres re-scan the lines table for every order - ~800 ms for 250 orders.)
  // bool_or() ignores NULLs, so a missing variant title is simply "no match".
  const rows = await db.$queryRaw<
    {
      orderId: string;
      decorationProperty: boolean | null;
      embroideryProperty: boolean | null;
      greenProperty: boolean | null;
      pinkTitle: boolean | null;
      greenTitle: boolean | null;
    }[]
  >`
    WITH ls AS MATERIALIZED (
      SELECT id, "orderId", "productTitle", "variantTitle"
      FROM "ShopifyOrderLine"
      WHERE "orderId" = ANY(${orderIds}::text[])
    ),
    src AS (
      SELECT ls."orderId", p.name AS a, p.value AS b, true AS is_property
      FROM ls JOIN "ShopifyLineProperty" p ON p."orderLineId" = ls.id
      UNION ALL
      SELECT "orderId", "productTitle", "variantTitle", false FROM ls
    )
    SELECT "orderId",
      bool_or(is_property AND (a ILIKE ANY(${decoration}::text[]) OR b ILIKE ANY(${decoration}::text[]))) AS "decorationProperty",
      bool_or(is_property AND (a ILIKE ANY(${embroidery}::text[]) OR b ILIKE ANY(${embroidery}::text[]))) AS "embroideryProperty",
      bool_or(is_property AND (a ILIKE ANY(${green}::text[]) OR b ILIKE ANY(${green}::text[]))) AS "greenProperty",
      bool_or(NOT is_property AND (a ILIKE ANY(${pinkTitle}::text[]) OR b ILIKE ANY(${pinkTitle}::text[]))) AS "pinkTitle",
      bool_or(NOT is_property AND (a ILIKE ANY(${green}::text[]) OR b ILIKE ANY(${green}::text[]))) AS "greenTitle"
    FROM src
    GROUP BY "orderId"
  `;

  // Two independent sources drive the same pink signal - a Shopify line
  // property (DECORATION_LINE_MARKERS) or the line's own product title
  // (PINK_PRODUCT_TITLE_MARKERS) - and the same for green, so each pair is
  // unioned into the one Set toBoardCard already expects.
  for (const row of rows) {
    if (row.decorationProperty || row.pinkTitle) empty.decoration.add(row.orderId);
    if (row.embroideryProperty) empty.embroidery.add(row.orderId);
    if (row.greenProperty || row.greenTitle) empty.green.add(row.orderId);
  }
  return empty;
}

async function loadProofGroupBoardContext(rows: BoardOrderRow[]): Promise<{
  blockedProofGroupIds: Set<string>;
  staffNames: Map<string, string>;
  failedDeliveryOrderIds: Set<string>;
  freightShipmentByOrderId: Map<string, BoardCardFreightShipment>;
  warehousePickIndicators: { openIssueOrderIds: Set<string>; shortItemOrderIds: Set<string> };
  openExceptionCaseOrderIds: Set<string>;
  customerUploadOrderIds: Set<string>;
  decorationLineMarkerOrderIds: Set<string>;
  embroideryLineMarkerOrderIds: Set<string>;
  greenLineMarkerOrderIds: Set<string>;
}> {
  const proofGroupIds = rows.flatMap((r) => r.proofGroups.map((g) => g.id));
  const staffIds = rows.flatMap((r) => r.proofGroups.map((g) => g.assignedStaffId));
  const orderIds = rows.map((r) => r.id);
  const [
    blockedProofGroupIds,
    staffNames,
    failedDeliveryOrderIds,
    freightShipmentByOrderId,
    warehousePickIndicators,
    openExceptionCaseOrderIds,
    customerUploadOrderIds,
    lineMarkers,
  ] = await Promise.all([
    loadBlockedProofGroupIds(proofGroupIds),
    resolveStaffNames(staffIds),
    loadFailedDeliveryOrderIds(orderIds),
    loadFreightShipmentsByOrderId(orderIds),
    loadWarehousePickIndicatorsByOrderId(orderIds),
    loadOpenExceptionCaseOrderIds(orderIds),
    loadOrderIdsWithCustomerUpload(orderIds),
    loadLineMarkerOrderIds(orderIds),
  ]);
  return {
    blockedProofGroupIds,
    staffNames,
    failedDeliveryOrderIds,
    freightShipmentByOrderId,
    warehousePickIndicators,
    openExceptionCaseOrderIds,
    customerUploadOrderIds,
    decorationLineMarkerOrderIds: lineMarkers.decoration,
    embroideryLineMarkerOrderIds: lineMarkers.embroidery,
    greenLineMarkerOrderIds: lineMarkers.green,
  };
}

function buildSearchWhere(term: string): Prisma.ShopifyOrderWhereInput {
  const trimmed = term.trim();
  if (!trimmed) return {};
  return {
    OR: [
      { orderNumber: { contains: trimmed, mode: "insensitive" } },
      { customerName: { contains: trimmed, mode: "insensitive" } },
      { customerEmail: { contains: trimmed, mode: "insensitive" } },
      // Tag matching here is exact (case-sensitive), not substring — Postgres
      // array columns don't support ILIKE-across-elements without raw SQL.
      // Use the dedicated tag filter for partial/case-insensitive tag search.
      { tags: { has: trimmed } },
      {
        lines: {
          some: {
            OR: [
              { productTitle: { contains: trimmed, mode: "insensitive" } },
              { sku: { contains: trimmed, mode: "insensitive" } },
            ],
          },
        },
      },
    ],
  };
}

const ORDER_AGE_DAYS: Record<string, number> = {
  over_7_days: 7,
  over_14_days: 14,
  over_30_days: 30,
};

// ---- Tile-colour filter -------------------------------------------------
// The colour of a tile is worked out in OrderCard.tsx (tintClassName), from flags
// computed in toBoardCard(). The board filter has to select the SAME orders in the
// database, across every column and every "load more" page, so the rules are
// restated here as Prisma conditions built from the same marker lists:
//   1. a manual colour choice on the card always wins (PINK -> pink; BLUE or NONE
//      -> neither pink nor green);
//   2. otherwise embroidery makes it blue, so it is neither;
//   3. otherwise a customer upload or a decoration marker makes it pink;
//   4. otherwise a green marker makes it green (pink outranks green).
function lineHasPropertyMarker(markers: string[]): Prisma.ShopifyOrderWhereInput {
  return {
    lines: {
      some: {
        properties: {
          some: {
            OR: markers.flatMap((marker) => [
              { name: { contains: marker, mode: "insensitive" as const } },
              { value: { contains: marker, mode: "insensitive" as const } },
            ]),
          },
        },
      },
    },
  };
}

function lineHasTitleMarker(markers: string[]): Prisma.ShopifyOrderWhereInput {
  return {
    lines: {
      some: {
        OR: markers.flatMap((marker) => [
          { productTitle: { contains: marker, mode: "insensitive" as const } },
          { variantTitle: { contains: marker, mode: "insensitive" as const } },
        ]),
      },
    },
  };
}

function tintWhere(tint: TintFilter): Prisma.ShopifyOrderWhereInput {
  const embroidery = lineHasPropertyMarker(EMBROIDERY_LINE_MARKERS);
  const green: Prisma.ShopifyOrderWhereInput = {
    OR: [lineHasPropertyMarker(GREEN_LINE_MARKERS), lineHasTitleMarker(GREEN_LINE_MARKERS)],
  };
  const pinkSignal: Prisma.ShopifyOrderWhereInput = {
    OR: [
      { lines: { some: { artworkLinks: { some: {} } } } },
      lineHasPropertyMarker(DECORATION_LINE_MARKERS),
      lineHasTitleMarker(PINK_PRODUCT_TITLE_MARKERS),
    ],
  };

  if (tint === "green") {
    return { AND: [{ cardTintOverride: null }, { NOT: embroidery }, { NOT: pinkSignal }, green] };
  }
  return {
    OR: [
      { cardTintOverride: "PINK" },
      { AND: [{ cardTintOverride: null }, { NOT: embroidery }, pinkSignal] },
    ],
  };
}

export function buildBoardWhere(
  shopId: string,
  filters: BoardFilters,
  currentStaffUserId: string,
  now: Date,
): Prisma.ShopifyOrderWhereInput {
  const and: Prisma.ShopifyOrderWhereInput[] = [{ shopId }];

  if (filters.priority.length > 0) and.push({ priority: { in: filters.priority } });
  if (filters.tags.length > 0) and.push({ tags: { hasSome: filters.tags } });
  if (filters.tints.length > 0) and.push({ OR: filters.tints.map(tintWhere) });
  if (filters.preorder !== undefined) and.push({ isPreorder: filters.preorder });
  if (filters.noProofRequired) and.push({ proofSummary: OrderProofSummary.NO_PROOFS_REQUIRED });
  if (filters.customerResponse) and.push({ proofSummary: OrderProofSummary.CHANGES_REQUESTED });
  if (filters.waitingOnCustomer) {
    and.push({
      OR: [
        { workflowStatus: OrderStatus.WAITING_CUSTOMER },
        { proofSummary: OrderProofSummary.WAITING_ON_CUSTOMER },
      ],
    });
  }
  if (filters.integrationIssue) {
    and.push({ integrationFailures: { some: { status: { in: OPEN_STATUSES } } } });
  }
  if (filters.assignment === "unassigned") {
    and.push({ assignments: { none: { unassignedAt: null } } });
  } else if (filters.assignment === "me") {
    and.push({ assignments: { some: { unassignedAt: null, staffUserId: currentStaffUserId } } });
  } else if (filters.assignment === "staff" && filters.assignedStaffId) {
    and.push({
      assignments: { some: { unassignedAt: null, staffUserId: filters.assignedStaffId } },
    });
  }
  if (filters.orderAge !== "any") {
    const days = ORDER_AGE_DAYS[filters.orderAge];
    if (days) and.push({ shopifyCreatedAt: { lte: new Date(now.getTime() - days * 86_400_000) } });
  }
  if (filters.search) and.push(buildSearchWhere(filters.search));

  return { AND: and };
}

function applyDueDateStateFilter(cards: BoardCard[], states: DueDateState[]): BoardCard[] {
  if (states.length === 0) return cards;
  return cards.filter((card) => states.includes(card.nearestDueDate?.state ?? "none"));
}

function buildSqlOrderBy(sortField: SortField): Prisma.ShopifyOrderOrderByWithRelationInput[] {
  switch (sortField) {
    case "priority":
      return [{ priority: "desc" }, { id: "asc" }];
    case "oldest_order":
      return [{ shopifyCreatedAt: "asc" }, { id: "asc" }];
    case "newest_order":
      return [{ shopifyCreatedAt: "desc" }, { id: "asc" }];
    case "longest_in_state":
      return [{ workflowStatusChangedAt: "asc" }, { id: "asc" }];
    case "order_number":
      return [{ orderNumber: "asc" }, { id: "asc" }];
    case "due_date":
    case "urgency_default":
    default:
      // Approximate ordering only — the exact due_date/urgency_default
      // comparator (compareCards below) is applied in JS afterward since it
      // needs the computed nearest-due-date, which isn't a plain column.
      return [{ priority: "desc" }, { workflowStatusChangedAt: "asc" }, { id: "asc" }];
  }
}

function dueDateSortValue(card: BoardCard): number {
  return card.nearestDueDate
    ? new Date(card.nearestDueDate.dueDate).getTime()
    : Number.POSITIVE_INFINITY;
}

function tiebreak(a: BoardCard, b: BoardCard): number {
  return a.id.localeCompare(b.id);
}

// The documented default: urgent, then high, then overdue, then earliest
// due date, then oldest in its current state — never buries older active
// work behind an arbitrary secondary key.
function urgencyDefaultCompare(a: BoardCard, b: BoardCard): number {
  const tierDiff = PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority];
  if (tierDiff !== 0) return tierDiff;

  const aOverdue = a.nearestDueDate?.state === "overdue" ? 0 : 1;
  const bOverdue = b.nearestDueDate?.state === "overdue" ? 0 : 1;
  if (aOverdue !== bOverdue) return aOverdue - bOverdue;

  const dueDiff = dueDateSortValue(a) - dueDateSortValue(b);
  if (dueDiff !== 0) return dueDiff;

  return a.workflowStatusChangedAt.localeCompare(b.workflowStatusChangedAt) || tiebreak(a, b);
}

export function compareCards(a: BoardCard, b: BoardCard, sortField: SortField): number {
  switch (sortField) {
    case "priority":
      return PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority] || tiebreak(a, b);
    case "due_date":
      return dueDateSortValue(a) - dueDateSortValue(b) || tiebreak(a, b);
    case "oldest_order":
      return a.shopifyCreatedAt.localeCompare(b.shopifyCreatedAt) || tiebreak(a, b);
    case "newest_order":
      return b.shopifyCreatedAt.localeCompare(a.shopifyCreatedAt) || tiebreak(a, b);
    case "longest_in_state":
      return a.workflowStatusChangedAt.localeCompare(b.workflowStatusChangedAt) || tiebreak(a, b);
    case "order_number":
      return (
        a.orderNumber.localeCompare(b.orderNumber, undefined, { numeric: true }) || tiebreak(a, b)
      );
    case "urgency_default":
    default:
      return urgencyDefaultCompare(a, b);
  }
}

export interface LoadBoardResult {
  columns: BoardColumnResult[];
  fetchedAt: string;
}

// Fetches each column's own first page (PER_COLUMN_LIMIT, plus one row to
// know whether "load more" is needed) with that column's own where-fragment,
// in parallel, then builds every card in one batch.
//
// This used to be ONE shared query capped at PER_COLUMN_LIMIT * column count,
// bucketed afterwards. Once the shop had more active orders than that cap
// (e.g. a Black Friday weekend), the rows that didn't make the shared cut
// vanished from the board entirely - under the default sort, that meant the
// NEWEST orders - and their column showed no "load more" either, because it
// never saw them. Per-column queries make each column's page, and its
// hasMore, exact no matter how busy any other column is.
export async function loadBoardColumns(params: {
  shopId: string;
  filters: BoardFilters;
  sort: BoardSort;
  currentStaffUserId: string;
  now?: Date;
}): Promise<LoadBoardResult> {
  const now = params.now ?? new Date();
  const baseWhere = buildBoardWhere(params.shopId, params.filters, params.currentStaffUserId, now);
  const where: Prisma.ShopifyOrderWhereInput = {
    AND: [baseWhere, { workflowStatus: { notIn: SPECIAL_STATUS_VALUES } }],
  };

  // Step 1: just the ids of each column's first page - ten cheap queries.
  // (Loading the full card for each column here would make Prisma run every
  // nested relation - lines, proof groups, versions, assets, due dates,
  // assignments... - once per column, roughly 70 extra queries per load.)
  const perColumnIds = await Promise.all(
    BOARD_COLUMNS.map((column) =>
      db.shopifyOrder.findMany({
        where: { AND: [where, column.where] },
        select: { id: true },
        orderBy: buildSqlOrderBy(params.sort.field),
        take: PER_COLUMN_LIMIT + 1,
      }),
    ),
  );
  const columnHasMore = new Map(
    BOARD_COLUMNS.map((column, i) => [
      column.key,
      (perColumnIds[i]?.length ?? 0) > PER_COLUMN_LIMIT,
    ]),
  );
  // Column where-fragments are mutually exclusive by construction
  // (deriveColumns), so an order can only be in one list; the Set is just a
  // guard so a future overlap could never render a card twice.
  const pageIds = [
    ...new Set(
      perColumnIds.flatMap((columnRows) => columnRows.slice(0, PER_COLUMN_LIMIT).map((r) => r.id)),
    ),
  ];
  // Step 2: the full cards for all of those orders in ONE query. No orderBy -
  // the cards are sorted in JS below.
  const rows = await db.shopifyOrder.findMany({
    where: { id: { in: pageIds } },
    relationLoadStrategy: "join",
    select: BOARD_CARD_SELECT,
  });

  const {
    blockedProofGroupIds,
    staffNames,
    failedDeliveryOrderIds,
    freightShipmentByOrderId,
    warehousePickIndicators,
    openExceptionCaseOrderIds,
    customerUploadOrderIds,
    decorationLineMarkerOrderIds,
    embroideryLineMarkerOrderIds,
    greenLineMarkerOrderIds,
  } = await loadProofGroupBoardContext(rows);
  let cards = rows.map((row) =>
    toBoardCard(
      row,
      now,
      blockedProofGroupIds,
      staffNames,
      failedDeliveryOrderIds,
      freightShipmentByOrderId,
      warehousePickIndicators,
      openExceptionCaseOrderIds,
      customerUploadOrderIds,
      decorationLineMarkerOrderIds,
      embroideryLineMarkerOrderIds,
      greenLineMarkerOrderIds,
    ),
  );
  cards = applyDueDateStateFilter(cards, params.filters.dueDateStates);
  cards.sort((a, b) => compareCards(a, b, params.sort.field));

  const columns: BoardColumnResult[] = BOARD_COLUMNS.map((column) => {
    const columnCards = cards.filter((card) => card.columnKey === column.key);
    return {
      key: column.key,
      label: column.label,
      purpose: column.purpose,
      interactive: column.interactive,
      readOnlyReason: column.readOnlyReason,
      cards: columnCards.slice(0, PER_COLUMN_LIMIT),
      hasMore: columnHasMore.get(column.key) ?? false,
    };
  });

  return { columns, fetchedAt: now.toISOString() };
}

export async function loadMoreForColumn(params: {
  shopId: string;
  columnKey: BoardColumnKey;
  filters: BoardFilters;
  sort: BoardSort;
  currentStaffUserId: string;
  cursorId?: string;
  offset?: number;
  now?: Date;
}): Promise<{ cards: BoardCard[]; nextCursorId: string | null; nextOffset: number | null }> {
  const now = params.now ?? new Date();
  const column = getBoardColumn(params.columnKey);
  const baseWhere = buildBoardWhere(params.shopId, params.filters, params.currentStaffUserId, now);
  const where: Prisma.ShopifyOrderWhereInput = {
    AND: [baseWhere, column.where, { workflowStatus: { notIn: SPECIAL_STATUS_VALUES } }],
  };

  if (usesCursorPagination(params.sort.field)) {
    const rows = await db.shopifyOrder.findMany({
      where,
      select: BOARD_CARD_SELECT,
      orderBy: buildSqlOrderBy(params.sort.field),
      take: LOAD_MORE_PAGE_SIZE,
      ...(params.cursorId ? { cursor: { id: params.cursorId }, skip: 1 } : {}),
    });
    const {
      blockedProofGroupIds,
      staffNames,
      failedDeliveryOrderIds,
      freightShipmentByOrderId,
      warehousePickIndicators,
      openExceptionCaseOrderIds,
      customerUploadOrderIds,
      decorationLineMarkerOrderIds,
      embroideryLineMarkerOrderIds,
      greenLineMarkerOrderIds,
    } = await loadProofGroupBoardContext(rows);
    let cards = rows.map((row) =>
      toBoardCard(
        row,
        now,
        blockedProofGroupIds,
        staffNames,
        failedDeliveryOrderIds,
        freightShipmentByOrderId,
        warehousePickIndicators,
        openExceptionCaseOrderIds,
        customerUploadOrderIds,
        decorationLineMarkerOrderIds,
        embroideryLineMarkerOrderIds,
        greenLineMarkerOrderIds,
      ),
    );
    cards = applyDueDateStateFilter(cards, params.filters.dueDateStates);
    const last = rows.at(-1);
    return {
      cards,
      nextCursorId: rows.length === LOAD_MORE_PAGE_SIZE && last ? last.id : null,
      nextOffset: null,
    };
  }

  const offset = params.offset ?? 0;
  const rows = await db.shopifyOrder.findMany({
    where,
    select: BOARD_CARD_SELECT,
    orderBy: buildSqlOrderBy(params.sort.field),
    take: MAX_OFFSET_PAGINATION_ROWS,
  });
  const {
    blockedProofGroupIds,
    staffNames,
    failedDeliveryOrderIds,
    freightShipmentByOrderId,
    warehousePickIndicators,
    openExceptionCaseOrderIds,
    customerUploadOrderIds,
    decorationLineMarkerOrderIds,
    embroideryLineMarkerOrderIds,
    greenLineMarkerOrderIds,
  } = await loadProofGroupBoardContext(rows);
  let cards = rows.map((row) =>
    toBoardCard(
      row,
      now,
      blockedProofGroupIds,
      staffNames,
      failedDeliveryOrderIds,
      freightShipmentByOrderId,
      warehousePickIndicators,
      openExceptionCaseOrderIds,
      customerUploadOrderIds,
      decorationLineMarkerOrderIds,
      embroideryLineMarkerOrderIds,
      greenLineMarkerOrderIds,
    ),
  );
  cards = applyDueDateStateFilter(cards, params.filters.dueDateStates);
  cards.sort((a, b) => compareCards(a, b, params.sort.field));
  const page = cards.slice(offset, offset + LOAD_MORE_PAGE_SIZE);
  const nextOffset =
    offset + LOAD_MORE_PAGE_SIZE < cards.length ? offset + LOAD_MORE_PAGE_SIZE : null;
  return { cards: page, nextCursorId: null, nextOffset };
}

export async function loadSpecialView(params: {
  shopId: string;
  view: SpecialViewKey;
  filters: BoardFilters;
  currentStaffUserId: string;
  cursorId?: string;
  now?: Date;
}): Promise<{ cards: BoardCard[]; nextCursorId: string | null }> {
  const now = params.now ?? new Date();
  const status = SPECIAL_STATUSES[params.view];
  const baseWhere = buildBoardWhere(params.shopId, params.filters, params.currentStaffUserId, now);
  const where: Prisma.ShopifyOrderWhereInput = { AND: [baseWhere, { workflowStatus: status }] };

  const rows = await db.shopifyOrder.findMany({
    where,
    select: BOARD_CARD_SELECT,
    orderBy: [{ workflowStatusChangedAt: "desc" }, { id: "asc" }],
    take: LOAD_MORE_PAGE_SIZE,
    ...(params.cursorId ? { cursor: { id: params.cursorId }, skip: 1 } : {}),
  });
  const {
    blockedProofGroupIds,
    staffNames,
    failedDeliveryOrderIds,
    freightShipmentByOrderId,
    warehousePickIndicators,
    openExceptionCaseOrderIds,
    customerUploadOrderIds,
    decorationLineMarkerOrderIds,
    embroideryLineMarkerOrderIds,
    greenLineMarkerOrderIds,
  } = await loadProofGroupBoardContext(rows);
  const cards = rows.map((row) =>
    toBoardCard(
      row,
      now,
      blockedProofGroupIds,
      staffNames,
      failedDeliveryOrderIds,
      freightShipmentByOrderId,
      warehousePickIndicators,
      openExceptionCaseOrderIds,
      customerUploadOrderIds,
      decorationLineMarkerOrderIds,
      embroideryLineMarkerOrderIds,
      greenLineMarkerOrderIds,
    ),
  );
  const last = rows.at(-1);
  return { cards, nextCursorId: rows.length === LOAD_MORE_PAGE_SIZE && last ? last.id : null };
}

export interface BoardFilterOptions {
  staff: { id: string; name: string }[];
  tags: string[];
}

// Distinct tags via a raw query (Postgres array columns have no
// Prisma-native "distinct element" aggregate) — capped and read-only, no
// user input is interpolated so this carries no injection risk.
// The tag list is a DISTINCT over every order the shop has ever imported, so it
// gets slower as history grows - and the board re-runs its loader every 20
// seconds per open tab. The options only feed the filter dropdowns, so a minute
// of staleness is invisible. (One app instance - ADR-0001 - so a per-process
// cache is coherent.)
const FILTER_OPTIONS_TTL_MS = 60_000;
const filterOptionsCache = new Map<string, { at: number; value: BoardFilterOptions }>();

export async function getBoardFilterOptions(shopId: string): Promise<BoardFilterOptions> {
  const cached = filterOptionsCache.get(shopId);
  if (cached && Date.now() - cached.at < FILTER_OPTIONS_TTL_MS) return cached.value;
  const value = await loadBoardFilterOptions(shopId);
  filterOptionsCache.set(shopId, { at: Date.now(), value });
  return value;
}

async function loadBoardFilterOptions(shopId: string): Promise<BoardFilterOptions> {
  const [staff, tagRows] = await Promise.all([
    db.staffUser.findMany({
      where: { shopId, isActive: true },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
    db.$queryRaw<{ tag: string }[]>`
      SELECT DISTINCT unnest(tags) AS tag FROM "ShopifyOrder" WHERE "shopId" = ${shopId} ORDER BY tag ASC LIMIT 200
    `,
  ]);
  return { staff, tags: tagRows.map((row) => row.tag) };
}
