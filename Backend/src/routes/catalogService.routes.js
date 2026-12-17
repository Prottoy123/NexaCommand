import { Router } from "express";
import {
  addCatalogItem,
  getCatalogItems,
  getCatalogItemById,
  updateCatalogItem,
  updateCatalogStock,
  deleteCatalogItem,
} from "../controllers/catalog.controller.js";
import { verifyJWT } from "../middlewares/userAuth.middleware.js";
import { isolateTenant } from "../middlewares/tenant.middleware.js";
import { restrictTo } from "../middlewares/role.middleware.js";
import { requireIdempotency } from "../middlewares/idempotency.middleware.js";
import { upload } from "../middlewares/multer.middleware.js";

const router = Router();

// Enforce authentication and multi-tenant isolation on all catalog routes
router.use(verifyJWT, isolateTenant);

router.post(
  "/add-item",
  restrictTo("ORG_OWNER", "BRANCH_MANAGER"),
  requireIdempotency({ ttlSeconds: 5, strict: false }),
  upload.single("image"),
  addCatalogItem
);

router.get(
  "/items",
  restrictTo("ORG_OWNER", "BRANCH_MANAGER", "STAFF", "HR"),
  getCatalogItems
);

router.get(
  "/items/:itemId",
  restrictTo("ORG_OWNER", "BRANCH_MANAGER", "STAFF", "HR"),
  getCatalogItemById
);

router.patch(
  "/items/:itemId",
  restrictTo("ORG_OWNER", "BRANCH_MANAGER"),
  upload.single("image"),
  updateCatalogItem
);

router.patch(
  "/update-stock/:itemId",
  restrictTo("ORG_OWNER", "BRANCH_MANAGER"),
  requireIdempotency({ ttlSeconds: 5, strict: true }),
  updateCatalogStock
);

router.delete(
  "/items/:itemId",
  restrictTo("ORG_OWNER", "BRANCH_MANAGER"),
  deleteCatalogItem
);

export default router;
