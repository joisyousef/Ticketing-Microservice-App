import mongoose from "mongoose";
import { Password } from "../services/password.js";

// 1. What you pass IN to create a user
// An interface that describes the properties
// that are required to create a new user
interface UserAttrs {
  email: string;
  password: string;
}

// 2. What a single user record looks like once it's IN the database
// An interface that describes the properties
// that a User Document has
interface UserDoc extends mongoose.Document {
  email: string;
  password: string;
}

// 3. What the User MODEL (the collection-level thing) looks like
// An interface that describes the properties
// that a user Model has

// Represents the Mongoose model and its custom static method.
interface UserModel extends mongoose.Model<UserDoc> {
  build(attrs: UserAttrs): mongoose.HydratedDocument<UserDoc>;
}

const userSchema = new mongoose.Schema<UserDoc, UserModel>(
  {
    email: {
      type: String,
      required: true,
      unique: true,
      index: true,
      lowercase: true,
      trim: true,
    },
    password: {
      type: String,
      required: true,
    },
  },
  {
    toJSON: {
      transform(_doc, ret) {
        const serialized = ret as unknown as Record<string, unknown>;

        serialized.id = serialized._id;
        delete serialized._id;
        delete serialized.password;
        delete serialized.__v;
      },
    },
  },
);

userSchema.pre("save", async function () {
  if (this.isModified("password")) {
    const hashed = await Password.toHash(this.get("password"));
    this.set("password", hashed);
  }
});

userSchema.statics.build = (attrs: UserAttrs) => {
  return new User(attrs);
};

const User = mongoose.model<UserDoc, UserModel>("User", userSchema);

export { User };
