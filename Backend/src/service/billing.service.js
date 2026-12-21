import crypto from "crypto";
import { ApiError } from "../utils/ApiError.js";

// Standard UUID v4/generic format check before hitting the database
export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Safety cap to prevent oversized database transactions in a single invoice
export const MAX_CART_ITEMS = 100;

// Allowed Prisma schema enums for strict input validation
export const VALID_INVOICE_TYPES = ["POS_RECEIPT", "B2B_INVOICE"];
export const VALID_INVOICE_STATUSES = ["PAID", "PENDING", "OVERDUE"];
export const VALID_PAYMENT_METHODS = ["CASH", "CARD", "BANK_TRANSFER", "UNPAID"];
export const SETTLED_PAYMENT_METHODS = ["CASH", "CARD", "BANK_TRANSFER"];
export const VALID_EXPENSE_CATEGORIES = [
  "RENT",
  "UTILITIES",
  "SUPPLIES",
  "MARKETING",
  "MAINTENANCE",
  "OTHER",
];
export const VALID_LEDGER_EVENT_TYPES = [
  "POS_REVENUE",
  "B2B_REVENUE",
  "SALARY_PAID",
  "EWA_ADVANCE",
  "BOUNTY_CREDITED",
  "REFUND_PROCESSED",
  "EXPENSE_RECORDED",
];

// Double-entry asset accounts mapped by payment method
const PAYMENT_ACCOUNT_MAP = {
  CASH: "CASH_ACCOUNT",
  CARD: "CARD_CLEARING",
  BANK_TRANSFER: "BANK_ACCOUNT",
};

/**
 * Safely converts Prisma Decimal or numeric values to a 2-decimal currency number.
 * Prevents JavaScript floating-point precision issues and avoids -0 values.
 */
export const roundCurrency = (value) => {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue) || numericValue === 0) {
    return 0;
  }

  const sign = numericValue < 0 ? -1 : 1;
  const rounded =
    (sign * Math.round((Math.abs(numericValue) + Number.EPSILON) * 100)) / 100;

  return Object.is(rounded, -0) ? 0 : rounded;
};

/**
 * Validates cart items and merges duplicate catalogItemId entries.
 * Returns a clean array of [{ catalogItemId, quantity }].
 */
export const normalizeAndMergeCartItems = (rawItems) => {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new ApiError(400, "Cart must contain at least one item");
  }

  if (rawItems.length > MAX_CART_ITEMS) {
    throw new ApiError(
      400,
      `A single invoice cannot exceed ${MAX_CART_ITEMS} line items`
    );
  }

  const mergedMap = new Map();

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];

    if (!item || typeof item !== "object") {
      throw new ApiError(400, `Invalid item format at index ${i}`);
    }

    const catalogItemId =
      typeof item.catalogItemId === "string" ? item.catalogItemId.trim() : "";

    if (!UUID_REGEX.test(catalogItemId)) {
      throw new ApiError(400, `Invalid catalogItemId at index ${i}`);
    }

    // Block booleans, null, or empty strings before Number conversion
    if (
      typeof item.quantity === "boolean" ||
      item.quantity === null ||
      item.quantity === ""
    ) {
      throw new ApiError(400, `Invalid quantity for item at index ${i}`);
    }

    const quantity = Number(item.quantity);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new ApiError(
        400,
        `Quantity must be a positive whole number at index ${i}`
      );
    }

    // Merge quantities if the same product appears multiple times in the cart
    const existingQty = mergedMap.get(catalogItemId) || 0;
    mergedMap.set(catalogItemId, existingQty + quantity);
  }

  return Array.from(mergedMap, ([catalogItemId, quantity]) => ({
    catalogItemId,
    quantity,
  }));
};

/**
 * Maps a settled payment method to its double-entry ledger account name.
 */
export const getPaymentAssetAccount = (paymentMethod) => {
  const account = PAYMENT_ACCOUNT_MAP[paymentMethod];
  if (!account) {
    throw new ApiError(
      400,
      `Payment method must be one of: ${SETTLED_PAYMENT_METHODS.join(", ")}`
    );
  }
  return account;
};

