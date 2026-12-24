import type { NextConfig } from "next";

// DEMO=1: bản demo công khai dưới /demo, build và chạy riêng (scripts/demo/server.mjs).
const demo = process.env.DEMO === "1";

const nextConfig: NextConfig = {
  basePath: demo ? "/demo" : "",
  distDir: demo ? ".next-demo" : ".next",
  env: { NEXT_PUBLIC_BASE_PATH: demo ? "/demo" : "" },
};

export default nextConfig;
