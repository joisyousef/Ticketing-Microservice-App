import express, { type Request, type Response } from "express";
import { body } from "express-validator";
import {
  requireAuth,
  validateRequest,
  BadRequestError,
  NotFoundError,
  NotAuthorizedError,
} from "@elsrogy-tickets/common";
import { Order } from "../models/order.js";
import { OrderStatus } from "@elsrogy-tickets/common";
import { stripe } from "../stripe.js";
import { Payment } from "../models/payment.js";
import { PaymentCreatedPublisher } from "../events/publishers/payment-created-publisher.js";
import { natsWrapper } from "../nats-wrapper.js";

const router = express.Router();

router.post(
  "/api/payments",
  requireAuth,
  [body("token").not().isEmpty(), body("orderId").not().isEmpty()],
  validateRequest,
  async (req: Request, res: Response) => {
    const { token, orderId } = req.body;

    const order = await Order.findById(orderId);

    if (!order) {
      throw new NotFoundError();
    }

    if (order.userId !== req.currentUser!.id) {
      throw new NotAuthorizedError();
    }

    if (
      order.status === OrderStatus.Cancelled ||
      order.status === OrderStatus.Complete
    ) {
      throw new BadRequestError("Order cannot be paid in its current state");
    }

    const existingPayment = await Payment.findOne({ orderId });
    if (existingPayment) {
      return res.status(200).send({ id: existingPayment.stripeId });
    }

    const paymentMethod = await stripe.paymentMethods.create({
      type: "card",
      card: { token },
    });

    const paymentIntent = await stripe.paymentIntents.create({
      amount: order.price * 100,
      currency: "usd",
      payment_method: paymentMethod.id,
      confirm: true,
      return_url: "http://localhost:3000/",
      metadata: {
        orderId: order.id,
        userId: req.currentUser!.id,
      },
    }, {
      idempotencyKey: `order:${order.id}`,
    });
    const payment = Payment.build({
      orderId,
      stripeId: paymentIntent.id,
    });
    await payment.save();

    await new PaymentCreatedPublisher(natsWrapper.client).publish({
      id: payment.id,
      orderId: payment.orderId,
      stripeId: payment.stripeId,
    });

    res.status(201).send({ id: paymentIntent.id });
  },
);

export { router as createChargeRouter };
