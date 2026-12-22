import prisma from "../config/prisma.config.js";
import ApiError from "../utils/ApiError.js";
import ApiResponse from "../utils/ApiResponse.js";
import asyncHandler from "../utils/asyncHandler.js";
import {UUID_REGEX,
  VALID_INVOICE_TYPES,
  SETTLED_PAYMENT_METHODS,
  roundCurrency,
  normalizeAndMergeCartItems,
  getPaymentAssetAccount,
  generateTransactionId,
  enrichInvoice,} from "../service/billing.service.js"

export const createInvoice = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const tenantId = req.user.tenantId;
  const role = req.user.role;

  const {
    invoiceType,
    items,
    clientName,
    clientPhone,
    clientEmail,
    discountAmount,
  } = req.body;

  // Use let so we can clean or set default values based on POS vs B2B
  let paymentMethod = req.body.paymentMethod;
  let dueDate = req.body.dueDate;
  let branchId = req.body.branchId;

  // Basic Input Validation
  if (!VALID_INVOICE_TYPES.includes(invoiceType)) {
    throw new ApiError(400, "invoiceType must be POS_RECEIPT or B2B_INVOICE");
  }

  // Clean cart items and merge duplicate product IDs
  const cartItems = normalizeAndMergeCartItems(items);

  // Validate discount (default is 0)
  let discount = 0;
  if (discountAmount !== undefined) {
    if (
      typeof discountAmount === "boolean" ||
      discountAmount === null ||
      discountAmount === ""
    ) {
      throw new ApiError(400, "Invalid discountAmount");
    }

    const num = Number(discountAmount);
    if (!Number.isFinite(num) || num < 0) {
      throw new ApiError(400, "discountAmount must be 0 or greater");
    }
    discount = roundCurrency(num);
  }

  // Clean optional client info
  const customerName = clientName ? String(clientName).trim() : null;
  const customerPhone = clientPhone ? String(clientPhone).trim() : null;
  const customerEmail = clientEmail
    ? String(clientEmail).trim().toLowerCase()
    : null;

  // Check POS vs B2B rules
  if (invoiceType === "POS_RECEIPT") {
    if (!SETTLED_PAYMENT_METHODS.includes(paymentMethod)) {
      throw new ApiError(
        400,
        "POS_RECEIPT requires paymentMethod: CASH, CARD, or BANK_TRANSFER"
      );
    }
    dueDate = null;
  } else {
    // B2B_INVOICE rules
    if (!customerName) {
      throw new ApiError(400, "clientName is required for B2B_INVOICE");
    }
    if (!dueDate) {
      throw new ApiError(400, "dueDate is required for B2B_INVOICE");
    }

    const parsedDate = new Date(dueDate);
    if (Number.isNaN(parsedDate.getTime())) {
      throw new ApiError(400, "Invalid dueDate format");
    }
    dueDate = parsedDate;

    if (paymentMethod && paymentMethod !== "UNPAID") {
      throw new ApiError(400, "B2B_INVOICE must start as UNPAID");
    }
    paymentMethod = "UNPAID";
  }

  // Find & Verify Target Branch
  if (branchId && typeof branchId === "string") {
    branchId = branchId.trim();
  }

  if (role === "ORG_OWNER") {
    if (!branchId || !UUID_REGEX.test(branchId)) {
      throw new ApiError(400, "Valid branchId is required for ORG_OWNER");
    }

    const branch = await prisma.branch.findFirst({
      where: { id: branchId, tenantId },
      select: { id: true },
    });

    if (!branch) {
      throw new ApiError(404, "Branch not found in your organization");
    }
  } else {
    // For STAFF or BRANCH_MANAGER, always verify real branch from DB
    const currentUser = await prisma.user.findFirst({
      where: { id: userId, tenantId },
      select: { branchId: true, status: true },
    });

    if (!currentUser || currentUser.status !== "ACTIVE") {
      throw new ApiError(403, "Your account is not active");
    }

    if (!currentUser.branchId) {
      throw new ApiError(403, "You are not assigned to any branch");
    }

    // Block if they try to bill for another branch
    if (branchId && branchId !== currentUser.branchId) {
      throw new ApiError(403, "You cannot create invoices for another branch");
    }

    branchId = currentUser.branchId;
  }

  // Fetch All Catalog Items from Database

  const productIds = [];
  for (const item of cartItems) {
    productIds.push(item.catalogItemId);
  }

  const catalogItems = await prisma.catalogItem.findMany({
    where: {
      tenantId,
      id: { in: productIds },
    },
    select: {
      id: true,
      name: true,
      sku: true,
      price: true,
      itemType: true,
      stock: true,
      lastRestockedAt: true,
      bountyAmount: true,
      branchId: true,
    },
  });

  if (catalogItems.length !== productIds.length) {
    throw new ApiError(404, "One or more catalog items were not found");
  }

  // Store items in a simple lookup object by ID for easy access
  const catalogLookup = {};
  for (const item of catalogItems) {
    catalogLookup[item.id] = item;
  }

  // Calculate Prices, Stock List, and Dead-Stock Bounty

  let totalAmount = 0;
  let totalBounty = 0;
  const invoiceItemsToCreate = [];
  const physicalItems = [];

  for (const cartItem of cartItems) {
    const dbItem = catalogLookup[cartItem.catalogItemId];

    // Item must be a global service (branchId: null) or belong to this branch
    if (dbItem.branchId !== null && dbItem.branchId !== branchId) {
      throw new ApiError(
        403,
        `Item "${dbItem.name}" belongs to another branch`
      );
    }

    // Calculate line price using database price
    const unitPrice = roundCurrency(dbItem.price);
    const subTotal = roundCurrency(unitPrice * cartItem.quantity);
    totalAmount = roundCurrency(totalAmount + subTotal);

    invoiceItemsToCreate.push({
      catalogItemId: dbItem.id,
      quantity: cartItem.quantity,
      unitPrice,
      subTotal,
    });

    // Only physical goods need stock deduction
    if (dbItem.itemType === "PHYSICAL_GOOD") {
      physicalItems.push({
        id: dbItem.id,
        name: dbItem.name,
        quantity: cartItem.quantity,
      });
    }

    // Check dead-stock bounty for immediate POS sales
    if (invoiceType === "POS_RECEIPT") {
      const checkedItem = enrichCatalogItem(dbItem);
      if (checkedItem.isDeadStock && checkedItem.activeBountyAmount > 0) {
        const lineBounty = roundCurrency(
          checkedItem.activeBountyAmount * cartItem.quantity
        );
        totalBounty = roundCurrency(totalBounty + lineBounty);
      }
    }
  }

  if (discount > totalAmount) {
    throw new ApiError(400, "Discount cannot be greater than totalAmount");
  }

  const netPayable = roundCurrency(totalAmount - discount);

  // Sort physical items by ID to prevent database deadlocks during concurrent sales
  physicalItems.sort((a, b) => a.id.localeCompare(b.id));

  // Only salaried roles earn bounty (ORG_OWNER does not)
  const giveBounty =
    invoiceType === "POS_RECEIPT" && totalBounty > 0 && role !== "ORG_OWNER";

  // Shared Prisma include config to avoid repeating it
  const invoiceInclude = {
    branch: { select: { id: true, name: true } },
    items: {
      include: {
        catalogItem: {
          select: { id: true, name: true, sku: true, itemType: true },
        },
      },
    },
  };

  // Run Atomic Database Transaction

  const createdInvoice = await prisma.$transaction(async (tx) => {
    // Path A: POS_RECEIPT (paid now)
    if (invoiceType === "POS_RECEIPT") {
      // 1. Safely deduct stock for each physical item
      for (const item of physicalItems) {
        const updated = await tx.catalogItem.updateMany({
          where: {
            id: item.id,
            tenantId,
            branchId,
            itemType: "PHYSICAL_GOOD",
            stock: { gte: item.quantity },
          },
          data: {
            stock: { decrement: item.quantity },
          },
        });

        if (updated.count === 0) {
          throw new ApiError(400, `Not enough stock for "${item.name}"`);
        }
      }

      // Save PAID invoice and its items
      const invoice = await tx.invoice.create({
        data: {
          tenantId,
          branchId,
          creatorId: userId,
          clientName: customerName,
          clientPhone: customerPhone,
          clientEmail: customerEmail,
          invoiceType: "POS_RECEIPT",
          status: "PAID",
          totalAmount,
          discountAmount: discount,
          netPayable,
          paymentMethod,
          dueDate: null,
          items: { create: invoiceItemsToCreate },
        },
        include: invoiceInclude,
      });

      // Record POS revenue in ledger (skip if netPayable is 0)
      if (netPayable > 0) {
        await tx.ledgerEvent.create({
          data: {
            tenantId,
            transactionId: generateTransactionId("POS"),
            eventType: "POS_REVENUE",
            debitAccount: getPaymentAssetAccount(paymentMethod),
            creditAccount: "POS_SALES_REVENUE",
            amount: netPayable,
            referenceId: invoice.id,
          },
        });
      }

      //  Credit bounty to staff and log in ledger
      if (giveBounty) {
        await tx.user.update({
          where: { id: userId },
          data: { earnedCommission: { increment: totalBounty } },
        });

        await tx.ledgerEvent.create({
          data: {
            tenantId,
            transactionId: generateTransactionId("BOUNTY"),
            eventType: "BOUNTY_CREDITED",
            debitAccount: "COMMISSION_EXPENSE",
            creditAccount: "STAFF_COMMISSION_PAYABLE",
            amount: totalBounty,
            referenceId: invoice.id,
          },
        });
      }

      // Save audit log
      const bountyAmountLogged = giveBounty ? totalBounty : 0;
      await tx.auditLog.create({
        data: {
          tenantId,
          userId,
          action: "POS_INVOICE_CREATED",
          targetResource: `Invoice:${invoice.id} | NetPayable:${netPayable} | Bounty:${bountyAmountLogged}`,
        },
      });

      return invoice;
    }

    // Path B: B2B_INVOICE (pending payment, no stock or ledger hit)
    const invoice = await tx.invoice.create({
      data: {
        tenantId,
        branchId,
        creatorId: userId,
        clientName: customerName,
        clientPhone: customerPhone,
        clientEmail: customerEmail,
        invoiceType: "B2B_INVOICE",
        status: "PENDING",
        totalAmount,
        discountAmount: discount,
        netPayable,
        paymentMethod: "UNPAID",
        dueDate,
        items: { create: invoiceItemsToCreate },
      },
      include: invoiceInclude,
    });

    await tx.auditLog.create({
      data: {
        tenantId,
        userId,
        action: "B2B_INVOICE_CREATED",
        targetResource: `Invoice:${invoice.id} | NetPayable:${netPayable}`,
      },
    });

    return invoice;
  });

  // Format Response & Send Back
  const formattedInvoice = enrichInvoice(createdInvoice, {
    isRefunded: false,
  });

  const bountyAwarded = giveBounty ? totalBounty : 0;
  let successMessage = "B2B invoice created successfully";
  if (invoiceType === "POS_RECEIPT") {
    successMessage = "POS receipt created successfully";
  }

  return res.status(201).json(
    new ApiResponse(
      201,
      {
        invoice: formattedInvoice,
        bountyAwarded,
      },
      successMessage
    )
  );
});