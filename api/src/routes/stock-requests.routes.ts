import { Router } from "express";
import { createStockRequestSchema, declineStockRequestSchema, fulfilStockRequestSchema } from "@richbake/shared";
import { Product, StockRequest, User } from "../models";
import { auth, requireRole } from "../middleware/auth.middleware";
import { emailHooks } from "../services/email.service";
import { activeAdminIds, pushHooks } from "../services/push.service";
import { envelope, listMeta, queryString, sendError, sendList, validateBody } from "../utils/http";
import { ApiError, runTx } from "../utils/transactions";
import { issueToRep, mergeItems, requireActiveRep } from "./stock.routes";

/**
 * Reps ask the admin for stock; the admin issues it (optionally changing the quantities) or
 * declines with a reason. Both sides are notified at each step.
 */
export const stockRequestsRouter = Router();
stockRequestsRouter.use(auth);

const CLOSED = "This request has already been dealt with.";
const NOT_FOUND = "We couldn't find this stock request. Please refresh and try again.";

const describeItems = (items: { name: string; quantity: number }[]) => items.map((item) => `${item.quantity} ${item.name}`).join(", ");

type RequestView = {
  id: string;
  status: string;
  note?: string;
  responseNote?: string;
  createdAt: Date;
  handledAt?: Date;
  rep: { id: string; name?: string; repCode?: string } | null;
  handledBy: { id: string; name?: string } | null;
  items: { productId: string; name: string; quantity: number; issuedQuantity?: number }[];
};

/** A request with rep and product names, as both apps show it. */
async function view(id: unknown): Promise<RequestView | null> {
  const request = await StockRequest.findById(id)
    .populate("repId", "name repCode")
    .populate("items.productId", "name")
    .populate("handledBy", "name")
    .lean<Record<string, any>>();
  if (!request) return null;
  return {
    id: String(request._id),
    status: request.status,
    note: request.note,
    responseNote: request.responseNote,
    createdAt: request.createdAt,
    handledAt: request.handledAt,
    rep: request.repId ? { id: String(request.repId._id), name: request.repId.name, repCode: request.repId.repCode } : null,
    handledBy: request.handledBy ? { id: String(request.handledBy._id), name: request.handledBy.name } : null,
    items: (request.items ?? []).map((item: any) => ({
      productId: String(item.productId?._id ?? item.productId),
      name: item.productId?.name ?? "Product",
      quantity: item.quantity,
      issuedQuantity: item.issuedQuantity,
    })),
  };
}

stockRequestsRouter.post("/", requireRole("rep"), validateBody(createStockRequestSchema), async (req, res) => {
  const repId = req.auth!.id;
  // Sent again after a dropped connection: return the request already made.
  const earlier = await StockRequest.findOne({ clientId: req.body.clientId }).lean();
  if (earlier) {
    if (String(earlier.repId) !== repId) return sendError(res, 409, "DUPLICATE_CLIENT_ID", "This request clashes with another one and could not be saved. Please send it again.");
    return res.set("Idempotent-Replayed", "true").json(envelope(await view(earlier._id)));
  }
  const merged = mergeItems(req.body.items);
  const products = new Map((await Product.find({ _id: { $in: [...merged.keys()] } }).select("name isActive").lean()).map((product) => [String(product._id), product]));
  for (const productId of merged.keys()) {
    const product = products.get(productId);
    if (!product) return sendError(res, 404, "PRODUCT_NOT_FOUND", "We couldn't find one of these products. Please refresh and try again.");
    if (!product.isActive) return sendError(res, 422, "PRODUCT_INACTIVE", `${product.name} is no longer being sold. Please remove it from your request.`);
  }
  let created;
  try {
    created = await StockRequest.create({ clientId: req.body.clientId, repId, note: req.body.note, items: [...merged].map(([productId, quantity]) => ({ productId, quantity })) });
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    const replay = await StockRequest.findOne({ clientId: req.body.clientId, repId }).lean();
    if (replay) return res.set("Idempotent-Replayed", "true").json(envelope(await view(replay._id)));
    throw error;
  }

  const rep = await User.findById(repId).select("name repCode").lean();
  const who = `${rep?.name ?? "A sales rep"}${rep?.repCode ? ` (${rep.repCode})` : ""}`;
  const lines = [...merged].map(([productId, quantity]) => ({ name: products.get(productId)!.name, quantity }));
  await Promise.allSettled([
    pushHooks.sendPush(await activeAdminIds(), {
      type: "STOCK_REQUEST",
      title: "Stock request",
      body: `${who} is asking for ${describeItems(lines)}`,
      data: { type: "STOCK_REQUEST", stockRequestId: created._id.toString(), repId },
    }),
    emailHooks.sendAdminEmail(
      `Stock request from ${who}`,
      [
        `${who} is asking for:`,
        "",
        ...lines.map((line) => `- ${line.quantity} x ${line.name}`),
        ...(req.body.note ? ["", `Note: ${req.body.note}`] : []),
        "",
        "Open RichBake Go and go to Stock requests to issue the stock or decline the request.",
      ].join("\n"),
    ),
  ]);
  res.status(201).json(envelope(await view(created._id)));
});

