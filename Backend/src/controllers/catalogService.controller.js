import { ItemType, UserRole,prisma } from "@prisma/client";
import prisma from "../index.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import {getDeadStockCutoffDate,enrichCatalogItem } from "../service/catalog.service.js"

import {
  uploadOnCloudinary,
  deleteFromCloudinary,
} from "../utils/Cloudinary.js";


export const addCatalogItem = asyncHandler(async (req, res) => {
  const tenantId = req.tenantId || req.user.tenantId;
  const { id: userId, role } = req.user;
  const localFilePath = req.file?.path || null;

  const {
    name,
    sku,
    price,
    itemType,
    stock,
    bountyAmount,
    branchId: bodyBranchId,
  } = req.body;

  // Validate and clean basic text fields
  const trimmedName = typeof name === "string" ? name.trim() : "";
  const normalizedSku = typeof sku === "string" ? sku.trim().toUpperCase() : "";

  if (!trimmedName || !normalizedSku) {
    throw new ApiError(400, "Item name and SKU are required.");
  }

  // Validate itemType directly against Prisma ItemType enum
  const allowedItemTypes = Object.values(ItemType);
  if (!itemType || !allowedItemTypes.includes(itemType)) {
    throw new ApiError(
      400,
      `Invalid itemType. Allowed values are: ${allowedItemTypes.join(", ")}.`
    );
  }

  // Parse and validate numeric fields (form-data sends values as strings)
  const parsedPrice = Number(price);
  if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
    throw new ApiError(400, "Price must be a valid number greater than 0.");
  }

  // Dead-stock bounty applies only to physical goods; force 0 for digital services
  let finalBountyAmount = 0;
  if (itemType === ItemType.PHYSICAL_GOOD) {
    const parsedBounty =
      bountyAmount === undefined || bountyAmount === null || bountyAmount === ""
        ? 0
        : Number(bountyAmount);

    if (!Number.isFinite(parsedBounty) || parsedBounty < 0) {
      throw new ApiError(
        400,
        "Bounty amount must be a valid non-negative number."
      );
    }

    if (parsedBounty > parsedPrice) {
      throw new ApiError(400, "Bounty amount cannot exceed the item price.");
    }

    finalBountyAmount = parsedBounty;
  }

  // Step 3: Authorize and resolve branchId based on user role
  let resolvedBranchId = null;

  if (role === UserRole.BRANCH_MANAGER) {
    // Verify the manager's assigned branch directly from the database
    const managedBranch = await prisma.branch.findFirst({
      where: {
        tenantId,
        managerId: userId,
      },
      select: { id: true },
    });

    if (!managedBranch) {
      throw new ApiError(
        403,
        "You are not assigned as a manager to any active branch."
      );
    }

    // Block manager from adding items to another branch
    if (bodyBranchId && bodyBranchId.trim() !== managedBranch.id) {
      throw new ApiError(
        403,
        "Branch managers can only add items to their own assigned branch."
      );
    }

    resolvedBranchId = managedBranch.id;
  } else if (role === UserRole.ORG_OWNER) {
    const cleanBranchId =
      typeof bodyBranchId === "string" && bodyBranchId.trim() !== ""
        ? bodyBranchId.trim()
        : null;

    // Physical products must belong to a branch for stock and POS tracking
    if (itemType === ItemType.PHYSICAL_GOOD && !cleanBranchId) {
      throw new ApiError(
        400,
        "branchId is required when adding a PHYSICAL_GOOD."
      );
    }

    // Verify the branch belongs to this tenant (prevents cross-tenant access)
    if (cleanBranchId) {
      const targetBranch = await prisma.branch.findFirst({
        where: {
          id: cleanBranchId,
          tenantId,
        },
        select: { id: true },
      });

      if (!targetBranch) {
        throw new ApiError(404, "Target branch not found in your organization.");
      }

      resolvedBranchId = targetBranch.id;
    }
  } else {
    throw new ApiError(403, "You are not authorized to add catalog items.");
  }

  // Step 4: Set stock and restock timestamp rules based on itemType
  let finalStock = null;
  let finalLastRestockedAt = null;

  if (itemType === ItemType.PHYSICAL_GOOD) {
    if (stock === undefined || stock === null || stock === "") {
      throw new ApiError(
        400,
        "Initial stock quantity is required for PHYSICAL_GOOD."
      );
    }

    const parsedStock = Number(stock);
    if (!Number.isInteger(parsedStock) || parsedStock < 0) {
      throw new ApiError(400, "Stock must be a valid non-negative integer.");
    }

    finalStock = parsedStock;
    // Start restock timer only when actual stock is added
    finalLastRestockedAt = parsedStock > 0 ? new Date() : null;
  } else {
    // Digital services do not track stock or restock dates
    finalStock = null;
    finalLastRestockedAt = null;
  }

  // Step 5: Check for duplicate SKU in the same tenant and branch scope
  const existingItem = await prisma.catalogItem.findFirst({
    where: {
      tenantId,
      branchId: resolvedBranchId,
      sku: {
        equals: normalizedSku,
        mode: "insensitive",
      },
    },
    select: { id: true },
  });

  if (existingItem) {
    throw new ApiError(
      409,
      `An item with SKU '${normalizedSku}' already exists in this scope.`
    );
  }

  // Step 6: Upload optional image to Cloudinary (local temp file is auto-cleaned)
  let uploadedImageUrl = null;
  let uploadedPublicId = null;
  let uploadedResourceType = null;

  if (localFilePath) {
    const cloudinaryResponse = await uploadOnCloudinary(
      localFilePath,
      "catalog"
    );

    if (!cloudinaryResponse?.secure_url) {
      throw new ApiError(500, "Failed to upload item image to cloud storage.");
    }

    uploadedImageUrl = cloudinaryResponse.secure_url;
    uploadedPublicId = cloudinaryResponse.public_id;
    uploadedResourceType = cloudinaryResponse.resource_type;
  }

  // Step 7: Save CatalogItem and AuditLog atomically, rollback image if DB fails
  try {
    const createdItem = await prisma.$transaction(async (tx) => {
      const newItem = await tx.catalogItem.create({
        data: {
          tenantId,
          branchId: resolvedBranchId,
          name: trimmedName,
          sku: normalizedSku,
          price: parsedPrice,
          itemType,
          stock: finalStock,
          lastRestockedAt: finalLastRestockedAt,
          bountyAmount: finalBountyAmount,
          imageUrl: uploadedImageUrl,
        },
        include: {
          branch: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          userId,
          action: "CATALOG_ITEM_CREATED",
          targetResource: `CatalogItem:${newItem.id} (SKU: ${newItem.sku})`,
        },
      });

      return newItem;
    });

    return res
      .status(201)
      .json(
        new ApiResponse(
          201,
          createdItem,
          `${itemType === ItemType.PHYSICAL_GOOD ? "Product" : "Service"} added to catalog successfully.`
        )
      );
  } catch (dbError) {
    // Delete uploaded image from Cloudinary if database transaction fails
    if (uploadedPublicId) {
      await deleteFromCloudinary(uploadedPublicId, uploadedResourceType);
    }
    throw dbError;
  }
});

