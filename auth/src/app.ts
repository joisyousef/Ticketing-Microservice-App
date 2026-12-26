import express from "express";
import "express-async-errors";
import cookieSession from "cookie-session";
import { errorhandler, NotFoundError } from "@elsrogy-tickets/common";

import { currentUserRouter } from "./routes/current-user.js";
import { signinRouter } from "./routes/signin.js";
import { signoutRouter } from "./routes/signout.js";
import { signupRouter } from "./routes/signup.js";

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

app.use(currentUserRouter);
app.use(signinRouter);
app.use(signupRouter);
app.use(signoutRouter);

app.all("*", async (req, res) => {
  throw new NotFoundError();
});

app.use(errorhandler);

export { app };
