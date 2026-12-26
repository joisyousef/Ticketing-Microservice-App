import type { Message, Stan } from "node-nats-streaming";
import { Subjects } from "./subjects.js";

interface Event {
  subject: Subjects;
  data: any;
}

export abstract class Listener<T extends Event> {
  abstract subject: T["subject"];
  abstract queueGroupName: string;
  abstract onMessage(data: T["data"], msg: Message): Promise<void>;
  protected readonly client: Stan;
  protected ackWait = 5 * 1000;
  constructor(client: Stan) {
    this.client = client;
  }
  subscriptionOptions() {
    return this.client
      .subscriptionOptions()
      .setDeliverAllAvailable()
      .setManualAckMode(true)
      .setAckWait(this.ackWait)
      .setDurableName(this.queueGroupName);
  }
  listen() {
    const subscription = this.client.subscribe(
      this.subject,
      this.queueGroupName,
      this.subscriptionOptions(),
    );
    subscription.on("message", async (msg: Message) => {
      console.log(
        `Message received: ${this.subject} / ${this.queueGroupName} `,
      );
      const parsedData = this.parseMessage(msg);
      try {
        await this.onMessage(parsedData, msg);
      } catch (err) {
        // Do not acknowledge failed work; NATS Streaming will redeliver it.
        console.error(`Failed to process ${this.subject}`, err);
      }
    });
  }
  parseMessage(msg: Message) {
    const data = msg.getData();
    return typeof data === "string"
      ? JSON.parse(data)
      : JSON.parse(data.toString("utf8"));
  }
}
