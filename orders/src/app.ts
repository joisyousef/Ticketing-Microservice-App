import express from "express";
import "express-async-errors";
import cookieSession from "cookie-session";
import {
  errorhandler,
  NotFoundError,
  currentUser,
} from "@elsrogy-tickets/common";
import { deleteOrderRouter } from "./routes/delete.js";
import { indexOrderRouter } from "./routes/index.js";
import { newOrderRouter } from "./routes/new.js";
import { showOrderRouter } from "./routes/show.js";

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

app.use(deleteOrderRouter);
app.use(indexOrderRouter);
app.use(newOrderRouter);
app.use(showOrderRouter);

app.all("*", async (req, res) => {
  throw new NotFoundError();
});

app.use(errorhandler);

export { app };