/**
 * Maps an expense category enum to a standardized ledger debit account name.
 */
export const getExpenseAccount = (category) => {
  if (!VALID_EXPENSE_CATEGORIES.includes(category)) {
    throw new ApiError(
      400,
      `Invalid expense category. Allowed values: ${VALID_EXPENSE_CATEGORIES.join(", ")}`
    );
  }
  return `EXPENSE_${category}`;
};

/**
 * Generates a unique LedgerEvent transactionId.
 * Passing a deterministicKey (like invoiceId) enforces a DB-level unique lock
 * against double-payment or double-refund race conditions.
 */
export const generateTransactionId = (prefix, deterministicKey = null) => {
  const cleanPrefix = String(prefix).trim().toUpperCase();

  if (deterministicKey) {
    return `${cleanPrefix}-${String(deterministicKey).trim()}`;
  }

  const randomHex = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `${cleanPrefix}-${Date.now()}-${randomHex}`;
};

/**
 * Dynamically checks if an invoice is overdue without relying on cron jobs.
 */
export const isInvoiceOverdue = (invoice, now = new Date()) => {
  if (!invoice) return false;
  if (invoice.status === "OVERDUE") return true;

  if (invoice.status === "PENDING" && invoice.dueDate) {
    const dueTime = new Date(invoice.dueDate).getTime();
    return !Number.isNaN(dueTime) && dueTime < now.getTime();
  }

  return false;
};

/**
 * Formats an invoice record for API responses:
 * converts Prisma Decimal fields to numbers and injects dynamic overdue/refund flags.
 */
export const enrichInvoice = (
  invoice,
  { isRefunded = false, now = new Date() } = {}
) => {
  if (!invoice) return null;

  const overdue = isInvoiceOverdue(invoice, now);
  const netPayable = roundCurrency(invoice.netPayable);

  const enriched = {
    ...invoice,
    totalAmount: roundCurrency(invoice.totalAmount),
    discountAmount: roundCurrency(invoice.discountAmount),
    netPayable,
    isOverdue: overdue,
    effectiveStatus: overdue ? "OVERDUE" : invoice.status,
    isRefunded: Boolean(isRefunded),
    isRefundEntry: netPayable < 0,
  };

  // Convert nested InvoiceItem Decimal fields if included in the query
  if (Array.isArray(invoice.items)) {
    enriched.items = invoice.items.map((lineItem) => ({
      ...lineItem,
      unitPrice: roundCurrency(lineItem.unitPrice),
      subTotal: roundCurrency(lineItem.subTotal),
    }));
  }

  return enriched;
};

/**
 * Parses and validates optional startDate and endDate query filters for Prisma.
 * Automatically expands date-only endDate (YYYY-MM-DD) to include the full day.
 */
export const parseDateRange = (startDate, endDate) => {
  if (!startDate && !endDate) {
    return null;
  }

  const rangeFilter = {};

  if (startDate) {
    const parsedStart = new Date(startDate);
    if (Number.isNaN(parsedStart.getTime())) {
      throw new ApiError(400, "Invalid startDate format");
    }
    rangeFilter.gte = parsedStart;
  }

  if (endDate) {
    const parsedEnd = new Date(endDate);
    if (Number.isNaN(parsedEnd.getTime())) {
      throw new ApiError(400, "Invalid endDate format");
    }

    // If caller sends a date-only string like "2026-12-21", include until 23:59:59.999 UTC
    if (typeof endDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(endDate.trim())) {
      parsedEnd.setUTCHours(23, 59, 59, 999);
    }

    rangeFilter.lte = parsedEnd;
  }

  if (rangeFilter.gte && rangeFilter.lte && rangeFilter.gte > rangeFilter.lte) {
    throw new ApiError(400, "startDate cannot be later than endDate");
  }

  return rangeFilter;
};
