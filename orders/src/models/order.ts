import mongoose from "mongoose";
// import { updateIfCurrentPlugin } from "mongoose-update-if-current";
import { OrderStatus } from "@elsrogy-tickets/common";
import type { TicketDoc } from "./ticket.js";
export { OrderStatus };

interface OrderAttrs {
  userId: string;
  status: OrderStatus;
  expiresAt: Date;
  ticket: TicketDoc;
}

interface OrderDoc extends mongoose.Document {
  userId: string;
  status: OrderStatus;
  expiresAt: Date;
  ticket: TicketDoc;
  version: number;
  isActive: boolean;
}

interface OrderModel extends mongoose.Model<OrderDoc> {
  build(attrs: OrderAttrs): OrderDoc;
}

const orderSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
    },
    status: {
      type: String,
      required: true,
      enum: Object.values(OrderStatus),
      default: OrderStatus.Created,
    },
    expiresAt: {
      type: mongoose.Schema.Types.Date,
    },
    ticket: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Ticket",
    },
    isActive: {
      type: Boolean,
      required: true,
      default: true,
    },
  },
  {
    optimisticConcurrency: true,
    versionKey: "version",
    toJSON: {
      transform(doc, ret) {
        ret.id = ret._id;
        delete ret._id;
      },
    },
  },
);

// Only one non-cancelled order may reserve a ticket. This closes the race
// between isReserved() and order creation across horizontally scaled pods.
orderSchema.index(
  { ticket: 1, isActive: 1 },
  { unique: true, partialFilterExpression: { isActive: true } },
);

// orderSchema.set("versionKey", "version");
// orderSchema.plugin(updateIfCurrentPlugin);

orderSchema.statics.build = (attrs: OrderAttrs) => {
  return new Order(attrs);
};

const Order = mongoose.model<OrderDoc, OrderModel>("Order", orderSchema);

export { Order };
