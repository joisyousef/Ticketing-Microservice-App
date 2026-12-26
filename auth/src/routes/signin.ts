import express, { type Request, type Response } from "express";
import { body } from "express-validator";
import jwt from "jsonwebtoken";
import { BadRequestError, validateRequest } from "@elsrogy-tickets/common";
import { User } from "../models/user.js";
import { Password } from "../services/password.js";

const router = express.Router();

router.post(
  "/api/users/signin",
  [
    body("email").isEmail().withMessage("Email must be valid"),
    body("password")
      .trim()
      .notEmpty()
      .withMessage("You must supply a password"),
  ],
  validateRequest,
  async (req: Request, res: Response) => {
    const email = req.body.email.trim().toLowerCase();
    const { password } = req.body;
    const exisitingUser = await User.findOne({ email });
    if (!exisitingUser) {
      throw new BadRequestError("Invalid Credentials");
    }

    const passwordsMatch = await Password.compare(
      exisitingUser.password,
      password,
    );
    if (!passwordsMatch) {
      throw new BadRequestError("Invalid Credentials");
    }
    // Generate JWT
    const userJwt = jwt.sign(
      {
        id: exisitingUser.id,
        email: exisitingUser.email,
      },
      process.env.JWT_KEY!,
      {
        expiresIn: "15m",
        issuer: "ticketing-auth",
        audience: "ticketing-api",
      },
    );

    // Store it on a session object
    // Need a revision on jwt/sign in workflow
    req.session = {
      jwt: userJwt,
    };
    res.status(200).send(exisitingUser);
  },
);

export { router as signinRouter };
