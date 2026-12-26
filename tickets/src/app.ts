import express from "express";
import "express-async-errors";
import cookieSession from "cookie-session";
import {
  errorhandler,
  NotFoundError,
  currentUser,
} from "@elsrogy-tickets/common";
import { createTicketRouter } from "./routes/new.js";
import { showTicketRouter } from "./routes/show.js";
import { indexTicketRouter } from "./routes/index.js";
import { updateTicketRouter } from "./routes/update.js";

const app = express();
app.set("trust proxy", true);
app.use(express.json());

app.get("/healthz", (_req, res) => res.status(200).send({ status: "ok" }));

app.use(
  cookieSession({
    signed: false,
    secure: process.env.NODE_ENV !== "test",
    httpOnly: true,
    sameSite: "lax",
  }),
);

app.use(currentUser);

app.use(createTicketRouter);
app.use(showTicketRouter);
app.use(indexTicketRouter);
app.use(updateTicketRouter);

app.all("*", async (req, res) => {
  throw new NotFoundError();
});

app.use(errorhandler);

export { app };
