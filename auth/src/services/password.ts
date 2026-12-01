import { randomBytes, scrypt, timingSafeEqual } from "crypto";
import { promisify } from "util";

const scryptAsync = promisify(scrypt);

const KEY_LENGTH = 64;

export class Password {
  static async toHash(password: string) {
    const salt = randomBytes(8).toString("hex");

    const hash = (await scryptAsync(
      password,
      salt,
      KEY_LENGTH,
    )) as Buffer;

    return `${hash.toString("hex")}.${salt}`;
  }

  static async compare(
    storedPassword: string,
    suppliedPassword: string,
  ) {
    const [storedHashHex, salt, ...extra] = storedPassword.split(".");

    // Reject malformed stored password values.
    if (
      extra.length > 0 ||
      !storedHashHex ||
      !salt ||
      !/^[a-f0-9]{128}$/i.test(storedHashHex) ||
      !/^[a-f0-9]{16}$/i.test(salt)
    ) {
      return false;
    }

    const storedHash = Buffer.from(storedHashHex, "hex");

    const suppliedHash = (await scryptAsync(
      suppliedPassword,
      salt,
      KEY_LENGTH,
    )) as Buffer;

    return timingSafeEqual(storedHash, suppliedHash);
  }
}