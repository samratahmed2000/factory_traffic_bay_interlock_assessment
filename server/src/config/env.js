import dotenv from "dotenv";
import { fileURLToPath } from "node:url";

dotenv.config({ path: fileURLToPath(new URL("../../.env", import.meta.url)) });

function parseEnvironment(environment) {
  const errors = [];
  const mongoUri = environment.MONGODB_URI?.trim();
  const portValue =
    environment.PORT === undefined ? "8000" : environment.PORT.trim();
  const nodeEnv = environment.NODE_ENV?.trim() || "development";
  const maxDeliveryAttemptsValue =
    environment.MAX_DELIVERY_ATTEMPTS === undefined
      ? "3"
      : environment.MAX_DELIVERY_ATTEMPTS.trim();
  const maxDeliveryAttempts = Number(maxDeliveryAttemptsValue);
  if (!Number.isInteger(maxDeliveryAttempts) || maxDeliveryAttempts < 1) {
    errors.push("MAX_DELIVERY_ATTEMPTS must be a positive integer.");
  }

  if (!mongoUri) {
    errors.push("MONGODB_URI is required.");
  } else if (!isValidMongoConnectionString(mongoUri)) {
    errors.push("MONGODB_URI must be a valid MongoDB connection string.");
  }

  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push("PORT must be an integer between 1 and 65535.");
  }

  if (!["development", "test", "production"].includes(nodeEnv)) {
    errors.push("NODE_ENV must be development, test, or production.");
  }

  if (errors.length > 0) {
    throw new Error(
      `Invalid environment configuration:\n${errors.map((error) => `- ${error}`).join("\n")}`,
    );
  }

  return Object.freeze({
    MONGODB_URI: mongoUri,
    PORT: port,
    NODE_ENV: nodeEnv,
    MAX_DELIVERY_ATTEMPTS: maxDeliveryAttempts,
  });
}

function isValidMongoConnectionString(uri) {
  const match = /^(mongodb(?:\+srv)?:\/\/)([^/?#]+)(.*)$/i.exec(uri);
  if (!match || /\s/.test(uri)) {
    return false;
  }

  const [, scheme, authority, suffix] = match;
  const credentialsEnd = authority.lastIndexOf("@");
  const credentials = credentialsEnd < 0
    ? ""
    : authority.slice(0, credentialsEnd + 1);
  const hosts = authority.slice(credentialsEnd + 1).split(",");

  if (
    hosts.some((host) => !host) ||
    (scheme.toLowerCase() === "mongodb+srv://" && hosts.length !== 1)
  ) {
    return false;
  }

  try {
    return hosts.every((host) => {
      const parsedUri = new URL(`${scheme}${credentials}${host}${suffix}`);
      return (
        ["mongodb:", "mongodb+srv:"].includes(parsedUri.protocol) &&
        Boolean(parsedUri.hostname) &&
        (parsedUri.protocol !== "mongodb+srv:" || !parsedUri.port)
      );
    });
  } catch {
    return false;
  }
}

export const env = parseEnvironment(process.env);
export { parseEnvironment };
