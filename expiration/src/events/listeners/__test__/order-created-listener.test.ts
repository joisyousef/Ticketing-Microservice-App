import { jest } from "@jest/globals";
import { OrderStatus } from "@elsrogy-tickets/common";

const add = jest.fn();

jest.unstable_mockModule("../../../queues/expiration-queue.js", () => ({
  expirationQueue: { add },
}));

const { OrderCreatedListener } = await import("../order-created-listeners.js");

it("schedules an expiration job and acknowledges the event", async () => {
  const listener = new OrderCreatedListener({} as never);
  const ack = jest.fn();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();

  await listener.onMessage(
    {
      id: "order-1",
      version: 0,
      status: OrderStatus.Created,
      userId: "user-1",
      expiresAt,
      ticket: { id: "ticket-1", price: 20 },
    },
    { ack } as never,
  );

  expect(add).toHaveBeenCalledWith(
    { orderId: "order-1" },
    expect.objectContaining({ delay: expect.any(Number) }),
  );
  expect(ack).toHaveBeenCalled();
});
