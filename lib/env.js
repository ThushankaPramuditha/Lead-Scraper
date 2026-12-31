export function requireEnv(name) {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new Error(`Missing required env var: ${name}`);
  }

  return value;
}

export function optionalEnv(name, fallback = null) {
  const value = process.env[name]?.trim();

  if (!value) {
    return fallback;
  }

  return value;
}