stockRequestsRouter.get("/", async (req, res) => {
  const query: Record<string, unknown> = req.auth!.role === "admin" ? {} : { repId: req.auth!.id };
  const status = queryString(req.query.status);
  if (status) query.status = status.toUpperCase();
  const repId = queryString(req.query.repId);
  if (repId && req.auth!.role === "admin") query.repId = repId;
  const meta = listMeta(req.query.page, req.query.limit, await StockRequest.countDocuments(query));
  const rows = await StockRequest.find(query).sort({ createdAt: -1 }).skip((meta.page - 1) * meta.limit).limit(meta.limit).select("_id").lean();
  const views = await Promise.all(rows.map((row) => view(row._id)));
  sendList(res, views.filter((item): item is RequestView => item !== null), meta);
});

/** Number of requests waiting for the admin, for badges. */
stockRequestsRouter.get("/pending-count", requireRole("admin"), async (_req, res) => {
  res.json(envelope({ count: await StockRequest.countDocuments({ status: "PENDING" }) }));
});

stockRequestsRouter.post("/:id/fulfil", requireRole("admin"), validateBody(fulfilStockRequestSchema), async (req, res) => {
  const existing = await StockRequest.findById(req.params.id).lean();
  if (!existing) return sendError(res, 404, "NOT_FOUND", NOT_FOUND);
  if (existing.status !== "PENDING") return sendError(res, 409, "REQUEST_CLOSED", CLOSED);
  const repId = String(existing.repId);
  await requireActiveRep(repId);
  const items = mergeItems(req.body.items ?? existing.items.map((item) => ({ productId: String(item.productId), quantity: item.quantity })));
  await runTx(async (session) => {
    // Claim the request first, so two admins (or a double tap) cannot issue it twice.
    const claimed = await StockRequest.findOneAndUpdate(
      { _id: existing._id, status: "PENDING" },
      { $set: { status: "FULFILLED", handledBy: req.auth!.id, handledAt: new Date(), responseNote: req.body.note } },
      { new: true, session },
    );
    if (!claimed) throw new ApiError(409, "REQUEST_CLOSED", CLOSED);
    await issueToRep({ repId, items, note: req.body.note ?? "Stock request", performedBy: req.auth!.id }, session);
    for (const line of claimed.items) line.issuedQuantity = items.get(String(line.productId)) ?? 0;
    await claimed.save({ session });
  });
  const result = await view(existing._id);
  const names = new Map((await Product.find({ _id: { $in: [...items.keys()] } }).select("name").lean()).map((product) => [String(product._id), product.name]));
  const given = describeItems([...items].map(([productId, quantity]) => ({ name: names.get(productId) ?? "product", quantity })));
  await Promise.allSettled([
    pushHooks.sendPush([repId], { type: "STOCK_REQUEST_UPDATE", title: "Stock request approved", body: `You've been given ${given}`, data: { type: "STOCK_REQUEST_UPDATE", stockRequestId: String(existing._id) } }),
  ]);
  res.json(envelope(result));
});

stockRequestsRouter.post("/:id/decline", requireRole("admin"), validateBody(declineStockRequestSchema), async (req, res) => {
  const request = await StockRequest.findOneAndUpdate(
    { _id: req.params.id, status: "PENDING" },
    { $set: { status: "DECLINED", handledBy: req.auth!.id, handledAt: new Date(), responseNote: req.body.reason } },
    { new: true },
  );
  if (!request) {
    if (await StockRequest.exists({ _id: req.params.id })) return sendError(res, 409, "REQUEST_CLOSED", CLOSED);
    return sendError(res, 404, "NOT_FOUND", NOT_FOUND);
  }
  await Promise.allSettled([
    pushHooks.sendPush([request.repId], { type: "STOCK_REQUEST_UPDATE", title: "Stock request declined", body: `Reason: ${req.body.reason}`, data: { type: "STOCK_REQUEST_UPDATE", stockRequestId: String(request._id) } }),
  ]);
  res.json(envelope(await view(request._id)));
});

/** A rep can take back a request the admin has not dealt with yet. */
stockRequestsRouter.post("/:id/withdraw", requireRole("rep"), async (req, res) => {
  const request = await StockRequest.findOneAndUpdate({ _id: req.params.id, repId: req.auth!.id, status: "PENDING" }, { $set: { status: "WITHDRAWN", handledAt: new Date() } }, { new: true });
  if (!request) {
    if (await StockRequest.exists({ _id: req.params.id, repId: req.auth!.id })) return sendError(res, 409, "REQUEST_CLOSED", CLOSED);
    return sendError(res, 404, "NOT_FOUND", NOT_FOUND);
  }
  res.json(envelope(await view(request._id)));
});
