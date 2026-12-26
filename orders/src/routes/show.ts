import express, { type Request, type Response } from "express";
import { Order } from "../models/order.js";
import {
  NotAuthorizedError,
  NotFoundError,
  requireAuth,
} from "@elsrogy-tickets/common";

const router = express.Router();

// Need to test this route
router.get("/api/orders/:orderId", requireAuth, async (req: Request, res: Response) => {
  const order = await Order.findById(req.params.orderId).populate("ticket");

  if (!order) {
    throw new NotFoundError();
  }
  if(order.userId !== req.currentUser!.id){
    throw new NotAuthorizedError();
  }

  res.send(order);
});

export { router as showOrderRouter };
