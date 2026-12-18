import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/v1": "http://127.0.0.1:8787",
      "/admin": "http://127.0.0.1:8787",
      "/waitlist": "http://127.0.0.1:8787",
      "/og.png": "http://127.0.0.1:8787",
    },
  },
});