export const getCatalogItems = asyncHandler(async (req, res) => {
  const tenantId = req.tenantId || req.user.tenantId;
  const { id: userId, role } = req.user;

  const {
    search,
    itemType,
    branchId: queryBranchId,
    onlyDeadStock,
    lowStock,
    lowStockThreshold,
    page,
    limit,
  } = req.query;

  // Local helper to strictly parse boolean query strings ("true" / "false")
  const parseQueryBoolean = (value, fieldName) => {
    if (value === undefined || value === null || value === "") {
      return false;
    }

    if (typeof value === "boolean") {
      return value;
    }

    const normalized = String(value).trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;

    throw new ApiError(
      400,
      `Invalid '${fieldName}' value. Expected 'true' or 'false'.`
    );
  };

  // Safe Math.max pagination and reference timestamps
  const rawPage = parseInt(page, 10);
  const currentPage = Number.isNaN(rawPage) ? 1 : Math.max(1, rawPage);

  const rawLimit = parseInt(limit, 10);
  const itemsPerPage = Number.isNaN(rawLimit)
    ? 10
    : Math.min(100, Math.max(1, rawLimit));

  const skip = (currentPage - 1) * itemsPerPage;

  const now = new Date();
  const deadStockCutoffDate = getDeadStockCutoffDate(now);

  // Strict query parameter validation
  let normalizedItemType = null;
  if (itemType !== undefined && String(itemType).trim() !== "") {
    const cleanType = String(itemType).trim().toUpperCase();
    const allowedTypes = Object.values(ItemType);

    if (!allowedTypes.includes(cleanType)) {
      throw new ApiError(
        400,
        `Invalid itemType. Allowed values are: ${allowedTypes.join(", ")}.`
      );
    }
    normalizedItemType = cleanType;
  }

  const isOnlyDeadStock = parseQueryBoolean(onlyDeadStock, "onlyDeadStock");
  const isLowStock = parseQueryBoolean(lowStock, "lowStock");

  let parsedLowStockThreshold = DEFAULT_LOW_STOCK_THRESHOLD;
  if (
    lowStockThreshold !== undefined &&
    lowStockThreshold !== null &&
    String(lowStockThreshold).trim() !== ""
  ) {
    const numThreshold = Number(lowStockThreshold);
    if (!Number.isInteger(numThreshold) || numThreshold < 0) {
      throw new ApiError(
        400,
        "lowStockThreshold must be a valid non-negative integer."
      );
    }
    parsedLowStockThreshold = numThreshold;
  }

  const cleanBranchId =
    typeof queryBranchId === "string" && queryBranchId.trim() !== ""
      ? queryBranchId.trim()
      : null;

  // Step 3: Build master AND conditions with role-based branch isolation
  const andConditions = [{ tenantId }];

  if (role === UserRole.ORG_OWNER || role === UserRole.HR) {
    // Owner and HR can view all branches or filter by a specific tenant branch
    if (cleanBranchId) {
      const targetBranch = await prisma.branch.findFirst({
        where: {
          id: cleanBranchId,
          tenantId,
        },
        select: { id: true },
      });

      if (!targetBranch) {
        throw new ApiError(404, "Target branch not found in your organization.");
      }

      andConditions.push({ branchId: targetBranch.id });
    }
  } else if (role === UserRole.BRANCH_MANAGER) {
    // Zero-Trust: Verify manager's assigned branch directly from DB
    const managedBranch = await prisma.branch.findFirst({
      where: {
        tenantId,
        managerId: userId,
      },
      select: { id: true },
    });

    if (!managedBranch) {
      throw new ApiError(
        403,
        "You are not assigned as a manager to any active branch."
      );
    }

    // Block cross-branch access attempts
    if (cleanBranchId && cleanBranchId !== managedBranch.id) {
      throw new ApiError(
        403,
        "Branch managers can only view catalog items for their own branch."
      );
    }

    // Show own branch inventory + global company services (branchId: null)
    andConditions.push({
      OR: [{ branchId: managedBranch.id }, { branchId: null }],
    });
  } else if (role === UserRole.STAFF) {
    // Zero-Trust: Fetch current branch assignment directly from DB
    const staffUser = await prisma.user.findFirst({
      where: {
        id: userId,
        tenantId,
      },
      select: { branchId: true },
    });

    if (!staffUser) {
      throw new ApiError(404, "Staff profile not found.");
    }

    // Block staff from querying any branch other than their assigned branch
    if (cleanBranchId && cleanBranchId !== staffUser.branchId) {
      throw new ApiError(
        403,
        "You can only view catalog items for your assigned branch."
      );
    }

    if (staffUser.branchId) {
      andConditions.push({
        OR: [{ branchId: staffUser.branchId }, { branchId: null }],
      });
    } else {
      // Unassigned staff (e.g., agency/corporate) only see global items
      andConditions.push({ branchId: null });
    }
  } else {
    throw new ApiError(403, "You are not authorized to view catalog items.");
  }

  // Step 4: Push search, itemType, dead-stock, and low-stock filters
  const trimmedSearch = typeof search === "string" ? search.trim() : "";
  if (trimmedSearch) {
    andConditions.push({
      OR: [
        { name: { contains: trimmedSearch, mode: "insensitive" } },
        { sku: { contains: trimmedSearch, mode: "insensitive" } },
      ],
    });
  }

  if (normalizedItemType) {
    andConditions.push({ itemType: normalizedItemType });
  }

  if (isOnlyDeadStock) {
    andConditions.push({
      itemType: ItemType.PHYSICAL_GOOD,
      stock: { gt: 0 },
      lastRestockedAt: { lte: deadStockCutoffDate },
    });
  }

  if (isLowStock) {
    andConditions.push({
      itemType: ItemType.PHYSICAL_GOOD,
      stock: {
        not: null,
        lte: parsedLowStockThreshold,
      },
    });
  }

  const whereClause = { AND: andConditions };

  // Step 5: Choose context-aware sorting and run parallel DB queries
  let orderBy = { createdAt: "desc" };
  if (isOnlyDeadStock) {
    // Oldest untouched stock first so staff can prioritize clearing it
    orderBy = { lastRestockedAt: "asc" };
  } else if (isLowStock) {
    // Lowest or out-of-stock items first for urgent restocking
    orderBy = { stock: "asc" };
  }

  const [rawItems, totalRecords] = await Promise.all([
    prisma.catalogItem.findMany({
      where: whereClause,
      skip,
      take: itemsPerPage,
      orderBy,
      include: {
        branch: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    }),
    prisma.catalogItem.count({
      where: whereClause,
    }),
  ]);

  // Step 6: Inject dynamic dead-stock, bounty, and low-stock flags
  const list = rawItems.map((item) =>
    enrichCatalogItem(item, {
      referenceDate: now,
      cutoffDate: deadStockCutoffDate,
      lowStockThreshold: parsedLowStockThreshold,
    })
  );

  // Step 7: Build uniform paginated ApiResponse payload
  const totalPages = Math.ceil(totalRecords / itemsPerPage);

  const responsePayload = {
    list,
    pagination: {
      totalRecords,
      totalPages,
      currentPage,
      limit: itemsPerPage,
    },
  };

  return res
    .status(200)
    .json(
      new ApiResponse(
        200,
        responsePayload,
        "Catalog items fetched successfully."
      )
    );
});

export const getCatalogItemById = asyncHandler(async (req, res) => {

  const tenantId = req.tenantId || req.user.tenantId;
  const { id: userId, role } = req.user;
  const { itemId } = req.params;
  const { lowStockThreshold } = req.query;

  // Validate itemId UUID format before querying the database
  const cleanItemId = typeof itemId === "string" ? itemId.trim() : "";
  const UUID_REGEX =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  if (!cleanItemId || !UUID_REGEX.test(cleanItemId)) {
    throw new ApiError(400, "Invalid catalog item ID format.");
  }

  // Validate optional lowStockThreshold query parameter
  let parsedLowStockThreshold = DEFAULT_LOW_STOCK_THRESHOLD;
  if (
    lowStockThreshold !== undefined &&
    lowStockThreshold !== null &&
    String(lowStockThreshold).trim() !== ""
  ) {
    const numThreshold = Number(lowStockThreshold);
    if (!Number.isInteger(numThreshold) || numThreshold < 0) {
      throw new ApiError(
        400,
        "lowStockThreshold must be a valid non-negative integer."
      );
    }
    parsedLowStockThreshold = numThreshold;
  }

  // Fetch tenant-scoped item with branch details and invoice usage count
  const item = await prisma.catalogItem.findFirst({
    where: {
      id: cleanItemId,
      tenantId,
    },
    include: {
      branch: {
        select: {
          id: true,
          name: true,
          location: true,
          contactNumber: true,
        },
      },
      _count: {
        select: {
          invoiceItems: true,
        },
      },
    },
  });

  if (!item) {
    throw new ApiError(404, "Catalog item not found.");
  }

  // Enforce Zero-Trust role and branch isolation
  if (role === UserRole.ORG_OWNER || role === UserRole.HR) {
    // Owner and HR have full read visibility within their tenant
  } else if (role === UserRole.BRANCH_MANAGER) {
    const managedBranch = await prisma.branch.findFirst({
      where: {
        tenantId,
        managerId: userId,
      },
      select: { id: true },
    });

    if (!managedBranch) {
      throw new ApiError(
        403,
        "You are not assigned as a manager to any active branch."
      );
    }

    // Allow own branch items and global services (branchId: null); block other branches
    if (item.branchId !== null && item.branchId !== managedBranch.id) {
      throw new ApiError(
        403,
        "Branch managers can only view catalog items for their own branch."
      );
    }
  } else if (role === UserRole.STAFF) {
    const staffUser = await prisma.user.findFirst({
      where: {
        id: userId,
        tenantId,
      },
      select: { branchId: true },
    });

    if (!staffUser) {
      throw new ApiError(404, "Staff profile not found.");
    }

    // Allow own branch items and global services (branchId: null); block other branches
    if (item.branchId !== null && item.branchId !== staffUser.branchId) {
      throw new ApiError(
        403,
        "You can only view catalog items for your assigned branch."
      );
    }
  } else {
    throw new ApiError(403, "You are not authorized to view this catalog item.");
  }

  // Inject dynamic dead-stock, active bounty, and low-stock flags
  const now = new Date();
  const deadStockCutoffDate = getDeadStockCutoffDate(now);

  const enrichedItem = enrichCatalogItem(item, {
    referenceDate: now,
    cutoffDate: deadStockCutoffDate,
    lowStockThreshold: parsedLowStockThreshold,
  });

  // Replace raw Prisma _count with clean frontend-friendly fields
  const { _count, ...cleanItem } = enrichedItem;
  const salesUsageCount = _count?.invoiceItems ?? 0;

  const finalPayload = {
    ...cleanItem,
    salesUsageCount,
    isDeletable: salesUsageCount === 0,
  };

  return res
    .status(200)
    .json(
      new ApiResponse(
        200,
        finalPayload,
        "Catalog item fetched successfully."
      )
    );
}); 

export const updateCatalogItem = asyncHandler(async (req, res) => {
  const tenantId = req.tenantId || req.user.tenantId;
  const { id: userId, role } = req.user;
  const itemId = req.params.itemId?.trim();
  const localFilePath = req.file?.path || null;

  if (!itemId) {
    throw new ApiError(400, "Catalog item ID is required.");
  }

  if (role !== UserRole.ORG_OWNER && role !== UserRole.BRANCH_MANAGER) {
    throw new ApiError(403, "You are not authorized to update catalog items.");
  }

  // Block fields that have dedicated workflows or cannot change after creation
  const blockedFields = ["itemType", "stock", "lastRestockedAt", "branchId"];
  const sentBlockedField = blockedFields.find(
    (field) => req.body[field] !== undefined
  );
  if (sentBlockedField) {
    throw new ApiError(
      400,
      `'${sentBlockedField}' cannot be updated from this endpoint.`
    );
  }

  //Fetch tenant-scoped item and verify branch manager ownership
  const existingItem = await prisma.catalogItem.findFirst({
    where: {
      id: itemId,
      tenantId,
    },
  });

  if (!existingItem) {
    throw new ApiError(404, "Catalog item not found.");
  }

  if (role === UserRole.BRANCH_MANAGER) {
    const managedBranch = await prisma.branch.findFirst({
      where: {
        tenantId,
        managerId: userId,
      },
      select: { id: true },
    });

    // Block if unassigned, wrong branch, or global service (branchId: null)
    if (!managedBranch || existingItem.branchId !== managedBranch.id) {
      throw new ApiError(
        403,
        "Branch managers can only update items belonging to their own branch."
      );
    }
  }

  // Build dynamic update payload only for fields sent in the request
  const { name, sku, price, bountyAmount } = req.body;
  const updateData = {};

  if (name !== undefined) {
    const trimmedName = String(name).trim();
    if (!trimmedName) {
      throw new ApiError(400, "Item name cannot be empty.");
    }
    updateData.name = trimmedName;
  }

  if (sku !== undefined) {
    const normalizedSku = String(sku).trim().toUpperCase();
    if (!normalizedSku) {
      throw new ApiError(400, "SKU cannot be empty.");
    }
    updateData.sku = normalizedSku;
  }

  if (price !== undefined) {
    const parsedPrice = Number(price);
    if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
      throw new ApiError(400, "Price must be a valid number greater than 0.");
    }
    updateData.price = parsedPrice;
  }

  if (bountyAmount !== undefined) {
    const parsedBounty = Number(bountyAmount);
    if (!Number.isFinite(parsedBounty) || parsedBounty < 0) {
      throw new ApiError(
        400,
        "Bounty amount must be a valid non-negative number."
      );
    }

    if (
      existingItem.itemType === ItemType.DIGITAL_SERVICE &&
      parsedBounty > 0
    ) {
      throw new ApiError(
        400,
        "Digital services cannot have a dead-stock bounty amount."
      );
    }

    updateData.bountyAmount = parsedBounty;
  }

  // Reject empty update requests before hitting DB or Cloudinary
  if (Object.keys(updateData).length === 0 && !localFilePath) {
    throw new ApiError(400, "Provide at least one field or image to update.");
  }

  // Cross-field check: effective bounty must never exceed effective price
  const effectivePrice = updateData.price ?? Number(existingItem.price);
  const effectiveBounty =
    updateData.bountyAmount ?? Number(existingItem.bountyAmount);

  if (effectiveBounty > effectivePrice) {
    throw new ApiError(400, "Bounty amount cannot exceed the item price.");
  }

  // Check duplicate SKU only if SKU actually changed
  if (updateData.sku && updateData.sku !== existingItem.sku.toUpperCase()) {
    const duplicateSkuItem = await prisma.catalogItem.findFirst({
      where: {
        tenantId,
        branchId: existingItem.branchId,
        id: { not: existingItem.id },
        sku: {
          equals: updateData.sku,
          mode: "insensitive",
        },
      },
      select: { id: true },
    });

    if (duplicateSkuItem) {
      throw new ApiError(
        409,
        `An item with SKU '${updateData.sku}' already exists in this scope.`
      );
    }
  }

  //Safe-Swap Cloudinary upload (only after all checks pass)
  let uploadedImage = null;

  if (localFilePath) {
    uploadedImage = await uploadOnCloudinary(localFilePath, "catalog");

    if (!uploadedImage?.secure_url) {
      throw new ApiError(500, "Failed to upload new item image.");
    }

    updateData.imageUrl = uploadedImage.secure_url;
  }

  // Save update and AuditLog atomically; rollback new image on DB failure
  let updatedItem;
  try {
    updatedItem = await prisma.$transaction(async (tx) => {
      const savedItem = await tx.catalogItem.update({
        where: { id: existingItem.id },
        data: updateData,
        include: {
          branch: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          userId,
          action: "CATALOG_ITEM_UPDATED",
          targetResource: `CatalogItem:${savedItem.id} (Fields: ${Object.keys(updateData).join(", ")})`,
        },
      });

      return savedItem;
    });
  } catch (dbError) {
    // Delete newly uploaded image so old image remains intact
    if (uploadedImage?.public_id) {
      await deleteFromCloudinary(
        uploadedImage.public_id,
        uploadedImage.resource_type
      );
    }
    throw dbError;
  }

  // Delete old image asynchronously (non-blocking) after DB commit succeeds
  if (uploadedImage && existingItem.imageUrl) {
    deleteFromCloudinary(existingItem.imageUrl);
  }

  return res
    .status(200)
    .json(
      new ApiResponse(
        200,
        enrichCatalogItem(updatedItem),
        "Catalog item updated successfully."
      )
    );
});

