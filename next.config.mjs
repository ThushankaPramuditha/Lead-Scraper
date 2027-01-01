import { keepDollarSigns } from "./lib/literal-env.mjs";

// Runs when the web app starts, after Next.js has read the .env files.
keepDollarSigns();

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
};

export default nextConfig;