export const updateCatalogStock = asyncHandler(async (req, res) => {
  const tenantId = req.tenantId || req.user.tenantId;
  const { id: userId, role } = req.user;
  const itemId = req.params.itemId?.trim();
  const { action, quantity, reason } = req.body || {};

  // Validate ID, role, action mode, and integer quantity
  if (!itemId) {
    throw new ApiError(400, "Catalog item ID is required.");
  }

  if (role !== UserRole.ORG_OWNER && role !== UserRole.BRANCH_MANAGER) {
    throw new ApiError(403, "You are not authorized to update stock.");
  }

  const normalizedAction = String(action || "").trim().toUpperCase();
  const allowedActions = ["RESTOCK", "DEDUCT", "SET"];

  if (!allowedActions.includes(normalizedAction)) {
    throw new ApiError(
      400,
      `Invalid action. Allowed values are: ${allowedActions.join(", ")}.`
    );
  }

  const rawQuantity = typeof quantity === "string" ? quantity.trim() : quantity;
  const parsedQuantity =
    rawQuantity === "" || rawQuantity === null || typeof rawQuantity === "boolean"
      ? NaN
      : Number(rawQuantity);

  if (!Number.isInteger(parsedQuantity)) {
    throw new ApiError(400, "Quantity must be a valid integer.");
  }

  if (normalizedAction === "SET" && parsedQuantity < 0) {
    throw new ApiError(400, "Stock quantity cannot be negative for SET mode.");
  }

  if (normalizedAction !== "SET" && parsedQuantity <= 0) {
    throw new ApiError(
      400,
      `Quantity must be greater than 0 for ${normalizedAction} mode.`
    );
  }

  const cleanReason = typeof reason === "string" ? reason.trim() : "";

  // Fetch tenant-scoped item, verify physical type, and enforce branch ownership
  const existingItem = await prisma.catalogItem.findFirst({
    where: {
      id: itemId,
      tenantId,
    },
  });

  if (!existingItem) {
    throw new ApiError(404, "Catalog item not found.");
  }

  if (existingItem.itemType !== ItemType.PHYSICAL_GOOD) {
    throw new ApiError(
      400,
      "Stock updates are only allowed for physical goods."
    );
  }

  if (role === UserRole.BRANCH_MANAGER) {
    const managedBranch = await prisma.branch.findFirst({
      where: {
        tenantId,
        managerId: userId,
      },
      select: { id: true },
    });

    if (!managedBranch || existingItem.branchId !== managedBranch.id) {
      throw new ApiError(
        403,
        "Branch managers can only update stock for items in their own branch."
      );
    }
  }

  // Execute concurrency-safe stock update and AuditLog atomically
  const now = new Date();
  const branchSelect = {
    branch: {
      select: {
        id: true,
        name: true,
      },
    },
  };

  const updatedItem = await prisma.$transaction(async (tx) => {
    let savedItem;
    let previousStock;

    if (normalizedAction === "RESTOCK") {
      // Handle legacy null stock safely; otherwise increment atomically and reset dead-stock clock
      savedItem = await tx.catalogItem.update({
        where: { id: existingItem.id },
        data: {
          stock:
            existingItem.stock === null
              ? parsedQuantity
              : { increment: parsedQuantity },
          lastRestockedAt: now,
        },
        include: branchSelect,
      });

      previousStock = savedItem.stock - parsedQuantity;
    } else if (normalizedAction === "DEDUCT") {
      // Atomic conditional decrement prevents negative stock under concurrent sales
      const deductResult = await tx.catalogItem.updateMany({
        where: {
          id: existingItem.id,
          tenantId,
          stock: { gte: parsedQuantity },
        },
        data: {
          stock: { decrement: parsedQuantity },
        },
      });

      if (deductResult.count === 0) {
        throw new ApiError(
          400,
          `Insufficient stock. Available stock is less than ${parsedQuantity}.`
        );
      }

      savedItem = await tx.catalogItem.findUnique({
        where: { id: existingItem.id },
        include: branchSelect,
      });

      previousStock = savedItem.stock + parsedQuantity;
    } else {
      // SET mode: reset lastRestockedAt only if audited stock increased
      previousStock = existingItem.stock ?? 0;
      const setData = { stock: parsedQuantity };

      if (parsedQuantity > previousStock) {
        setData.lastRestockedAt = now;
      }

      savedItem = await tx.catalogItem.update({
        where: { id: existingItem.id },
        data: setData,
        include: branchSelect,
      });
    }

    const reasonText = cleanReason ? ` | Reason: ${cleanReason}` : "";
    await tx.auditLog.create({
      data: {
        tenantId,
        userId,
        action: "CATALOG_STOCK_UPDATED",
        targetResource: `CatalogItem:${savedItem.id} | Mode:${normalizedAction} | Qty:${parsedQuantity} | Stock:${previousStock} to ${savedItem.stock}${reasonText}`,
      },
    });

    return savedItem;
  });

  // Return dynamically enriched item so dead-stock and low-stock flags update immediately
  return res
    .status(200)
    .json(
      new ApiResponse(
        200,
        enrichCatalogItem(updatedItem),
        "Catalog item stock updated successfully."
      )
    );
});

export const deleteCatalogItem = asyncHandler(async (req, res) => {
  const tenantId = req.tenantId || req.user.tenantId;
  const { id: userId, role } = req.user;
  const itemId = req.params.itemId?.trim();

  // Validate item ID and role
  if (!itemId) {
    throw new ApiError(400, "Catalog item ID is required.");
  }

  if (role !== UserRole.ORG_OWNER && role !== UserRole.BRANCH_MANAGER) {
    throw new ApiError(403, "You are not authorized to delete catalog items.");
  }

  //  Fetch tenant-scoped item with invoice usage count and verify branch ownership
  const existingItem = await prisma.catalogItem.findFirst({
    where: {
      id: itemId,
      tenantId,
    },
    include: {
      _count: {
        select: {
          invoiceItems: true,
        },
      },
    },
  });

  if (!existingItem) {
    throw new ApiError(404, "Catalog item not found.");
  }

  if (role === UserRole.BRANCH_MANAGER) {
    const managedBranch = await prisma.branch.findFirst({
      where: {
        tenantId,
        managerId: userId,
      },
      select: { id: true },
    });

    // Block if unassigned, wrong branch, or global service (branchId: null)
    if (!managedBranch || existingItem.branchId !== managedBranch.id) {
      throw new ApiError(
        403,
        "Branch managers can only delete items belonging to their own branch."
      );
    }
  }

  // Block deletion if item has invoice history or remaining physical stock
  if (existingItem._count.invoiceItems > 0) {
    throw new ApiError(
      409,
      "Cannot delete this item because it is already linked to existing invoices."
    );
  }

  if (
    existingItem.itemType === ItemType.PHYSICAL_GOOD &&
    (existingItem.stock ?? 0) > 0
  ) {
    throw new ApiError(
      400,
      "Cannot delete an item with active stock. Please deduct or set stock to 0 first."
    );
  }

  // Delete item and save AuditLog snapshot atomically
  const deletedSnapshot = `CatalogItem:${existingItem.id} | Name:${existingItem.name} | SKU:${existingItem.sku} | Type:${existingItem.itemType} | Price:${Number(existingItem.price)} | Branch:${existingItem.branchId || "GLOBAL"}`;

  try {
    await prisma.$transaction(async (tx) => {
      await tx.catalogItem.delete({
        where: { id: existingItem.id },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          userId,
          action: "CATALOG_ITEM_DELETED",
          targetResource: deletedSnapshot,
        },
      });
    });
  } catch (dbError) {
    // Handle race condition if an invoice linked this item right before delete
    if (dbError?.code === "P2003") {
      throw new ApiError(
        409,
        "Cannot delete this item because it was just linked to an invoice."
      );
    }

    // Handle race condition if a concurrent request already deleted this item
    if (dbError?.code === "P2025") {
      throw new ApiError(404, "Catalog item was already deleted.");
    }

    throw dbError;
  }

  // Delete Cloudinary image asynchronously (non-blocking) after DB commit
  if (existingItem.imageUrl) {
    deleteFromCloudinary(existingItem.imageUrl);
  }

  return res.status(200).json(
    new ApiResponse(
      200,
      {
        id: existingItem.id,
        name: existingItem.name,
        sku: existingItem.sku,
      },
      "Catalog item deleted successfully."
    )
  );
});












